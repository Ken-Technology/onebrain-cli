import type { Env } from '@onebrain/core';
import type { Tx } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { localModelId } from '../embeddings/settings.ts';
import type { LoopDeps } from '../types.ts';
import { thresholds } from './thresholds.ts';

/** The nearest file chunks one memory's search ranks before it groups them by file, as search does (search/query.ts). */
const NEAREST_CHUNKS = 50;
const SKILL_FILE = 'SKILL.md';

/**
 * The workspace's embedding model, the one its chunk_embeddings rows carry or are being
 * re-embedded to, and whether a re-embed is running. No settings row: the server's local model, as
 * workspaceModelId in embeddings/settings.ts says. Reads the transaction's workspace without a
 * lock (the loop role may only select here): call it inside withLoop.
 */
export async function embeddingModel(
  tx: Tx,
  env: Pick<Env, 'EMBEDDINGS'>,
): Promise<{ modelId: string; reindexing: boolean }> {
  const [row] = await tx.execute<{ model_id: string; reindexing: boolean }>(sql`
    select model_id, reindexing from embedding_settings
    where workspace_id = (select app_workspace_id())`);
  return { modelId: row?.model_id ?? localModelId(env), reindexing: row?.reindexing ?? false };
}

/**
 * The files and skills one memory bears on, nearest first: at most targetsPerMemory nodes whose
 * current version has a chunk at cosine similarity targetFloor or more to the memory's vector,
 * among the nodes the memory may feed. The score is that similarity.
 *
 * - A shared memory (its folder is not under me/) gets a node only when may_feed says every reader
 *   of the node reads the folder (73-readers-of.sql), and never a node under anyone's me/.
 * - A private memory (no folder, or a folder under me/) gets the nodes its person can read
 *   (owner_can_read): their own me/ and the shared files they read. What it feeds becomes a
 *   proposal only that person sees.
 * - Inside a skill only the skill's own SKILL.md. Never a deleted file, a file under a deleted
 *   folder (the two functions answer no), or a file whose chunks are not of its current version.
 * - Never a node an admin locked for the loop, or one under a locked folder (loop_locked,
 *   87-loop-lock.sql): the memory gets its next-nearest file instead.
 *
 * Empty when the memory has no vector of the workspace's current model, or its folder is deleted.
 * It does not look at the memory's status or age: callers pick the memories. Reads only; call it
 * inside withLoop. Answers ids and scores; the memory's vector goes back to Postgres and nowhere else.
 */
export async function targetsFor(
  tx: Tx,
  deps: LoopDeps,
  memoryId: string,
): Promise<{ nodeId: string; score: number }[]> {
  const t = thresholds(deps.env);
  const { modelId } = await embeddingModel(tx, deps.env);
  const [memory] = await tx.execute<{
    vector: string;
    workspace_id: string;
    shared_folder: string | null;
    private_owner: string | null;
  }>(sql`
    select e.embedding::text as vector, m.workspace_id,
           case when f.visibility = 'workspace' then f.id end as shared_folder,
           case when m.folder_node_id is null then m.owner_principal_id
                when f.visibility = 'private' then f.owner_principal_id end as private_owner
    from memories m
    join chunks c on c.workspace_id = m.workspace_id and c.owner_kind = 'memory' and c.owner_id = m.id
    join chunk_embeddings e on e.workspace_id = c.workspace_id and e.chunk_id = c.id
    left join nodes f
      on f.workspace_id = m.workspace_id and f.id = m.folder_node_id and f.deleted_at is null
    where m.workspace_id = (select app_workspace_id()) and m.id = ${memoryId}
      and e.model_id = ${modelId} and e.embedding is not null
    order by c.ordinal
    limit 1`);
  if (!memory) return [];
  // Who may be paired with what: the one place for it. A folder that is gone gives neither column.
  const allowed = memory.private_owner
    ? sql`owner_can_read(${memory.private_owner}::uuid, n.id)`
    : memory.shared_folder
      ? sql`n.visibility = 'workspace' and may_feed(${memory.shared_folder}::uuid, null::uuid, n.id)`
      : null;
  if (!allowed) return [];

  // As search does: the HNSW index keeps walking until 50 rows pass the filters. The walk is the
  // index over file chunks (e.file_chunk, 306-file-chunk-index.sql), and the chunk's checks sit in a
  // lateral subquery that `offset 0` keeps one probe per walked row: as plain joins the planner
  // started from every current file chunk instead, probed each one's vector and sorted them all.
  // The workspace comes as a value, not only from the policy: then the planner prices it by its own
  // share of the table. From the policy alone it takes an average workspace, and with many of them
  // that looks small enough to read every file vector of this one instead (DEV-33592). It holds
  // while Postgres plans for the values it is given: a prepared statement's generic plan does not.
  await tx.execute(sql`select set_config('hnsw.iterative_scan', 'relaxed_order', true)`);
  const rows = await tx.execute<{ node_id: string; score: number }>(sql`
    with near as materialized (
      select f.node_id, e.embedding <=> ${memory.vector}::halfvec(1024) as distance
      from chunk_embeddings e
      cross join lateral (
        select c.node_id from chunks c
        join nodes n on n.workspace_id = c.workspace_id and n.id = c.node_id
        join file_versions fv on fv.workspace_id = c.workspace_id and fv.id = c.owner_id
        where c.workspace_id = e.workspace_id and c.id = e.chunk_id
          and c.owner_kind = 'file_version' and n.kind = 'file'
          and n.deleted_at is null and fv.version = n.current_version
        offset 0
      ) f
      where e.workspace_id = ${memory.workspace_id} and e.file_chunk and e.model_id = ${modelId}
      order by distance
      limit ${sql.raw(String(NEAREST_CHUNKS))}
    ),
    best as (select node_id, 1 - min(distance) as score from near group by node_id)
    select b.node_id, b.score::real as score
    from best b
    join nodes n on n.workspace_id = (select app_workspace_id()) and n.id = b.node_id
    where b.score >= ${t.targetFloor}
      and not exists (
        select 1 from nodes s
        where s.workspace_id = n.workspace_id and s.id = any (n.ancestors) and s.kind = 'skill'
          and not (n.name = ${SKILL_FILE} and s.id = n.parent_id))
      and ${allowed}
      and not loop_locked(n.id)
    order by b.score desc, b.node_id
    limit ${t.targetsPerMemory}`);
  return rows.map((row) => ({ nodeId: row.node_id, score: Number(row.score) }));
}
