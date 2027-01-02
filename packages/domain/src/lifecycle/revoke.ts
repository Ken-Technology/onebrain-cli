import { QUEUES, sendJob } from '@onebrain/core';
import {
  type Caller,
  chunkEmbeddings,
  chunks,
  type Db,
  withPrincipal,
  withWorkspaceWorker,
  workspaceKeys,
} from '@onebrain/db';
import { eq, sql } from 'drizzle-orm';
import { requireScope } from '../agents/scopes.ts';
import { recordAudit } from '../audit/record.ts';
import { requireAdmin } from '../identity/roles.ts';
import type { Ctx } from '../types.ts';
import { openTransactionsEnded } from './open-transactions.ts';

/**
 * POST key/revoke. Admins only, never an agent. Reads of the workspace answer 423 key_revoked
 * from the commit on, in every process: the encryption helpers read workspace_keys.state on every
 * call. A second revoke answers the same and queues the job again.
 */
export async function revokeWorkspaceKey(ctx: Ctx, caller: Caller): Promise<{ state: 'revoked' }> {
  requireScope(caller, 'write');
  requireAdmin(caller); // refuses any agent key first
  await withPrincipal(ctx.db, caller, async (tx) => {
    // A definer function (sql/350-key-recovery.sql): sets the state, overwrites wrapped_key and
    // clears the recovery copy.
    await tx.execute(sql`select revoke_workspace_key(${caller.workspaceId}::uuid)`);
    await recordAudit(tx, caller, {
      action: 'workspace.key_revoke',
      resourceKind: 'workspace',
      resourceId: caller.workspaceId,
    });
  });
  // After the commit, so the job always finds the key revoked. If the send fails, the caller
  // gets an error and revoking again queues the job again.
  await ctx.keys.revoke(caller.workspaceId);
  await sendJob(ctx.queue, QUEUES.keyRevoke, { workspaceId: caller.workspaceId });
  return { state: 'revoked' };
}

/**
 * Deletes a workspace's derived search data once its key is revoked, and the learning loop's rows
 * that hold text drawn from content (sql/76-loop-lifecycle.sql). Runs as onebrain_worker. The
 * job's payload only names a workspace, so this reads the key's state from the database and does
 * nothing unless it is revoked: a stray or forged job cannot wipe a live index. No audit event: a
 * job has no caller, and the request that queued it recorded workspace.key_revoke.
 *
 * What is there goes at once. Then it waits for the transactions that are open and deletes again: a
 * message or a forget that read the key before the revoke may still write the words it is found by,
 * or a vector. Any that begins later is refused at the key.
 */
export async function deleteSearchData(
  db: Db,
  workspaceId: string,
  signal?: AbortSignal,
): Promise<Deleted> {
  const first = await deleteOnce(db, workspaceId);
  if (!first) return { chunks: 0, embeddings: 0, evidence: 0, extractions: 0, batches: 0 };
  await openTransactionsEnded(db, { signal });
  const late = await deleteOnce(db, workspaceId);
  return {
    chunks: first.chunks + (late?.chunks ?? 0),
    embeddings: first.embeddings + (late?.embeddings ?? 0),
    evidence: first.evidence + (late?.evidence ?? 0),
    extractions: first.extractions + (late?.extractions ?? 0),
    batches: first.batches + (late?.batches ?? 0),
  };
}

type Deleted = {
  chunks: number;
  embeddings: number;
  evidence: number;
  extractions: number;
  batches: number;
};

/** One pass of deleteSearchData. null when the key is not revoked: it deleted nothing. */
async function deleteOnce(db: Db, workspaceId: string): Promise<Deleted | null> {
  return withWorkspaceWorker(db, workspaceId, async (tx) => {
    const [key] = await tx
      .select({ state: workspaceKeys.state })
      .from(workspaceKeys)
      .where(eq(workspaceKeys.workspaceId, workspaceId)); // unique per workspace
    if (key?.state !== 'revoked') return null;
    const embeddings = await tx
      .delete(chunkEmbeddings)
      .where(eq(chunkEmbeddings.workspaceId, workspaceId))
      .returning({ id: chunkEmbeddings.id });
    const removed = await tx
      .delete(chunks)
      .where(eq(chunks.workspaceId, workspaceId))
      .returning({ id: chunks.id });
    // The folder map's profiles (DEV-20545): each line's embedding and the mean of a folder's
    // memories' vectors, derived as the index is. The job builds them again under a new key.
    await tx.execute(sql`delete from folder_profiles where workspace_id = ${workspaceId}`);
    // The words of the messages between agents (DEV-33731): readable stems, as chunks.search is.
    await tx.execute(sql`delete from agent_message_words where workspace_id = ${workspaceId}`);
    // A definer function: the worker role may only read the loop's tables.
    const [loop] = await tx.execute<{
      deleted_evidence: number;
      deleted_extractions: number;
      failed_batches: number;
    }>(sql`select * from delete_loop_data(${workspaceId}::uuid)`);
    return {
      chunks: removed.length,
      embeddings: embeddings.length,
      evidence: loop?.deleted_evidence ?? 0,
      extractions: loop?.deleted_extractions ?? 0,
      batches: loop?.failed_batches ?? 0,
    };
  });
}
