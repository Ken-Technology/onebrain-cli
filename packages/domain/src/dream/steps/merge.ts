import { log } from '@onebrain/core';
import { type Tx, withLoop } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { carryChoice, decidedByPerson, lockForCarry } from '../../access-rules/chosen.ts';
import { hasSameKeys, sameKeys, waitsAs, waitsForCheck } from '../../access-rules/compare.ts';
import type { AccessKeys } from '../../access-rules/index.ts';
import { recordAudit } from '../../audit/record.ts';
import { enqueueChunk } from '../../chunks/enqueue.ts';
import { decryptField } from '../../crypto/index.ts';
import { compareStatements } from '../../loop/compare-statements.ts';
import { loopCaller } from '../../loop/guard.ts';
import { statementTimes, whichStays } from '../../loop/merge-order.ts';
import type { VerifyInput } from '../../loop/prompts/verify.ts';
import { liftTier } from '../../loop/save.ts';
import { thresholds } from '../../loop/thresholds.ts';
import { copyEvidence, retireDuplicate } from '../../memories/merge-pair.ts';
import { sameFacts } from '../../salience/facts.ts';
import { DEDUPE_SIMILARITY } from '../../salience/weights.ts';
import { DOUBLE_WALKS, nearestSaid, READ_WHOLE, vectorsIn } from '../../search/query.ts';
import type { LadderSide, LoopDeps, SourceTier } from '../../types.ts';
import { verifierCheck, verify } from '../../verify/call.ts';
import type { DreamRun } from '../steps.ts';
import { after, FIRST, type Point, resumeMerge, storePoint } from './resume.ts';
import { supports, verifierInput } from './verifier.ts';
import { embeddingModel, neighbourLimit, walk } from './walk.ts';

/**
 * The most memories one run reads; the next pass goes on after the last (resume.ts). A memory
 * costs one look (nearestSaid) and a decrypt of it and its neighbours, as a links-step memory does (13 ms
 * each on the test database there: 1000 take about 130 s at ten times that on a loaded box).
 */
export const MERGE_MEMORIES_PER_RUN = 1000;
/**
 * The most merge calls one run makes; each `same` adds one verifier call. At about 3 s a call on a
 * loaded endpoint (contradictions.ts's assumption), 50 calls and their verifier calls take at most
 * about 300 s, a third of the dream job's 900-second expiry, with the memory reads above.
 */
export const MERGE_CALLS_PER_RUN = 50;

/**
 * A live memory of the place with its text and source tier; a saved memory has no kind (read as
 * `fact`), and a memory stored before tiers is read as tier 4, as salience does.
 */
type Memory = { id: string; text: string; kind: string | null; tier: number };

/** What became of one memory of the step (examine). */
type Outcome = 'merged' | 'hidden' | 'kept' | 'wait';

/** One memory of a pair, locked for the merge. */
type Locked = {
  id: string;
  created_ms: number | string;
  source_item_id: string | null;
  on_behalf_of: string | null;
  text_enc: Buffer;
  tier: number;
  access_keys: AccessKeys;
  cited: boolean;
};

/**
 * Untrusted text (tier 6) never merges with a trusted memory, either way: merging would retire one
 * and give the other its sources, so untrusted text would add to a trusted memory's corroboration.
 * Two memories merge only when both are tier 6 or neither is, the rule of the loop's merge.
 */
const sameTrust = (a: { tier: number }, b: { tier: number }): boolean =>
  (a.tier === 6) === (b.tier === 6);

/**
 * Stands in for the source of a memory that lost its own (deleted): statementTimes reads the
 * memory's side whatever this id is, and only that side is used here.
 */
const NO_SOURCE = '00000000-0000-0000-0000-000000000000';

const LIVE = sql`m.status in ('unreviewed', 'accepted') and m.valid_to is null`;

/**
 * The memories of exactly the run's place, as a condition on `m` (loop/merge.ts's rule). The loop
 * role's policies stop at the workspace, so this condition is the only thing that keeps a private
 * memory and a shared one, or two people's private memories, apart.
 */
const inPlace = (run: DreamRun): SQL =>
  run.folderNodeId
    ? sql`m.folder_node_id = ${run.folderNodeId}`
    : sql`(m.folder_node_id is null and m.owner_principal_id = ${run.ownerPrincipalId})`;

/**
 * The live memories of the place after `from` (where the place's last pass stopped, resume.ts, or
 * its first memory), oldest first, at most `limit`, each as a point, and whether it still waits for
 * its access check.
 */
function nextMemories(
  tx: Tx,
  run: DreamRun,
  from: Point,
  limit: number,
): Promise<{ at: string; id: string; waits: boolean }[]> {
  return tx.execute<{ at: string; id: string; waits: boolean }>(sql`
    select m.created_at::text as at, m.id, ${waitsForCheck} as waits from memories m
    where m.workspace_id = ${run.workspaceId} and ${LIVE} and ${inPlace(run)} and ${after(from)}
    order by m.created_at, m.id
    limit ${limit}`);
}

/**
 * The memory, if it is still live in the place, and its live neighbours there saved before it (in
 * (created_at, id) order) at similarity DEDUPE_SIMILARITY or more, at most `limit`, nearest first,
 * with their texts. Only older ones: a pair is asked by its newer memory, which the step reads once
 * across passes, so no pass asks it again. The query vector is the memory's own stored one (a
 * memory is one chunk), so nothing is embedded. It looks as loop merge's nearestMemories does
 * (nearestSaid, search/query.ts). A memory with no vector under the workspace's model yet has no
 * neighbours. Only neighbours the same people see (hasSameKeys):
 * a merge retires one of the two and gives the other its sources, so between two audiences it would
 * take a memory from some people or show others its quotes (DEV-32614). Nor one that waits for its
 * access check with one that does not: both can have the same person's key, and the check may then
 * open what the merge made of them, quotes of the other included, to everyone.
 */
async function readGroup(
  tx: Tx,
  deps: LoopDeps,
  run: DreamRun,
  point: { at: string; id: string },
  near: { modelId: string; limit: number },
): Promise<{ memory: Memory; neighbours: Memory[] } | null> {
  const memoryId = point.id;
  const { modelId, limit } = near;
  const own = sql`
    select oe.embedding from chunk_embeddings oe
    join chunks oc on oc.workspace_id = oe.workspace_id and oc.id = oe.chunk_id
    where oe.workspace_id = ${run.workspaceId} and oe.model_id = ${modelId}
      and oc.owner_kind = 'memory' and oc.owner_id = ${memoryId}
    limit 1`;
  const [self] = await tx.execute<{
    id: string;
    text_enc: Buffer;
    kind: string | null;
    tier: number;
    access_keys: AccessKeys;
    waits: boolean;
    has_vector: boolean;
  }>(sql`
    select m.id, m.text_enc, m.kind, coalesce(m.source_tier, 4)::int as tier, m.access_keys,
           ${waitsForCheck} as waits, exists (${own}) as has_vector
    from memories m
    where m.workspace_id = ${run.workspaceId} and m.id = ${memoryId} and ${LIVE} and ${inPlace(run)}`);
  if (!self?.has_vector) return null;
  type Row = { id: string; text_enc: Buffer; kind: string | null; tier: number };
  // A neighbour the look misses is a double that stays (nearestSaid).
  const rows = await nearestSaid<Row>(
    tx,
    {
      from: sql`(${own})`,
      columns: sql`m.id, m.text_enc, m.kind, coalesce(m.source_tier, 4)::int as tier`,
      rows: sql`
      join chunks c on c.workspace_id = e.workspace_id and c.id = e.chunk_id
      join memories m on m.workspace_id = c.workspace_id and m.id = c.owner_id
      where e.workspace_id = ${run.workspaceId} and e.model_id = ${modelId}
        and c.owner_kind = 'memory'
        and (m.created_at, m.id) < (${point.at}::timestamptz, ${memoryId}::uuid)
        and ${LIVE} and ${inPlace(run)} and ${hasSameKeys(sql`m.access_keys`, self.access_keys)}
        ${self.access_keys?.length ? sql`and ${waitsAs(self.waits)}` : sql``}`,
      own: vectorsIn(run),
      whole: READ_WHOLE,
      limit,
      farthest: 1 - DEDUPE_SIMILARITY,
      answer: sql`
    select id, text_enc, kind, tier from nearest
    where distance <= ${1 - DEDUPE_SIMILARITY}
    order by distance + 0, id`,
    },
    DOUBLE_WALKS.dreamMerge,
  );
  const read = async (row: Row) => ({
    id: row.id,
    text: await decryptField(tx, deps, run.workspaceId, 'memories.text_enc', row.id, row.text_enc),
    kind: row.kind,
    tier: row.tier,
  });
  const neighbours: Memory[] = [];
  for (const row of rows) neighbours.push(await read(row));
  return { memory: await read(self), neighbours };
}

/** One memory of a pair as 18's ladder sees it: its tier, and when its statement was made. */
async function sideOf(tx: Tx, workspaceId: string, memory: Locked): Promise<LadderSide> {
  const read = await statementTimes(tx, workspaceId, memory.source_item_id ?? NO_SOURCE, memory.id);
  return { tier: read.existingTier, at: read.existingAt };
}

/**
 * Which of two memories that say the same thing stays, by 18's rule (I15), so the loop's merge and
 * the dream pass keep the same one: the memory saved later (created_at, then the greater id) is
 * whichStays' candidate, the one saved first its existing memory. The stronger source stays; on the
 * same tier the newer statement; on equal tier and time the one saved later (its `contradicts`
 * means nothing for two memories that agree); a time that is not a date keeps the one saved
 * first. Answers [stays, goes].
 */
async function survivorFirst(
  tx: Tx,
  workspaceId: string,
  a: Locked,
  b: Locked,
): Promise<[Locked, Locked]> {
  const [atA, atB] = [Number(a.created_ms), Number(b.created_ms)];
  const aLater = atA !== atB ? atA > atB : a.id > b.id;
  const [later, earlier] = aLater ? [a, b] : [b, a];
  const settled = whichStays(
    await sideOf(tx, workspaceId, later),
    await sideOf(tx, workspaceId, earlier),
  );
  return settled.kept === 'new' ? [later, earlier] : [earlier, later];
}

/**
 * The pair as [stays, goes] (survivorFirst) while both are live, in the place, of the same trust
 * (sameTrust), seen by the same people (sameKeys) and both or neither waiting for their access check
 * (readGroup), or null. What a person decided about stays, whatever the ladder says: the choice is on
 * that memory alone (decidedByPerson), as in the check's merge (joinTwins, access-rules/check.ts).
 * `lock` takes both rows for update, in id order.
 */
async function pairOf(
  tx: Tx,
  run: DreamRun,
  ids: [string, string],
  lock: boolean,
): Promise<[Locked, Locked] | null> {
  const rows = await tx.execute<Locked>(sql`
    select m.id, (extract(epoch from m.created_at) * 1000)::float8 as created_ms,
           m.source_item_id, m.on_behalf_of, m.text_enc, coalesce(m.source_tier, 4)::int as tier,
           m.access_keys,
           exists (select 1 from memory_targets t
                   where t.workspace_id = m.workspace_id and t.memory_id = m.id
                     and t.state = 'cited') as cited
    from memories m
    where m.workspace_id = ${run.workspaceId} and m.id in (${ids[0]}, ${ids[1]})
      and ${LIVE} and ${inPlace(run)}
    order by m.id
    ${lock ? sql`for update of m` : sql``}`);
  const [a, b] = rows;
  // A tier can change after the model answered, and so can who sees a memory: the rules are checked
  // again under the locks.
  if (!a || !b || !sameTrust(a, b) || !sameKeys(a.access_keys, b.access_keys)) return null;
  if (a.access_keys?.length) {
    // After the locks, which a decision takes first: the statement above still sees the memory_access
    // rows as they were before it waited for a lock.
    const waiting = await tx.execute(sql`
      select 1 from memories m
       where m.workspace_id = ${run.workspaceId} and m.id in (${a.id}, ${b.id}) and ${waitsForCheck}`);
    if (waiting.length === 1) return null; // one of the two, not both
  }
  const chosen = await decidedByPerson(tx, run.workspaceId, [a.id, b.id]);
  const rank = ({ id }: Locked) => {
    const choice = chosen.find((one) => one.id === id);
    return choice ? (choice.ruled ? 2 : 1) : 0;
  };
  if (rank(a) !== rank(b)) return rank(a) > rank(b) ? [a, b] : [b, a];
  return survivorFirst(tx, run.workspaceId, a, b);
}

/**
 * What the verifier reads before a merge (D8, F10): the statement that would stay, against the
 * evidence quotes of both memories (verifierInput: a saved memory stands as its own quote, as
 * mergePair copies it), so the one that would go always has a say: the survivor takes its quotes.
 * Null when nothing would merge: the pair is gone, of mixed trust or of two audiences, or the one
 * that would go is cited.
 */
async function mergeCheck(
  tx: Tx,
  deps: LoopDeps,
  run: DreamRun,
  ids: [string, string],
): Promise<{ keepId: string; input: VerifyInput; chars: number } | null> {
  const pair = await pairOf(tx, run, ids, false);
  if (!pair || pair[1].cited) return null;
  const memories: { id: string; text: string }[] = [];
  for (const memory of pair) {
    const text = await decryptField(
      tx,
      deps,
      run.workspaceId,
      'memories.text_enc',
      memory.id,
      memory.text_enc,
    );
    memories.push({ id: memory.id, text });
  }
  const claim = memories[0]?.text ?? '';
  return { keepId: pair[0].id, ...(await verifierInput(tx, deps, run, claim, memories)) };
}

/**
 * One merge, inside its own withLoop transaction. Both memories are locked in id order and must
 * still be a pair (pairOf), or nothing happens. 18's rule picks the survivor, which must still be
 * `keepId`, the one whose statement the verifier checked; nothing happens when the one that would
 * go is cited by an applied change (retiring it would make task 13 rework a file that is still
 * right). Then, in order:
 * - every evidence row of the other is copied to the survivor (addEvidence re-encrypts the quote
 *   under the new row, keeps its tier and whether the person typed it, and for a source the
 *   survivor already has keeps the survivor's quote with the stronger tier of the two), and the
 *   other's own source too when it has no evidence row for it (a saved memory: its words are the
 *   quote, with no tier, so delete_source reads its source's);
 * - the survivor takes the other's tier when that is stronger, which it is only when a person decided
 *   about the survivor (pairOf), and is held to the choice the other was held to (carryChoice);
 * - the other is retired, its status kept in prior_status so a restore puts it back;
 * - the survivor supersedes it, unless the survivor already supersedes another memory (that first
 *   link stays);
 * - a `duplicate` link joins the two, the smaller id first;
 * - one memory.merge event on the retired memory, last, as the loop agent acting for its owner.
 * Deletes nothing: the retired memory keeps its use events and counts for a restore. Answers the
 * retired memory's id and whether everyone in the place sees the two (no keys), or null.
 */
async function mergePair(
  tx: Tx,
  deps: LoopDeps,
  agentId: string,
  run: DreamRun,
  ids: [string, string],
  keepId: string,
): Promise<{ id: string; open: boolean } | null> {
  await lockForCarry(tx, run.workspaceId, ids);
  const pair = await pairOf(tx, run, ids, true);
  if (!pair || pair[0].id !== keepId || pair[1].cited) return null;
  const [keep, drop] = pair;
  await copyEvidence(tx, deps, run.workspaceId, keep.id, drop, () =>
    decryptField(tx, deps, run.workspaceId, 'memories.text_enc', drop.id, drop.text_enc),
  );
  if (drop.tier < keep.tier) {
    await liftTier(tx, run.workspaceId, keep.id, drop.tier as SourceTier);
  }
  await carryChoice(tx, run.workspaceId, agentId, drop.id, keep.id);
  await retireDuplicate(tx, run.workspaceId, agentId, keep.id, drop.id);
  await recordAudit(tx, loopCaller(run.workspaceId, agentId, drop.on_behalf_of), {
    action: 'memory.merge',
    resourceKind: 'memory',
    resourceId: drop.id,
    detail: { runId: run.id, into: keep.id },
  });
  return { id: drop.id, open: !keep.access_keys?.length };
}

/**
 * One memory of the step: its older neighbours at similarity DEDUPE_SIMILARITY or more
 * (mergeNeighbours at most) with the same facts (sameFacts: a pair that differs in a number, an
 * amount or a date is a contradiction, left live for settleContradictions) and the same trust
 * (sameTrust) go to the merge call, counted in `count`; on `same`, the verifier checks the
 * statement that would stay against both memories' quotes (mergeCheck, the loop gate's verify
 * call), and only a supported answer at verifyMinConfidence or more goes to mergePair; anything
 * else keeps both as they are, logged with their ids. Answers `merged`, `hidden` when it merged two
 * that a rule or a check hides from somebody, `kept`, or `wait` when the verifier waits. A LoopWait
 * goes up.
 */
async function examine(
  deps: LoopDeps,
  run: DreamRun,
  near: { modelId: string; limit: number; minConfidence: number },
  memory: { at: string; id: string },
  count: { calls: number },
): Promise<Outcome> {
  const group = await withLoop(deps.db, run.workspaceId, (tx) =>
    readGroup(tx, deps, run, memory, near),
  );
  if (!group) return 'kept';
  const offered = group.neighbours.filter(
    (other) => sameTrust(group.memory, other) && sameFacts(group.memory.text, other.text),
  );
  if (offered.length === 0) return 'kept';
  count.calls += 1;
  // Only `same` counts here: settleContradictions is the step that settles a `corrects`.
  const found = await compareStatements(deps, run.workspaceId, 'dream', group.memory, offered);
  const named = found.decision === 'same' ? found.id : null;
  if (!named) return 'kept';
  const pair: [string, string] = [memory.id, named];
  const check = await withLoop(deps.db, run.workspaceId, (tx) => mergeCheck(tx, deps, run, pair));
  if (!check) return 'kept';
  const verdict = await verify(deps, run.workspaceId, check.input, check.chars);
  if (verdict.outcome === 'wait') {
    log.info('The dream merge stops: the verifier waits', {
      workspaceId: run.workspaceId,
      runId: run.id,
      reason: verdict.reason,
    });
    return 'wait';
  }
  if (!supports(verdict, near.minConfidence)) {
    log.info('The dream merge keeps both: the verifier did not support it', {
      workspaceId: run.workspaceId,
      runId: run.id,
      memoryIds: pair,
      outcome: verdict.outcome,
    });
    return 'kept';
  }
  const retired = await withLoop(deps.db, run.workspaceId, (tx, agentId) =>
    mergePair(tx, deps, agentId, run, pair, check.keepId),
  );
  if (!retired) return 'kept';
  // After the commit, as the loop's merge does: the retired memory's chunks leave the index.
  try {
    await enqueueChunk(deps, {
      workspaceId: run.workspaceId,
      ownerKind: 'memory',
      ownerId: retired.id,
    });
  } catch (error) {
    // Search drops a retired memory by its status: a missed job leaves chunks, not a wrong answer.
    log.warn('Could not queue chunking', { name: (error as Error).name });
  }
  return retired.open ? 'merged' : 'hidden';
}

/**
 * The dream pass's first step (D12): in the run's place, a memory that says the same thing as an
 * older live memory there is merged into one with it (examine). It reads the memories saved after
 * where the place's last pass stopped (resume.ts), oldest first, at most `budget.memories`, and
 * makes at most `budget.calls` merge calls. Never a merge unchecked: while the verifier would wait
 * (no calibration, the cap, no endpoint) the step asks no model, merges nothing and stores the
 * point it would have started from, and the sweep with it, so a pass that ends done (no
 * calibration) skips no memory and the place's next pass after a calibration lands reads them.
 * The place's first pass with a calibrated verifier starts its one full sweep (task 183): from the
 * place's first memory, whatever point the passes before stored (before task 178, a pass with no
 * calibration moved the point on and checked nothing), carried across passes by the point under
 * the same budget, and recorded done only by the pass that reads to the newest memory; after it,
 * each pass goes on from the point as before. Never across places. Each pair commits on its own, and the models are called with no transaction open. The budget, an aborted
 * `signal`, a wait for the model (LoopWait: the loop is off, at its cap or has no endpoint) or for
 * the verifier end the step between two memories with what it merged so far, and it stores the
 * last memory it finished on the run, so the next pass goes on after it; once it reads the newest
 * it stores the run's start. An embedder that fails throws LoopWait before it reads any, so the
 * pass ends waited, not done, and the next one reads the same memories; any other error goes up
 * to the pass. A memory that waits for its access check ends the step before it too: who sees it is
 * not settled, and read now it would never be read again (DEV-32614). The check always ends, so the
 * next pass goes on from there. Answers the pairs merged that everyone in the place sees
 * (dream_runs.merged, which the digest shows them all): a count of the others would tell of hidden
 * memories. Logs ids only.
 */
export async function mergeDuplicates(
  deps: LoopDeps,
  run: DreamRun,
  signal?: AbortSignal,
  budget = { memories: MERGE_MEMORIES_PER_RUN, calls: MERGE_CALLS_PER_RUN },
): Promise<number> {
  const t = thresholds(deps.env);
  // Checked once up front; each verify call checks again, as a merge call runs before it.
  const verifier = await verifierCheck(deps, run.workspaceId);
  if (verifier.outcome === 'wait') {
    log.info('The dream merge waits for the verifier', {
      workspaceId: run.workspaceId,
      runId: run.id,
      reason: verifier.reason,
    });
    // Where it would have started, as the contradiction step does: a done pass moves nothing on,
    // and a sweep under way goes on from there.
    await withLoop(deps.db, run.workspaceId, async (tx) => {
      const { point, sweep } = await resumeMerge(tx, run);
      await storePoint(tx, run, 'merge', point, sweep);
    });
    return 0;
  }
  const modelId = await embeddingModel(deps, run, 'The dream merge waits for the embedder');
  const near = { modelId, limit: neighbourLimit(deps), minConfidence: t.verifyMinConfidence };
  const { from, swept, next } = await withLoop(deps.db, run.workspaceId, async (tx) => {
    const resume = await resumeMerge(tx, run);
    // No sweep yet: this pass starts it from the first memory, past the point (task 183).
    const from = resume.sweep ? resume.point : FIRST;
    return {
      from,
      swept: resume.sweep === 'done',
      next: await nextMemories(tx, run, from, budget.memories + 1),
    };
  });
  const count = { calls: 0 };
  let merged = 0;
  const { last, stopped } = await walk(run, from, next, {
    waits: 'The dream merge stops: the loop waits',
    ends: (memory, index) =>
      index === budget.memories ||
      count.calls >= budget.calls ||
      signal?.aborted === true ||
      memory.waits,
    async one(memory) {
      const outcome = await examine(deps, run, near, memory, count);
      if (outcome === 'merged') merged += 1;
      return outcome !== 'wait';
    },
    point: (memory) => memory,
  });
  await withLoop(deps.db, run.workspaceId, (tx) =>
    storePoint(tx, run, 'merge', stopped ? last : null, swept || !stopped ? 'done' : 'running'),
  );
  return merged;
}
