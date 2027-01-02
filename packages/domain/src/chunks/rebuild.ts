import type { JobInserter } from '@onebrain/core';
import { type Tx, withWorkspaceWorker } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import type { WorkerDeps } from '../types.ts';
import { enqueueChunks } from './enqueue.ts';

/** A job that queues chunk jobs: the worker's connection and its queue. */
export type QueueDeps = WorkerDeps & { queue: JobInserter };
type OwnerKind = 'file_version' | 'memory';

/** How many owners one read of the rebuild lists. */
const PAGE = 1_000;
/** Owners whose chunks one transaction of deleteOrphans deletes: at most that many locks. */
const ORPHAN_BATCH = 500;
const NO_ID = '00000000-0000-0000-0000-000000000000';

// A memory `m` whose folder is not deleted (deleting a folder soft-deletes every folder under it).
const FOLDER_LIVE = sql`(m.folder_node_id is null or exists (
  select 1 from nodes f where f.workspace_id = m.workspace_id and f.id = m.folder_node_id
    and f.deleted_at is null))`;

// The owners search answers from: the current version of each live file, and each live memory.
// An archived memory is live here: it keeps its chunks for includeArchived (D10), as in index-owner.ts.
const LIVE: Record<OwnerKind, (workspaceId: string, after: string) => SQL> = {
  file_version: (workspaceId, after) => sql`
    select fv.id from file_versions fv
    join nodes n on n.workspace_id = fv.workspace_id and n.id = fv.node_id
      and fv.version = n.current_version
    where fv.workspace_id = ${workspaceId} and n.kind = 'file' and n.deleted_at is null
      and fv.id > ${after}
    order by fv.id limit ${PAGE}`,
  memory: (workspaceId, after) => sql`
    select m.id from memories m
    where m.workspace_id = ${workspaceId} and m.status in ('unreviewed', 'accepted', 'archived')
      and (m.valid_to is null or m.valid_to > now()) and ${FOLDER_LIVE} and m.id > ${after}
    order by m.id limit ${PAGE}`,
};

// A chunk `c` whose owner is not live any more. chunks.owner_id has no foreign key, so each match
// on it also matches workspace_id.
const ORPHAN = sql`not (
  (c.owner_kind = 'file_version' and exists (
    select 1 from file_versions fv
    join nodes n on n.workspace_id = fv.workspace_id and n.id = fv.node_id
    where fv.workspace_id = c.workspace_id and fv.id = c.owner_id
      and fv.version = n.current_version and n.kind = 'file' and n.deleted_at is null))
  or (c.owner_kind = 'memory' and exists (
    select 1 from memories m
    where m.workspace_id = c.workspace_id and m.id = c.owner_id
      and m.status in ('unreviewed', 'accepted', 'archived') and (m.valid_to is null or m.valid_to > now())
      and ${FOLDER_LIVE})))`;

const keyActive = async (tx: Tx, workspaceId: string) =>
  (
    await tx.execute<{ state: string }>(
      sql`select state from workspace_keys where workspace_id = ${workspaceId}`,
    )
  )[0]?.state === 'active';

/**
 * Rebuilds a workspace's index without emptying it: queues one bulk chunk job for each live owner,
 * read 1,000 at a time by id and queued in one insert a page (some 20 s for 100,000 owners), then
 * deletes the chunks whose owner is no longer live (deleteOrphans). Search keeps answering from the
 * rows in place while the jobs run; each job replaces its owner's chunks, or
 * skips an owner already current unless `force` (after a chunker change) says to redo it. Does
 * nothing for a workspace whose key is not active, or that does not exist. Stops between pages at
 * `signal`: the next rebuild deletes the orphans that are left.
 */
export async function rebuildIndex(
  deps: Pick<QueueDeps, 'db' | 'queue'>,
  workspaceId: string,
  options: { force?: boolean; signal?: AbortSignal } = {},
): Promise<{ owners: number; orphans: number }> {
  let owners = 0;
  for (const ownerKind of ['file_version', 'memory'] as const) {
    let after = NO_ID;
    for (;;) {
      if (options.signal?.aborted) return { owners, orphans: 0 };
      const page = await withWorkspaceWorker(deps.db, workspaceId, async (tx) =>
        (await keyActive(tx, workspaceId))
          ? (await tx.execute<{ id: string }>(LIVE[ownerKind](workspaceId, after))).map((r) => r.id)
          : null,
      );
      if (page === null) return { owners, orphans: 0 };
      await enqueueChunks(
        deps.queue,
        page.map((ownerId) => ({
          workspaceId,
          ownerKind,
          ownerId,
          ...(options.force ? { force: true as const } : {}),
        })),
      );
      owners += page.length;
      if (page.length < PAGE) break;
      after = page.at(-1) as string;
    }
  }
  return { owners, orphans: await deleteOrphans(deps, workspaceId, options.signal) };
}

/**
 * Lists the owners that are no longer live once, then deletes their chunks 500 owners a
 * transaction, embeddings first, and answers how many chunks. Each transaction first takes the
 * lock the chunk job takes on the file or memory (writeChunks, index-owner.ts), in the order the
 * context backfill takes them. A file's new version gives the chunks that did not change its own
 * id (clearChunks), and a delete that did not wait for that job could take them for good. Once it
 * has the lock, such a chunk is no longer the old owner's, and an owner that is live again by then
 * keeps its chunks (DEV-35000).
 */
async function deleteOrphans(
  deps: Pick<QueueDeps, 'db'>,
  workspaceId: string,
  signal: AbortSignal | undefined,
): Promise<number> {
  const found = await withWorkspaceWorker(deps.db, workspaceId, (tx) =>
    tx.execute<{ owner_id: string; lock_key: string }>(sql`
      select distinct c.owner_id,
             coalesce(case when c.owner_kind = 'file_version' then c.node_id end, c.owner_id)::text as lock_key
      from chunks c where c.workspace_id = ${workspaceId} and ${ORPHAN}
      order by lock_key, c.owner_id`),
  );
  let deleted = 0;
  for (let at = 0; at < found.length && !signal?.aborted; at += ORPHAN_BATCH) {
    const batch = found.slice(at, at + ORPHAN_BATCH);
    const keys = [...new Set(batch.map((row) => row.lock_key))];
    // Both kinds by name, so that chunks_owner_unique finds the owners.
    const orphans = sql`c.workspace_id = ${workspaceId}
      and c.owner_kind in ('file_version', 'memory')
      and c.owner_id = any (${`{${batch.map((row) => row.owner_id).join(',')}}`}::uuid[])
      and ${ORPHAN}`;
    deleted += await withWorkspaceWorker(deps.db, workspaceId, async (tx) => {
      await tx.execute(sql`
        select pg_advisory_xact_lock(hashtextextended(key, 0))
        from unnest(${`{${keys.join(',')}}`}::text[]) as key`);
      // An array, not a join: with "in (select ...)" Postgres, on its default settings, reads all of
      // chunk_embeddings for every batch. This looks each chunk up in chunk_embeddings_unique.
      await tx.execute(sql`
        delete from chunk_embeddings where workspace_id = ${workspaceId}
          and chunk_id = any (array(select c.id from chunks c where ${orphans}))`);
      return (await tx.execute(sql`delete from chunks c where ${orphans} returning c.id`)).length;
    });
  }
  return deleted;
}
