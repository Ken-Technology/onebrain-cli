import { setTimeout as sleep } from 'node:timers/promises';
import { accessCheckKey, insertJobs, log, QUEUES } from '@onebrain/core';
import { LoopNotReady, type Tx, withLoop } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { recordAudit } from '../audit/record.ts';
import { withFieldDecrypter } from '../crypto/fields.ts';
import { DomainError } from '../errors.ts';
import { loopCaller } from '../loop/guard.ts';
import { uuids } from '../loop/uuids.ts';
import { dedupeKeysOf, memoryScope } from '../memories/keys.ts';
import { lockKey, queueChunks } from '../memories/store.ts';
import { queueOlderCheck } from '../messages/older.ts';
import { assertCanCall } from '../models/call.ts';
import { LoopWait } from '../models/errors.ts';
import type { LoopDeps } from '../types.ts';
import { judge, type Time } from './ask.ts';
import { joinTwins, memoriesOf, type Row } from './check.ts';
import { sameKeys } from './compare.ts';
import { decideMemoryAccess, memoryPerson, NOBODY, SENTENCE_COLUMN } from './keys.ts';
import { holdRules, lockRules } from './lock.ts';
import {
  always,
  decided,
  FIRST,
  type Found,
  further,
  live,
  nearestDone,
  noteWalk,
  type Rule,
  RuleChanged,
  reachOf,
  type Sight,
  sample,
  shared,
  sightOf,
  unsureOnce,
  walkPage,
  without,
} from './look.ts';
import type { AccessKeys, AccessRuleState } from './types.ts';
import { spendTries } from './waiting.ts';

/** How long one job works. The rest is a new job's, so a deploy or another rule never waits longer. */
const WORK_MS = 4 * 60_000;
/** The memories one transaction hides: 2 to 4 ms each, and a save of the same words waits for it. */
const BATCH = 200;
/** The memories of `always` one statement brings into this process. */
const PAGE = 10_000;
/**
 * How many the walk finds before they are judged, many so the calls at once seldom wait for a round's last.
 */
export const ROUND = 4_000;
const WALK_MS = 30_000;
/** How long the job waits for the transactions that were writing memories when it looked. */
const WRITERS_MS = 60_000;
const LOOK_AGAIN_MS = 100;
/** How long a job that is told to stop goes on hiding what it found: a few batches. */
const STOPPED_MS = 2_000;
/** The waiting memories read and queued at a time. */
const CHECK_PAGE = 1_000;
/**
 * `more`: go on in a new job. `first`: the same for a rule that is on, ahead of waiting previews. `waiting`:
 * model, budget or embedder missing; the tick asks again.
 */
export type ApplyOutcome = 'done' | 'more' | 'first' | 'waiting';

/** The jobs of each rule that run in this process, one after the other, and those that preview a draft. */
const running = new Map<string, Promise<unknown>>();
const previewing = new Set<string>();

/**
 * The access-apply job of one rule. A previewed draft: look for the old memories it covers (look). An active
 * rule: hide them and finish the look (apply). A removed one: send what waited because of it to the check
 * (openWaiting).
 *
 * All it did is in access_rule_hits and on the memories, so it can stop anywhere and run twice. Two jobs of
 * one rule in a process run one after the other, or both pay for the same calls. A rule switched on hides its
 * preview's findings while the last calls are still out. `wanted` says an on rule waits for a place
 * (activeRuleWaits): a look then ends, or a few would keep what it covers open for minutes. Logs ids only.
 */
export async function runAccessApply(
  deps: LoopDeps,
  workspaceId: string,
  ruleId: string,
  signal?: AbortSignal,
  wanted?: () => Promise<boolean>,
): Promise<ApplyOutcome> {
  const before = running.get(ruleId);
  const mine = (async () => {
    if (before && previewing.has(ruleId)) await hideFound(deps, workspaceId, ruleId, signal);
    await before;
    return work(deps, workspaceId, ruleId, signal, wanted);
  })();
  const ended = mine.catch(() => {});
  running.set(ruleId, ended);
  try {
    return await mine;
  } finally {
    if (running.get(ruleId) === ended) running.delete(ruleId);
  }
}

/** Whether a job that begins now has time left. */
const timeOf = (deps: LoopDeps, signal: AbortSignal | undefined) => {
  const until = deps.now().getTime() + WORK_MS;
  return () => !signal?.aborted && deps.now().getTime() < until;
};

async function work(
  deps: LoopDeps,
  workspaceId: string,
  ruleId: string,
  signal: AbortSignal | undefined,
  wanted: (() => Promise<boolean>) | undefined,
): Promise<ApplyOutcome> {
  const time = timeOf(deps, signal);
  const place = async () => time() && !(await wanted?.());
  try {
    const read = await withLoop(deps.db, workspaceId, (tx) =>
      readRule(tx, deps, workspaceId, ruleId),
    );
    if (!read) return 'done';
    const { rule, asked, applied, wasOn } = read;
    if (rule.state === 'removed') return await openWaiting(deps, rule, wasOn);
    if (rule.state === 'draft') {
      if (!asked) return 'done';
      previewing.add(ruleId);
      return (await look(deps, rule, place)) ? 'done' : 'more';
    }
    if (!applied) return await apply(deps, rule, time, place, signal);
    await dropHits(deps, rule); // the job that applied it ended right before it did
    return 'done';
  } catch (error) {
    if (error instanceof RuleChanged) return 'done';
    // LoopNotReady: the workspace has no one-brain agent, or its key was revoked.
    if (error instanceof LoopWait || error instanceof LoopNotReady) return 'waiting';
    throw error;
  } finally {
    previewing.delete(ruleId);
  }
}

/** Hides what a rule that is on covers of what its preview found so far. The job does it again. */
async function hideFound(
  deps: LoopDeps,
  workspaceId: string,
  ruleId: string,
  signal: AbortSignal | undefined,
): Promise<void> {
  try {
    const read = await withLoop(deps.db, workspaceId, (tx) =>
      readRule(tx, deps, workspaceId, ruleId),
    );
    if (read?.rule.state === 'active') await hide(deps, read.rule, timeOf(deps, signal));
  } catch (error) {
    log.warn('An access rule could not hide what its preview found before that ended', {
      workspaceId,
      ruleId,
      name: (error as Error).name,
    });
  }
}

/** The rule, whether its preview was asked for and unfinished, whether applied, and whether ever on. */
async function readRule(
  tx: Tx,
  deps: LoopDeps,
  workspaceId: string,
  id: string,
): Promise<{ rule: Rule; asked: boolean; applied: boolean; wasOn: boolean } | null> {
  const [row] = await tx.execute<{
    version: number;
    state: AccessRuleState;
    sentence_enc: Buffer;
    replaces_id: string | null;
    distance: number | null;
    walk_after: string | null;
    walked: boolean;
    embedder_failed: boolean;
    looked: boolean;
    asked: boolean;
    applied: boolean;
    was_on: boolean;
  }>(sql`
    select r.version, r.state, r.sentence_enc, old.id as replaces_id, r.preview_distance as distance,
           r.walk_after, r.walked_at is not null as walked,
           r.embedder_failed_at is not null as embedder_failed,
           r.preview_started_at is not null and r.previewed_at is null as asked,
           r.previewed_at is not null as looked,
           r.applied_at is not null as applied, r.activated_at is not null as was_on
      from access_rules r
      left join access_rules old on old.workspace_id = r.workspace_id and old.id = r.replaces_id
                                and old.state = 'active'
     where r.workspace_id = ${workspaceId} and r.id = ${id}`);
  if (!row) return null;
  const { version, state, asked, applied, distance, walked } = row;
  const sentence = await withFieldDecrypter(tx, deps, workspaceId, (decrypt) =>
    decrypt(SENTENCE_COLUMN, id, row.sentence_enc),
  );
  const rule: Rule = {
    id,
    version,
    sentence,
    workspaceId,
    state,
    replacesId: row.replaces_id,
    distance,
    looked: row.looked,
    walkAfter: row.walk_after,
    walked,
    embedderFailed: row.embedder_failed,
  };
  return { rule, asked, applied, wasOn: row.was_on };
}

/** Retired, archived or over: no search finds it, but a reader of the folder still gets it from the list. */
const gone = sql`not ${live}`;

/** The covered memories that are not under the rule yet. One that waits is left to its check. */
const due = (rule: Rule, which: SQL): SQL => sql`
  from access_rule_hits h
  join memories m on m.workspace_id = h.workspace_id and m.id = h.memory_id
  left join memory_access o on o.memory_id = m.id
 where h.workspace_id = ${rule.workspaceId} and h.rule_id = ${rule.id} and (h.covered or h.unsure)
   and ${which} and ${shared} and ${decided} and ${without(rule)}`;

/**
 * Finds and judges the old memories the rule covers, nearest first (ask.ts): within NEAREST (from then on it
 * can be switched on), within FIRST_LOOK plus what every rule must judge, a random sample of the rest, and
 * further out while anything covered is at the far end or in the sample.
 *
 * Progress is on the rule, so a job resumes, and a switched-on rule walks again (apply) so one whole walk
 * comes after the switch. `after` runs after each round. False when time ran out.
 */
async function look(
  deps: LoopDeps,
  rule: Rule,
  time: Time,
  after: () => Promise<boolean> = async () => true,
): Promise<boolean> {
  // Before the sentence goes to the embedder: a rule that waits for the model comes back every five
  // minutes. The access rules' models (statesFor), not learning's.
  await assertCanCall(deps, rule.workspaceId, { jobKind: 'access' });
  if (rule.looked && rule.walked) return true;
  const sight = await sightOf(deps, rule);
  const walked = () => walk(deps, rule, sight, time, after);
  if (rule.distance === null && !(await walked())) return false;
  await nearestDone(deps, rule, sight);
  if (!(await walked())) return false;
  if (rule.looked) return true; // the preview had ended: that was for what came since
  for (;;) {
    if (!(await judgeAlways(deps, rule, time, after))) return false;
    const rest = await sample(deps, rule, sight);
    if (!(await judge(deps, rule, rest.found, time, 'sample'))) return false;
    if (!(await judge(deps, rule, await unsureOnce(deps, rule), time, 'again'))) return false;
    if (!(await after())) return false;
    if (rest.all || !(await further(deps, rule))) {
      await lookDone(deps, rule, sight, rest.all);
      return true;
    }
    if (!(await walked())) return false;
  }
}

/** The look is done, and the audit log says so once. */
async function lookDone(
  deps: LoopDeps,
  rule: Rule,
  { modelId }: Sight,
  all: boolean,
): Promise<void> {
  await withLoop(deps.db, rule.workspaceId, async (tx, agentId) => {
    const [row] = await tx.execute<{ done: boolean }>(
      sql`select access_rule_previewed(${rule.id}::uuid, ${rule.state}, ${all}) as done`,
    );
    if (!row?.done) throw new RuleChanged();
    const wider = (rule.distance ?? 0) > reachOf(modelId).first;
    await event(tx, agentId, rule, 'previewed', { all, wider });
  });
  rule.looked = true;
}

/**
 * Walks on from where the last job stopped and judges what it finds. False when time ran out or `after` says
 * so.
 */
async function walk(
  deps: LoopDeps,
  rule: Rule,
  sight: Sight,
  time: Time,
  after: () => Promise<boolean> = async () => true,
): Promise<boolean> {
  while (!rule.walked) {
    // Pages with little in them are judged together, so that the calls are full.
    const found: Found[] = [];
    let at = rule.walkAfter;
    const until = deps.now().getTime() + WALK_MS;
    while (found.length < ROUND && deps.now().getTime() < until) {
      if (!(await time())) return false;
      const page = await walkPage(deps, rule, sight, at);
      found.push(...page.found);
      at = page.last;
      if (at === null) break;
    }
    if (found.length > 0 && !((await judge(deps, rule, found, time, 'walk')) && (await after()))) {
      return false;
    }
    await noteWalk(deps, rule, at);
  }
  return true;
}

/** Judges what every rule has to judge, as long as there is any. False when the time ran out first. */
async function judgeAlways(
  deps: LoopDeps,
  rule: Rule,
  time: Time,
  after: () => Promise<boolean> = async () => true,
): Promise<boolean> {
  for (;;) {
    const ids = await withLoop(deps.db, rule.workspaceId, (tx) =>
      idsOf(tx, sql`${always(rule)} limit ${PAGE}`),
    );
    const found = ids.map((id) => ({ id, distance: null }));
    if (!(await judge(deps, rule, found, time, 'always')) || !(await after())) return false;
    if (ids.length < PAGE) return true;
  }
}

/**
 * Hides what an active rule covers: first what the preview found, needing no model, then the look: one more
 * walk as far as a finished preview went, for what came since, or the rest of an unfinished one, hiding each
 * round's finds. Only when nothing is left is the rule applied and the one it replaces removed. Unjudged
 * memories show until then.
 *
 * The rest may take hours, so it gives up its `place` (`more`) to a rule whose found ones still show.
 * Messages from before the rule are judged in their own job (messages/older.ts).
 */
async function apply(
  deps: LoopDeps,
  rule: Rule,
  time: () => boolean,
  place: Time,
  signal: AbortSignal | undefined,
): Promise<ApplyOutcome> {
  const hidden = () => hide(deps, rule, time);
  if (!(await hidden())) return 'first';
  if (!(await writersEnded(deps, rule.workspaceId, time))) return 'first';
  const ended = rule.looked;
  let done = false;
  try {
    if (!(await look(deps, rule, ended ? time : place, hidden))) return ended ? 'first' : 'more';
    while (!(await finish(deps, rule))) {
      if (!(await judgeAlways(deps, rule, time, hidden))) return 'first';
    }
    done = true;
  } finally {
    if (!done) await hideLast(deps, rule, signal);
  }
  await dropHits(deps, rule);
  if (rule.replacesId) await queueWaiting(deps, rule.workspaceId);
  await queueOlderCheck(deps, rule.workspaceId);
  return 'done';
}

/**
 * Hides what a round found when a call failed, the model stopped, time ran out or a stop came: no `after` ran
 * and the next job may be minutes away. It has its own time budget (a stop allows only STOPPED_MS). The
 * round's failure is the job's answer, so trouble here is only logged.
 */
async function hideLast(
  deps: LoopDeps,
  rule: Rule,
  signal: AbortSignal | undefined,
): Promise<void> {
  const now = () => deps.now().getTime();
  let until = now() + WORK_MS;
  let stopped = false;
  const time = () => {
    if (signal?.aborted && !stopped) {
      stopped = true;
      until = Math.min(until, now() + STOPPED_MS);
    }
    return now() < until;
  };
  try {
    await hide(deps, rule, time);
  } catch (error) {
    if (error instanceof RuleChanged) throw error;
    log.warn('An access rule could not hide what its last round found before its job ended', {
      workspaceId: rule.workspaceId,
      ruleId: rule.id,
      name: (error as Error).name,
    });
  }
}

/**
 * Waits until every transaction writing memories now has ended: one begun before the rule was on may save a
 * memory nobody asked about. Writers hold the rules' lock; this is for writes by hand. False after
 * WRITERS_MS.
 */
async function writersEnded(deps: LoopDeps, workspaceId: string, time: Time): Promise<boolean> {
  const writing = () =>
    withLoop(deps.db, workspaceId, (tx) =>
      idsOf(
        tx,
        sql`select distinct l.virtualtransaction as id from pg_locks l
             where l.locktype = 'relation' and l.relation = 'memories'::regclass
               and l.mode = 'RowExclusiveLock' and l.pid <> pg_backend_pid()
               and l.database = (select d.oid from pg_database d where d.datname = current_database())`,
      ),
    );
  let left = await writing();
  for (let waited = 0; left.length > 0; waited += LOOK_AGAIN_MS) {
    if (!(await time()) || waited >= WRITERS_MS) return false;
    await sleep(LOOK_AGAIN_MS);
    const now = await writing();
    left = left.filter((id) => now.includes(id));
  }
  return true;
}

/**
 * Marks the rule applied and removes the replaced one in one transaction, unless something is left. Under the
 * rules' lock nobody writes a memory by them. False also while a writer holds it.
 */
async function finish(deps: LoopDeps, rule: Rule): Promise<boolean> {
  const { workspaceId } = rule;
  return withLoop(deps.db, workspaceId, async (tx, agentId) => {
    try {
      await lockRules(tx, workspaceId);
    } catch (error) {
      if (error instanceof DomainError && error.code === 'busy') return false;
      throw error;
    }
    const left = await tx.execute(
      sql`select 1 from ((${always(rule)}) union all (select m.id ${due(rule, sql`true`)})) l limit 1`,
    );
    if (left.length > 0) return false;
    // The events first: a rule's times are read after them, as in removeRule (rules.ts).
    await event(tx, agentId, rule, 'applied');
    if (rule.replacesId) {
      const old = { ...rule, id: rule.replacesId };
      await event(tx, agentId, old, 'remove', { state: 'active', replacedBy: rule.id });
    }
    const [done] = await tx.execute<{ done: boolean }>(
      sql`select access_rule_applied(${rule.id}::uuid) as done`,
    );
    if (!done?.done) throw new RuleChanged(); // nor are its events written
    return true;
  });
}

/** The verdicts go: they served until the rule was applied, or removed. A rule may have a million. */
const dropHits = (deps: LoopDeps, rule: Rule) =>
  withLoop(deps.db, rule.workspaceId, (tx) =>
    tx.execute(sql`
      delete from access_rule_hits where workspace_id = ${rule.workspaceId} and rule_id = ${rule.id}`),
  );

const event = (
  tx: Tx,
  agentId: string,
  rule: Pick<Rule, 'id' | 'workspaceId'>,
  what: string,
  detail: Record<string, unknown> = {},
) =>
  recordAudit(tx, loopCaller(rule.workspaceId, agentId), {
    action: `access_rule.${what}`,
    resourceKind: 'access_rule',
    resourceId: rule.id,
    detail,
  });

/**
 * After a rule is gone: its verdicts go and what waited because of it, memories and messages, is asked again.
 * A draft never on hid nothing, so it sends nothing to the model (budget, waiting.ts).
 */
async function openWaiting(deps: LoopDeps, rule: Rule, wasOn: boolean): Promise<ApplyOutcome> {
  await dropHits(deps, rule);
  if (wasOn) {
    await queueWaiting(deps, rule.workspaceId);
    await queueOlderCheck(deps, rule.workspaceId);
  }
  return 'done';
}

/**
 * Queues every waiting memory's check, a page at a time: with no rule left it opens there, even with learning
 * off.
 */
async function queueWaiting(deps: LoopDeps, workspaceId: string): Promise<void> {
  let after = FIRST;
  for (;;) {
    const page = await withLoop(deps.db, workspaceId, (tx) =>
      tx.execute<{ memory_id: string }>(
        sql`select memory_id from access_checks_waiting(${after}::uuid, ${CHECK_PAGE})`,
      ),
    );
    await insertJobs(
      deps.queue,
      QUEUES.accessCheck,
      page.map(({ memory_id: memoryId }) => ({
        payload: { workspaceId, memoryId },
        singletonKey: accessCheckKey({ memoryId }),
      })),
    );
    const last = page.at(-1);
    if (!last || page.length < CHECK_PAGE) return;
    after = last.memory_id;
  }
}

const idsOf = async (tx: Tx, query: SQL) =>
  [...(await tx.execute<{ id: string }>(query))].map((row) => row.id);

/** The memories the rule covers get its key, BATCH a transaction. False when the time ran out first. */
async function hide(deps: LoopDeps, rule: Rule, time: Time): Promise<boolean> {
  return (await hideLive(deps, rule, time)) && (await hideGone(deps, rule, time));
}

async function hideLive(deps: LoopDeps, rule: Rule, time: Time): Promise<boolean> {
  for (let idle = 0; idle < 3; idle += 1) {
    let after: string | null = FIRST;
    let changed = false;
    while (after !== null) {
      if (!(await time())) return false;
      const from: string = after;
      const done = await withLoop(deps.db, rule.workspaceId, (tx, agentId) =>
        hideBatch(tx, deps, agentId, rule, from),
      );
      await queueChunks(deps, rule.workspaceId, done.retired);
      changed ||= done.changed;
      after = done.last;
    }
    if (!changed) return true;
  }
  // Somebody else wrote to the same memories three times over: the job is tried again.
  throw new Error('An access rule could not hide every memory it covers');
}

/**
 * The covered memories that are not live (old versions, forgotten, merged away), after the live ones. None
 * holds its dedupe key or is asked again, so there is no twin to join: one the model could not tell goes
 * under the rule too.
 */
async function hideGone(deps: LoopDeps, rule: Rule, time: Time): Promise<boolean> {
  const { workspaceId } = rule;
  for (;;) {
    if (!(await time())) return false;
    const left = await withLoop(deps.db, workspaceId, async (tx, agentId) => {
      const active = await heldRules(tx, rule);
      const rows = await tx.execute<Omit<Due, 'dedupe_key' | 'unsure'>>(
        sql`select m.id, m.text_enc, m.folder_node_id, m.access_keys,
                   coalesce(o.state = 'overruled', false) as overruled
              ${due(rule, gone)} order by m.id limit ${BATCH} for update of m`,
      );
      const plans = await withFieldDecrypter(tx, deps, workspaceId, (decrypt) =>
        rows.map((row) => {
          const kept = (row.access_keys ?? []).filter((key) => row.overruled || active.has(key));
          return {
            text: decrypt('memories.text_enc', row.id, row.text_enc),
            scope: memoryScope(row.folder_node_id, null, [...kept, rule.id]),
            ruleIds: [...kept.filter((key) => active.has(key)), rule.id],
          };
        }),
      );
      const hashes = await dedupeKeysOf(tx, deps, workspaceId, plans);
      for (const [i, { id: memoryId }] of rows.entries()) {
        const verdict = { ruleIds: plans[i]?.ruleIds ?? [], unsure: false };
        const dedupeKey = hashes[i] as string;
        await decideMemoryAccess(tx, { memoryId, verdict, personId: null, dedupeKey });
      }
      if (rows.length > 0) await event(tx, agentId, rule, 'apply', { retired: rows.length });
      return rows.length;
    });
    if (left < BATCH) return true;
  }
}

/** The active rules, held until the transaction ends. Throws when this one is gone. */
async function heldRules(tx: Tx, rule: Rule): Promise<Set<string>> {
  await holdRules(tx, rule.workspaceId);
  const ids = sql`
    select id from access_rules where workspace_id = ${rule.workspaceId} and state = 'active'`;
  const active = new Set(await idsOf(tx, ids));
  if (!active.has(rule.id)) throw new RuleChanged();
  return active;
}

type Due = {
  id: string;
  text_enc: Buffer;
  folder_node_id: string;
  dedupe_key: string;
  access_keys: AccessKeys;
  unsure: boolean;
  overruled: boolean;
};
const dueRows = async (tx: Tx, rule: Rule, where: SQL) => [
  ...(await tx.execute<Due>(sql`
    select m.id, m.text_enc, m.folder_node_id, m.dedupe_key, m.access_keys, h.unsure,
           coalesce(o.state = 'overruled', false) as overruled
      ${due(rule, live)} and ${where} order by m.id limit ${BATCH}`)),
];

/**
 * Hides the next memories after `after`. A memory keeps its rules and gets this one beside them
 * (set_memory_access takes the whole list). One the model could not tell goes to the person it came from, or
 * also under this rule if another already hides it, as that person may be kept out by the other.
 *
 * Locks in every writer's order: rules, dedupe keys, rows by id, audit log. A row changed before its lock
 * waits for the next round (`changed`). `last` starts the next batch, null at the end.
 */
async function hideBatch(
  tx: Tx,
  deps: LoopDeps,
  agentId: string,
  rule: Rule,
  after: string,
): Promise<{ last: string | null; changed: boolean; retired: string[] }> {
  const { workspaceId } = rule;
  const active = await heldRules(tx, rule);
  const seen = await dueRows(tx, rule, sql`m.id > ${after}::uuid`);
  const last = seen.length < BATCH ? null : (seen.at(-1)?.id ?? null);
  if (seen.length === 0) return { last, changed: false, retired: [] };

  const texts = await withFieldDecrypter(tx, deps, workspaceId, (decrypt) =>
    seen.map((row) => decrypt('memories.text_enc', row.id, row.text_enc)),
  );
  const plans = [];
  for (const [i, row] of seen.entries()) {
    const held = [...(row.access_keys ?? [])];
    const ruled = held.filter((key) => active.has(key));
    const alone = row.unsure && (row.overruled || ruled.length === 0);
    const person = alone ? await memoryPerson(tx, row.id) : null;
    const added = alone ? (person ?? NOBODY) : rule.id;
    // An overruled memory keeps the key of a removed rule too (set_memory_access).
    const keys = [...(row.overruled ? held : ruled), added];
    const scope = memoryScope(row.folder_node_id, null, keys);
    const verdict = { ruleIds: alone ? [] : [...ruled, rule.id], unsure: alone };
    plans.push({ row, text: texts[i] as string, person, keys, scope, verdict });
  }
  const hashes = await dedupeKeysOf(tx, deps, workspaceId, plans);
  for (const key of [...new Set([...seen.map((row) => row.dedupe_key), ...hashes])].sort()) {
    await lockKey(tx, key);
  }
  const holders = await tx.execute<{ id: string; key: string }>(sql`
    select id, dedupe_key as key from memories
     where workspace_id = ${workspaceId} and dedupe_key = any (${`{${hashes.join(',')}}`}::text[])
       and valid_to is null and status <> 'archived'`);
  const ids = seen.map((row) => row.id);
  const locked = await memoriesOf(
    tx,
    workspaceId,
    [...new Set([...ids, ...holders.map((row) => row.id)])],
    true,
  );
  const rows = new Map(locked.map((row) => [row.id, row]));
  const still = new Map(
    (await dueRows(tx, rule, sql`m.id = any (${uuids(ids)})`)).map((row) => [row.id, row]),
  );
  const holds = new Map(holders.map((row) => [row.key, row.id]));
  const overruled = seen.filter((row) => row.overruled).map((row) => row.id);

  const merged: { keep: Row; drop: Row }[] = [];
  const written = new Set<string>();
  let changed = false;
  for (const [i, { row, text, person, keys, verdict }] of plans.entries()) {
    const now = rows.get(row.id);
    const same = still.get(row.id);
    if (!now || !same) continue; // hidden, moved, forgotten or decided about by somebody else
    let key = hashes[i] as string;
    const holder = now.open ? holds.get(key) : undefined;
    if (
      now.folder_node_id !== row.folder_node_id ||
      now.dedupe_key !== row.dedupe_key ||
      !sameKeys(now.access_keys, row.access_keys) ||
      same.overruled !== row.overruled ||
      (holder && written.has(holder)) // the same words twice in one batch: they join in the next round
    ) {
      changed = true;
      continue;
    }
    if (holder && holder !== row.id) {
      const twin = rows.get(holder);
      if (!verdict.unsure && twin && sameKeys(twin.access_keys, keys)) {
        const { keep, drop } = await joinTwins(
          tx,
          deps,
          agentId,
          workspaceId,
          now,
          twin,
          overruled,
          text,
        );
        merged.push({ keep, drop });
        if (drop.id === row.id) continue;
      } else {
        // Other people see the one that holds it. Both stay, and this one's key gets its id behind it.
        key = `${key} ${row.id}`;
      }
    }
    if (now.open) holds.set(key, row.id);
    await decideMemoryAccess(tx, {
      memoryId: row.id,
      verdict,
      personId: person,
      dedupeKey: key,
    });
    if (verdict.unsure) await spendTries(tx, workspaceId, row.id);
    written.add(row.id);
  }
  // The events last: each takes the audit log's lock and holds it to the end.
  for (const { keep, drop } of merged) {
    await recordAudit(tx, loopCaller(workspaceId, agentId, drop.on_behalf_of), {
      action: 'memory.merge',
      resourceKind: 'memory',
      resourceId: drop.id,
      detail: { into: keep.id, access: true },
    });
  }
  // How many, and no ids: an admin the rule keeps out reads this log too.
  if (written.size > 0) await event(tx, agentId, rule, 'apply', { memories: written.size });
  return { last, changed, retired: merged.map(({ drop }) => drop.id) };
}
