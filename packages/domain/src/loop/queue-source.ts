import { FRESH_EXTRACT_PRIORITY, log, loopSourceKey, QUEUES, sendJob } from '@onebrain/core';
import { withLoop } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { endpointWithoutKey } from '../models/chain.ts';
import type { Ctx, LoopDeps } from '../types.ts';
import { usesBatch } from './batches.ts';
import { sendExtractions } from './extract.ts';
import { loadLoopState } from './guard.ts';
import { cutNow } from './thresholds.ts';
import { insertExtractions } from './tick/queue-extractions.ts';

/**
 * Queues the loop-source job for a source createSource just stored (DEV-32621), keyed by its id,
 * so a source waits in the queue at most once. Called after the commit that wrote the row: the
 * API's role may send to pg-boss but not insert an extraction, which is the loop's. A lost send
 * costs only time: the tick's next look (queueExtractions) makes the row. It never fails the
 * capture.
 */
export async function queueSource(
  ctx: Pick<Ctx, 'queue'>,
  workspaceId: string,
  sourceId: string,
): Promise<void> {
  const job = { workspaceId, sourceId };
  try {
    await sendJob(ctx.queue, QUEUES.loopSource, job, { singletonKey: loopSourceKey(job) });
  } catch (error) {
    log.warn('Could not queue the new source for the loop', {
      workspaceId,
      name: (error as Error).name,
    });
  }
}

/**
 * The loop-source job: makes the extraction row of one source that just arrived, by the tick's
 * own statement (insertExtractions), and sends loop-extract for it at once, ahead of the backlog
 * (FRESH_EXTRACT_PRIORITY). So a session is read within seconds of its capture, not at the next
 * tick. The tick stays the safety net: every 5 minutes it makes the row of any source this job
 * missed (of a few sessions only once a day, queueExtractions), and sends every queued row again.
 *
 * Does nothing with the loop off, with no endpoint to call, for a source created before the latest
 * switch-on, of another kind, or whose folder was deleted. When the workspace's calls go through a
 * batch endpoint (usesBatch, as the tick asks; batch mode on an endpoint with no batch route calls
 * direct) the row is the batch job's. While the workspace waits (an endpoint in trouble, the cap)
 * nothing is sent: the tick's one probe decides when the endpoint is back, and its send finds this
 * row then. An endpoint that rests (models/chain.ts) still gets its row, or the source would wait
 * for the tick's look; a loop-extract job that runs meanwhile waits without a call. Writes ids
 * only, so no audit event: loop.extract follows when the source is read. Answers the number of rows
 * made, 0 or 1.
 */
export async function runSource(
  deps: LoopDeps,
  workspaceId: string,
  sourceId: string,
): Promise<number> {
  const state = await loadLoopState(deps, workspaceId);
  if (!state || !endpointWithoutKey(deps, state, { evenResting: true })) return 0;
  const { made, paused } = await withLoop(deps.db, workspaceId, async (tx) => {
    const { made: rows } = await insertExtractions(tx, workspaceId, {
      limit: 1,
      sourceId,
      cut: cutNow(deps.env),
    });
    if (rows.length === 0) return { made: rows, paused: false };
    const [settings] = await tx.execute<{ paused_reason: string | null }>(
      sql`select paused_reason from loop_settings where workspace_id = ${workspaceId}`,
    );
    return { made: rows, paused: settings?.paused_reason != null };
  });
  if (!paused && !usesBatch(deps, state, 'extract')) {
    await sendExtractions(deps, workspaceId, made, FRESH_EXTRACT_PRIORITY);
  }
  return made.length;
}
