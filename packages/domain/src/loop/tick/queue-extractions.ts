import { BULK_PRIORITY, loopExtractionKey, QUEUES, sendJob } from '@onebrain/core';
import { type Tx, withLoop } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import type { LoopDeps } from '../../types.ts';
import { usesBatch } from '../batches.ts';
import { sourceIsLive } from '../extract.ts';
import type { LoopState } from '../guard.ts';
import { cutNow, thresholds, type WindowCut } from '../thresholds.ts';

const DAY_MS = 24 * 60 * 60_000;
/**
 * How far back a tick between two full scans looks for sessions with no row: one captured while the
 * worker was down is still queued once it is back.
 */
const RECENT_MS = 7 * DAY_MS;
/**
 * When the day's full scan is due, after midnight UTC: 00:40. A worker that restarts just then runs
 * none until the next night. A server that updates every half hour, at :05 and :35, restarts it at about
 * :20 to :35 and :50 to :05.
 */
const FULL_SCAN_AT_MS = 40 * 60_000;

/**
 * The tick's first step, for one workspace. Inserts an extraction (ordinal 0, queued) for each
 * session or upload created since the loop was switched on that has none, oldest first, at most
 * tickSources. A source whose folder is deleted gets none: it is never read.
 *
 * The loop-source job (queue-source.ts) makes the row of nearly every source as it arrives. For one
 * it missed, the worker's tick takes two looks, each down an index and each with that limit:
 * - at the sessions of the last 7 days whose first window is not read yet
 *   (source_items_outcomes_due_idx: reading it sets outcomes_at, which takes the session out);
 * - at the uploads (source_items_hash_unique).
 * What they do not see (a session older than 7 days) is found by the full scan, which reads every source since the switch-on. It runs once a day, at the
 * first tick past 00:40 UTC (deps.extractionScans), and never because the worker restarted. It also
 * runs at the tick after one that failed or whose look or scan picked as many sources as its limit,
 * and after the clock was set back.
 * The rest of the step runs at every tick.
 *
 * Then sends the waiting rows again, oldest source first. The two kinds are read apart, each with
 * its own limit of tickSources, so rows that wait for one thing never take the places of the other:
 * - loop-merge for a row whose candidates wait, in both modes (merge is always direct). While the
 *   workspace waits for an endpoint one goes out, for the row with the oldest updated_at, not one
 *   per row: each would call the same endpoint in trouble;
 * - on the direct path (direct mode, or batch mode on an endpoint without a batch route),
 *   loop-extract for a queued row, at BULK_PRIORITY in batch mode. On the batch path queued rows
 *   are the batch job's.
 *
 * A job that waited (endpoint trouble, the cap) left its row as it was, and this is what runs it
 * again. While the workspace waits for an endpoint (paused_reason is `endpoint`), one loop-extract
 * goes out and not one per row: each would make a call to find the same trouble. It is the queued
 * row tried least recently (updated_at, which runExtraction moves when a call meets endpoint
 * trouble), not the oldest: a row the endpoint never takes, such as a source larger than the
 * key's rate limit, would otherwise be the probe of every tick and hold every later session back.
 * An answer that came back 200 lifts the pause, and the next tick sends them all. A refused
 * request (400, 413) lifts nothing: its row spent an attempt and is tried last from then on.
 *
 * A probe that makes no call does not hold the workspace either. Its row leaves `queued` (a
 * deleted folder, a source kind with no prompt or a window that no longer exists sets it
 * `skipped` (SkipReason in extract.ts), a deleted source takes the row with it), so the next tick tries another row. And when the workspace waits for an endpoint with no
 * queued row left to try, the pause is cleared here: nothing else would ever lift it, and the next
 * call that meets the trouble sets it again.
 *
 * On the batch path the tick sends no probe: queued rows are the batch job's, and no direct call
 * comes back to lift the pause while sessions keep arriving. So there the tick clears the pause
 * itself, with or without queued rows, but only once it is 30 minutes old. Not on every run: the
 * tick runs every 5 minutes and the batch job every 10, so a pause cleared by each tick would be
 * gone before the batch job ever saw it, and the job would submit again on every run of an
 * outage. The age is read from loop_settings.updated_at: the statement that sets the pause
 * changes the row only when the pause is not on yet, so that is when the pause began. Task 07's
 * batch job sets the pause with that same statement on submit or poll trouble and skips a run
 * while it is set, so this clear is what lets it try again, once in 30 minutes.
 *
 * While the workspace waits for the cap it clears refused_at on its queued rows: a row the endpoint
 * turned away before the cap is skipped only for refusals that start again after it (waitForEndpoint
 * in extract.ts), so the rush of old sessions when the cap lifts cannot retire a healthy one.
 *
 * Each limit of tickSources is per reader: with LOOP_CONCURRENCY readers on loop-extract and on
 * loop-merge the tick sends, and a scan adds, that many times tickSources. A reader that takes 5
 * seconds a call gets through 60 rows between two ticks, so 200 rows a tick would hold 16 readers
 * to the pace of three. While the workspace waits for an endpoint it is still one probe of each
 * kind.
 *
 * Writes ids only, so it records no audit event: loop.extract follows when the source is read.
 * Answers the number of new rows.
 */
export async function queueExtractions(deps: LoopDeps, state: LoopState): Promise<number> {
  const limit = thresholds(deps.env).tickSources * deps.env.LOOP_CONCURRENCY;
  const now = deps.now().getTime();
  const scans = deps.extractionScans;
  // A worker that does not know when it last scanned this workspace counts from now on.
  const scannedAt = scans ? (scans.get(state.workspaceId) ?? now) : 0;
  const due = now - ((now - FULL_SCAN_AT_MS) % DAY_MS); // the newest 00:40 UTC
  const full = scannedAt < due || scannedAt > now;
  const looks: (Look | undefined)[] = full
    ? [undefined]
    : [{ unmarkedSince: new Date(now - RECENT_MS) }, 'uploads'];
  scans?.set(state.workspaceId, 0); // the next tick scans, unless this one gets through (below)
  const { found, merges, extracts } = await withLoop(deps.db, state.workspaceId, async (tx) => {
    const found: { picked: number; made: { id: string }[] }[] = [];
    for (const look of looks) {
      found.push(
        await insertExtractions(tx, state.workspaceId, { limit, look, cut: cutNow(deps.env) }),
      );
    }
    const waiting = (rowState: 'queued' | 'extracted', most: number) =>
      tx.execute<{ id: string }>(sql`
        select e.id
        from extractions e
        join source_items s on s.workspace_id = e.workspace_id and s.id = e.source_item_id
        where e.workspace_id = ${state.workspaceId} and e.state = ${rowState}
        order by s.created_at, s.id, e.ordinal
        limit ${most}`);
    const [settings] = await tx.execute<{ paused_reason: string | null }>(
      sql`select paused_reason from loop_settings where workspace_id = ${state.workspaceId}`,
    );
    // A row that waits for the cap is never skipped for the endpoint's refusals of before
    // (extract.ts waitForEndpoint): its clock starts again with its next refusal.
    if (settings?.paused_reason === 'cap') {
      await tx.execute(sql`
        update extractions set refused_at = null
        where workspace_id = ${state.workspaceId} and state = 'queued' and refused_at is not null`);
    }
    const paused = settings?.paused_reason === 'endpoint';
    const extracted = paused
      ? await tx.execute<{ id: string }>(sql`
          select id from extractions
          where workspace_id = ${state.workspaceId} and state = 'extracted'
          order by updated_at, id
          limit 1`)
      : await waiting('extracted', limit);
    // Queued rows are sent as direct calls here, or left to the batch job. queue-source.ts and
    // extract.ts ask the same (usesBatch) for the rows they just made.
    const direct = !usesBatch(deps, state, 'extract');
    // While the workspace waits for an endpoint: the one row to try, the one tried least recently.
    const probe =
      paused && direct
        ? await tx.execute<{ id: string }>(sql`
          select e.id
          from extractions e
          join source_items s on s.workspace_id = e.workspace_id and s.id = e.source_item_id
          where e.workspace_id = ${state.workspaceId} and e.state = 'queued'
          order by e.updated_at, s.created_at, s.id, e.ordinal
          limit 1`)
        : [];
    if (paused && (!direct || probe.length === 0)) {
      await tx.execute(sql`
        update loop_settings set paused_reason = null, updated_at = now()
        where workspace_id = ${state.workspaceId} and paused_reason = 'endpoint'
          ${direct ? sql`` : sql`and updated_at <= now() - interval '30 minutes'`}`);
    }
    let queued: { id: string }[] = [];
    if (direct) queued = paused ? [...probe] : [...(await waiting('queued', limit))];
    return { found, merges: [...extracted], extracts: queued };
  });
  if (found.every(({ picked }) => picked < limit))
    scans?.set(state.workspaceId, full ? now : scannedAt);
  // After the commit. The queues are `short`: a row whose job still waits is not queued twice.
  for (const [name, rows] of [
    [QUEUES.loopMerge, merges],
    [QUEUES.loopExtract, extracts],
  ] as const) {
    for (const row of rows) {
      const job = { workspaceId: state.workspaceId, extractionId: row.id };
      const bulk = name === QUEUES.loopExtract && state.mode === 'batch';
      await sendJob(deps.queue, name, job, {
        singletonKey: loopExtractionKey(job),
        ...(bulk ? { priority: BULK_PRIORITY } : {}),
      });
    }
  }
  return found.reduce((rows, { made }) => rows + made.length, 0);
}

/** The sources one look of the tick goes through (queueExtractions): each has an index of its own. */
type Look = { unmarkedSince: Date } | 'uploads';

/**
 * The first extraction row (ordinal 0, queued) of each session or upload of the workspace created
 * since the loop was last switched on, live, with no row yet: oldest first, at most `limit`, or
 * only that of `sourceId`, or only those of `look`: the uploads, or the sessions captured since
 * `unmarkedSince`. That time is a parameter: worked out inside the
 * statement, the planner cannot tell how few sessions it leaves. The tick and the loop-source job
 * (queue-source.ts) make their rows with this one statement, so a source that just arrived gets
 * exactly the row the tick would make, and the two racing for one source make one row (the unique
 * ordinal). The row keeps `cut`, today's numbers for cutting a source (cutNow): every row of the
 * source is read with them, whatever they are by then (windowOf in extract.ts). Answers the ids it
 * inserted and how many sources it picked: more than it inserted when the other made a row
 * meanwhile.
 */
export async function insertExtractions(
  tx: Tx,
  workspaceId: string,
  options: { limit: number; sourceId?: string; look?: Look; cut: WindowCut },
): Promise<{ picked: number; made: { id: string }[] }> {
  const { look } = options;
  const kind =
    look === undefined
      ? sql`s.kind in ('session', 'upload')`
      : look === 'uploads'
        ? sql`s.kind = 'upload'`
        : sql`s.kind = 'session' and s.outcomes_at is null
        and s.created_at >= ${look.unmarkedSince.toISOString()}::timestamptz`;
  const [row] = await tx.execute<{ picked: number; made: string[] }>(sql`
    with picked as (
      select s.workspace_id, s.id
      from source_items s
      where s.workspace_id = ${workspaceId}
        ${options.sourceId === undefined ? sql`` : sql`and s.id = ${options.sourceId}`}
        and ${kind}
        and s.created_at >= (select enabled_at from loop_settings where workspace_id = ${workspaceId})
        and ${sourceIsLive(sql`s`)}
        and not exists (
          select 1 from extractions e where e.workspace_id = s.workspace_id and e.source_item_id = s.id)
      order by s.created_at, s.id
      limit ${options.limit}
    ), made as (
      insert into extractions (workspace_id, source_item_id, ordinal, state, cut)
      select workspace_id, id, 0, 'queued', ${JSON.stringify(options.cut)}::jsonb from picked
      on conflict (source_item_id, ordinal) do nothing
      returning id
    )
    select (select count(*)::int from picked) as picked,
      array(select id::text from made) as made`);
  return { picked: row?.picked ?? 0, made: (row?.made ?? []).map((id) => ({ id })) };
}
