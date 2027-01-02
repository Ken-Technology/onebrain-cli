import { withLoop } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { accessRulesActive } from '../../access-rules/active.ts';
import { noteDown } from '../../access-rules/down.ts';
import { TEXTS_PER_CALL } from '../../access-rules/judge.ts';
import { queueAccessApply, queueAccessCheck } from '../../access-rules/queue.ts';
import { waitingMemories } from '../../access-rules/waiting.ts';
import { assertCanCall } from '../../models/call.ts';
import { LoopWait } from '../../models/errors.ts';
import type { LoopDeps } from '../../types.ts';
import type { LoopState } from '../guard.ts';

/** The most memories one tick queues in a workspace: five jobs of 20, every five minutes. */
export const ACCESS_CHECKS_PER_TICK = 100;

/**
 * Queues the oldest memories that wait for their check against the access rules: those whose own
 * job was lost, waited (the cap, the endpoint) or got no usable answer, those the loop saved
 * undecided, and the unsure ones after a rule changed. One job for each TEXTS_PER_CALL of them,
 * named by its first: the job takes the next ones along (batchFrom). One whose last answer failed
 * gets a job of its own. While a call would wait it queues nothing, as such a job decides nothing;
 * with no active rule the jobs make no call, so then it does not ask. Answers how many memories it
 * queued.
 */
export async function queueAccessChecks(deps: LoopDeps, state: LoopState): Promise<number> {
  const ws = state.workspaceId;
  const { rows, ruled } = await withLoop(
    deps.db,
    ws,
    async (tx) => ({
      rows: await waitingMemories(tx, ws, ACCESS_CHECKS_PER_TICK),
      ruled: await accessRulesActive(tx),
    }),
    { readOnly: true },
  );
  if (rows.length === 0) return 0;
  try {
    if (ruled) await assertCanCall(deps, ws, { state, jobKind: 'access' });
  } catch (error) {
    if (!(error instanceof LoopWait)) throw error;
    if (error.reason !== 'cap') await noteDown(deps, ws, true);
    return 0;
  }
  const shared = rows.filter((row) => row.together);
  const jobs = [
    ...shared.filter((_, i) => i % TEXTS_PER_CALL === 0),
    ...rows.filter((row) => !row.together),
  ];
  for (const { id } of jobs) await queueAccessCheck(deps, ws, id);
  return rows.length;
}

/**
 * Queues the job of every rule that is not done: a preview that was asked for, and a rule that is on
 * and not applied yet. Their own job was lost, or waited for the model (the cap, the endpoint). Such a
 * rule has at most one job waiting, and one with nothing left to do costs a read.
 */
export async function queueAccessApplies(deps: LoopDeps, state: LoopState): Promise<number> {
  const ws = state.workspaceId;
  const rules = await withLoop(
    deps.db,
    ws,
    (tx) =>
      tx.execute<{ id: string; first: boolean }>(sql`
        select id, state = 'active' as first from access_rules
         where workspace_id = ${ws} and preview_started_at is not null
           and (state = 'draft' and previewed_at is null or state = 'active' and applied_at is null)
         order by first desc, created_at, id`),
    { readOnly: true },
  );
  for (const { id, first } of rules) await queueAccessApply(deps, ws, id, { first });
  return rules.length;
}
