import { log } from '@onebrain/core';
import { withLoop } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { withFieldDecrypter } from '../crypto/fields.ts';
import { uuids } from '../loop/uuids.ts';
import { assertCanCall } from '../models/call.ts';
import type { LoopDeps } from '../types.ts';
import { MAX_CHARS } from './check.ts';
import { askRules, judgeTexts, TEXTS_PER_CALL } from './judge.ts';
import { holdRules } from './lock.ts';
import { type Found, type Rule, RuleChanged, shared, straight, unjudged } from './look.ts';
import { QUICK_PER_CALL, quickLook, quickMayRead } from './quick.ts';

// Asks the models about old memories, for the job of one rule (apply.ts), and keeps what they say in
// access_rule_hits. What the walk finds gets a quick look first (quick.ts), and only what that names goes
// to the models that decide. Everything else goes to those at once.

/**
 * The model calls about one rule that are out at once. The models that decide take 10 to 25 seconds for
 * 20 memories, the quick look one (README, "Access rules quality"). At the cap, at most this many more go
 * out.
 */
const CALLS = 8;

/** Whether there is time left, and no rule that needs the job's place more. */
export type Time = () => boolean | Promise<boolean>;
/**
 * Where the memories come from. `walk`: near the sentence, so a quick look first. `always`: what every
 * rule has to judge. `sample`: picked at random, so that what they say of the rest rests on no quick
 * look. `again`: judged before, and the models could not tell.
 */
type From = 'walk' | 'always' | 'sample' | 'again';

/** `straight`: this one goes to the models that decide with no quick look. */
type Item = Found & { text: string; straight: boolean };
/** What is kept of one memory. */
type Verdict = { covered: boolean; unsure: boolean };

/**
 * THE ORDER the finds are handed to the models in: that of their ids (DEV-35522), which is the order
 * the walk goes in too (walkPage in look.ts). A job takes them in that order, and each call has its
 * texts in it (read). Until then it was the order the database happened to read them in, which the
 * planner chooses by the statistics of the moment: a table read row by row gave them as they were
 * saved, an index by their ids, so the same two memories went out as 1 and 2 one time and as 2 and 1
 * the next. It costs next to nothing: a job's finds are a page of the walk at most (WALK_PAGE) and
 * are sorted here, and a call reads its 20 texts by their primary key, which hands them over in that
 * order by itself or leaves 20 rows to sort.
 */
const byId = (a: Found, b: Found) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/**
 * Has each of `found` looked at or judged, CALLS calls at once, and keeps every verdict as it comes. A
 * caller takes a full call for the models that decide first, then the next quick look, and what is left
 * over once no quick look is out that could add to it. In the order of their ids (byId). False when the
 * time ran out first.
 */
export async function judge(
  deps: LoopDeps,
  rule: Rule,
  found: Found[],
  time: Time,
  from: From,
): Promise<boolean> {
  const walk = from === 'walk';
  const inOrder = [...found].sort(byId);
  const quick = walk ? inOrder : [];
  const named = walk ? [] : inOrder;
  const looking = new Set<Promise<void>>();
  let failed: { error: unknown } | null = null;

  const look = async (some: Found[]) => {
    const { rest, on } = await lookSome(deps, rule, some);
    quick.push(...rest);
    named.push(...on);
  };
  const decide = async (some: Found[]) => {
    named.push(...(await judgeSome(deps, rule, some, from)));
  };
  /** The next call, or null when there is none now. */
  const next = (): Promise<void> | null => {
    if (named.length >= TEXTS_PER_CALL) return decide(named.splice(0, TEXTS_PER_CALL));
    if (quick.length > 0) {
      const call = look(quick.splice(0, QUICK_PER_CALL));
      const out: Promise<void> = call.catch(() => {}).finally(() => looking.delete(out));
      looking.add(out);
      return call;
    }
    if (named.length > 0 && looking.size === 0) return decide(named.splice(0, TEXTS_PER_CALL));
    return null;
  };
  const caller = async () => {
    while (!failed && (await time())) {
      try {
        const call = next();
        if (call) await call;
        else if (looking.size > 0) await Promise.race(looking);
        else return;
      } catch (error) {
        failed ??= { error }; // the calls that are out still keep their verdicts
      }
    }
  };
  await Promise.all(Array.from({ length: CALLS }, caller));
  if (failed) throw (failed as { error: unknown }).error;
  return quick.length === 0 && named.length === 0;
}

/**
 * The texts of the first of `found` that `where` still holds for, up to MAX_CHARS of them, and the rest.
 * In the order of their ids, whatever way the database reads them (byId).
 */
async function read(
  deps: LoopDeps,
  rule: Rule,
  found: Found[],
  where: SQL,
): Promise<{ items: Item[]; rest: Found[] }> {
  const { workspaceId } = rule;
  const distances = new Map(found.map(({ id, distance }) => [id, distance]));
  const of = (id: string): Found => ({ id, distance: distances.get(id) ?? null });
  return withLoop(deps.db, workspaceId, async (tx) => {
    const rows = await tx.execute<{ id: string; text_enc: Buffer; straight: boolean }>(sql`
      select m.id, m.text_enc, ${straight(rule)} as straight from memories m
       where m.id = any (${uuids([...distances.keys()])}) and ${where}
       order by m.id`);
    return withFieldDecrypter(tx, deps, workspaceId, (decrypt) => {
      const items: Item[] = [];
      let chars = 0;
      for (const { id, text_enc, straight } of rows) {
        const text = decrypt('memories.text_enc', id, text_enc);
        chars += text.length;
        if (items.length > 0 && chars > MAX_CHARS) break;
        items.push({ ...of(id), text, straight });
      }
      return { items, rest: rows.slice(items.length).map(({ id }) => of(id)) };
    });
  });
}

/** `deps` that note which model was asked last, for the preview to say. */
function naming(deps: LoopDeps): { asked: LoopDeps; model: () => string | null } {
  let model: string | null = null;
  const provider: LoopDeps['provider'] = (endpoint, key) => {
    model = endpoint.model;
    return deps.provider(endpoint, key);
  };
  return { asked: { ...deps, provider }, model: () => model };
}

/**
 * One quick look at the first of `found`. Answers the ones that did not fit, and those that go `on` to
 * the models that decide: what it named or could not tell, what gets no quick look (straight), what could
 * talk it into a no (quickMayRead), and all of them when it gave no answer. Only a plain no is kept, as
 * looked at and not covered.
 */
async function lookSome(
  deps: LoopDeps,
  rule: Rule,
  found: Found[],
): Promise<{ rest: Found[]; on: Found[] }> {
  const { workspaceId } = rule;
  // A job that has to wait decrypts nothing.
  const checked = await assertCanCall(deps, workspaceId, { jobKind: 'access' });
  const { items, rest } = await read(deps, rule, found, unjudged(rule));
  const shown = items.filter((item) => !item.straight && quickMayRead(item.text));
  const { asked, model } = naming(deps);
  const texts = shown.map((item) => item.text);
  const could = shown.length ? await quickLook(asked, workspaceId, rule, texts, checked) : null;
  if (shown.length > 0 && !could && !rule.quickFailed) {
    rule.quickFailed = true; // once a job
    log.warn('The quick look of an access rule has no answer: the models that decide look at all', {
      workspaceId,
      ruleId: rule.id,
    });
  }
  const no = could ? shown.filter((_, i) => could[i] === false) : [];
  if (no.length > 0) {
    const verdicts = no.map(() => ({ covered: false, unsure: false }));
    await keep(deps, rule, no, verdicts, { model: model(), sampled: false, quick: true });
  }
  const on = items.filter((item) => !no.includes(item));
  return { rest, on: on.map(({ id, distance }) => ({ id, distance })) };
}

/** One call to the models that decide about the first of `found`. Answers the ones that did not fit. */
async function judgeSome(deps: LoopDeps, rule: Rule, found: Found[], from: From): Promise<Found[]> {
  const { workspaceId } = rule;
  const checked = await assertCanCall(deps, workspaceId, { jobKind: 'access' });
  const open = from === 'again' ? sql`(${stillUnsure(rule)} and ${shared})` : unjudged(rule);
  const { items, rest } = await read(deps, rule, found, open);
  if (items.length === 0) return rest;
  const { asked, model } = naming(deps);
  const texts = items.map((item) => item.text);
  const answers = await askRules(asked, workspaceId, [rule], texts, checked);
  // One unusable answer may be about all of them: once more, and only then it is unsure.
  const unusable = texts.filter((_, i) => answers[i] === null);
  const more = unusable.length ? await judgeTexts(asked, workspaceId, [rule], unusable) : [];
  const verdicts = answers.map((answer): Verdict => {
    const verdict = answer ?? more.shift();
    return {
      covered: verdict?.ruleIds.includes(rule.id) === true,
      unsure: verdict?.unsure !== false,
    };
  });
  if (from === 'again') await keepAgain(deps, rule, items, verdicts);
  else {
    const by = { model: model(), sampled: from === 'sample', quick: false };
    await keep(deps, rule, items, verdicts, by);
  }
  return rest;
}

const flags = (verdicts: Verdict[], of: keyof Verdict) =>
  sql`${`{${verdicts.map((verdict) => verdict[of]).join(',')}}`}::boolean[]`;

/**
 * Keeps verdicts. A paid one is kept also when the rule was switched on while its preview was out for it;
 * the job then ends, as the rule has one of its own (RuleChanged). None once the rule is gone or
 * applied: nothing would take it away again.
 */
async function keep(
  deps: LoopDeps,
  rule: Rule,
  items: Found[],
  verdicts: Verdict[],
  by: { model: string | null; sampled: boolean; quick: boolean },
): Promise<void> {
  const { workspaceId } = rule;
  const state = await withLoop(deps.db, workspaceId, async (tx) => {
    await holdRules(tx, workspaceId);
    const [now] = await tx.execute<{ state: string }>(sql`
      select state from access_rules where workspace_id = ${workspaceId} and id = ${rule.id}
         and state <> 'removed' and applied_at is null`);
    if (!now) throw new RuleChanged();
    // The memory's row is held, so one that goes to a private place meanwhile gets no verdict, or loses
    // it (memories_access_forget, packages/db/sql/376-access-apply.sql).
    await tx.execute(sql`
      insert into access_rule_hits
        (rule_id, memory_id, workspace_id, rule_version, covered, unsure, sampled, model, distance, quick)
      select ${rule.id}, m.id, m.workspace_id, ${rule.version}, v.covered, v.unsure, ${by.sampled},
             ${by.model}, v.distance, ${by.quick}
        from unnest(${uuids(items.map((item) => item.id))}, ${flags(verdicts, 'covered')},
                    ${flags(verdicts, 'unsure')},
                    ${`{${items.map(({ distance }) => distance ?? 'null').join(',')}}`}::double precision[])
             as v(id, covered, unsure, distance)
        join memories m on m.workspace_id = ${workspaceId} and m.id = v.id
       where ${shared}
       order by m.id
         for share of m
      on conflict (rule_id, memory_id) do nothing`);
    return now.state;
  });
  if (state !== rule.state) throw new RuleChanged();
}

/** Whether the models could not tell about `m`, and were not asked again. */
const stillUnsure = (rule: Rule): SQL => sql`exists (
  select 1 from access_rule_hits h where h.rule_id = ${rule.id} and h.memory_id = m.id
                                     and h.unsure and not h.covered and h.again is null)`;

/**
 * Keeps what the models said when they were asked again. One they cover now is covered. One they now say
 * no to stays unsure, with the person it came from: it takes more than a second throw to open a memory.
 * It is only no reason any more to look further out (further, look.ts).
 */
const keepAgain = (deps: LoopDeps, rule: Rule, items: Found[], verdicts: Verdict[]) =>
  withLoop(deps.db, rule.workspaceId, (tx) =>
    tx.execute(sql`
      update access_rule_hits h
         set again = v.covered or v.unsure, covered = v.covered, unsure = not v.covered
        from unnest(${uuids(items.map((item) => item.id))}, ${flags(verdicts, 'covered')},
                    ${flags(verdicts, 'unsure')}) as v(id, covered, unsure)
       where h.workspace_id = ${rule.workspaceId} and h.rule_id = ${rule.id} and h.memory_id = v.id`),
  );
