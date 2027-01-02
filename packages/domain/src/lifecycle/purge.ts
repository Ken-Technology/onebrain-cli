import { randomUUID } from 'node:crypto';
import { log } from '@onebrain/core';
import { type Db, withWorkspaceWorker } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { errorFields } from '../errors.ts';

/**
 * How long the text of a deleted file, and the memories of a deleted folder, are kept after the
 * delete. Not a setting. purge_deleted
 * (packages/db/sql/104-deleted.sql) never takes a later cutoff than this many days before
 * the database's clock.
 */
export const DELETED_KEEP_DAYS = 30;
/** Nodes one call of purge_deleted takes, in a transaction of its own. */
export const PURGE_BATCH = 500;
/** Calls per workspace in one run. What is left waits for the next day's run. */
export const PURGE_MAX_BATCHES = 20;

const DAY_MS = 24 * 60 * 60 * 1000;

export type PurgeCounts = {
  nodes: number;
  fileVersions: number;
  memories: number;
  sources: number;
};
export type PurgeReport = PurgeCounts & {
  workspaces: number; // that had something purged
  failed: number; // workspaces whose purge stopped on an error; the next run takes them again
};

/**
 * The daily purge-deleted job: for every workspace that holds a node deleted more than
 * DELETED_KEEP_DAYS before `now`, removes for good the encrypted text that hangs off it (the
 * versions of a deleted file or skill, its proposals, the memories and sources in a deleted
 * folder) and the node row. Each memory it removes is listed in loop_orphans, so the tick's
 * orphan step erases the text of the loop proposals nobody accepted that cited it (where the tick
 * serves that step: an active key and a one-brain agent). purge_deleted does the deletes,
 * PURGE_BATCH nodes a call, one transaction a call, at most PURGE_MAX_BATCHES calls per workspace.
 * Runs as onebrain_worker through withWorkspaceWorker. Each call that removed something records
 * one node.purge audit event, counts only, as the last statement of its transaction: the worker's
 * role writes no audit event itself, so the definer function writes it, with this run's request
 * id. Nothing is decrypted, so a workspace whose key is revoked is purged too. A workspace that
 * fails is logged by id and error name, and the others still run.
 */
export async function purgeDeleted(deps: { db: Db }, now: Date = new Date()): Promise<PurgeReport> {
  const before = new Date(now.getTime() - DELETED_KEEP_DAYS * DAY_MS).toISOString();
  // Ids only, across workspaces: a definer function granted to onebrain_worker.
  const rows = await deps.db.execute<{ id: string }>(
    sql`select purge_deleted_workspaces(${before}::timestamptz) as id`,
  );
  const requestId = randomUUID();
  const report: PurgeReport = {
    workspaces: 0,
    failed: 0,
    nodes: 0,
    fileVersions: 0,
    memories: 0,
    sources: 0,
  };
  for (const { id } of rows) {
    try {
      const counts = await purgeWorkspace(deps.db, id, before, requestId);
      if (counts.nodes > 0) report.workspaces += 1;
      report.nodes += counts.nodes;
      report.fileVersions += counts.fileVersions;
      report.memories += counts.memories;
      report.sources += counts.sources;
    } catch (error) {
      report.failed += 1;
      log.error('Could not purge deleted nodes', {
        workspaceId: id,
        ...errorFields(error),
      });
    }
  }
  return report;
}

/** Calls purge_deleted for one workspace until a call takes fewer than PURGE_BATCH nodes. */
async function purgeWorkspace(
  db: Db,
  workspaceId: string,
  before: string,
  requestId: string,
): Promise<PurgeCounts> {
  const total: PurgeCounts = { nodes: 0, fileVersions: 0, memories: 0, sources: 0 };
  for (let batch = 0; batch < PURGE_MAX_BATCHES; batch += 1) {
    const counts = await withWorkspaceWorker(db, workspaceId, async (tx) => {
      // The node.purge event, and the access.change event of each grant that goes, carry it.
      await tx.execute(sql`select set_config('app.request_id', ${requestId}, true)`);
      const [row] = await tx.execute<{
        purged_nodes: number;
        purged_versions: number;
        purged_memories: number;
        purged_sources: number;
      }>(
        sql`select * from purge_deleted(${workspaceId}::uuid, ${before}::timestamptz, ${PURGE_BATCH}::int)`,
      );
      return row;
    });
    const nodes = counts?.purged_nodes ?? 0;
    total.nodes += nodes;
    total.fileVersions += counts?.purged_versions ?? 0;
    total.memories += counts?.purged_memories ?? 0;
    total.sources += counts?.purged_sources ?? 0;
    if (nodes < PURGE_BATCH) break;
  }
  return total;
}
