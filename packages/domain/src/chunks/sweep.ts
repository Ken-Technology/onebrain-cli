import { log, queueNextSweep, type WorkerQueue } from '@onebrain/core';
import { type SQL, sql } from 'drizzle-orm';
import { catchUpForgotten, continueEmbeddings, REEMBED_PASS_MS } from '../embeddings/reembed.ts';
import { errorText } from '../embeddings/remote.ts';
import { requeueErasures } from '../erasure/run.ts';
import { requeueWorkspaceDeletes } from '../lifecycle/delete.ts';
import type { Embedder } from '../types.ts';
import { enqueueChunks } from './enqueue.ts';
import type { IndexDeps } from './index-owner.ts';

const PAGE = 1_000;
/** The furthest back a 15-minute pass looks; a full pass (nightly, or queueFullSweep) looks at all. */
export const SWEEP_RECENT = '1 day';
/**
 * How far before its mark a pass looks: unchunked_owners() leaves an owner alone for its first 10
 * minutes, and a row is seen only once its transaction commits, later than its created_at.
 */
const SWEEP_OVERLAP = '30 minutes';
/**
 * How old `marks.day` may get before a pass looks at a whole day of owners again: an hour, less room
 * for a pass that starts early. Some owners lose their chunks, or are first seen, long after they
 * were written, with no failed job to say so: a restore whose job was never queued, a failed erasure,
 * a transaction open longer than SWEEP_OVERLAP.
 */
const SWEEP_DAY_EVERY = '50 minutes';

/**
 * When the last pass that left nothing behind started, as timestamptz text on the database's clock:
 * `owners` for listing no unchunked owner, `day` for one of those that looked at the whole day,
 * `fills` for embedding all it found. The caller keeps one object across passes.
 */
export type SweepMarks = {
  owners?: string | undefined;
  day?: string | undefined;
  fills?: string | undefined;
};

/**
 * One sweep, in this order:
 * 1. Sends lost erasure and workspace-delete jobs again (requeueErasures, requeueWorkspaceDeletes).
 * 2. Queues a bulk chunk job for each live owner, of workspaces with an active key, with no chunks
 *    and written over 10 minutes ago: at most 5,000 a pass and 500 per workspace, oldest first
 *    (unchunked_owners in 305-sweep-recent.sql), so one failing workspace cannot starve others. The
 *    chunk queue keeps one job per owner.
 * 3. Within 10 minutes (pg-boss expires the job at 15), continues unfinished re-embeds and fills
 *    chunks without vectors, each workspace with an even share (continueEmbeddings).
 * 4. In the time left, gives forgets with no vector of the current model one (catchUpForgotten).
 *
 * The 15-minute pass looks only at owners and chunks created since its last clean pass (`marks`, less
 * SWEEP_OVERLAP), never further back than SWEEP_RECENT, and about once an hour (SWEEP_DAY_EVERY) at
 * the whole day. What a pass leaves behind holds its mark, so it is tried again for a day. A `full`
 * pass (nightly, or after an erasure or context backfill) looks at everything and drops the marks
 * first. A fill that runs out of time with work left, having embedded something, queues a full pass at
 * once (queueNextSweep), so a backlog drains; one that embedded nothing waits for the schedule. A
 * failed insert is logged and the sweep goes on; `signal` stops it. `passMs` and `now` are for tests.
 */
export async function sweepIndex(
  deps: IndexDeps & { queue: WorkerQueue },
  signal?: AbortSignal,
  {
    passMs = REEMBED_PASS_MS,
    now = Date.now,
    full = false,
    marks = {},
  }: {
    passMs?: number;
    now?: () => number;
    full?: boolean;
    marks?: SweepMarks | undefined;
  } = {},
): Promise<{ owners: number }> {
  try {
    await requeueErasures(deps);
  } catch (error) {
    log.warn('Sweep could not requeue erasures', { error: errorText(error) });
  }
  try {
    await requeueWorkspaceDeletes(deps);
  } catch (error) {
    log.warn('Sweep could not requeue workspace deletes', { error: errorText(error) });
  }
  const deadline = now() + passMs;
  const local: Embedder = {
    modelId: deps.modelId,
    embed: deps.embed,
    ...(deps.embedMany ? { embedMany: deps.embedMany } : {}),
  };
  if (full) {
    delete marks.owners;
    delete marks.day;
    delete marks.fills;
  }
  const since = await sinceMarks(deps, marks);
  const ownersSince = full ? '-infinity' : since.owners;
  const rows = await deps.db.execute<{
    workspace_id: string;
    owner_kind: 'file_version' | 'memory';
    owner_id: string;
  }>(
    sql`select workspace_id, owner_kind, owner_id from unchunked_owners(${ownersSince}::timestamptz)`,
  );
  if (rows.length === 0) {
    marks.owners = since.start;
    if (full || since.day) marks.day = since.start;
  }
  // unchunked_owners() lists at most 5,000; queued a page at a time, so one failed insert loses
  // only its page, which the next pass lists again.
  for (let at = 0; at < rows.length; at += PAGE) {
    if (signal?.aborted) return { owners: rows.length };
    const page = rows.slice(at, at + PAGE);
    try {
      await enqueueChunks(
        deps.queue,
        page.map((row) => ({
          workspaceId: row.workspace_id,
          ownerKind: row.owner_kind,
          ownerId: row.owner_id,
        })),
      );
    } catch (error) {
      log.warn('Sweep could not queue a page of owners', {
        owners: page.length,
        error: errorText(error),
      });
    }
  }
  const fillsSince = full ? '-infinity' : since.fills;
  const pass = await continueEmbeddings(deps, local, deadline, signal, now, fillsSince);
  if (pass.clean) marks.fills = since.start;
  if (pass.more && pass.embedded > 0) {
    try {
      await queueNextSweep(deps.queue);
    } catch (error) {
      log.warn('Sweep could not queue its next pass', { error: errorText(error) });
    }
  }
  try {
    await catchUpForgotten(deps, local, deadline, signal, now);
  } catch (error) {
    log.warn('Sweep could not catch up forgotten memories', { error: errorText(error) });
  }
  return { owners: rows.length };
}

/**
 * The pass's start and the bounds of a 15-minute one: SWEEP_OVERLAP before each mark, at the earliest
 * SWEEP_RECENT before now, also without a mark (greatest() passes over a null). The owners mark counts
 * only while `marks.day` is younger than SWEEP_DAY_EVERY and not ahead of a clock set back; `day` says
 * this pass looks at the whole day. Timestamptz text on the database's clock.
 */
async function sinceMarks(deps: IndexDeps, marks: SweepMarks) {
  const day = sql`now() - ${SWEEP_RECENT}::interval`;
  const since = (mark: SQL) => sql`greatest(${day}, ${mark} - ${SWEEP_OVERLAP}::interval)`;
  const owners = since(sql`case
    when ${marks.day ?? null}::timestamptz between now() - ${SWEEP_DAY_EVERY}::interval and now()
    then ${marks.owners ?? null}::timestamptz end`);
  const [row] = await deps.db.execute<{
    start: string;
    owners: string;
    day: boolean;
    fills: string;
  }>(
    sql`select now()::text as start, ${owners}::text as owners, ${owners} = ${day} as day,
               ${since(sql`${marks.fills ?? null}::timestamptz`)}::text as fills`,
  );
  if (!row) throw new Error('The database answered no time');
  return row;
}
