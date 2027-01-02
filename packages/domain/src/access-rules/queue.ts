import { accessApplyKey, accessCheckKey, log, QUEUES, sendJob } from '@onebrain/core';
import type { Caller, Db, Tx } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import type { Ctx } from '../types.ts';
import { NOBODY } from './keys.ts';
import { holdRules } from './lock.ts';

/**
 * Queues one memory's check, keyed by its id. After commit. A lost send only delays it: until then only its
 * person sees it and the tick requeues.
 */
export async function queueAccessCheck(
  ctx: Pick<Ctx, 'queue'>,
  workspaceId: string,
  memoryId: string,
): Promise<void> {
  const job = { workspaceId, memoryId };
  try {
    await sendJob(ctx.queue, QUEUES.accessCheck, job, { singletonKey: accessCheckKey(job) });
  } catch (error) {
    log.warn('Could not queue the access check', { workspaceId, name: (error as Error).name });
  }
}

/**
 * Queues one rule's job (preview, apply, what waits once gone), after commit and by the job to continue.
 * `first`: ahead of others, as what an on rule covers shows until it runs, and a running preview yields. A
 * lost send only delays: the tick resends.
 */
export async function queueAccessApply(
  ctx: Pick<Ctx, 'queue'>,
  workspaceId: string,
  ruleId: string,
  options: { first?: boolean } = {},
): Promise<void> {
  const job = { workspaceId, ruleId };
  try {
    await sendJob(ctx.queue, QUEUES.accessApply, job, {
      singletonKey: accessApplyKey(job),
      ...(options.first ? { priority: 1 } : {}),
    });
  } catch (error) {
    log.warn('Could not queue the job of an access rule', {
      workspaceId,
      name: (error as Error).name,
    });
  }
}

/**
 * Whether an on rule's job waits (`first`), so a preview yields its place (runAccessApply). Any workspace.
 * `db` is the worker's, as the loop role has no queue rights.
 */
export async function activeRuleWaits(db: Db): Promise<boolean> {
  const [row] = await db.execute<{ waits: boolean }>(sql`
    select exists (select 1 from pgboss.job
                    where name = ${QUEUES.accessApply} and state in ('created', 'retry')
                      and priority > 0 and start_after <= now()) as waits`);
  return row?.waits === true;
}

/**
 * The keys the triggers give a memory that lands in a shared folder with no decision yet
 * (memories_access_insert, memories_access_place), computed here too as the dedupe key hashes them. Rules stay
 * until the save ends (holdRules), so call before it locks anything.
 */
async function waitingKeys(
  tx: Tx,
  workspaceId: string,
  folderNodeId: string,
  person: SQL,
): Promise<string[] | null> {
  await holdRules(tx, workspaceId);
  const [row] = await tx.execute<{ keys: string[] | null }>(sql`
    select case when access_rules_active() and not exists (
             select 1 from nodes n where n.id = ${folderNodeId} and n.visibility::text = 'private')
           then array[coalesce(${person}, ${NOBODY}::uuid)] end as keys`);
  return row?.keys ?? null;
}

/** The keys a save by this caller into a shared folder gets now: null with no active rule, else their own person. */
export async function pendingKeys(
  tx: Tx,
  caller: Caller,
  folderNodeId: string | null,
): Promise<string[] | null> {
  if (!folderNodeId) return null;
  return waitingKeys(tx, caller.workspaceId, folderNodeId, sql`${caller.actsAs}::uuid`);
}

/** pendingKeys for what the loop learned from a source: the person the source came from. */
export async function pendingLoopKeys(
  tx: Tx,
  workspaceId: string,
  folderNodeId: string | null,
  sourceItemId: string,
): Promise<string[] | null> {
  if (!folderNodeId) return null;
  return waitingKeys(
    tx,
    workspaceId,
    folderNodeId,
    sql`(select coalesce(s.captured_by, s.owner_principal_id) from source_items s
          where s.id = ${sourceItemId})`,
  );
}
