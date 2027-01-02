import { log } from '@onebrain/core';
import { type Tx, withLoop } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { carryChoice, decidedByPerson, lockForCarry } from '../../access-rules/chosen.ts';
import { sameKeys, seenByAll, seenByAllWith, waitsForCheck } from '../../access-rules/compare.ts';
import type { AccessKeys } from '../../access-rules/index.ts';
import { recordAudit } from '../../audit/record.ts';
import { enqueueChunk } from '../../chunks/enqueue.ts';
import { decryptField } from '../../crypto/index.ts';
import { compareStatements } from '../../loop/compare-statements.ts';
import { loopCaller } from '../../loop/guard.ts';
import { statementTimes } from '../../loop/merge-order.ts';
import type { VerifyInput } from '../../loop/prompts/verify.ts';
import { thresholds } from '../../loop/thresholds.ts';
import { ladderWinner } from '../../salience/ladder.ts';
import { tierOf } from '../../salience/tier.ts';
import {
  HIDDEN_READ_WHOLE,
  type Look,
  MORE_LISTS,
  nearestSaid,
  READ_WHOLE,
  vectorOf,
  vectorsIn,
  WALK_BEFORE,
} from '../../search/query.ts';
import type { LadderSide, LoopDeps } from '../../types.ts';
import { type VerifierWait, verifierCheck, verify } from '../../verify/call.ts';
import type { DreamRun } from '../steps.ts';
import { after, type Point, resumePoint, storePoint } from './resume.ts';
import { supports, verifierInput } from './verifier.ts';
import { embeddingModel, neighbourLimit, walk } from './walk.ts';

/**
 * The most memories one run reads, the agent-restored ones included; the next pass goes on after
 * the last (resume.ts). A local run on the test database, in the shape of the contradiction tests,
 * took 17 ms of database work a memory (120 memories and 60 merge calls in 2.1 s, the fake model
 * answering at once), and a memory costs at most one merge call (one per pair in practice). At ten
 * times the database time and about 3 s a call on a loaded endpoint (assumed: one short prompt and
 * a small JSON answer), 50 memories take at most about 160 s, under a fifth of the dream job's
 * 900-second expiry. With access rules a memory costs at most two (readGroup), still under two
 * fifths of it.
 */
export const CONTRADICTIONS_PER_RUN = 50;

type Memory = { id: string; text: string; kind: string | null };
type Locked = {
  id: string;
  source_tier: number | null;
  on_behalf_of: string | null;
  text_enc: Buffer;
  access_keys: AccessKeys;
  created_ms: number | string;
};

/** Stands in for a source in statementTimes: the nil uuid matches none, so only existingAt is read. */
const NO_SOURCE = '00000000-0000-0000-0000-000000000000';

const LIVE = sql`m.status in ('unreviewed', 'accepted') and m.valid_to is null`;

/**
 * The memories of exactly the run's place, as a condition on `m` (loop/merge.ts's rule). The loop
 * role's policies stop at the workspace, so this is what keeps two places apart.
 */
const inPlace = (run: DreamRun): SQL =>
  run.folderNodeId
    ? sql`m.folder_node_id = ${run.folderNodeId}`
    : sql`(m.folder_node_id is null and m.owner_principal_id = ${run.ownerPrincipalId})`;

/** Epoch milliseconds as a plain number, so no date string is parsed in JavaScript. */
const ms = (at: SQL) => sql`(extract(epoch from ${at}) * 1000)::float8`;

/**
 * What the step reads, oldest first in each part. First the live memories of the place an agent
 * restored since `from` that sit at or before it (loop_agent_restored,
 * sql/275-stier-settled-before.sql: a loser an agent brought back meets its winner again): `from`
 * would skip them, so they come first, all of them, and count toward the budget. A restore after
 * the last memory the previous pass read is newer than that memory's save, so none is missed; one
 * read already is read again while the point is still behind it. Then at most `budget` less those
 * of the memories saved after `from` (where the place's last pass stopped, resume.ts), and one
 * more, which tells the step it stopped before the newest. Each with whether it still waits for its
 * access check.
 */
async function toRead(
  tx: Tx,
  run: DreamRun,
  from: Point,
  budget: number,
): Promise<{
  restored: { id: string; waits: boolean }[];
  next: { at: string; id: string; waits: boolean }[];
  room: number;
}> {
  const restored = await tx.execute<{ id: string; waits: boolean }>(sql`
    select m.id, ${waitsForCheck} as waits from memories m
    where m.workspace_id = ${run.workspaceId} and ${LIVE} and ${inPlace(run)}
      and not ${after(from)}
      and m.id in (select loop_agent_restored(${from.at}::timestamptz))
    order by m.created_at, m.id`);
  const room = Math.max(0, budget - restored.length);
  const next = await tx.execute<{ at: string; id: string; waits: boolean }>(sql`
    select m.created_at::text as at, m.id, ${waitsForCheck} as waits from memories m
    where m.workspace_id = ${run.workspaceId} and ${LIVE} and ${inPlace(run)} and ${after(from)}
    order by m.created_at, m.id
    limit ${room + 1}`);
  return { restored, next, room };
}

/**
 * The memory, if it is still live in the place, and its live neighbours there at similarity
 * `floor` or more, at most `limit`, nearest first, with their texts (nearestSaid). The query vector
 * is the memory's own stored one: no embedding call. A memory with no vector yet gives a null
 * distance, which no floor passes.
 * In two groups, each with its own `limit`: the ones everyone who sees the memory sees too, then
 * the others. The model names one memory an answer, so asked about both groups at once a hidden
 * memory could take the place, or the answer, of one that everybody sees (DEV-32614). The second
 * group is read only where a rule was ever made: without one no memory has a key, and the search
 * for one would walk the index to its end.
 */
async function readGroup(
  tx: Tx,
  deps: LoopDeps,
  run: DreamRun,
  memoryId: string,
  near: { modelId: string; floor: number; limit: number },
): Promise<{ memory: Memory; groups: Memory[][] } | null> {
  type Row = { id: string; text_enc: Buffer; kind: string | null };
  const [own] = await tx.execute<Row & { access_keys: AccessKeys; ruled: boolean }>(sql`
    select m.id, m.text_enc, m.kind, m.access_keys,
           exists (select 1 from access_rules r where r.workspace_id = m.workspace_id) as ruled
    from memories m
    where m.workspace_id = ${run.workspaceId} and m.id = ${memoryId} and ${LIVE} and ${inPlace(run)}`);
  if (!own) return null;
  const nearest = (who: SQL, how: Pick<Look, 'whole' | 'lists' | 'farthest'>) =>
    nearestSaid<Row>(
      tx,
      {
        from: vectorOf(run.workspaceId, near.modelId, memoryId),
        columns: sql`m.id, m.text_enc, m.kind`,
        rows: sql`
      join chunks c on c.workspace_id = e.workspace_id and c.id = e.chunk_id
      join memories m on m.workspace_id = c.workspace_id and m.id = c.owner_id
      where e.workspace_id = ${run.workspaceId} and e.model_id = ${near.modelId}
        and c.owner_kind = 'memory' and m.id <> ${memoryId}
        and ${LIVE} and ${inPlace(run)} and ${who}`,
        own: vectorsIn(run),
        limit: near.limit,
        ...how,
        answer: sql`
    select id, text_enc, kind from nearest
    where distance <= ${1 - near.floor}
    order by distance + 0, id`,
      },
      WALK_BEFORE.efSearch,
    );
  const text = (row: { id: string; text_enc: Buffer }) =>
    decryptField(tx, deps, run.workspaceId, 'memories.text_enc', row.id, row.text_enc);
  const seen = seenByAllWith(sql`m.access_keys`, own.access_keys);
  const read = async (rows: Row[]) => {
    const group: Memory[] = [];
    for (const row of rows) group.push({ id: row.id, text: await text(row), kind: row.kind });
    return group;
  };
  const groups = [await read(await nearest(seen, { whole: READ_WHOLE, farthest: 1 - near.floor }))];
  if (own.ruled) {
    const hidden = { whole: HIDDEN_READ_WHOLE, lists: MORE_LISTS.hidden };
    groups.push(await read(await nearest(sql`not (${seen})`, hidden)));
  }
  return { memory: { id: own.id, text: await text(own), kind: own.kind }, groups };
}

/**
 * A locked memory as the ladder sees it: its tier, and when its statement was made by the loop
 * merge's rule (statementTimes, imported), so the dream pass and the loop date a memory alike.
 */
async function sideOf(tx: Tx, workspaceId: string, row: Locked): Promise<LadderSide> {
  const { existingAt } = await statementTimes(tx, workspaceId, NO_SOURCE, row.id);
  return { tier: tierOf({ sourceTier: row.source_tier }), at: existingAt };
}

/**
 * How the ladder settles the pair while both are live in the place, or null. `lock` takes both
 * rows for update, in id order. ladderWinner on (the one saved later, the one saved first); on
 * newer_low the one saved later wins. Equal tiers with a time that is not a date settle nothing:
 * an unknown time never retires anything. A pair where one already supersedes the other, or that a
 * memory.settle event names, was settled before, and both are live again only because someone
 * restored the loser: a person's restore in the web app stands, and after an agent's the pair is
 * settled again as a new one (settled_before, sql/275-stier-settled-before.sql).
 */
async function settleOf(
  tx: Tx,
  run: DreamRun,
  ids: [string, string],
  lock: boolean,
): Promise<{ winner: Locked; loser: Locked; outcome: 'a' | 'b' | 'newer_low' } | null> {
  const rows = await tx.execute<Locked>(sql`
    select m.id, m.source_tier, m.on_behalf_of, m.text_enc, m.access_keys,
           ${ms(sql`m.created_at`)} as created_ms
    from memories m
    where m.workspace_id = ${run.workspaceId} and m.id in (${ids[0]}, ${ids[1]})
      and ${LIVE} and ${inPlace(run)}
    order by m.id
    ${lock ? sql`for update of m` : sql``}`);
  const [a, b] = rows;
  if (!a || !b) return null;
  // One supersedes the other, or a memory.settle names the two (a winner that already superseded
  // another memory keeps that supersedes_id), and no agent restored the loser since.
  const [before] = await tx.execute<{ settled: boolean }>(
    sql`select settled_before(${a.id}::uuid, ${b.id}::uuid) as settled`,
  );
  if (before?.settled) return null;
  const [atA, atB] = [Number(a.created_ms), Number(b.created_ms)];
  const [later, earlier] = (atA !== atB ? atA > atB : a.id > b.id) ? [a, b] : [b, a];
  const laterSide = await sideOf(tx, run.workspaceId, later);
  const earlierSide = await sideOf(tx, run.workspaceId, earlier);
  const unknown = Number.isNaN(laterSide.at.getTime()) || Number.isNaN(earlierSide.at.getTime());
  if (laterSide.tier === earlierSide.tier && unknown) return null;
  const outcome = ladderWinner(laterSide, earlierSide);
  const [winner, loser] = outcome === 'b' ? [earlier, later] : [later, earlier];
  return { winner, loser, outcome };
}

/**
 * What the verifier reads before a settle (D8): the statement that would stay against its own
 * evidence quotes (verifierInput; a saved memory stands as its own quote). Not the loser's: they
 * contradict it by definition, which the verifier answers as unsupported, and the winner does not
 * take them. Null when nothing would settle (settleOf).
 */
async function settleCheck(
  tx: Tx,
  deps: LoopDeps,
  run: DreamRun,
  ids: [string, string],
): Promise<{ keepId: string; input: VerifyInput; chars: number } | null> {
  const settle = await settleOf(tx, run, ids, false);
  if (!settle) return null;
  const { id, text_enc } = settle.winner;
  const text = await decryptField(tx, deps, run.workspaceId, 'memories.text_enc', id, text_enc);
  return { keepId: id, ...(await verifierInput(tx, deps, run, text, [{ id, text }])) };
}

/**
 * One settle, in the caller's withLoop transaction: both memories locked in id order (settleOf),
 * and the winner still `keepId`, the one whose statement the verifier supported, or nothing. The
 * loser is retired with its status kept in prior_status, and the winner supersedes it when it
 * supersedes nothing yet; on newer_low the two are linked `contradicts`, which caps the winner's
 * confidence at 0.5 (salience/factors.ts). memory.settle on the loser, then memory.link on the
 * winner for a new link row, after every row lock (the audit lock is held until commit).
 * A winner that some reader of the loser may not see retires nothing: that reader would lose a
 * memory to one they are never told of. Both stay, and the link, which only a caller who reads both
 * sees (memory_links_app, packages/db/sql/110-stier-tables.sql), says that they disagree. So do a
 * loser a person put under a rule and a winner nobody did, or that more people see: what says the same
 * as the loser is held to it, and would be held to nothing (decidedByPerson). That is logged. A loser
 * that is held to such a choice itself passes it on (carryChoice). Answers the loser's id, or null when
 * nothing was retired.
 */
async function settlePair(
  tx: Tx,
  agentId: string,
  run: DreamRun,
  ids: [string, string],
  keepId: string,
): Promise<string | null> {
  await lockForCarry(tx, run.workspaceId, ids);
  const settle = await settleOf(tx, run, ids, true);
  if (!settle || settle.winner.id !== keepId) return null;
  const { winner, loser, outcome } = settle;
  const seen = seenByAll(winner.access_keys, loser.access_keys);
  const ruled = (await decidedByPerson(tx, run.workspaceId, ids)).filter((one) => one.ruled);
  const has = ({ id }: Locked) => ruled.some((one) => one.id === id);
  const chosen = has(loser) && !(has(winner) && sameKeys(winner.access_keys, loser.access_keys));
  const retires = seen && !chosen;
  if (seen && chosen) {
    log.info('The dream settle keeps both: a person decided who sees the one that would go', {
      workspaceId: run.workspaceId,
      runId: run.id,
      memoryIds: [winner.id, loser.id],
    });
  }
  if (retires) {
    await carryChoice(tx, run.workspaceId, agentId, loser.id, winner.id);
    // As core's forget retires a memory (memories/forget.ts); a restore puts prior_status back.
    await tx.execute(sql`
      update memories set prior_status = status, status = 'retired', valid_to = now()
      where workspace_id = ${run.workspaceId} and id = ${loser.id}`);
    await tx.execute(sql`
      update memories set supersedes_id = ${loser.id}
      where workspace_id = ${run.workspaceId} and id = ${winner.id} and supersedes_id is null`);
  }
  let linked = false;
  if (!retires || outcome === 'newer_low') {
    const inserted = await tx.execute<{ id: string }>(sql`
      insert into memory_links (workspace_id, memory_id, other_id, type, created_by)
      values (${run.workspaceId}, least(${winner.id}::uuid, ${loser.id}::uuid),
              greatest(${winner.id}::uuid, ${loser.id}::uuid), 'contradicts', ${agentId})
      on conflict (memory_id, other_id, type) do nothing
      returning id`);
    linked = inserted.length > 0;
  }
  if (retires) {
    await recordAudit(tx, loopCaller(run.workspaceId, agentId, loser.on_behalf_of), {
      action: 'memory.settle',
      resourceKind: 'memory',
      resourceId: loser.id,
      detail: { runId: run.id, winner: winner.id, loser: loser.id },
    });
  }
  if (linked) {
    await recordAudit(tx, loopCaller(run.workspaceId, agentId, winner.on_behalf_of), {
      action: 'memory.link',
      resourceKind: 'memory',
      resourceId: winner.id,
      detail: { otherId: loser.id, type: 'contradicts' },
    });
  }
  return retires ? loser.id : null;
}

/**
 * One memory of the step: each group of its live neighbours (readGroup), less those the step has
 * looked at, is settled with it (settleAmong), counted in `count`, until one of them retires it.
 * Answers the verifier's wait, or null; a LoopWait goes up.
 */
async function examine(
  deps: LoopDeps,
  run: DreamRun,
  near: { modelId: string; floor: number; limit: number; minConfidence: number },
  id: string,
  seen: Set<string>,
  count: { settled: number },
): Promise<VerifierWait | null> {
  seen.add(id);
  const read = await withLoop(deps.db, run.workspaceId, (tx) => readGroup(tx, deps, run, id, near));
  if (!read) return null;
  for (const group of read.groups) {
    const offered = group.filter((other) => !seen.has(other.id));
    if (offered.length === 0) continue;
    const outcome = await settleAmong(deps, run, near.minConfidence, read.memory, offered);
    if (outcome === null) continue;
    if (typeof outcome !== 'string') return outcome;
    count.settled += 1;
    if (outcome === id) break;
  }
  return null;
}

/**
 * The memory offered with `offered` to the merge call, and a `corrects` pair settled once the
 * verifier supports the statement that would stay (settleCheck) at `minConfidence` or more;
 * anything else keeps both, logged with their ids. Answers the id of the memory it retired, or
 * null, or the verifier's wait.
 */
async function settleAmong(
  deps: LoopDeps,
  run: DreamRun,
  minConfidence: number,
  memory: Memory,
  offered: Memory[],
): Promise<string | VerifierWait | null> {
  // Only `corrects` counts here: `same` is mergeDuplicates'.
  const found = await compareStatements(deps, run.workspaceId, 'dream', memory, offered);
  const named = found.decision === 'corrects' ? found.id : null;
  if (!named) return null;
  const pair: [string, string] = [memory.id, named];
  const check = await withLoop(deps.db, run.workspaceId, (tx) => settleCheck(tx, deps, run, pair));
  if (!check) return null;
  const verdict = await verify(deps, run.workspaceId, check.input, check.chars);
  if (verdict.outcome === 'wait') return verdict;
  if (!supports(verdict, minConfidence)) {
    log.info('The dream settle keeps both: the verifier did not support it', {
      workspaceId: run.workspaceId,
      runId: run.id,
      memoryIds: pair,
      outcome: verdict.outcome,
    });
    return null;
  }
  const retired = await withLoop(deps.db, run.workspaceId, (tx, agentId) =>
    settlePair(tx, agentId, run, pair, check.keepId),
  );
  if (!retired) return null;
  // After the commit, as the loop merge does: the chunk job takes the loser's chunks out of the
  // index. A queue that fails is logged and the settle stands.
  try {
    await enqueueChunk(deps, {
      workspaceId: run.workspaceId,
      ownerKind: 'memory',
      ownerId: retired,
    });
  } catch (error) {
    log.warn('Could not queue chunking', { name: (error as Error).name });
  }
  return retired;
}

/**
 * The dream pass's contradiction step (D6, D12, D42), and the one place two saved memories meet
 * the source-of-truth ladder. In the run's place, the memories an agent restored and then those
 * saved after where the place's last pass stopped (toRead), at most `budget`, each go to the merge
 * call with its live neighbours there at mergeFloor or more (one the step already looked at is not
 * offered again, so a pair costs one call); a `corrects` pair is settled by ladderWinner once the
 * verifier supports the statement that stays (examine, D8, as the dream merge), and only linked
 * when somebody would lose a memory to one hidden from them (settlePair). Never a settle
 * unchecked: while the verifier would wait (no calibration, the cap, no endpoint) the step asks no
 * model, settles nothing and stores the point it would have started from, so a pass that ends done
 * skips no memory. Each pair commits on its own, and the models are called with no transaction
 * open. The budget, a wait for the model (LoopWait) or for the verifier and an aborted `signal`
 * end the step between two memories with what it settled so far, and it stores the last memory it
 * read on the run, so the next pass goes on after it; once it reads the newest it stores the run's
 * start (resume.ts). An embedder that fails throws LoopWait before it reads any, so the pass ends
 * waited, not done, and the next one reads the same memories; any other error goes up to the
 * pass. A memory that waits for its access check ends the step before it, as in the dream merge: it
 * could only be linked now, and read now it would never be read again (DEV-32614). Answers the pairs
 * settled (dream_runs.settled). Logs ids only.
 */
export async function settleContradictions(
  deps: LoopDeps,
  run: DreamRun,
  signal?: AbortSignal,
  budget = CONTRADICTIONS_PER_RUN,
): Promise<number> {
  const t = thresholds(deps.env);
  // Checked once up front, as the dream merge does; each verify call checks again.
  const verifier = await verifierCheck(deps, run.workspaceId);
  if (verifier.outcome === 'wait') {
    log.info('The dream settle waits for the verifier', {
      workspaceId: run.workspaceId,
      runId: run.id,
      reason: verifier.reason,
    });
    await withLoop(deps.db, run.workspaceId, async (tx) =>
      storePoint(tx, run, 'contradictions', await resumePoint(tx, run, 'contradictions')),
    );
    return 0;
  }
  const modelId = await embeddingModel(deps, run, 'The dream settle waits for the embedder');
  const limit = neighbourLimit(deps);
  const near = { modelId, floor: t.mergeFloor, limit, minConfidence: t.verifyMinConfidence };
  const { from, restored, next, room } = await withLoop(deps.db, run.workspaceId, async (tx) => {
    const from = await resumePoint(tx, run, 'contradictions');
    return { from, ...(await toRead(tx, run, from, budget)) };
  });
  const queue = [...restored.map((row) => ({ ...row, at: null })), ...next.slice(0, room)];
  const seen = new Set<string>();
  const count = { settled: 0 };
  const { last, stopped } = await walk(run, from, queue, {
    waits: 'The dream settle stops: the loop waits',
    ends: (memory) => signal?.aborted === true || memory.waits,
    async one(memory) {
      const wait = await examine(deps, run, near, memory.id, seen, count);
      if (!wait) return true;
      log.info('The dream settle stops: the verifier waits', {
        workspaceId: run.workspaceId,
        runId: run.id,
        reason: wait.reason,
      });
      return false;
    },
    point: (memory) => (memory.at === null ? null : { at: memory.at, id: memory.id }),
  });
  await withLoop(deps.db, run.workspaceId, (tx) =>
    // The budget can leave memories after the point, also when the walk read its whole queue.
    storePoint(tx, run, 'contradictions', stopped || next.length > room ? last : null),
  );
  return count.settled;
}
