import { auditEvents, type Caller, type Tx, withPrincipal } from '@onebrain/db';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { accessCheckDownSince, CHECK_WAITS } from '../access-rules/down.ts';
import { requireScope } from '../agents/scopes.ts';
import { recordAudit } from '../audit/record.ts';
import { requireAdmin } from '../identity/roles.ts';
import { inFlightMicroUsd, overCap } from '../models/cap.ts';
import { centsOf, MICRO_USD_PER_CENT, monthStart, monthUsage } from '../models/usage.ts';
import type { Ctx, DeferredReason, LearningState, LoopStatus } from '../types.ts';

/** The two run events, and the key of each that says how much it queued (tasks 24 and 09). */
const RUN_COUNT_KEY: Record<string, string> = {
  'loop.first_pass': 'groups',
  'loop.old_sources': 'queued',
};
const RUN_ACTIONS = Object.keys(RUN_COUNT_KEY);
const CHARS_PER_PAGE = 3_000;

type Counts = {
  sources_waiting: number;
  memories_this_month: number;
  proposals_pending: number;
  proposals_applied: number;
};
/** What loop_gate_counts() answers (207-stier-loop-status.sql). */
type GateCounts = { proposals_deferred: number; proposals_dropped: number };
/** What loop_deferred_counts() answers (307-stier-deferred-reasons.sql): one row a reason. */
type DeferredCount = { reason: DeferredReason; n: number };
/** What loop_transcript_counts() answers (357-transcript-counts.sql). */
type TranscriptRow = { due_in_30_days: number; waiting_for_summary: number; never_read: number };
/**
 * GET loop/status's transcripts (spec 7.3): the sessions whose body may go in the next 30 days,
 * those that wait for their summary, and those due that the loop never read. Zeros where the
 * server has TRANSCRIPT_RETENTION off: nothing is summarized or removed there.
 */
export type TranscriptCounts = {
  dueIn30Days: number;
  waitingForSummary: number;
  neverRead: number;
};
const NO_TRANSCRIPTS: TranscriptCounts = { dueIn30Days: 0, waitingForSummary: 0, neverRead: 0 };

/** Whether learning is on, why it waits, and the month's usage: a row each, and nothing counted. */
async function readState(tx: Tx, workspaceId: string, now: Date) {
  const [settings] = await tx.execute<{
    enabled: boolean;
    monthly_cap_cents: number | null;
    paused_reason: 'cap' | 'endpoint' | null;
  }>(
    sql`select enabled, monthly_cap_cents, paused_reason from loop_settings where workspace_id = ${workspaceId}`,
  );
  const usage = await monthUsage(tx, workspaceId, now);
  const inFlight = await inFlightMicroUsd(tx, workspaceId);
  const enabled = settings?.enabled ?? false;
  const capCents = settings?.monthly_cap_cents ?? null;
  // Read live: a raised cap shows at once, before the next job clears the stored reason. Batches
  // still at the provider count by their estimate, as in the cap check (models/cap.ts), and while
  // they run, a stored cap says the batch job found no room for its next item.
  const capWait = inFlight > 0 && settings?.paused_reason === 'cap';
  const paused: LoopStatus['paused'] = !enabled
    ? null
    : overCap(usage.costMicroUsd + inFlight, capCents) || capWait
      ? 'cap'
      : settings?.paused_reason === 'endpoint'
        ? 'endpoint'
        : null;
  return {
    enabled,
    paused,
    capCents,
    usage,
    costCents: centsOf(usage.costMicroUsd),
    inFlightCents: Math.ceil(inFlight / MICRO_USD_PER_CENT),
  };
}

/** The event of both reads below. */
const recordRead = (tx: Tx, caller: Caller, detail: Pick<LoopStatus, 'enabled' | 'paused'>) =>
  recordAudit(tx, caller, {
    action: 'loop.status.read',
    resourceKind: 'workspace',
    resourceId: caller.workspaceId,
    detail,
  });

/**
 * What the admin pages Settings and Access rules show of learning. They opened with getLoopStatus,
 * whose counts read every session, window and memory: seconds in a large workspace
 * (DEV-32571). This reads the settings, the days of this month that model_usage_days sums
 * (301-model-usage-days.sql) and the batches in flight. Workspace admins who are people only.
 */
export async function getLearningState(ctx: Ctx, caller: Caller): Promise<LearningState> {
  requireAdmin(caller);
  requireScope(caller, 'read');
  return withPrincipal(ctx.db, caller, async (tx) => {
    const state = await readState(tx, caller.workspaceId, new Date());
    const { enabled, paused, costCents, inFlightCents } = state;
    await recordRead(tx, caller, { enabled, paused });
    return { enabled, paused, costCents, inFlightCents };
  });
}

/**
 * GET loop/status: on or off and why paused, the loop's backlog and output, and this calendar
 * month's (UTC) usage. Its proposals by what became of them: `pending` (every proposal of the
 * workspace's loop agent with status pending, of any age, private ones included: a rebased one,
 * or one from before S-tier D1; the tick's settle step checks them against their sources, and a
 * person's or another agent's proposal is not counted), `deferred` (the gate holds them: not
 * checked yet, no calibration yet, the spend cap, endpoint trouble, or an AI client's write to a
 * skill waiting for the skill check), the deferred ones by that reason (`deferredByReason`, a row
 * no check has reached yet as `gate`), and this month's `applied` and `dropped`.
 * `accessCheckWaits`: one sentence while memories wait for the model that checks them against the
 * access rules, which may be down while learning goes on.
 * Workspace admins who are people only. Counts cover private items of other people, through
 * loop_status_counts(), loop_gate_counts() and loop_deferred_counts(); nothing is listed.
 * The transcripts the keep time will remove and the summaries that wait, through
 * loop_transcript_counts(), where the server has TRANSCRIPT_RETENTION on (cloud task 23).
 * It counts whole tables, so no page opens with it: getLearningState is for those.
 */
export async function getLoopStatus(
  ctx: Ctx,
  caller: Caller,
): Promise<LoopStatus & { transcripts: TranscriptCounts }> {
  requireAdmin(caller);
  requireScope(caller, 'read');
  const now = new Date();
  return withPrincipal(ctx.db, caller, async (tx) => {
    const state = await readState(tx, caller.workspaceId, now);
    const { enabled, paused, capCents, usage } = state;
    const [counts] = await tx.execute<Counts>(
      sql`select * from loop_status_counts(${monthStart(now).toISOString()}::timestamptz)`,
    );
    const [gate] = await tx.execute<GateCounts>(
      sql`select * from loop_gate_counts(${monthStart(now).toISOString()}::timestamptz)`,
    );
    const waiting = await tx.execute<DeferredCount>(sql`select * from loop_deferred_counts()`);
    const [kept] =
      ctx.env.TRANSCRIPT_RETENTION === 'on'
        ? await tx.execute<TranscriptRow>(sql`select * from loop_transcript_counts()`)
        : [];
    const [last] = await tx
      .select({
        at: auditEvents.occurredAt,
        action: auditEvents.action,
        detail: auditEvents.detail,
      })
      .from(auditEvents)
      .where(
        and(
          eq(auditEvents.workspaceId, caller.workspaceId),
          inArray(auditEvents.action, RUN_ACTIONS),
          eq(auditEvents.outcome, 'ok'),
        ),
      )
      .orderBy(desc(auditEvents.seq))
      .limit(1);

    const status: LoopStatus & { transcripts: TranscriptCounts } = {
      enabled,
      paused,
      accessCheckWaits: (await accessCheckDownSince(tx)) ? CHECK_WAITS : null,
      sourcesWaiting: counts?.sources_waiting ?? 0,
      memoriesThisMonth: counts?.memories_this_month ?? 0,
      proposals: {
        pending: counts?.proposals_pending ?? 0,
        applied: counts?.proposals_applied ?? 0,
        deferred: gate?.proposals_deferred ?? 0,
        dropped: gate?.proposals_dropped ?? 0,
        deferredByReason: Object.fromEntries(waiting.map((row) => [row.reason, Number(row.n)])),
      },
      usage: {
        calls: usage.calls,
        charsRead: usage.charsRead,
        pagesRead: Math.ceil(usage.charsRead / CHARS_PER_PAGE),
        inputTokens: usage.inputTokens,
        cachedTokens: usage.cachedTokens,
        outputTokens: usage.outputTokens,
        costCents: state.costCents,
        inFlightCents: state.inFlightCents,
      },
      monthlyCapCents: capCents,
      lastRun: last
        ? {
            at: last.at.toISOString(),
            kind: last.action === 'loop.first_pass' ? 'first_pass' : 'old_sources',
            queued: runCount(last.action, last.detail),
          }
        : null,
      transcripts: kept
        ? {
            dueIn30Days: Number(kept.due_in_30_days),
            waitingForSummary: Number(kept.waiting_for_summary),
            neverRead: Number(kept.never_read),
          }
        : NO_TRANSCRIPTS,
    };
    await recordRead(tx, caller, { enabled, paused });
    return status;
  });
}

/**
 * The event's own count: `groups` of a first pass, `queued` of an old-sources run. 0 when that key
 * holds no whole, non-negative number (the response's `queued` is an integer).
 */
function runCount(action: string, detail: Record<string, unknown>): number {
  const value = detail[RUN_COUNT_KEY[action] ?? ''];
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}
