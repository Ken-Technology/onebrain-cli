import { type Tx, withLoop } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import type { LoopDeps } from '../types.ts';

/** What both statuses say while the model that checks memories against the access rules is down. */
export const CHECK_WAITS =
  'New memories wait for their check against the access rules because its model does not answer: until it does, each shows only to the person it came from, or to the person an admin picked for the agent that saved it.';

/**
 * Since when the check is down, or null when no memory waits (396-access-check-status.sql). In the caller's
 * transaction.
 */
export async function accessCheckDownSince(tx: Tx): Promise<Date | null> {
  const [row] = await tx.execute<{ since: string | Date | null }>(
    sql`select access_check_down_since() as since`,
  );
  return row?.since ? new Date(row.since) : null;
}

/** Whether the last check found its model down. In the check's own first read. */
export async function isNotedDown(tx: Tx, workspaceId: string): Promise<boolean> {
  const [row] = await tx.execute<{ down: boolean }>(sql`
    select access_down_since is not null as down from loop_settings
     where workspace_id = ${workspaceId}`);
  return row?.down === true;
}

/** Notes that the check's model is down, from the first time on, or that it answers again. */
export async function noteDown(deps: LoopDeps, workspaceId: string, down: boolean): Promise<void> {
  await withLoop(deps.db, workspaceId, (tx) =>
    tx.execute(sql`
      update loop_settings set access_down_since = ${down ? sql`now()` : null}
       where workspace_id = ${workspaceId}
         and (access_down_since is null) = ${down}`),
  );
}
