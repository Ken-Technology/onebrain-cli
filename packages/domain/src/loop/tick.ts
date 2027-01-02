import { log } from '@onebrain/core';
import { sql } from 'drizzle-orm';
import { errorFields } from '../errors.ts';
import type { LoopDeps } from '../types.ts';
import { type LoopState, loadLoopState } from './guard.ts';
import { forgetOrphans } from './tick/orphans.ts';
import { queueAccessApplies, queueAccessChecks } from './tick/queue-access.ts';
import { queueChecks } from './tick/queue-checks.ts';
import { queueExtractions } from './tick/queue-extractions.ts';
import { queueSummaries } from './tick/queue-summaries.ts';
import { scanInstructions } from './tick/scan-instructions.ts';

/** One step of the tick: it works inside withLoop for the state's workspace and returns what it queued or changed. */
export type TickStep = (deps: LoopDeps, state: LoopState) => Promise<number>;
export type TickReport = { workspaces: number; failed: number; counts: Record<string, number> };

/**
 * The tick's steps, in the order they run. They read sessions and look after memories. None drafts,
 * checks, settles or reverts a change to a file or a skill (DEV-32643): a draft would write what an
 * access rule hides into a file everyone reads. A proposal from before stays as it is.
 */
export const TICK_STEPS: readonly (readonly [string, TickStep])[] = [
  ['queueExtractions', queueExtractions],
  // Early: until its check a new memory shows to one person only (DEV-32615).
  ['queueAccessChecks', queueAccessChecks],
  // What a rule that is on covers shows until its job is through (DEV-32619).
  ['queueAccessApplies', queueAccessApplies],
  ['forgetOrphans', forgetOrphans],
  // Once per workspace: a memory that carries instructions for an AI moves to tier 6 (task 202).
  ['scanInstructions', scanInstructions],
  ['queueChecks', queueChecks],
  // Last: summaries take what extraction left under the cap (cloud task 23).
  ['queueSummaries', queueSummaries],
];

/**
 * The loop's 5-minute pass. For each workspace where the loop is on, one at a time, it runs the
 * steps in order and adds up their counts. A step that throws is logged by name and the next one
 * runs, so one workspace or one step cannot stop the rest. No step calls a model: they queue jobs
 * or change rows.
 * A workspace where the loop is on and its one-brain agent is gone is passed over, and one log line
 * per run names every such workspace by id: saving the loop settings there brings the agent back.
 * delete_agent refuses the loop's agent (packages/db/sql/96-keep-loop-agent.sql), so it is gone
 * only when it was deleted before that guard shipped, or by hand in the database.
 *
 * One step also runs where the loop is off: forgetOrphans, for the workspaces that still hold the
 * id of a memory a source delete or the purge of a deleted folder removed (loop_orphan_workspaces(),
 * 83-loop-orphans.sql). A person who deletes a source after an admin switched the loop off still
 * gets the text of the proposals drawn from it erased. Only when the steps hold that step, so a caller with its own list runs
 * its own list. The settle job runs scanInstructions where the loop is off
 * (settleEverywhere, task 202); loop_workspaces() never names those workspaces, so it never runs
 * twice in one tick.
 */
export async function loopTick(deps: LoopDeps, steps = TICK_STEPS): Promise<TickReport> {
  // loop_workspaces() (packages/db/sql/72-loop-agent.sql) is a definer function granted to
  // onebrain_loop only. It returns ids, of the workspaces with the loop on and an active key; no
  // tenant row is read here, so there is no workspace to scope this statement to.
  const rows = await deps.db.execute<{ id: string }>(sql`select loop_workspaces() as id`);
  const report: TickReport = {
    workspaces: 0,
    failed: 0,
    counts: Object.fromEntries(steps.map(([name]) => [name, 0])),
  };
  const failed = (step: string, workspaceId: string, error: unknown) => {
    report.failed += 1;
    log.error('Loop tick step failed', {
      step,
      workspaceId,
      ...errorFields(error),
    });
  };
  const noAgent: string[] = [];
  const served = new Set<string>(); // the workspaces whose steps ran, forgetOrphans among them
  for (const { id } of rows) {
    let state: LoopState | null = null;
    try {
      state = await loadLoopState(deps, id, { onNoAgent: () => noAgent.push(id) });
    } catch (error) {
      failed('loadLoopState', id, error);
    }
    if (!state) continue;
    report.workspaces += 1;
    served.add(id);
    for (const [name, step] of steps) {
      try {
        report.counts[name] = (report.counts[name] ?? 0) + (await step(deps, state));
      } catch (error) {
        failed(name, id, error);
      }
    }
  }
  const [orphans] = steps.find(([, step]) => step === forgetOrphans) ?? [];
  if (orphans !== undefined) {
    // Ids only, like loop_workspaces(): a definer function granted to onebrain_loop. It reads the
    // list the deletes left, never a proposal, so a tick with nothing deleted costs one statement.
    const waiting = await deps.db.execute<{ id: string }>(
      sql`select loop_orphan_workspaces() as id`,
    );
    for (const { id } of waiting) {
      if (served.has(id)) continue;
      try {
        report.counts[orphans] =
          (report.counts[orphans] ?? 0) + (await forgetOrphans(deps, { workspaceId: id }));
      } catch (error) {
        failed(orphans, id, error);
      }
    }
  }
  if (noAgent.length > 0) {
    log.warn('The loop is on and has no one-brain agent; saving the loop settings creates it', {
      workspaceIds: noAgent,
    });
  }
  return report;
}
