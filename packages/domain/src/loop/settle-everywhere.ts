import { log } from '@onebrain/core';
import { sql } from 'drizzle-orm';
import { errorFields } from '../errors.ts';
import type { LoopDeps } from '../types.ts';
import { thresholds } from './thresholds.ts';
import { scanInstructions } from './tick/scan-instructions.ts';

export type SettleReport = {
  workspaces: number;
  failed: number;
  /** The memories the instruction scan moved to tier 6 (task 202), only when it moved any. */
  quarantined?: number;
};

/**
 * The settle job: where the loop is off, or was never on, it runs the one-time instruction scan of
 * each workspace's memories (scanInstructions, task 202), which must not wait for an admin to switch
 * the loop on. It calls no model. The tick runs the scan where the loop is on; the two never list
 * the same workspace, so it never runs twice in one tick. A scan that throws is logged by workspace,
 * and the next workspace runs. Returns counts only.
 *
 * It settles, reverts and renews no change to a file (DEV-32643): a proposal that waits stays as it
 * is. loop_tend_workspaces() (packages/db/sql/316-stier-tend-everywhere.sql) still names the
 * workspaces where those steps had work, and the hourly dream check reads it too (dreamTick), so
 * it names more workspaces than the scan needs. Each of them reads its own rows again.
 */
export async function settleEverywhere(deps: LoopDeps): Promise<SettleReport> {
  const t = thresholds(deps.env);
  // A definer function granted to onebrain_loop, as loop_workspaces(): ids only, so there is no
  // workspace to scope this statement to.
  const rows = await deps.db.execute<{ id: string }>(
    sql`select loop_tend_workspaces(${t.archiveDays}::int, ${t.reverifyDays}::int) as id`,
  );
  const report: SettleReport = { workspaces: 0, failed: 0 };
  for (const { id } of rows) {
    try {
      const n = await scanInstructions(deps, { workspaceId: id });
      if (n > 0) report.quarantined = (report.quarantined ?? 0) + n;
      report.workspaces += 1;
    } catch (error) {
      report.failed += 1;
      log.error('Could not settle a workspace', {
        workspaceId: id,
        step: 'quarantined',
        ...errorFields(error),
      });
    }
  }
  return report;
}
