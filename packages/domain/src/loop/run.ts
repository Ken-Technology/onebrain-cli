import { QUEUES, sendJob } from '@onebrain/core';
import { type Caller, withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { requireScope } from '../agents/scopes.ts';
import { recordAudit } from '../audit/record.ts';
import { assertKeyActive } from '../crypto/index.ts';
import { DomainError } from '../errors.ts';
import { requireAdmin } from '../identity/roles.ts';
import type { Ctx, LoopDeps, LoopRunReport } from '../types.ts';
import { loadLoopState } from './guard.ts';
import { queueOldSources } from './old-sources.ts';

/**
 * POST loop/run: with a date, an admin queues the sources created since then. Without one the answer
 * is the same and the job does nothing (runLoopJob). The API has no loop connection, so it only
 * sends one loop-run job and answers at once; what the run did is in GET loop/status. Admins who
 * are people only.
 */
export async function runLoop(
  ctx: Ctx,
  caller: Caller,
  input: { sourcesSince?: string },
): Promise<LoopRunReport> {
  requireAdmin(caller);
  requireScope(caller, 'write');
  await withPrincipal(ctx.db, caller, async (tx) => {
    await assertKeyActive(tx, caller.workspaceId);
    // loop_settings_app lets a workspace admin read this row, and nobody else.
    const [row] = await tx.execute<{ enabled: boolean }>(
      sql`select enabled from loop_settings where workspace_id = ${caller.workspaceId}`,
    );
    if (!row?.enabled) {
      throw new DomainError('invalid_request', 'The loop is off for this workspace');
    }
    await recordAudit(tx, caller, {
      action: 'loop.run',
      resourceKind: 'workspace',
      resourceId: caller.workspaceId,
      detail: { sourcesSince: input.sourcesSince ?? null },
    });
  });
  // After the commit. The payload holds the workspace id and a date, nothing else.
  await sendJob(ctx.queue, QUEUES.loopRun, {
    workspaceId: caller.workspaceId,
    ...(input.sourcesSince ? { sourcesSince: input.sourcesSince } : {}),
  });
  return { started: true };
}

/**
 * The worker's side of a run. The payload only names a workspace, and anything that can send can
 * name any workspace, so this acts only where loadLoopState says the loop is on. Without a date it
 * does nothing: that was the first pass, which drafted files from old memories (DEV-32643).
 */
export async function runLoopJob(
  deps: LoopDeps,
  job: { workspaceId: string; sourcesSince?: string },
): Promise<void> {
  const state = await loadLoopState(deps, job.workspaceId);
  if (!state) return;
  if (!job.sourcesSince) return;
  await queueOldSources(deps, state, new Date(`${job.sourcesSince}T00:00:00.000Z`));
}
