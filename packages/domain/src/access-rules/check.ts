import { log } from '@onebrain/core';
import { LoopNotReady, type Tx, withLoop } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { recordAudit } from '../audit/record.ts';
import { enqueueChunk } from '../chunks/enqueue.ts';
import { withFieldDecrypter } from '../crypto/fields.ts';
import { pgErrorCode } from '../errors.ts';
import { retireRestatedSaves } from '../loop/forgotten.ts';
import { loadLoopState, loopCaller } from '../loop/guard.ts';
import { liftTier } from '../loop/save.ts';
import { uuids } from '../loop/uuids.ts';
import { dedupeKey, memoryScope } from '../memories/keys.ts';
import { copyEvidence, retireDuplicate } from '../memories/merge-pair.ts';
import { findLive, lockKey } from '../memories/store.ts';
import { assertCanCall } from '../models/call.ts';
import { LoopWait } from '../models/errors.ts';
import type { LoopDeps, SourceTier } from '../types.ts';
import { accessRulesActive } from './active.ts';
import { personDecided } from './chosen.ts';
import { sameKeys } from './compare.ts';
import { isNotedDown, noteDown } from './down.ts';
import { askRules } from './judge.ts';
import { activeRules, decideMemoryAccess, keysOf, memoryPerson } from './keys.ts';
import { holdRules } from './lock.ts';
import type { AccessKeys, RuleForModel, RuleVerdict } from './types.ts';
import { batchFrom, budget, spendTries, stillWaiting } from './waiting.ts';

/** How often a memory is judged again when the rules changed while the model was asked. */
const JUDGED_AGAIN = 2;
/**
 * The most text one call reads (about 10,000 tokens), but always a whole memory. What does not fit waits for
 * the tick.
 */
export const MAX_CHARS = 40_000;
const UNSURE: RuleVerdict = { ruleIds: [], unsure: true };
/** Another live memory holds the dedupe key (memories_dedupe_idx). */
const UNIQUE_VIOLATION = '23505';

type Item = {
  id: string;
  text: string;
  state: 'pending' | 'unsure' | 'overruled';
  attempts: number;
  /** The rules that were active when a person decided about it: never asked about nor added again. */
  overruled: string[];
  /** The keys it has. */
  keys: string[];
  /** Those of them that are a rule's, and not the person's. */
  rules: string[];
};
export type Row = {
  id: string;
  folder_node_id: string | null;
  owner_principal_id: string | null;
  dedupe_key: string;
  access_keys: AccessKeys;
  source_item_id: string | null;
  on_behalf_of: string | null;
  tier: number;
  /** No end is set for it: only such a memory holds its dedupe key. */
  open: boolean;
};
/**
 * What became of one memory. `decided`: keys written, or merged into an equal one. `settled`: another job or
 * a person did it. `changed`: the rules are not those the model saw. `taken`: a memory with other readers
 * holds its dedupe key. `kept`: a person put the same fact under rules and this answer would show it to more.
 * `waits`: left for the tick.
 */
type Outcome = 'decided' | 'settled' | 'changed' | 'taken' | 'kept' | 'waits';

/** The rules as one string, to tell whether they changed: another rule, or another wording. */
export const versionsOf = (rules: Pick<RuleForModel, 'id' | 'version'>[]) =>
  rules.map((rule) => `${rule.id}:${rule.version}`).join();

/**
 * The access-check job: decides who may see one waiting memory and up to 19 more (batchFrom), each in its own
 * transaction. With no active rule they open without asking, also with the loop off, as nothing else would
 * show them.
 *
 * One not decided stays its person's alone and the tick queues it: loop off, cap or endpoint trouble cost no
 * try, an unusable answer costs one, and with none left it is unsure until a rule changes (budget). Rules
 * changed during the call: asked again, at most twice.
 *
 * `decided`: how many; `waiting`: some may still wait.
 */
export async function checkMemoryAccess(
  deps: LoopDeps,
  workspaceId: string,
  memoryId: string,
): Promise<{ decided: number; waiting: boolean }> {
  let decided = 0;
  let waiting = false;
  let again: string[] = [];
  try {
    for (let round = 0; round <= JUDGED_AGAIN; round += 1) {
      const state = await loadLoopState(deps, workspaceId, { room: true });
      const work = await withLoop(
        deps.db,
        workspaceId,
        async (tx) => ({
          ids:
            round === 0
              ? await batchFrom(tx, workspaceId, memoryId)
              : await stillWaiting(tx, workspaceId, again),
          ruled: await accessRulesActive(tx),
          down: await isNotedDown(tx, workspaceId),
        }),
        { readOnly: true },
      );
      if (work.ids.length === 0) return { decided, waiting };
      if (work.ruled && !state) return { decided, waiting: true };
      // Before any text is read: a job that has to wait decrypts nothing.
      const checked =
        work.ruled && state
          ? await assertCanCall(deps, workspaceId, { state, jobKind: 'access' })
          : undefined;
      const asked = await withLoop(deps.db, workspaceId, (tx) =>
        readItems(tx, deps, workspaceId, work.ids),
      );
      const texts = asked.items.map((item) => item.text);
      const answers = await askRules(deps, workspaceId, asked.shown, texts, checked);
      if (work.down && work.ruled) await noteDown(deps, workspaceId, false);
      if (asked.items.length < work.ids.length) waiting = true;
      again = [];
      for (const [i, item] of asked.items.entries()) {
        const outcome = await settle(deps, workspaceId, item, answers[i] ?? null, asked.versions);
        if (outcome === 'decided') decided += 1;
        else if (outcome === 'changed') again.push(item.id);
        else if (outcome !== 'settled') waiting = true;
      }
      if (again.length === 0) return { decided, waiting };
    }
  } catch (error) {
    // LoopNotReady: the workspace has no one-brain agent, or its key was revoked (loadLoopState).
    if (!(error instanceof LoopWait || error instanceof LoopNotReady)) throw error;
    if (error instanceof LoopWait && error.reason !== 'cap')
      await noteDown(deps, workspaceId, true);
  }
  return { decided, waiting: true };
}

/**
 * The memories with their texts up to MAX_CHARS, and the rules to ask: all active ones, except for an
 * overruled memory, asked only about rules added after the person decided, as unsure about another would undo
 * their choice. So it is read alone, or its fewer rules would open others in the batch. One decided meanwhile
 * is not read.
 */
async function readItems(
  tx: Tx,
  deps: LoopDeps,
  workspaceId: string,
  ids: string[],
): Promise<{ items: Item[]; shown: RuleForModel[]; versions: string }> {
  const rules = await activeRules(tx, deps, workspaceId);
  const rows = await tx.execute<{
    id: string;
    text_enc: Buffer;
    state: Item['state'];
    attempts: number;
    overruled: string[];
    keys: string[] | null;
    rules: string[];
  }>(sql`
    select m.id, m.text_enc, a.state, a.attempts, a.overruled_rules as overruled,
           m.access_keys as keys,
           array(select r.id from access_rules r
                  where r.workspace_id = m.workspace_id and r.id = any (m.access_keys)) as rules
      from memory_access a
      join memories m on m.workspace_id = a.workspace_id and m.id = a.memory_id
     where a.workspace_id = ${workspaceId} and a.memory_id = any (${uuids(ids)})
       and (a.state in ('pending', 'unsure') ${ids.length === 1 ? sql`or a.state = 'overruled'` : sql``})
     order by a.created_at, a.memory_id`);
  const items = await withFieldDecrypter(tx, deps, workspaceId, (decrypt) => {
    const read: Item[] = [];
    let chars = 0;
    for (const { text_enc, keys, ...row } of rows) {
      const text = decrypt('memories.text_enc', row.id, text_enc);
      chars += text.length;
      if (read.length > 0 && chars > MAX_CHARS) break;
      read.push({ ...row, text, keys: keys ?? [] });
    }
    return read;
  });
  const [first] = items;
  const shown =
    first?.state === 'overruled'
      ? rules.filter((rule) => ![...first.overruled, ...first.keys].includes(rule.id))
      : rules;
  return { items, shown, versions: versionsOf(rules) };
}

/**
 * Writes the answer for one memory. No usable answer (null) costs a try, as does a dedupe key held by a
 * memory with other readers. With no try left it is unsure.
 */
async function settle(
  deps: LoopDeps,
  workspaceId: string,
  item: Item,
  answer: RuleVerdict | null,
  versions: string,
): Promise<Outcome> {
  if (answer) {
    let outcome = await write(deps, workspaceId, item, answer, versions);
    if (outcome === 'kept') outcome = await write(deps, workspaceId, item, UNSURE, versions);
    if (outcome !== 'taken') return outcome;
  }
  const tried = await countTry(deps, workspaceId, item);
  if (!tried?.spent) return 'waits';
  return write(deps, workspaceId, { ...item, attempts: tried.attempts }, UNSURE, versions);
}

/** One try more, unless another job counted one since the memory was read. */
async function countTry(
  deps: LoopDeps,
  workspaceId: string,
  item: Item,
): Promise<{ attempts: number; spent: boolean } | null> {
  const rows = await withLoop(deps.db, workspaceId, (tx) =>
    tx.execute<{ attempts: number; spent: boolean }>(sql`
      update memory_access a set attempts = a.attempts + 1
       where a.workspace_id = ${workspaceId} and a.memory_id = ${item.id}
         and a.state = ${item.state} and a.attempts = ${item.attempts}
      returning a.attempts, a.attempts >= ${budget} as spent`),
  );
  return rows[0] ?? null;
}

/**
 * decide in its own transaction; after commit, the chunk job of a memory a merge retired, and, for one that
 * got real keys, the check for a forget its readers may know of (restatesForget), which could not be held
 * against it while it waited. Without its vector the chunk job looks later (retireRestatedSaves). Not for one
 * a person decided.
 */
async function write(
  deps: LoopDeps,
  workspaceId: string,
  item: Item,
  verdict: RuleVerdict,
  versions: string,
): Promise<Outcome> {
  let done: { outcome: Outcome; retired?: string };
  try {
    done = await withLoop(deps.db, workspaceId, (tx, agentId) =>
      decide(tx, deps, agentId, workspaceId, item, verdict, versions),
    );
  } catch (error) {
    // Every writer locks a dedupe key before it takes one, so this is one that did not. The
    // transaction is undone, and the memory waits as it did.
    if (pgErrorCode(error) === UNIQUE_VIOLATION) return 'taken';
    throw error;
  }
  if (done.retired) {
    try {
      await enqueueChunk(deps, { workspaceId, ownerKind: 'memory', ownerId: done.retired });
    } catch (error) {
      // Search drops a retired memory by its status: a missed job leaves chunks, not a wrong answer.
      log.warn('Could not queue chunking', { name: (error as Error).name });
    }
  }
  if (done.outcome === 'decided' && !verdict.unsure && item.state !== 'overruled') {
    await retireRestatedSaves(deps, workspaceId, [item.id]);
  }
  return done.outcome;
}

/** The live ones of `ids` with what a decision rests on; `lock` takes their rows, in id order. */
export const memoriesOf = (tx: Tx, workspaceId: string, ids: string[], lock: boolean) =>
  tx.execute<Row>(sql`
    select m.id, m.folder_node_id, m.owner_principal_id, m.dedupe_key, m.access_keys,
           m.source_item_id, m.on_behalf_of, coalesce(m.source_tier, 4)::int as tier,
           m.valid_to is null as open
      from memories m
     where m.workspace_id = ${workspaceId} and m.id = any (${uuids(ids)})
       and m.status in ('unreviewed', 'accepted') and (m.valid_to is null or m.valid_to > now())
     order by m.id
     ${lock ? sql`for update of m` : sql``}`);

/**
 * One decision in one transaction, locks in every loop write's order: rules, dedupe keys (its current, its
 * new, and its keyless one for personDecided), rows, audit log. Place, keys, waiting state and rules are read
 * again under them.
 */
async function decide(
  tx: Tx,
  deps: LoopDeps,
  agentId: string,
  workspaceId: string,
  item: Item,
  verdict: RuleVerdict,
  versions: string,
): Promise<{ outcome: Outcome; retired?: string }> {
  await holdRules(tx, workspaceId);
  const [seen] = await memoriesOf(tx, workspaceId, [item.id], false);
  if (!seen) return { outcome: 'settled' };
  const overruled = item.state === 'overruled';
  // What set_memory_access makes of it. An overruled memory keeps the rules it is under, and the new
  // ones, or its person when unsure, come beside them.
  const person = verdict.unsure ? await memoryPerson(tx, item.id) : null;
  const added = keysOf(verdict, person);
  const keys = overruled ? [...new Set([...item.rules, ...added])] : added;
  const scope = memoryScope(seen.folder_node_id, seen.owner_principal_id, keys);
  const key = await dedupeKey(tx, deps, workspaceId, scope, item.text);
  const open = memoryScope(seen.folder_node_id, seen.owner_principal_id);
  const words = await dedupeKey(tx, deps, workspaceId, open, item.text);
  for (const held of [...new Set([seen.dedupe_key, key, words])].sort()) await lockKey(tx, held);
  const caller = loopCaller(workspaceId, agentId);
  const holder = await findLive(tx, caller, key);
  const ids = [...new Set([item.id, holder ?? item.id])];
  const rows = await memoriesOf(tx, workspaceId, ids, true);
  const row = rows.find((found) => found.id === item.id);
  if (!row) return { outcome: 'settled' };

  // In a statement of its own: the one above may have waited, and sees the states of before.
  const states = await tx.execute<{
    id: string;
    state: string;
    attempts: number;
    overruled: string[];
  }>(sql`
    select memory_id as id, state, attempts, overruled_rules as overruled from memory_access
     where workspace_id = ${workspaceId} and memory_id = any (${uuids(ids)})`);
  const now = states.find((found) => found.id === item.id);
  if (
    now?.state !== item.state ||
    now.attempts !== item.attempts ||
    !sameKeys(now.overruled, item.overruled)
  ) {
    return { outcome: 'settled' };
  }
  if (
    row.folder_node_id !== seen.folder_node_id ||
    row.owner_principal_id !== seen.owner_principal_id ||
    row.dedupe_key !== seen.dedupe_key ||
    !sameKeys(row.access_keys, item.keys)
  ) {
    return { outcome: 'waits' };
  }
  const rules = await tx.execute<{ id: string; version: number }>(sql`
    select id, version from access_rules
     where workspace_id = ${workspaceId} and state = 'active' order by created_at, id`);
  if (versionsOf([...rules]) !== versions) return { outcome: 'changed' };
  // Nothing changes for the overruled memory: no new rule covers it, or it was unsure before.
  if (overruled && sameKeys(keys, item.keys)) {
    if (verdict.unsure) await spendTries(tx, workspaceId, item.id);
    return { outcome: 'decided' };
  }

  // Not one that goes into a memory these people read already: that opens nothing.
  if (!overruled && !verdict.unsure && (holder ?? item.id) === item.id) {
    const fact = { folderNodeId: seen.folder_node_id, text: item.text, id: item.id };
    if (await personDecided(tx, deps, workspaceId, fact, keys)) return { outcome: 'kept' };
  }

  let merged: { keep: Row; drop: Row } | null = null;
  if (holder && holder !== item.id) {
    const twin = rows.find((found) => found.id === holder);
    if (!twin || !sameKeys(twin.access_keys, keys)) return { outcome: 'taken' };
    const chosen = states.filter((found) => found.state === 'overruled').map((found) => found.id);
    merged = await joinTwins(tx, deps, agentId, workspaceId, row, twin, chosen, item.text);
  }

  const stays = merged?.drop.id !== item.id;
  const wrote =
    stays &&
    (await decideMemoryAccess(tx, {
      memoryId: item.id,
      verdict,
      personId: person,
      dedupeKey: key,
    }));
  if (wrote && verdict.unsure) await spendTries(tx, workspaceId, item.id);
  // The events last: each takes the audit log's lock and holds it to the end.
  if (merged) {
    await recordAudit(tx, loopCaller(workspaceId, agentId, merged.drop.on_behalf_of), {
      action: 'memory.merge',
      resourceKind: 'memory',
      resourceId: merged.drop.id,
      detail: { into: merged.keep.id, access: true },
    });
  }
  if (wrote) {
    await recordAudit(tx, caller, {
      action: 'memory.access',
      resourceKind: 'memory',
      resourceId: item.id,
      detail: { state: verdict.unsure ? 'unsure' : 'ruled', ruleIds: verdict.ruleIds },
    });
  }
  return {
    outcome: wrote || merged ? 'decided' : 'settled',
    ...(merged ? { retired: merged.drop.id } : {}),
  };
}

/**
 * joinTwins merges a memory with the one that has its words, place and readers. The existing one stays, as in
 * the loop's merge, but trusted words never go into a quarantined memory (tier 6), and what a person
 * overruled (`chosen`) stays where it says.
 */
export async function joinTwins(
  tx: Tx,
  deps: LoopDeps,
  agentId: string,
  workspaceId: string,
  row: Row,
  twin: Row,
  chosen: string[],
  text: string,
): Promise<{ keep: Row; drop: Row }> {
  const rank = ({ id, tier }: Row) => (tier === 6 ? 0 : 2) + (chosen.includes(id) ? 1 : 0);
  const [keep, drop] = rank(row) > rank(twin) ? [row, twin] : [twin, row];
  await merge(tx, deps, agentId, workspaceId, keep, drop, text);
  return { keep, drop };
}

/**
 * Merges two live memories with the same words, place and readers as the loop and dream do: `drop`'s quotes
 * move to `keep` with their tiers and `keep` takes the stronger one. Untrusted words are no evidence for a
 * trusted memory, so they go nowhere. `drop` is retired and linked, so a restore brings it back.
 */
async function merge(
  tx: Tx,
  deps: LoopDeps,
  agentId: string,
  workspaceId: string,
  keep: Row,
  drop: Row,
  text: string,
): Promise<void> {
  if ((keep.tier === 6) === (drop.tier === 6)) {
    await copyEvidence(tx, deps, workspaceId, keep.id, drop, () => text);
    await liftTier(tx, workspaceId, keep.id, drop.tier as SourceTier);
  }
  await retireDuplicate(tx, workspaceId, agentId, keep.id, drop.id);
}
