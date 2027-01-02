import { type JobSender, log, queueFullSweep } from '@onebrain/core';
import { withWorkspaceWorker } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { V1_OVERHEAD } from '../crypto/aes.ts';
import { decryptField } from '../crypto/index.ts';
import type { WorkerDeps } from '../types.ts';

/**
 * The version of the context prefix; backfillContext rebuilds chunks of another. A new version also
 * needs a new index, with a new name and number, in place of chunks_stale_context_idx
 * (packages/db/sql/64-stale-context-index.sql), or staleChunks reads every chunk.
 */
export const CONTEXT_VERSION = 1;
/** How the embedded text of a file chunk starts. The full-text document leaves it out. */
export const CONTEXT_LEAD = 'Context: ';

/** What a chunk's context prefix is built from. Task 52 owns this type. */
export type ContextOwner = {
  kind: 'memory' | 'file_version';
  /** A file's path; a memory's folder path, or null for a memory with no folder. */
  path: string | null;
  /** A file's name; null takes the last part of its path. Unused for a memory. */
  title: string | null;
  /** A memory's kind; null reads as fact (memories.kind, planner's note 3). */
  memoryKind?: string | null;
};

const words = (text: string) =>
  text
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
    .join(' ');

/**
 * Where a chunk comes from, in words, with no model call: a file's name without extension and its
 * folder ("overview in clients acme"), or a memory's kind and folder. Words, not the path: Postgres
 * reads `notes/a.md` as one token no query word matches.
 */
export function contextWords(owner: ContextOwner): string {
  const path = owner.path ?? '';
  if (owner.kind === 'file_version') {
    const cut = path.lastIndexOf('/');
    const file = owner.title ?? path.slice(cut + 1);
    // A name that is all extension (".env") keeps it.
    const name = file.replace(/\.[^.]*$/, '') || file;
    const folder = cut === -1 ? '' : words(path.slice(0, cut));
    return [words(name), folder && `in ${folder}`].filter(Boolean).join(' ');
  }
  const folder = words(path);
  return [owner.memoryKind ?? 'fact', folder && `in ${folder}`].filter(Boolean).join(' ');
}

/**
 * The line put before a file chunk's text when it is embedded. Never stored in chunks.text_enc
 * (snippets and titles come from there), and never put before a memory's embedded text.
 */
export function contextPrefix(owner: ContextOwner): string {
  const said = contextWords(owner);
  return said ? `${CONTEXT_LEAD}${said}\n\n` : '';
}

/** The text a chunk's full-text document (chunks.search) is built from: the words, then the text. */
export function searchDocument(owner: ContextOwner, text: string): string {
  const said = contextWords(owner);
  return said ? `${said}\n\n${text}` : text;
}

/**
 * The text without a leading context line. The fake embedders hash what is left, so a fake vector
 * of a prefixed chunk equals the fake vector of its bare text.
 */
export function stripContext(text: string): string {
  if (!text.startsWith(CONTEXT_LEAD)) return text;
  const end = text.indexOf('\n\n');
  return end === -1 ? text : text.slice(end + 2);
}

/** How long one run works: pg-boss expires the chunk-context job after 15 minutes. */
const PASS_MS = 10 * 60_000;
/** Chunks one transaction rewrites at most. */
const BATCH = 500;

type Stale = {
  id: string;
  owner_kind: 'file_version' | 'memory';
  owner_id: string;
  lock_key: string;
  text_enc: Buffer;
  path: string | null;
  memory_kind: string | null;
  has_text: boolean;
};

/**
 * The next `limit` chunks of the workspace with another context version, by owner lock. The version
 * is written into the statement, not a parameter, so every plan matches the condition of
 * chunks_stale_context_idx and reads only stale chunks.
 */
export const staleChunks = (workspaceId: string, limit: number): SQL => sql`
  select c.id, c.owner_kind, c.owner_id, c.text_enc, n.path, m.kind as memory_kind,
         (case when c.owner_kind = 'file_version' then c.node_id else c.owner_id end)::text as lock_key,
         octet_length(c.text_enc) > ${V1_OVERHEAD} as has_text
  from chunks c
  left join nodes n on n.workspace_id = c.workspace_id and n.id = c.node_id
  left join memories m
    on c.owner_kind = 'memory' and m.workspace_id = c.workspace_id and m.id = c.owner_id
  where c.workspace_id = ${workspaceId}
    and c.context_version is distinct from ${sql.raw(String(CONTEXT_VERSION))}
  order by lock_key, c.id
  limit ${limit}`;

/**
 * Rebuilds in place every workspace's chunks of another context version, by owner, 500 a
 * transaction, at most 10 minutes; the next run goes on. A file chunk's vector is deleted so the fill
 * (embeddings/reembed.ts) embeds it with its context line; a memory keeps its vector; a blank marker
 * only gets the version. Takes the chunk job's advisory lock per owner (writeChunks), so no deadlock.
 * Workspaces with no active key are skipped. Answers how many owners it touched; logs nothing. When
 * it deleted a vector it queues a full sweep, as the chunks may be older than the 15-minute sweep
 * looks at.
 */
export async function backfillContext(
  deps: WorkerDeps & { queue?: JobSender | undefined },
): Promise<{ owners: number }> {
  const dropped = { vectors: 0 };
  const owners = await rebuildStale(deps, dropped);
  if (dropped.vectors > 0 && deps.queue) {
    try {
      await queueFullSweep(deps.queue);
    } catch (error) {
      // The nightly full sweep embeds them all the same.
      log.warn('Could not queue a full sweep', {
        name: error instanceof Error ? error.name : 'Error',
      });
    }
  }
  return { owners };
}

/** backfillContext's work: answers the owners it touched and counts the vectors it deleted. */
async function rebuildStale(deps: WorkerDeps, dropped: { vectors: number }): Promise<number> {
  const deadline = Date.now() + PASS_MS;
  const workspaces = await deps.db.execute<{ id: string }>(sql`select stier_workspaces() as id`);
  let owners = 0;
  for (const { id: workspaceId } of workspaces) {
    for (;;) {
      if (Date.now() >= deadline) return owners;
      const touched = await withWorkspaceWorker(deps.db, workspaceId, async (tx) => {
        const [key] = await tx.execute<{ state: string | null }>(
          sql`select lock_workspace_key() as state`,
        );
        if (key?.state !== 'active') return 0;
        const rows = await tx.execute<Stale>(staleChunks(workspaceId, BATCH));
        let lockKey: string | null = null;
        const seen = new Set<string>();
        for (const row of rows) {
          if (row.lock_key !== lockKey) {
            lockKey = row.lock_key;
            await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`);
          }
          seen.add(row.owner_id);
          // A chunk the chunk job replaced meanwhile is gone, and its successor already current.
          const fresh = sql`id = ${row.id} and context_version is distinct from ${CONTEXT_VERSION}`;
          if (!row.has_text) {
            await tx.execute(
              sql`update chunks set context_version = ${CONTEXT_VERSION} where ${fresh}`,
            );
            continue;
          }
          const text = await decryptField(
            tx,
            deps,
            workspaceId,
            'chunks.text_enc',
            row.id,
            row.text_enc,
          );
          const owner: ContextOwner = {
            kind: row.owner_kind,
            path: row.path,
            title: null,
            memoryKind: row.memory_kind,
          };
          const updated = await tx.execute(sql`
            update chunks set search = to_tsvector('english', ${searchDocument(owner, text)}),
                   context_version = ${CONTEXT_VERSION}
            where ${fresh} returning id`);
          if (row.owner_kind === 'file_version' && updated.length > 0) {
            const gone = await tx.execute(sql`
              delete from chunk_embeddings where workspace_id = ${workspaceId} and chunk_id = ${row.id}
              returning chunk_id`);
            dropped.vectors += gone.length;
          }
        }
        owners += seen.size;
        return rows.length;
      });
      if (touched < BATCH) break;
    }
  }
  return owners;
}
