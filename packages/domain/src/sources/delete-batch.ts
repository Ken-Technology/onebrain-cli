import { type Caller, type Tx, withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { idNotFound } from '../access/hints.ts';
import { assertCanWrite } from '../access/index.ts';
import { accessRulesActive } from '../access-rules/active.ts';
import { keyPaused, requirePath, requireScope } from '../agents/scopes.ts';
import { recordAudit } from '../audit/record.ts';
import { assertKeyActive } from '../crypto/index.ts';
import { DomainError } from '../errors.ts';
import { countGuardEvent } from '../files/guard.ts';
import { uuids } from '../loop/uuids.ts';
import { isUuid } from '../memories/shape.ts';
import type { Ctx } from '../types.ts';
import { queueVerify } from '../verify/queue.ts';
import { leftWaiting } from './delete.ts';

const notFound = () => idNotFound('No such import batch');

/**
 * Sources deleted per transaction. delete_source holds the dedupe lock of every memory a source
 * supports and the chunk lock of every memory it deletes until commit: a whole batch in one
 * transaction would fill the shared lock table (about 3,500 sources at default settings) and hold
 * its row locks for a minute.
 */
export const BATCH_CHUNK = 200;

/**
 * Sources one call deletes at most (DEV-17153): ten chunks, about 9 seconds at a measured 4.5 ms
 * a source, so a call ends well inside a proxy's request limit. A larger batch takes more calls:
 * each answers how many are left.
 */
export const BATCH_LIMIT = 2_000;

type Counts = { sources: number; memories: number };
type Chunk = Counts & { waiting: string[] };

/**
 * DELETE sources?batch=: the sources one import run saved, and every memory only they supported.
 * A run's sources are the import sources with that batch_id (onebrain import makes one uuid per
 * run; source_items_batch_idx). Only the ones the caller can see (source_items_app) count; none,
 * or a batch that is not a uuid, answers 404. One the caller may not write answers 403 and nothing
 * is deleted: that check covers the whole visible batch. A call deletes the first `limit`
 * (BATCH_LIMIT) of them in id order and answers how many are left (`remaining`, as read at its
 * start), so no call runs past a proxy's request limit and its caller calls again until none is
 * left (DEV-17153). An agent key counts one large-deletion guard event per source the call is
 * about to delete before it deletes any, as deleteSource counts one; the event that pauses the key
 * commits the pause and deletes nothing. Those checks run in the first transaction. Then the
 * sources are deleted by delete_source, under its checks and its "no source left" rule
 * (236-stier-source-delete.sql), BATCH_CHUNK per transaction, the first chunk in the checks'
 * transaction. Each chunk records one source.delete event with the batch and its counts, and no
 * resource id. A call that fails keeps the chunks it committed; the sources left keep their
 * batch_id, so calling it again deletes the rest. Only the sources a call deleted are counted:
 * when another call deleted all of them first and none is left, it answers 404, as deleteSource
 * does. While the workspace has an active access rule, `memories` counts only the ones the caller
 * could read: the rest go too, and only the audit event says how many went.
 */
export async function deleteSourceBatch(
  ctx: Ctx,
  caller: Caller,
  input: { batch: string },
  options: { limit?: number } = {},
): Promise<Counts & { remaining: number }> {
  requireScope(caller, 'write');
  if (!isUuid(input.batch)) {
    throw notFound();
  }
  const counted = caller.kind === 'agent' && caller.keyId !== undefined;
  const limit = options.limit ?? BATCH_LIMIT;
  let ids: string[] = [];
  let remaining = 0;
  const first = await withPrincipal(
    ctx.db,
    caller,
    async (tx): Promise<{ pausedAt: string } | Chunk> => {
      // First, so a refused call is not counted (as deleteSource).
      await assertKeyActive(tx, caller.workspaceId);
      const rows = await tx.execute<{
        id: string;
        folder_node_id: string | null;
        path: string | null;
      }>(sql`
        select s.id, s.folder_node_id, n.path
          from source_items s
          left join nodes n on n.workspace_id = s.workspace_id and n.id = s.folder_node_id
         where s.workspace_id = ${caller.workspaceId} and s.kind = 'import'
           and s.batch_id = ${input.batch}::uuid
         order by s.id`);
      const seen = rows.filter((row) => {
        try {
          requirePath(caller, row.path ?? '');
          return true;
        } catch (error) {
          // A key limited to a path prefix does not see what lies outside it.
          if (error instanceof DomainError && error.code === 'insufficient_scope') return false;
          throw error;
        }
      });
      if (seen.length === 0) {
        throw notFound();
      }
      for (const folder of new Set(seen.map((row) => row.folder_node_id))) {
        if (folder) await assertCanWrite(tx, caller, folder);
      }
      ids = seen.slice(0, limit).map((row) => row.id);
      remaining = seen.length - ids.length;
      if (counted) {
        for (const _ of ids) {
          const pausedAt = await countGuardEvent(tx, caller);
          if (pausedAt) return { pausedAt };
        }
      }
      const done = await deleteChunk(tx, caller, input.batch, ids.slice(0, BATCH_CHUNK), counted);
      if (done.sources === 0 && ids.length <= BATCH_CHUNK && remaining === 0) {
        throw notFound(); // deleted by someone else since the read; the guard count rolls back
      }
      return done;
    },
  );
  if ('pausedAt' in first) {
    throw keyPaused(first.pausedAt);
  }
  let { sources, memories } = first;
  for (const id of first.waiting) await queueVerify(ctx, caller.workspaceId, id);
  for (let at = BATCH_CHUNK; at < ids.length; at += BATCH_CHUNK) {
    const chunk = ids.slice(at, at + BATCH_CHUNK);
    const done = await withPrincipal(ctx.db, caller, async (tx) => {
      await assertKeyActive(tx, caller.workspaceId);
      return deleteChunk(tx, caller, input.batch, chunk, counted);
    });
    sources += done.sources;
    memories += done.memories;
    for (const id of done.waiting) await queueVerify(ctx, caller.workspaceId, id);
  }
  if (sources === 0 && remaining === 0) {
    throw notFound();
  }
  return { sources, memories, remaining };
}

/**
 * delete_source on each id, in order, and one source.delete event for the ones it deleted. A
 * source another call deleted since the read answers no row and is not counted. `waiting`: the
 * memories the deletes left waiting for their check, to queue once the chunk commits (task 145).
 * `memories` is what the caller may be told, the event what went.
 */
async function deleteChunk(
  tx: Tx,
  caller: Caller,
  batch: string,
  ids: string[],
  counted: boolean,
): Promise<Chunk> {
  let sources = 0;
  let quotes = 0;
  let memories = 0;
  const waiting: string[] = [];
  const shown = (await accessRulesActive(tx)) ? await supportedBy(tx, caller, ids) : null;
  for (const id of ids) {
    const [deleted] = await tx.execute<{ quotes: number; memories: number }>(
      sql`select quote_count as quotes, memory_count as memories from delete_source(${id}::uuid)`,
    );
    if (!deleted) continue;
    sources += 1;
    quotes += deleted.quotes;
    memories += deleted.memories;
    waiting.push(...(await leftWaiting(tx)));
  }
  if (sources > 0) {
    await recordAudit(tx, caller, {
      action: 'source.delete',
      resourceKind: 'source',
      detail: {
        kind: 'import',
        batch,
        sources,
        quotes,
        memories,
        ...(counted ? { guard: 'delete', keyId: caller.keyId } : {}),
      },
    });
  }
  if (shown) memories = shown.length - (await stillThere(tx, caller, shown));
  return { sources, memories, waiting };
}

/** The memories these sources support, their own or by a quote, that the caller may read. */
async function supportedBy(tx: Tx, caller: Caller, sourceIds: string[]): Promise<string[]> {
  const rows = await tx.execute<{ id: string }>(sql`
    select m.id from memories m
     where m.workspace_id = ${caller.workspaceId} and m.source_item_id = any (${uuids(sourceIds)})
    union
    select e.memory_id from memory_evidence e
     where e.workspace_id = ${caller.workspaceId} and e.source_item_id = any (${uuids(sourceIds)})`);
  return rows.map((row) => row.id);
}

async function stillThere(tx: Tx, caller: Caller, memoryIds: string[]): Promise<number> {
  const [row] = await tx.execute<{ n: number }>(sql`
    select count(*)::int as n from memories
     where workspace_id = ${caller.workspaceId} and id = any (${uuids(memoryIds)})`);
  return row?.n ?? 0;
}
