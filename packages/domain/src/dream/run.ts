import { log } from '@onebrain/core';
import { LoopNotReady, withLoop } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { recordAudit } from '../audit/record.ts';
import { errorFields } from '../errors.ts';
import { loadLoopState, loopCaller } from '../loop/guard.ts';
import { assertCanCall } from '../models/call.ts';
import { LoopWait } from '../models/errors.ts';
import type { LoopDeps } from '../types.ts';
import { DREAM_STEPS, type DreamRun, type DreamStep } from './steps.ts';

type Counts = {
  merged: number;
  linked: number;
  archived: number;
  rewritten: number;
  settled: number;
};

/** The dream_runs counter each step's number goes to (task 02's table). */
const COUNTER: Record<string, keyof Counts> = {
  mergeDuplicates: 'merged',
  linkDuplicates: 'linked',
  settleContradictions: 'settled',
  rewriteTimeBound: 'rewritten',
  archiveUnused: 'archived',
};

/**
 * One dream pass over one place (D12): the dream_runs row the dream-folder job names. Nothing
 * where the loop is off. Claims the row only while it is queued, so a second job for it runs
 * nothing. Then runs the steps in order, each in its own transactions: a LoopWait (the spend cap,
 * the endpoint) is a pause and that step adds 0; any other error is logged by name and SQLSTATE,
 * the next step still runs, and the run ends failed. Last, one transaction writes the counts, the
 * state, and the dream.run event. Each step records its own per-change events. A run that dies
 * before its end stays running, and the hourly check fails it after 2 hours.
 *
 * A pass that waited ends failed, with `waited: true` in dream.run: merge, links and contradictions
 * go on from where they stopped (steps/resume.ts), and a step that waited before it read anything
 * stores no point, which resume.ts passes over only on a failed pass (a done one would move the
 * step's start past what it skipped); the hourly check still counts a failed run as a pass. The
 * steps that call a model end early on a LoopWait without throwing it, so after the steps the pass
 * asks assertCanCall once more.
 * A LoopNotReady (the key revoked, the agent gone mid-pass) ends it where it is, as loadLoopState
 * does: the row stays as it is (the hourly check fails it later) and the job does not fail.
 * `signal` is the job's (the worker stopping, the job past its expiry): each step gets it, no step
 * starts once it aborted, and the pass then ends failed with `stopped: true`, for the same reason
 * as a pause.
 */
export async function runDream(
  deps: LoopDeps,
  job: DreamJob,
  steps: readonly (readonly [string, DreamStep])[] = DREAM_STEPS,
  signal?: AbortSignal,
): Promise<void> {
  try {
    await dreamPass(deps, job, steps, signal);
  } catch (error) {
    if (!(error instanceof LoopNotReady)) throw error;
    log.info('The dream pass stops: the loop cannot act here', {
      workspaceId: job.workspaceId,
      runId: job.runId,
      reason: error.reason,
    });
  }
}

type DreamJob = { workspaceId: string; runId: string };

async function dreamPass(
  deps: LoopDeps,
  job: DreamJob,
  steps: readonly (readonly [string, DreamStep])[],
  signal: AbortSignal | undefined,
): Promise<void> {
  const state = await loadLoopState(deps, job.workspaceId);
  if (!state) return;
  const claimed = await withLoop(deps.db, job.workspaceId, async (tx) => {
    // on_behalf_of: the owner of a private place, or of a private folder (a folder under me/).
    const [row] = await tx.execute<{
      folder_node_id: string | null;
      owner_principal_id: string | null;
      on_behalf_of: string | null;
    }>(sql`
      update dream_runs r
         set state = 'running', started_at = now()
       where r.workspace_id = ${job.workspaceId} and r.id = ${job.runId} and r.state = 'queued'
      returning r.folder_node_id, r.owner_principal_id,
        coalesce(r.owner_principal_id, (select n.owner_principal_id from nodes n
          where n.workspace_id = r.workspace_id and n.id = r.folder_node_id
            and n.visibility = 'private')) as on_behalf_of`);
    return row ?? null;
  });
  if (!claimed) return;
  const run: DreamRun = {
    id: job.runId,
    workspaceId: job.workspaceId,
    folderNodeId: claimed.folder_node_id,
    ownerPrincipalId: claimed.owner_principal_id,
  };
  const counts: Counts = { merged: 0, linked: 0, archived: 0, rewritten: 0, settled: 0 };
  let failed = false;
  let waited = false;
  for (const [name, step] of steps) {
    if (signal?.aborted) break;
    try {
      const changed = await step(deps, run, signal);
      const counter = COUNTER[name];
      if (counter) counts[counter] += changed;
    } catch (error) {
      if (error instanceof LoopNotReady) throw error; // ends the pass: runDream returns
      if (error instanceof LoopWait) {
        waited = true;
        continue;
      }
      failed = true;
      log.error('Dream step failed', {
        step: name,
        workspaceId: job.workspaceId,
        runId: job.runId,
        ...errorFields(error),
      });
    }
  }
  // A step that saw the signal returned early, so the pass did not get through its window.
  const stopped = signal?.aborted === true;
  if (stopped) {
    log.info('The dream pass stops: the job was cancelled', {
      workspaceId: job.workspaceId,
      runId: job.runId,
    });
  } else if (!waited) waited = await loopWaits(deps, job.workspaceId);
  await withLoop(deps.db, job.workspaceId, async (tx, agentId) => {
    await tx.execute(sql`
      update dream_runs r
         set state = ${failed || waited || stopped ? 'failed' : 'done'}, finished_at = now(),
             merged = ${counts.merged}, linked = ${counts.linked}, archived = ${counts.archived},
             rewritten = ${counts.rewritten}, settled = ${counts.settled}
       where r.workspace_id = ${job.workspaceId} and r.id = ${job.runId}`);
    await recordAudit(tx, loopCaller(job.workspaceId, agentId, claimed.on_behalf_of), {
      action: 'dream.run',
      resourceKind: 'dream_run',
      resourceId: job.runId,
      detail: {
        runId: job.runId,
        ...counts,
        ...(waited && { waited: true }),
        ...(stopped && { stopped: true }),
      },
    });
  });
}

/** Whether the loop has to wait now (the cap, the endpoint): a step that stopped on it did not throw. */
async function loopWaits(deps: LoopDeps, workspaceId: string): Promise<boolean> {
  try {
    await assertCanCall(deps, workspaceId);
    return false;
  } catch (error) {
    if (error instanceof LoopWait) return true;
    throw error;
  }
}
