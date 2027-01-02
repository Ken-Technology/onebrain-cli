import { log } from '@onebrain/core';
import { type Tx, withLoop } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { comparedBy, seenByAll, seenByAllWith } from '../access-rules/compare.ts';
import type { AccessKeys } from '../access-rules/index.ts';
import { recordAudit } from '../audit/record.ts';
import { decryptField } from '../crypto/index.ts';
import { EMBEDDING_DIMENSIONS, errorText } from '../embeddings/remote.ts';
import { loadLoopState, loopCaller } from '../loop/guard.ts';
import type { VerifyInput } from '../loop/prompts/verify.ts';
import { type Thresholds, thresholds } from '../loop/thresholds.ts';
import { tierOf } from '../salience/tier.ts';
import { MORE_LISTS, nearestSaid, vectorsIn, WALK_BEFORE } from '../search/query.ts';
import type { LoopDeps, VerifyState } from '../types.ts';
import { type Verdict, verifierCheck, verify } from './call.ts';

/** The passages the verifier reads beside a memory's own quotes (planner: "up to 5"). */
const MAX_PASSAGES = 5;
/** Nearest chunks looked at before the floor and the permission filter, as targetsFor does. */
const NEAREST = 50;
/**
 * A place with at most this many trusted memories (tier 1 to 3) has them all read, about 13 buffers
 * each. In a larger one the nearest are asked for (nearestSaid): from the lists once they are there;
 * until then by a walk of the graph, which gives up after 20,000 vectors (about 200,000 buffers), or by
 * a read of the whole folder, as the planner chooses.
 */
const EXACT_MAX = 5_000;
const DAY_MS = 86_400_000;

type Job = { workspaceId: string; memoryId: string };
type Row = {
  id: string;
  text_enc: Buffer;
  verify_state: VerifyState | null;
  verified_at: string | null; // a raw read answers a timestamptz as text
  source_tier: number | null;
  folder_node_id: string | null;
  owner_principal_id: string | null;
  folder_path: string | null;
  shared_folder: string | null;
  private_owner: string | null;
  compared_by: AccessKeys;
};
type Embedded = { vector: number[]; modelId: string };
type Stored = { model_id: string; embedding: string };
type Passage = { text: string; distance: number; key: string };
type Next = { state: VerifyState; confidence: number | null; settled: boolean };

const live = sql`m.status in ('unreviewed', 'accepted') and m.valid_to is null`;

/**
 * Whether this row is the verifier's to check now: waiting for its first check or at the cap, or of
 * tier 4 or higher and not checked in the last verifyUseDays days. Never a row with no tier yet: a
 * person's memory checked as tier 4 before it gets one would keep a cap the verifier never looks at
 * again.
 */
function isDue(
  row: { verifyState: VerifyState | null; verifiedAt: string | null; sourceTier: number | null },
  now: Date,
  t: Thresholds,
): boolean {
  if (row.sourceTier === null) return false;
  if (row.verifyState === 'waiting' || row.verifyState === 'capped') return true;
  if (tierOf({ sourceTier: row.sourceTier }) < 4) return false;
  return (
    row.verifiedAt === null ||
    new Date(row.verifiedAt).getTime() < now.getTime() - t.verifyUseDays * DAY_MS
  );
}

/**
 * What a verdict makes of the row, or null to leave it. A confident answer is the model's yes or no;
 * an unsure or wrong one settled nothing (no_evidence). For a memory, only a quote that contradicts
 * it gives a confident no: passages that say nothing come back at confidence 0, so a new fact next to
 * a silent file is no_evidence. The cap makes `capped` only of a row waiting for its first check. An
 * endpoint or calibration wait leaves the row.
 */
function nextState(
  verdict: Verdict,
  current: VerifyState | null,
  minConfidence: number,
): Next | null {
  if (verdict.outcome === 'answered') {
    if (verdict.confidence < minConfidence) {
      return { state: 'no_evidence', confidence: verdict.confidence, settled: true };
    }
    const state = verdict.supported ? 'supported' : 'unsupported';
    return { state, confidence: verdict.confidence, settled: true };
  }
  if (verdict.outcome === 'bad_answer') {
    return { state: 'no_evidence', confidence: null, settled: true };
  }
  if (verdict.reason === 'cap' && current === 'waiting') {
    return { state: 'capped', confidence: null, settled: false };
  }
  return null;
}

/**
 * Checks one memory an agent saved or someone was shown, and records the state: the statement against
 * its evidence quotes and up to 5 nearest passages that every reader of the memory may read. Nothing
 * to compare against is `no_evidence` without a call (a re-check keeps its verdict: record). Only
 * where the loop is on; elsewhere the row stays `waiting`. The model's reason is never kept. While
 * the verifier has to wait (verifierCheck) it reads, decrypts and embeds nothing and records only
 * what the wait makes of the row, so at the cap a first check becomes `capped` (confidence 0.4) and
 * the tick queues it again once there is room (loop/tick/queue-checks.ts).
 */
export async function verifyMemory(deps: LoopDeps, job: Job): Promise<void> {
  // The loop's state and the room under the cap, one read for the job (DEV-17157).
  const state = await loadLoopState(deps, job.workspaceId, { room: true });
  if (!state) return;
  const t = thresholds(deps.env);
  // The cap check of the one call below, when there is something to compare: verify checks the
  // loop and the endpoint again, and not the cap (DEV-16060).
  const check = await verifierCheck(deps, job.workspaceId, { state });
  if (check.outcome === 'wait') {
    await record(deps, job, t, check, null);
    return;
  }

  const loaded = await withLoop(deps.db, job.workspaceId, async (tx) => {
    const [row] = await tx.execute<Row>(sql`
      select m.id, m.text_enc, m.verify_state, m.verified_at, m.source_tier, m.folder_node_id,
             m.owner_principal_id, ${comparedBy} as compared_by,
             f.path as folder_path,
             case when f.visibility = 'workspace' then f.id end as shared_folder,
             case when m.folder_node_id is null then m.owner_principal_id
                  when f.visibility = 'private' then f.owner_principal_id end as private_owner
      from memories m
      left join nodes f
        on f.workspace_id = m.workspace_id and f.id = m.folder_node_id and f.deleted_at is null
      where m.workspace_id = ${job.workspaceId} and m.id = ${job.memoryId} and ${live}`);
    if (
      !row ||
      !isDue(
        { verifyState: row.verify_state, verifiedAt: row.verified_at, sourceTier: row.source_tier },
        deps.now(),
        t,
      )
    )
      return null;
    const text = await decryptField(
      tx,
      deps,
      job.workspaceId,
      'memories.text_enc',
      row.id,
      row.text_enc,
    );
    const evidence = await tx.execute<{ id: string; quote_enc: Buffer }>(sql`
      select id, quote_enc from memory_evidence
      where workspace_id = ${job.workspaceId} and memory_id = ${row.id} order by created_at, id`);
    const quotes: string[] = [];
    for (const quote of evidence) {
      quotes.push(
        await decryptField(
          tx,
          deps,
          job.workspaceId,
          'memory_evidence.quote_enc',
          quote.id,
          quote.quote_enc,
        ),
      );
    }
    // The chunk job embeds a memory's bare text, so its vector is the one the check needs.
    const vectors = await tx.execute<Stored>(sql`
      select e.model_id, e.embedding::text as embedding
      from chunks c
      join chunk_embeddings e on e.workspace_id = c.workspace_id and e.chunk_id = c.id
      where c.workspace_id = ${job.workspaceId} and c.owner_kind = 'memory' and c.owner_id = ${row.id}
        and e.embedding is not null`);
    return { row, text, quotes, vectors };
  });
  if (!loaded) return;

  const embedded = await embed(deps, job, loaded.text, loaded.vectors);
  if (!embedded) return; // the row stays as it is; the tick queues it again once someone was shown it

  const passages = await withLoop(deps.db, job.workspaceId, (tx) =>
    nearest(tx, deps, job.workspaceId, loaded.row, embedded),
  );
  // Every passage is a quote of the one claim: the verifier counts only quotes as support.
  const quotes = [...loaded.quotes, ...passages];
  let verdict: Verdict | null = null;
  if (quotes.length > 0) {
    const input: VerifyInput = {
      subject: 'memory',
      path: loaded.row.folder_path,
      claims: [{ claim: loaded.text, quotes }],
      context: [],
    };
    const chars = loaded.text.length + quotes.reduce((n, quote) => n + quote.length, 0);
    verdict = await verify(deps, job.workspaceId, input, chars, check);
  }
  await record(deps, job, t, verdict, loaded.row.compared_by);
}

/**
 * Records what the verdict makes of the row, in its own transaction, when the row is still live and
 * due; null is nothing to compare against. A re-check that settles nothing keeps a supported or
 * unsupported state and confidence and renews only verified_at, so a memory whose nearby passages
 * changed is not demoted. `comparedWith` are the keys compared by, null when nothing was read. When
 * someone who may see the memory now could not see all of that, the verdict would tell them of it: it
 * is dropped and the row waits.
 */
async function record(
  deps: LoopDeps,
  job: Job,
  t: Thresholds,
  verdict: Verdict | null,
  comparedWith: AccessKeys,
): Promise<void> {
  await withLoop(deps.db, job.workspaceId, async (tx, agentId) => {
    const [now] = await tx.execute<{
      verify_state: VerifyState | null;
      verified_at: string | null;
      source_tier: number | null;
      verifier_confidence: number | null;
      compared_by: AccessKeys;
    }>(sql`
      select m.verify_state, m.verified_at, m.source_tier, m.verifier_confidence,
             ${comparedBy} as compared_by
      from memories m
      where m.workspace_id = ${job.workspaceId} and m.id = ${job.memoryId} and ${live}
      for update`);
    // Forgotten, retired or settled by another job since it was read: nothing to record.
    if (
      !now ||
      !isDue(
        { verifyState: now.verify_state, verifiedAt: now.verified_at, sourceTier: now.source_tier },
        deps.now(),
        t,
      )
    )
      return;
    if (!seenByAll(comparedWith, now.compared_by)) return;
    const found: Next | null = verdict
      ? nextState(verdict, now.verify_state, t.verifyMinConfidence)
      : { state: 'no_evidence', confidence: null, settled: true };
    if (!found) return;
    const was = now.verify_state;
    const next: Next =
      found.state === 'no_evidence' && (was === 'supported' || was === 'unsupported')
        ? { state: was, confidence: now.verifier_confidence, settled: true }
        : found;
    if (next.settled) {
      await tx.execute(sql`
        update memories
        set verify_state = ${next.state}, verified_at = ${deps.now().toISOString()}::timestamptz,
            verifier_confidence = ${next.confidence}
        where workspace_id = ${job.workspaceId} and id = ${job.memoryId}`);
    } else {
      await tx.execute(sql`
        update memories set verify_state = ${next.state}
        where workspace_id = ${job.workspaceId} and id = ${job.memoryId}`);
    }
    await recordAudit(tx, loopCaller(job.workspaceId, agentId), {
      action: 'memory.verify',
      resourceKind: 'memory',
      resourceId: job.memoryId,
      detail: { state: next.state, confidence: next.confidence },
    });
  });
}

/**
 * The memory's vector under the workspace's model: the stored one, else (no chunk yet, a refused
 * text, or only another model's) its text as the embedder gives it. Null when the embedder fails.
 */
async function embed(
  deps: LoopDeps,
  job: Job,
  text: string,
  vectors: Stored[],
): Promise<Embedded | null> {
  try {
    const embedder = await deps.embedder(job.workspaceId);
    const stored = vectors.find((v) => v.model_id === embedder.modelId);
    if (stored) {
      return { vector: JSON.parse(stored.embedding) as number[], modelId: embedder.modelId };
    }
    const vector = await embedder.embed(text, 'document');
    if (vector.length !== EMBEDDING_DIMENSIONS) {
      throw new Error('The embedder did not answer 1,024 numbers');
    }
    return { vector, modelId: embedder.modelId };
  } catch (error) {
    log.warn('The memory verifier waits for the embedder', {
      workspaceId: job.workspaceId,
      error: errorText(error),
    });
    return null;
  }
}

/**
 * Up to MAX_PASSAGES texts nearest to the memory, at targetFloor or more: chunks of current live
 * files and live tier 1 to 3 memories in exactly its place, only ones every reader of the memory
 * reads, as the verdict shows on the memory. A memory whose folder is gone gets no file passage.
 */
async function nearest(
  tx: Tx,
  deps: LoopDeps,
  workspaceId: string,
  row: Row,
  embedded: Embedded,
): Promise<string[]> {
  const t = thresholds(deps.env);
  const point = sql`${`[${embedded.vector.join(',')}]`}::halfvec(1024)`;
  const max = 1 - t.targetFloor;
  await tx.execute(sql`select set_config('hnsw.iterative_scan', 'relaxed_order', true)`);
  const found: Passage[] = [];

  // Every reader of the memory reads the file: a verdict must not tell them what they cannot read.
  const readable: SQL | null = row.private_owner
    ? sql`owner_can_read(${row.private_owner}::uuid, n.id)`
    : row.shared_folder
      ? sql`readers_of(${row.shared_folder}::uuid) <@ readers_of(n.id)`
      : null;
  if (readable) {
    // The walk is the HNSW index over file chunks, the chunk's checks one lateral probe per walked
    // row, as targetsFor's (306-file-chunk-index.sql).
    const files = await tx.execute<{ id: string; text_enc: Buffer; distance: number }>(sql`
      with near as materialized (
        select f.id, f.text_enc, f.node_id, e.embedding <=> ${point} as distance
        from chunk_embeddings e
        cross join lateral (
          select c.id, c.text_enc, c.node_id from chunks c
          join nodes n on n.workspace_id = c.workspace_id and n.id = c.node_id
          join file_versions fv on fv.workspace_id = c.workspace_id and fv.id = c.owner_id
          where c.workspace_id = e.workspace_id and c.id = e.chunk_id
            and c.owner_kind = 'file_version' and n.kind = 'file'
            and n.deleted_at is null and fv.version = n.current_version
          offset 0
        ) f
        where e.workspace_id = ${workspaceId} and e.model_id = ${embedded.modelId} and e.file_chunk
        order by distance
        limit ${sql.raw(String(NEAREST))}
      )
      select near.id, near.text_enc, near.distance::real as distance
      from near join nodes n on n.workspace_id = ${workspaceId} and n.id = near.node_id
      where near.distance <= ${max} and ${readable}
      order by near.distance, near.id
      limit ${sql.raw(String(MAX_PASSAGES))}`);
    for (const chunk of files) {
      const text = await decryptField(
        tx,
        deps,
        workspaceId,
        'chunks.text_enc',
        chunk.id,
        chunk.text_enc,
      );
      found.push({ text, distance: Number(chunk.distance), key: `c:${chunk.id}` });
    }
  }

  // Exactly the memory's place, as merge.ts's inPlace: the loop role's policies stop at the workspace.
  const place = row.folder_node_id
    ? sql`m.folder_node_id = ${row.folder_node_id}`
    : sql`(m.folder_node_id is null and m.owner_principal_id = ${row.owner_principal_id})`;
  // Said once for the reads below, so a filter on who may see a memory reaches both ways of finding
  // the nearest. Only the tiers are said in two ways, for the same rows (a tier is null or 1 to 6).
  const trusted = (tiers: SQL) =>
    sql`${tiers} and ${place} and ${seenByAllWith(sql`m.access_keys`, row.compared_by)}`;
  // The count and the exact read say the predicate of memories_trusted_place_idx in its own words
  // (366-memories-trusted-place.sql). The walk must not: the planner would read a place of any size
  // through that index.
  const indexed = trusted(sql`coalesce(m.source_tier, 4) <= 3`);
  const [count] = await tx.execute<{ n: number }>(sql`
    select count(*)::int as n from (
      select 1 from memories m
      where m.workspace_id = ${workspaceId} and ${live} and ${indexed}
      limit ${sql.raw(String(EXACT_MAX + 1))}
    ) t`);
  type Near = { id: string; text_enc: Buffer; distance: number };
  const answer = (from: SQL) => sql`
    select id, text_enc, distance::real as distance from ${from}
    where distance <= ${max}
    order by distance + 0, id
    limit ${sql.raw(String(MAX_PASSAGES))}`;
  // `offset 0` keeps the vectors a probe per memory, never a walk or a read of the whole table.
  const memories =
    Number(count?.n) <= EXACT_MAX
      ? await tx.execute<Near>(sql`with place as materialized (
      select m.id, m.text_enc from memories m
      where m.workspace_id = ${workspaceId} and ${live} and m.id <> ${row.id} and ${indexed}
      limit ${sql.raw(String(EXACT_MAX))}
    ), near as materialized (
      select p.id, p.text_enc, v.distance from place p
      cross join lateral (
        select e.embedding <=> ${point} as distance
        from chunks c
        join chunk_embeddings e on e.workspace_id = c.workspace_id and e.chunk_id = c.id
        where c.workspace_id = ${workspaceId} and c.owner_kind = 'memory' and c.owner_id = p.id
          and e.model_id = ${embedded.modelId} and e.embedding is not null
        offset 0
      ) v
    )
    ${answer(sql`near`)}`)
      : await nearestSaid<Near>(
          tx,
          {
            from: point,
            columns: sql`m.id, m.text_enc`,
            rows: sql`
      join chunks c on c.workspace_id = e.workspace_id and c.id = e.chunk_id
      join memories m on m.workspace_id = c.workspace_id and m.id = c.owner_id
      where e.workspace_id = ${workspaceId} and e.model_id = ${embedded.modelId}
        and c.owner_kind = 'memory' and ${live}
        and m.id <> ${row.id} and ${trusted(sql`m.source_tier between 1 and 3`)}`,
            own: vectorsIn({
              folderNodeId: row.folder_node_id,
              ownerPrincipalId: row.owner_principal_id,
            }),
            lists: MORE_LISTS.verifier,
            limit: NEAREST,
            answer: answer(sql`nearest`),
          },
          WALK_BEFORE.efSearch,
        );
  for (const memory of memories) {
    const text = await decryptField(
      tx,
      deps,
      workspaceId,
      'memories.text_enc',
      memory.id,
      memory.text_enc,
    );
    found.push({ text, distance: Number(memory.distance), key: `m:${memory.id}` });
  }
  return found
    .sort((x, y) => x.distance - y.distance || x.key.localeCompare(y.key))
    .slice(0, MAX_PASSAGES)
    .map((passage) => passage.text);
}
