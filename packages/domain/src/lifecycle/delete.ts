import { type JobSender, log, QUEUES, sendJob } from '@onebrain/core';
import { type Caller, type Db, withPrincipal, withWorkspaceWorker } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { requireScope } from '../agents/scopes.ts';
import { errorFields } from '../errors.ts';
import { requireAdmin } from '../identity/roles.ts';
import type { Ctx } from '../types.ts';

/**
 * DELETE /v1/workspaces/{workspace}: answers at once, and the worker's workspace-delete job removes
 * the workspace, which takes minutes for a large one (DEV-17155: longer than a proxy keeps a
 * request open). Admins only, never an agent. In the request (request_workspace_delete,
 * sql/41-lifecycle.sql): the workspace key is revoked, so from the commit on its content can be
 * neither read nor written (423 key_revoked); the workspace leaves every list of the caller's
 * workspaces (my_workspaces(): /v1/me, PUT /v1/me/workspace) and nobody keeps it as their current
 * workspace; its slug is free for a new workspace (a slug is unique among the live workspaces only,
 * and resolve_membership prefers the live one: DEV-19510). The job is queued after the commit, so it always finds the mark; one workspace has at
 * most one job queued or running (its queue is exclusive, keyed by the workspace). A second delete
 * before the job ends answers the same and queues the job again only when none is left; with
 * nobody acting, the 15-minute sweep does that too (requeueWorkspaceDeletes). The caller sees the
 * end as 404 on GET /v1/workspaces/{workspace}. No audit row: the workspace's audit log goes with
 * it, so the request and the deletion are logged by ids.
 */
export async function deleteWorkspace(ctx: Ctx, caller: Caller): Promise<{ state: 'deleting' }> {
  requireScope(caller, 'write');
  requireAdmin(caller); // refuses any agent key first
  await withPrincipal(ctx.db, caller, async (tx) => {
    // A definer function: the app roles may not revoke keys or delete workspaces themselves.
    await tx.execute(sql`select request_workspace_delete(${caller.workspaceId}::uuid)`);
  });
  await ctx.keys.revoke(caller.workspaceId);
  await sendJob(
    ctx.queue,
    QUEUES.workspaceDelete,
    { workspaceId: caller.workspaceId },
    { singletonKey: caller.workspaceId },
  );
  log.info('Workspace delete queued', {
    workspaceId: caller.workspaceId,
    principalId: caller.principalId,
    requestId: caller.requestId,
  });
  return { state: 'deleting' };
}

const MINUTE_MS = 60_000;

/**
 * The workspace-delete job: removes the workspace and everything in it, when an admin asked for it.
 * First what its agents wrote to each other, a page a transaction (delete_agent_rows,
 * sql/432-agent-growth.sql), then the rest in one (delete_requested_workspace, sql/41-lifecycle.sql). A
 * job that names a workspace nobody asked to delete, or one already gone, does nothing. A large
 * workspace takes minutes: the last transaction may run 15, or what the pages left of the job's 20
 * (QUEUE_OPTIONS). A delete that still runs then ends and lets go of its locks, and the job is tried
 * again: the pages that went are gone, so it goes on where it was. It throws when `signal` aborts.
 */
export async function runWorkspaceDelete(
  db: Db,
  workspaceId: string,
  options: { signal?: AbortSignal | undefined; page?: number } = {},
): Promise<boolean> {
  const started = Date.now();
  let gone = 1;
  while (gone > 0) {
    options.signal?.throwIfAborted();
    const [page] = await withWorkspaceWorker(db, workspaceId, (tx) =>
      tx.execute<{ gone: number }>(
        sql`select delete_agent_rows(${workspaceId}::uuid, ${options.page ?? 5_000}::int) as gone`,
      ),
    );
    gone = page?.gone ?? 0;
  }
  options.signal?.throwIfAborted();
  const time = Math.min(15 * MINUTE_MS, started + 19 * MINUTE_MS - Date.now());
  const deleted = await withWorkspaceWorker(db, workspaceId, async (tx) => {
    // At least a moment: 0 would mean no limit.
    await tx.execute(
      sql`select set_config('statement_timeout', ${String(Math.max(1, time))}, true)`,
    );
    const [row] = await tx.execute<{ deleted: boolean }>(
      sql`select delete_requested_workspace(${workspaceId}::uuid) as deleted`,
    );
    return row?.deleted === true;
  });
  if (deleted) log.info('Workspace deleted', { workspaceId });
  return deleted;
}

/**
 * The 15-minute sweep's part (sweepIndex, chunks/sweep.ts; DEV-19275): sends the workspace-delete
 * job again for each marked workspace that has none queued or running, a lost send's or a job that
 * failed all its tries, once its backoff has passed: 15 minutes after the mark, then 30 minutes
 * after the last resend, doubling up to 16 hours (requeue_workspace_deletes, sql/41-lifecycle.sql,
 * which counts each resend and hands a workspace to one caller only, so two sweeps at once send
 * one job). The send keeps the queue's one job per workspace (singletonKey), and the job still
 * deletes only a workspace an admin marked. Logs ids and counts only. Answers how many it sent.
 */
export async function requeueWorkspaceDeletes(deps: { db: Db; queue: JobSender }): Promise<number> {
  // Ids only, across workspaces: a definer function granted to onebrain_worker.
  const rows = await deps.db.execute<{ workspace_id: string; resends: number }>(
    sql`select workspace_id, resends from requeue_workspace_deletes()`,
  );
  let resent = 0;
  for (const { workspace_id: id, resends } of rows) {
    try {
      const job = await sendJob(
        deps.queue,
        QUEUES.workspaceDelete,
        { workspaceId: id },
        { singletonKey: id },
      );
      if (job === null) continue; // an admin's DELETE queued it meanwhile
      resent += 1;
      // From the third resend on, an error: the delete keeps failing, and someone should look.
      const line = { workspaceId: id, resends };
      if (resends >= 3) log.error('A workspace delete keeps failing; sent its job again', line);
      else log.warn('Sent the job of a workspace delete again', line);
    } catch (error) {
      log.error('Could not send the job of a workspace delete again', {
        workspaceId: id,
        ...errorFields(error),
      });
    }
  }
  return resent;
}
