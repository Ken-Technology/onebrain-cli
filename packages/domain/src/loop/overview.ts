import { type Caller, withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { requirePath, requireScope } from '../agents/scopes.ts';
import { recordAudit } from '../audit/record.ts';
import { overCap } from '../models/cap.ts';
import { monthStart } from '../models/usage.ts';
import { withoutJit } from '../no-jit.ts';
import type { Ctx, LoopOverview } from '../types.ts';

const WEEK_MS = 7 * 86_400_000;

type State = {
  enabled: boolean;
  paused_reason: 'cap' | 'endpoint' | null;
  monthly_cap_cents: number | null;
  month_cost_microusd: string | number; // bigint arrives as a string
  in_flight_microusd: string | number;
  last_call_at: string | Date | null;
};
type Counts = {
  pending: number;
  accepted: number;
  memories: number;
  deferred: number;
  dropped: number;
  applied: number;
};

/**
 * GET loop/overview: whether the loop is on and why it waits, what is pending, what its gate holds
 * (deferred), what it dropped or applied by itself and what was accepted and learned in the last 7
 * days, and when the loop last called its model. Any member.
 * Each count is of the rows the caller may read: improvements and memories are counted in the
 * caller's own transaction, under row-level security. The loop's tables are admin-only, so the
 * switch, the pause and the last call come from loop_overview_state() (101-loop-overview.sql).
 * It does not check the workspace key. A key limited to one folder is refused: row-level
 * security does not apply its path prefix, so its counts would be of the whole workspace.
 */
export async function getLoopOverview(ctx: Ctx, caller: Caller): Promise<LoopOverview> {
  requireScope(caller, 'read');
  requirePath(caller, '');
  const now = new Date();
  const weekAgo = new Date(now.getTime() - WEEK_MS).toISOString();
  return withPrincipal(ctx.db, caller, async (tx) => {
    const [state] = await tx.execute<State>(
      sql`select * from loop_overview_state(${monthStart(now).toISOString()}::timestamptz)`,
    );
    await withoutJit(tx);
    const [counts] = await tx.execute<Counts>(sql`
      select
        (select count(*) from improvements
          where workspace_id = ${caller.workspaceId} and status = 'pending')::int as pending,
        -- A direct apply may leave decided_at empty; its creation is then when it was applied.
        (select count(*) from improvements
          where workspace_id = ${caller.workspaceId} and status = 'accepted'
            and coalesce(decided_at, created_at) >= ${weekAgo}::timestamptz)::int as accepted,
        -- The gate's: held now, and dropped or applied by the loop itself in the last 7 days. Only
        -- the gate writes these statuses (putFile only holds a skill write for it), and
        -- applied_version only where the loop applied a change, as the digest counts it.
        (select count(*) from improvements
          where workspace_id = ${caller.workspaceId} and status = 'deferred')::int as deferred,
        (select count(*) from improvements
          where workspace_id = ${caller.workspaceId} and status = 'dropped'
            and coalesce(decided_at, created_at) >= ${weekAgo}::timestamptz)::int as dropped,
        (select count(*) from improvements
          where workspace_id = ${caller.workspaceId} and applied_version is not null
            and coalesce(decided_at, created_at) >= ${weekAgo}::timestamptz)::int as applied,
        (select count(*) from memories
          where workspace_id = ${caller.workspaceId}
            and created_at >= ${weekAgo}::timestamptz)::int as memories`);

    const enabled = state?.enabled ?? false;
    const spent = Number(state?.month_cost_microusd ?? 0);
    const inFlight = Number(state?.in_flight_microusd ?? 0);
    // getLoopStatus's rule (loop/status.ts) on the same numbers, so Home and the settings agree.
    const capWait = inFlight > 0 && state?.paused_reason === 'cap';
    const paused = !enabled
      ? null
      : overCap(spent + inFlight, state?.monthly_cap_cents ?? null) || capWait
        ? 'cap'
        : state?.paused_reason === 'endpoint'
          ? 'endpoint'
          : null;
    const overview: LoopOverview = {
      enabled,
      paused,
      pendingImprovements: counts?.pending ?? 0,
      acceptedThisWeek: counts?.accepted ?? 0,
      memoriesThisWeek: counts?.memories ?? 0,
      lastRunAt: state?.last_call_at ? new Date(state.last_call_at).toISOString() : null,
      deferred: counts?.deferred ?? 0,
      dropped: counts?.dropped ?? 0,
      applied: counts?.applied ?? 0,
    };
    await recordAudit(tx, caller, {
      action: 'loop.overview.read',
      resourceKind: 'workspace',
      resourceId: caller.workspaceId,
      detail: { enabled, paused },
    });
    return overview;
  });
}
