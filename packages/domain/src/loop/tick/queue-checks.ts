import { BULK_PRIORITY } from '@onebrain/core';
import { withLoop } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import type { LoopDeps } from '../../types.ts';
import { verifierCheck } from '../../verify/call.ts';
import { queueVerify } from '../../verify/queue.ts';
import type { LoopState } from '../guard.ts';

/**
 * The most checks one tick queues in a workspace: about what the one memory-verify reader gets
 * through between two ticks. Each is one metered verifier call that checks the cap before it goes.
 * They wait at BULK_PRIORITY, behind the checks of what an agent just saved, however many there
 * are.
 */
export const CHECKS_PER_TICK = 500;
/** How old the last full read is when the tick makes one again. */
const FULL_EVERY_MS = 55 * 60_000;
/** The rollup stamps item_usage when its transaction begins, and the row shows when that commits. */
const ROLLUP_MS = 10 * 60_000;

/**
 * Queues the memory verifier for the memories someone was shown that still wait for their check, the
 * last shown first (DEV-33675). One nobody was shown waits for good: most are never shown, and each
 * check is a model call. An agent's save, a correction, a restore and a deleted source queue their
 * own memory's check, and search and the brief that of an old one (verify/use.ts).
 *
 * Shown is what recordUse wrote: a `shown` (search, recall, the brief) or a `read` (a memory opened
 * by its id, or restored), neither of them for what an operator's script looks at. It is an event the
 * rollup has not folded yet, or item_usage, which keeps the counts after the events are deleted. A
 * tick looks at what was shown since the last full read, so one with nothing to do costs the same
 * however many memories wait. The full read, once an hour (deps.checkScans) and at the first tick
 * that may check again, takes whatever was ever shown, then those held at the cap, shown or not:
 * their own check was due when the month was spent, and recall and the brief hide them until it ran,
 * so they might never be shown. It reads each list once: a look per shown memory cost several times
 * as much with a million waiting.
 *
 * While the verifier would wait (verifierCheck: the cap, no endpoint, no calibration) it queues
 * nothing, as such a check spends nothing and settles nothing. A memory whose check is in the queue
 * already is not queued twice (memoryVerifyKey). Calls no model. Returns the checks queued.
 */
export async function queueChecks(deps: LoopDeps, state: LoopState): Promise<number> {
  const ws = state.workspaceId;
  if ((await verifierCheck(deps, ws)).outcome === 'wait') {
    deps.checkScans?.delete(ws);
    return 0;
  }
  const now = deps.now().getTime();
  const last = deps.checkScans?.get(ws) ?? Number.NEGATIVE_INFINITY;
  const full = now - last >= FULL_EVERY_MS || now < last; // before the last: the clock was set back
  const since = full
    ? sql``
    : sql`and u.updated_at >= ${new Date(last - ROLLUP_MS).toISOString()}::timestamptz`;
  const rows = await withLoop(deps.db, ws, (tx) =>
    tx.execute<{ id: string }>(sql`
      with shown as materialized (
        select u.item_id, u.updated_at as at from item_usage u
        where u.workspace_id = ${ws} and u.item_kind = 'memory'
          and (u.shown > 0 or u.reads > 0) ${since}
        union all
        select e.item_id, e.at from usage_events e
        where e.workspace_id = ${ws} and e.rolled_at is null
          and e.item_kind = 'memory' and e.event in ('shown', 'read')
      ), waits as materialized (
        select m.id, m.verify_state = 'capped' as held from memories m
        where m.workspace_id = ${ws} and m.verify_state in ('waiting', 'capped')
          and m.status in ('unreviewed', 'accepted') and m.valid_to is null
          and m.source_tier is not null
          ${full ? sql`` : sql`and m.id in (select item_id from shown)`}
      )
      select w.id from waits w left join shown s on s.item_id = w.id
      where w.held or s.item_id is not null
      group by w.id
      order by max(s.at) desc nulls last, w.id
      limit ${sql.raw(String(CHECKS_PER_TICK))}`),
  );
  // A full read that met its limit does not count, so the next tick makes another.
  if (full && rows.length < CHECKS_PER_TICK) deps.checkScans?.set(ws, now);
  for (const row of rows) await queueVerify(deps, ws, row.id, { priority: BULK_PRIORITY });
  return rows.length;
}
