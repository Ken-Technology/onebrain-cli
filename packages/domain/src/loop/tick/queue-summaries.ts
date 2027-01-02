import { FRESH_SUMMARY_PRIORITY, QUEUES, sendJob } from '@onebrain/core';
import { withLoop } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { readRoom } from '../../models/cap.ts';
import { endpointWithoutKey } from '../../models/chain.ts';
import { costMicroUsd } from '../../models/usage.ts';
import type { LoopDeps } from '../../types.ts';
import { sourceIsLive } from '../extract.ts';
import type { LoopState } from '../guard.ts';
import { type Thresholds, thresholds } from '../thresholds.ts';

/** What one extraction window may cost: the window, the prompt around it, and its 2,000-token answer. */
const windowUsage = (t: Thresholds) => ({
  inputTokens: t.windowTokens + 2_000,
  cachedTokens: 0,
  outputTokens: 2_000,
});
/** What one summary may cost: 12,000 tokens of conversation, the prompt, and its 1,500-token answer (task 22). */
const SUMMARY_USAGE = { inputTokens: 13_000, cachedTokens: 0, outputTokens: 1_500 };
/**
 * The earliest a session's body may go, from its own dates: the keep time after the session
 * (36,500 days stand in for a workspace that keeps transcripts until someone deletes them), and
 * never before 30 days after it was stored. `s` is source_items, `w` its workspace.
 */
const REMOVAL_AT = sql`greatest(
  coalesce(s.occurred_at, s.created_at) + make_interval(days => coalesce(w.transcript_retention_days, 36500)),
  s.created_at + interval '30 days')`;
/** A session stored this recently is fresh: it is sent before every session of the stored backlog. */
const FRESH_WITHIN = sql`interval '1 day'`;
const FRESH = sql`s.created_at > now() - ${FRESH_WITHIN}`;

/**
 * The tick's last step, for one workspace, where the server has TRANSCRIPT_RETENTION=on (spec
 * 7.2). Sends loop-summarize for the sessions that wait for their summary, at most tickSources.
 * The sessions stored in the last day (FRESH_WITHIN) go first, newest first, then the rest nearest
 * their removal date first, then by id, because in the first hours after retention is turned on
 * (or after a restore) a busy day waits at 30 summaries a minute for one reader, and nearest its
 * removal date first would put a session captured then last, hours behind the others. A fresh
 * session's job is sent with FRESH_SUMMARY_PRIORITY, so it is not queued behind the backlog's jobs
 * sent before it either; a backlog job keeps the default priority. Among fresh jobs pg-boss reads
 * the first sent first, so a session stored after the last tick still waits behind the fresh jobs
 * that earlier ticks sent. Their number is bounded, so it needs no priority of its own: while the
 * readers finish more summaries between two ticks than sessions are stored (one reader: 150 in 5
 * minutes), every fresh job still waiting is for a session of the next pick, so at most tickSources
 * (200) of a workspace wait at once. A session stored now is sent at the next tick, within 5
 * minutes, behind at most 199 jobs, 6.6 minutes at 30 a minute: about 12 minutes to its summary,
 * inside the acceptance test's 15. With N workspaces that each hold a fresh backlog, their fresh
 * jobs add up to N times that, so the 12 minutes holds for one such workspace. The spec makes a
 * summary when the session is captured, so under a monthly cap that binds, new sessions take the
 * room before the stored backlog: a stored session may reach its removal date without a summary,
 * and the source.expire audit event says so, as it does today.
 * Extraction goes first under the cap: the room left this month
 * (readRoom) less what the queued extraction windows may cost pays for the summaries sent, each
 * reserved at SUMMARY_USAGE, both at the prices of the entry their kind calls (MODEL_BY_KIND may
 * name one for each). Nothing while the loop waits for an endpoint, or where no endpoint
 * has a key. A `cap` pause does not stop it: the live room decides, as in queueExtractions, and a
 * summary job's settleCap lifts a pause left over from last month. A session whose body is in the
 * transcripts store is sent only where this process has that store. A session whose last try made
 * no summary (summary_tried_at, source_summary_tried) waits before it is sent again: 1 day, doubled
 * for each try that may have been paid for (summary_tries), up to 64 days. So a row that cannot be
 * summarized takes no slot from the others, and one that can never be is paid for a few times at
 * most before its body is removed. A 429, or an endpoint already down when the job read the body,
 * records no try the first time in a row (summarize.ts, DEV-34003): such a row keeps its place
 * once. Its next failure in a row is recorded like any other, so a row the endpoint always answers
 * 429 takes a slot at two ticks, refused and not billed, and then waits its day. Nothing while an
 * erasure of the workspace is queued or running: the job would stop at it. Old sessions are sent
 * too: the summary does not wait for extraction. Writes nothing and records no audit event:
 * loop.summarize follows when the job stores the summary. The queue is `short`, and the job's
 * singletonKey is the source id, so a session is never waiting twice. Answers the number of jobs
 * sent: a session whose job still waits is picked again and not counted.
 */
export async function queueSummaries(deps: LoopDeps, state: LoopState): Promise<number> {
  if (deps.env.TRANSCRIPT_RETENTION !== 'on') return 0;
  const endpoint = endpointWithoutKey(deps, state, { jobKind: 'summarize' });
  const extracts = endpointWithoutKey(deps, state, { jobKind: 'extract' });
  if (!endpoint || !extracts) return 0;
  const t = thresholds(deps.env);
  const rows = await withLoop(
    deps.db,
    state.workspaceId,
    async (tx) => {
      const [settings] = await tx.execute<{ paused_reason: string | null }>(
        sql`select paused_reason from loop_settings where workspace_id = ${state.workspaceId}`,
      );
      if (settings?.paused_reason === 'endpoint') return [];
      const [erasure] = await tx.execute<{ open: boolean }>(
        sql`select loop_erasure_open() as open`,
      );
      if (erasure?.open) return [];
      const [queued] = await tx.execute<{ n: number }>(sql`
        select count(*)::int as n from extractions
        where workspace_id = ${state.workspaceId} and state = 'queued'`);
      const room = await readRoom(tx, deps, state.workspaceId);
      const left = room.left - (queued?.n ?? 0) * costMicroUsd(extracts, windowUsage(t), false);
      if (left <= 0) return [];
      const each = costMicroUsd(endpoint, SUMMARY_USAGE, false);
      const most = each > 0 ? Math.min(t.tickSources, Math.floor(left / each)) : t.tickSources;
      if (most === 0) return [];
      return tx.execute<{ id: string; fresh: boolean }>(sql`
        select s.id, ${FRESH} as fresh
        from source_items s
        join workspaces w on w.id = s.workspace_id
        where s.workspace_id = ${state.workspaceId} and s.kind = 'session'
          and s.summary_at is null and s.content_removed_at is null
          and (s.summary_tried_at is null
            or s.summary_tried_at < now() - make_interval(days => (1 << least(s.summary_tries, 6)::int)))
          ${deps.transcripts ? sql`` : sql`and s.content_blob is null`}
          and ${sourceIsLive(sql`s`)}
        order by fresh desc, case when ${FRESH} then s.created_at end desc, ${REMOVAL_AT}, s.id
        limit ${most}`);
    },
    { readOnly: true },
  );
  // After the commit, ids only. sendJob answers null where the session's job still waits.
  let sent = 0;
  for (const row of rows) {
    const job = { workspaceId: state.workspaceId, sourceId: row.id };
    const options = row.fresh
      ? { singletonKey: row.id, priority: FRESH_SUMMARY_PRIORITY }
      : { singletonKey: row.id };
    if (await sendJob(deps.queue, QUEUES.loopSummarize, job, options)) sent++;
  }
  return sent;
}
