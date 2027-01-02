import { randomUUID } from 'node:crypto';
import { log } from '@onebrain/core';
import { type Tx, withLoop } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { errorText } from '../embeddings/remote.ts';
import { LOCAL_MODEL_ID } from '../embeddings/settings.ts';
import { uuids } from '../loop/uuids.ts';
import { LoopWait } from '../models/errors.ts';
import type { LoopDeps } from '../types.ts';
import type { AccessRuleState, RuleForModel } from './types.ts';

// Which old memories the job of an access rule asks the model about (apply.ts). It walks through the
// whole workspace in pages and compares every memory with the rule's sentence: the vector index would
// be quicker and leaves out about 8% of the nearest. Over a million memories a walk takes minutes, and
// judging what it finds takes hours, so nothing is won by comparing less.

/**
 * How far from the sentence the look goes first, as a cosine distance: the memories nearest to it, about
 * 1 in 100 of a big workspace, hold 5 in 6 of what the rule covers (README, "How far a rule looks"). Once
 * these are judged the rule can be switched on. This one and FIRST_LOOK are the measured model's (reachOf).
 */
export const NEAREST = 0.6;
/**
 * How far it goes in any case: everything as near is looked at. With the memories that hold a rare word
 * of the sentence, and with the quick look in front of the models that decide, it reaches 99.8% of what
 * the 22 rules of the two practice sets cover (scripts/eval/rule-reach.ts, rule-quick.ts).
 */
export const FIRST_LOOK = 0.76;
/** As far as a vector can be: every memory. */
const ALL = 2;
/**
 * The two distances by the model that made the vectors, under the id its rows carry: another model puts
 * the same memories elsewhere, and so may the same one at another endpoint (RECALL_BARS, salience/recall.ts).
 */
export const MEASURED: Readonly<Record<string, { nearest: number; first: number }>> = {
  // A hosted model these distances were measured with.
  'qwen3-embedding-8b@api.melious.ai/v1': { nearest: NEAREST, first: FIRST_LOOK },
  // A new server's own. Within 0.65 lie 5 in 6 of what a rule covers. The reach of FIRST_LOOK takes 0.80
  // here, which leaves out 7 in 100 memories: not worth a miss.
  [LOCAL_MODEL_ID]: { nearest: 0.65, first: ALL },
};
/** For a model nobody measured no distance says what a rule covers, so its look goes over every memory. */
export const reachOf = (modelId: string) => MEASURED[modelId] ?? { nearest: ALL, first: ALL };
/** How much further each next look goes, at least. */
const STEP = 0.05;
/** A word is rare while this many memories hold it at most, under 1 in 100 of a workspace of a million. */
export const RARE = 10_000;
/** The memories picked at random outside the look, which say what it misses. */
export const SAMPLE = 200;
/** The farthest memories of a look, which say whether the rule goes on past its end. */
const EDGE = 200;
/** The memories in id order after a random id among which the sample looks for one nobody judged. */
const SAMPLE_WINDOW = 100;
/** The memories one statement of the walk compares: a tenth of a second. */
export const WALK_PAGE = 1_000;

export const FIRST = '00000000-0000-0000-0000-000000000000';

/**
 * The sentence as it goes to the embedder. The measured hosted model is made for a query that says
 * what is looked for: with the bare sentence the same 99.5% are only reached at nearly every memory.
 */
export const queryOf = (sentence: string) =>
  `Instruct: Given a rule that says which information only some people may see, retrieve every note that gives away any of that information, in any language and in any words\nQuery: ${sentence}`;

export type Rule = RuleForModel & {
  workspaceId: string;
  state: AccessRuleState;
  replacesId: string | null;
  /** How far the look goes. Null: the memories within NEAREST are not all judged yet. */
  distance: number | null;
  /** The look is done: a finished preview, or what a rule that was switched on before went on with. */
  looked: boolean;
  /** The last memory the walk came to. Null: it is at its start. */
  walkAfter: string | null;
  /** The walk is through the whole workspace at this distance. */
  walked: boolean;
  /** The embedder did not answer the last time. */
  embedderFailed: boolean;
  /** This job said already that the quick look has no answer. */
  quickFailed?: boolean;
};
/**
 * A memory to judge. `distance`: null when it has no vector, or is judged for another reason. A list of
 * them has no order of its own here: judge (ask.ts) hands them to the models in the order of their ids.
 */
export type Found = { id: string; distance: number | null };
/** What the memories are compared with: the sentence as a vector, and its rare words. */
export type Sight = { vector: string; modelId: string; words: string | null };

/**
 * The rule is not what the job began with: it was removed, or switched on. Whoever did that sent a job
 * of its own.
 */
export class RuleChanged extends Error {
  override name = 'RuleChanged';
}

// Each a condition on the memory `m`.
export const live = sql`(m.status in ('unreviewed', 'accepted') and (m.valid_to is null or m.valid_to > now()))`;
/** Never a memory in a private place: its owner alone reads it, and a verdict would tell admins of it. */
export const shared = sql`exists (
  select 1 from nodes n where n.workspace_id = m.workspace_id and n.id = m.folder_node_id
                          and n.visibility <> 'private')`;
/** No person's key: with one the memory waits for its check, or for a person, and shows to nobody else. */
export const decided = sql`not exists (
  select 1 from unnest(m.access_keys) as k
   where not exists (select 1 from access_rules r where r.workspace_id = m.workspace_id and r.id = k))`;
/** Not under the rule, and no person decided about it while the rule was on. */
export const without = (
  rule: Rule,
) => sql`(${rule.id}::uuid <> all (coalesce(m.access_keys, '{}'::uuid[]))
  and not exists (select 1 from memory_access a where a.memory_id = m.id and a.state = 'overruled'
                                                  and ${rule.id}::uuid = any (a.overruled_rules)))`;

/**
 * Whether nobody asked yet if the rule covers it. Once the rule is on, every save and every check
 * asks about it too, so what is left is what was written before that, and what the dream pass wrote
 * since in the place of an older memory, with that one's keys (dream/steps/time.ts).
 *
 * `inOrder` is for a statement that asks about many memories, but a bounded number, with enable_sort off
 * (sample). It reads the verdict in the order of memories, which only an index on the memory has. Else
 * Postgres may take access_rule_hits_look_idx while its count of the verdicts is an old one, and read all
 * of the rule's for each memory: minutes in place of a second. `between`, as after = no order is left.
 */
export const unjudged = (rule: Rule, inOrder = false): SQL => sql`(
  m.workspace_id = ${rule.workspaceId} and ${shared} and ${without(rule)}
  and ${
    inOrder
      ? sql`(select h.memory_id from access_rule_hits h
              where h.rule_id = ${rule.id} and h.memory_id between m.id and m.id
              order by h.memory_id limit 1) is null`
      : sql`not exists (select 1 from access_rule_hits h where h.rule_id = ${rule.id} and h.memory_id = m.id)`
  }
  ${
    rule.state === 'active'
      ? sql`and ${decided}
  and (m.supersedes_id is not null
       or m.created_at <= (select r.activated_at from access_rules r where r.id = ${rule.id}))`
      : sql``
  })`;

/**
 * When the first preview of the rule began. Whatever came later is judged, however far it is, as no
 * sample stood for it. Ten minutes earlier once the rule is on, for the saves that ran then.
 */
const since = (rule: Rule): SQL => sql`(
  select coalesce(r.preview_started_at, r.created_at)
         - make_interval(mins => ${rule.state === 'active' ? 10 : 0})
    from access_rules r where r.id = ${rule.id})`;

/**
 * What every rule has to judge whatever its sentence: the memories a person decided about, as nobody
 * else asks about them for a new rule, those under the rule it replaces, or they would open with that
 * one, and what was saved since its first preview began. What came into a shared folder since then
 * without being saved, moved or restored, is the walk's to find (memories.shared_at).
 */
export const always = (rule: Rule): SQL => sql`
  select m.id from memory_access a
    join memories m on m.workspace_id = a.workspace_id and m.id = a.memory_id
   where a.workspace_id = ${rule.workspaceId} and ${unjudged(rule)}
     and ((a.state = 'overruled' and ${live}) or ${rule.replacesId}::uuid = any (m.access_keys))
  union
  select m.id from memories m where ${unjudged(rule)} and m.created_at >= ${since(rule)}`;

/**
 * Whether the walk hands `m` to the models that decide without a quick look first: what `always` finds,
 * and what came into a shared folder since the preview began. A quick no would open a memory under the
 * rule that this one replaces all by itself, or go over a person's decision, and what is new is checked
 * as every new memory is.
 */
export const straight = (rule: Rule): SQL => sql`(
  m.created_at >= ${since(rule)} or coalesce(m.shared_at >= ${since(rule)}, false)
  or coalesce(${rule.replacesId}::uuid = any (m.access_keys), false)
  or exists (select 1 from memory_access a where a.memory_id = m.id and a.state = 'overruled'))`;

/** The verdicts of the random sample of now. What was drawn before it is an ordinary one (further). */
const inSample = (rule: Rule): SQL => sql`(
  h.workspace_id = ${rule.workspaceId} and h.rule_id = ${rule.id} and h.sampled
  and h.created_at >= (select coalesce(r.sampled_from, '-infinity') from access_rules r
                        where r.id = ${rule.id}))`;

/** What the job notes about its own way, for the next one (access_rule_progress). */
async function progress(
  tx: Tx,
  rule: Rule,
  at: { distance?: number; embedderFailed?: boolean; after?: string | null; walked?: boolean },
): Promise<void> {
  const [row] = await tx.execute<{ noted: boolean }>(sql`
    select access_rule_progress(${rule.id}::uuid, ${rule.state}, ${at.distance ?? null}::double precision,
                                ${at.embedderFailed ?? null}::boolean, ${at.after ?? null}::uuid,
                                ${at.walked ?? null}::boolean) as noted`);
  if (!row?.noted) throw new RuleChanged();
}

/** The look goes as far as `distance` from now on: a new walk, and a new sample. */
async function lookAsFar(tx: Tx, rule: Rule, distance: number): Promise<void> {
  await progress(tx, rule, { distance });
  Object.assign(rule, { distance, walkAfter: null, walked: false });
}

/**
 * The memories nearest to the sentence are judged: from here on the rule can be switched on, and the look
 * goes as far as the model's vectors ask for. Also where it began with those of another model.
 */
export async function nearestDone(deps: LoopDeps, rule: Rule, { modelId }: Sight): Promise<void> {
  const { first } = reachOf(modelId);
  if (rule.distance !== null && rule.distance >= first) return;
  await withLoop(deps.db, rule.workspaceId, (tx) => lookAsFar(tx, rule, first));
}

/** What the memories are compared with. The job waits while the embedder does not answer, and says so. */
export async function sightOf(deps: LoopDeps, rule: Rule): Promise<Sight> {
  const { workspaceId } = rule;
  const note = async (failed: boolean) => {
    if (rule.embedderFailed === failed) return;
    await withLoop(deps.db, workspaceId, (tx) => progress(tx, rule, { embedderFailed: failed }));
    rule.embedderFailed = failed;
  };
  let modelId: string;
  let vector: number[];
  try {
    const embedder = await deps.embedder(workspaceId);
    modelId = embedder.modelId;
    vector = await embedder.embed(queryOf(rule.sentence), 'query');
  } catch (error) {
    log.warn('An access rule waits for the embedder', { workspaceId, error: errorText(error) });
    await note(true);
    throw new LoopWait('endpoint');
  }
  await note(false);
  const [row] = await withLoop(deps.db, workspaceId, (tx) =>
    tx.execute<{ words: string | null }>(
      sql`select access_rule_words(${rule.sentence}, ${RARE})::text as words`,
    ),
  );
  return { vector: `[${vector.join(',')}]`, modelId, words: row?.words ?? null };
}

/**
 * How far the memory `m` is from the sentence, and whether it holds a rare word of it. A forgotten
 * memory has no chunks, but its vector is kept (forgotten_memories). `bare`: it has no vector, or one
 * of its chunks has none yet or one of zeros, so the nearest of the others does not say how far it is. An aggregate, so
 * each memory's vector is looked up by its key, whatever the planner thinks of the tables.
 */
const placeOf = (rule: Rule, sight: Sight): SQL => {
  // A stored vector of nothing but zeros is at no distance (NaN): as none.
  const distance = (of: SQL) => sql`nullif(${of} <=> ${sight.vector}::halfvec(1024), 'NaN')`;
  return sql`
    select min(v.distance) as distance, coalesce(bool_or(v.word), false) as word,
           coalesce(bool_or(v.distance is null), true) as bare from (
      select ${distance(sql`e.embedding`)} as distance, c.search @@ ${sight.words}::tsquery as word
        from chunks c
        left join chunk_embeddings e on e.chunk_id = c.id and e.model_id = ${sight.modelId}
       where c.workspace_id = ${rule.workspaceId} and c.owner_kind = 'memory' and c.owner_id = m.id
      union all
      select ${distance(sql`f.embedding`)}, false from forgotten_memories f
       where f.workspace_id = ${rule.workspaceId} and f.memory_id = m.id
         and f.model_id = ${sight.modelId}) v`;
};

/** Another memory says what `m` said: a newer one, or the one a merge kept. It leads to `m`. */
const takenOver = sql`(
  exists (select 1 from memories r where r.workspace_id = m.workspace_id and r.supersedes_id = m.id)
  or exists (select 1 from memory_links l where l.workspace_id = m.workspace_id
                and l.type = 'duplicate' and (l.memory_id = m.id or l.other_id = m.id)))`;

/**
 * The next page of the walk: the memories to judge, and the last one it came to, null at the end.
 * In id order, so no memory is missed or met twice however long the walk takes, and as ids are random
 * the last one says how far it is (throughOf). It finds
 * - what is as near the sentence as the look goes, or holds a rare word of it
 * - what came into a shared folder since the preview began
 * - what has no vector, or a chunk without one, as nothing says how far that is: just saved, half
 *   embedded, or refused by the embedder
 * - what these said before: a replaced or merged memory has no chunks, and only the one that took its
 *   place leads to it
 */
export async function walkPage(
  deps: LoopDeps,
  rule: Rule,
  sight: Sight,
  after: string | null,
): Promise<{ found: Found[]; last: string | null }> {
  const { workspaceId } = rule;
  const reach = rule.distance ?? reachOf(sight.modelId).nearest;
  return withLoop(
    deps.db,
    workspaceId,
    async (tx) => {
      // Compiling a statement of this size takes longer than running it.
      await tx.execute(sql`select set_config('jit', 'off', true)`);
      const [row] = await tx.execute<{ n: number; last: string | null; found: Found[] | null }>(sql`
        with recursive page as materialized (
          select m.id, m.workspace_id, m.folder_node_id, m.status, m.valid_to, m.shared_at
            from memories m where m.workspace_id = ${workspaceId} and m.id > ${after ?? FIRST}::uuid
           order by m.id limit ${WALK_PAGE}
        ),
        placed as materialized (
          select m.id, at.distance,
                 ${reach >= ALL}::boolean or at.distance <= ${reach} or at.word
                 or coalesce(m.shared_at >= ${since(rule)}, false)
                 or (at.bare and (${live} or not ${takenOver})) as looked
            from page m left join lateral (${placeOf(rule, sight)}) at on true
           where ${shared}
        ),
        said(id) as (
          select id from placed where looked
          union
          select v.id from said s
           cross join lateral (
             select r.supersedes_id as id from memories r
              where r.workspace_id = ${workspaceId} and r.id = s.id
             union all
             select l.other_id from memory_links l
              where l.workspace_id = ${workspaceId} and l.memory_id = s.id and l.type = 'duplicate'
             union all
             select l.memory_id from memory_links l
              where l.workspace_id = ${workspaceId} and l.other_id = s.id and l.type = 'duplicate') o
            join memories v on v.workspace_id = ${workspaceId} and v.id = o.id
                           and v.status not in ('unreviewed', 'accepted')
        )
        select (select count(*)::integer from page) as n,
               (select id from page order by id desc limit 1) as last,
               (select json_agg(json_build_object('id', m.id, 'distance', p.distance))
                  from said s join memories m on m.id = s.id left join placed p on p.id = s.id
                 where ${unjudged(rule)}) as found`);
      const more = row !== undefined && row.n === WALK_PAGE;
      return { found: row?.found ?? [], last: more ? row.last : null };
    },
    { readOnly: true },
  );
}

/** The walk came to `after`, or to its end. A job that goes on starts there. */
export async function noteWalk(deps: LoopDeps, rule: Rule, after: string | null): Promise<void> {
  const walked = after === null;
  await withLoop(deps.db, rule.workspaceId, (tx) =>
    progress(tx, rule, walked ? { walked } : { after }),
  );
  rule.walkAfter = after;
  rule.walked = walked;
}

/** How much of the workspace a walk that came to `after` is through, in whole percent. */
export const throughOf = (after: string | null, walked: boolean): number =>
  walked ? 100 : Math.floor((100 * Number.parseInt((after ?? FIRST).slice(0, 8), 16)) / 2 ** 32);

/**
 * The memories to judge so that SAMPLE outside the look were: each the first one nobody judged after a
 * random id, as an order by random() would read every memory. `all`: these are all there are, so once
 * they are judged every memory is.
 */
export async function sample(
  deps: LoopDeps,
  rule: Rule,
  sight: Sight,
): Promise<{ found: Found[]; all: boolean }> {
  const { workspaceId } = rule;
  return withLoop(deps.db, workspaceId, async (tx) => {
    const idsOf = async (query: SQL) =>
      [...(await tx.execute<{ id: string }>(query))].map((row) => row.id);
    const [had] = await tx.execute<{ n: number }>(sql`
      select count(*)::int as n from access_rule_hits h where ${inSample(rule)}`);
    const wanted = SAMPLE - (had?.n ?? 0);
    if (wanted <= 0) return { found: [], all: false };
    const at = Array.from({ length: 4 * wanted }, () => randomUUID());
    // A window each: where nearly all are judged, the next one that is not may be a million further.
    const sorts = (on: boolean) =>
      tx.execute(sql`select set_config('enable_sort', ${on ? 'on' : 'off'}, true)`);
    await sorts(false); // unjudged, in order
    const picked = new Set(
      await idsOf(sql`
        select one.id from unnest(${uuids(at)}) as r(at)
         cross join lateral (
           select m.id from (select * from memories w
                              where w.workspace_id = ${workspaceId} and w.id > r.at
                              order by w.id limit ${SAMPLE_WINDOW}) m
            where ${live} and ${unjudged(rule, true)} order by m.id limit 1) one`),
    );
    await sorts(true);
    let all = false;
    if (picked.size < wanted) {
      // Few are left, or they lie close together: the first ones will do.
      const first = await idsOf(sql`
        select m.id from memories m where ${live} and ${unjudged(rule)} order by m.id limit ${SAMPLE}`);
      for (const id of first) picked.add(id);
      all = first.length < SAMPLE && picked.size <= wanted;
    }
    const found = await tx.execute<Found>(sql`
      select m.id, at.distance from memories m left join lateral (${placeOf(rule, sight)}) at on true
       where m.id = any (${uuids([...picked].slice(0, wanted))})`);
    return { found: [...found], all };
  });
}

/** The verdicts that say whether the look goes further: the farthest EDGE of it, and its sample. */
const outermost = (rule: Rule, reach: number): SQL => sql`
  (select h.* from access_rule_hits h
    where h.workspace_id = ${rule.workspaceId} and h.rule_id = ${rule.id} and h.distance <= ${reach}
    order by h.distance desc limit ${EDGE})
  union
  select h.* from access_rule_hits h where ${inSample(rule)}`;

/**
 * Of the outermost ones, those the models could not tell about and were not asked about again. One such
 * slip among 400 would send the look further out for nothing, up to the whole workspace.
 */
export const unsureOnce = (deps: LoopDeps, rule: Rule): Promise<Found[]> =>
  withLoop(deps.db, rule.workspaceId, async (tx) => [
    ...(await tx.execute<Found>(sql`
      select o.memory_id as id, o.distance from (${outermost(rule, rule.distance ?? FIRST_LOOK)}) o
       where o.unsure and not o.covered and o.again is null`)),
  ]);

/**
 * Sends the look further out when there is any reason to: the rule covers one of the farthest EDGE
 * memories of the look, or one of the random sample, or the models could not tell about one of these, nor
 * when they were asked once more (unsureOnce). One in the sample stands for thousands among a million, so
 * the next look goes at least as far as the farthest of them. The new distance and the end of that sample
 * are one change: the next one is drawn from what is left then. False when there is no reason.
 */
export async function further(deps: LoopDeps, rule: Rule): Promise<boolean> {
  const reach = rule.distance ?? FIRST_LOOK;
  return withLoop(deps.db, rule.workspaceId, async (tx) => {
    const [found] = await tx.execute<{ any: boolean; farthest: number | null }>(sql`
      select count(*) > 0 as any, max(o.distance) as farthest
        from (${outermost(rule, reach)}) o
       where o.covered or (o.unsure and o.again is distinct from false)`);
    if (!found?.any) return false;
    await lookAsFar(tx, rule, Math.min(ALL, Math.max(reach + STEP, found.farthest ?? 0)));
    return true;
  });
}
