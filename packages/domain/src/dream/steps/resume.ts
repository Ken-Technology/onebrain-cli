import type { Tx } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import type { DreamRun } from '../steps.ts';

/**
 * A place in a place's memories, in (created_at, id) order: after the memory `id` saved at `at`,
 * or from `at` on when `id` is null. `at` is Postgres's own text of the timestamp, so no
 * microsecond is lost on the way through JavaScript.
 */
export type Point = { at: string; id: string | null };

/**
 * The merge step's one full sweep of a place with a calibrated verifier (task 183), as a pass left
 * it: `running` from the place's first memory on, across passes, or `done` once a pass of it read
 * to the newest memory; null when none began (every pass so far waited for a calibration, or ran
 * before the sweeps).
 */
export type Sweep = 'running' | 'done' | null;

/** Where a step starts with no pass before: the first memory. */
export const FIRST: Point = { at: '-infinity', id: null };

/**
 * The dream_runs columns where each step stores its point, and the merge step its sweep
 * (sql.raw: fixed names only).
 */
const COLUMNS: Record<'merge' | 'links' | 'contradictions', { at: SQL; id: SQL; sweep?: SQL }> = {
  merge: {
    at: sql.raw('merge_after_at'),
    id: sql.raw('merge_after_id'),
    sweep: sql.raw('merge_sweep'),
  },
  links: { at: sql.raw('links_after_at'), id: sql.raw('links_after_id') },
  contradictions: {
    at: sql.raw('contradictions_after_at'),
    id: sql.raw('contradictions_after_id'),
  },
};
type Step = keyof typeof COLUMNS;

const NIL = '00000000-0000-0000-0000-000000000000';

/** The run's place as a condition on a dream_runs row `r`. */
const samePlace = (run: DreamRun): SQL =>
  run.folderNodeId
    ? sql`r.folder_node_id = ${run.folderNodeId}`
    : sql`(r.folder_node_id is null and r.owner_principal_id = ${run.ownerPrincipalId})`;

/** The memories `m` after `point`, as a condition. The nil uuid sorts before every id. */
export const after = (point: Point): SQL =>
  sql`(m.created_at, m.id) > (${point.at}::timestamptz, coalesce(${point.id}::uuid, ${NIL}::uuid))`;

/** The point (and sweep) the place's latest other pass left for `step`, as resumePoint reads it. */
async function latest(
  tx: Tx,
  run: DreamRun,
  step: Step,
): Promise<{ point: Point; sweep: Sweep } | null> {
  const column = COLUMNS[step];
  const [row] = await tx.execute<Point & { sweep: Sweep }>(sql`
    select coalesce(r.${column.at}, r.started_at)::text as at, r.${column.id} as id,
           ${column.sweep ? sql`r.${column.sweep}` : sql`null::text`} as sweep
      from dream_runs r
     where r.workspace_id = ${run.workspaceId} and r.id <> ${run.id} and ${samePlace(run)}
       and r.started_at is not null and (r.${column.at} is not null or r.state = 'done')
     order by r.started_at desc
     limit 1`);
  return row ? { point: { at: row.at, id: row.id }, sweep: row.sweep } : null;
}

/**
 * Where `step` starts in the run's place: the point the place's latest other pass stored for it,
 * or the start of the latest done pass that stored none (a pass from before the points); the
 * first memory when there is neither. A pass whose step read nothing (the embedder failed, an
 * error, the job cancelled before it) stores no point and, as it ends failed, is passed over, so
 * the next pass starts where it did.
 */
export async function resumePoint(tx: Tx, run: DreamRun, step: Step): Promise<Point> {
  return (await latest(tx, run, step))?.point ?? FIRST;
}

/**
 * The merge step's point, as resumePoint, and the sweep the same pass stored with it (Sweep):
 * storePoint writes both on one row, so a pass passed over takes its sweep with it.
 */
export async function resumeMerge(tx: Tx, run: DreamRun): Promise<{ point: Point; sweep: Sweep }> {
  return (await latest(tx, run, 'merge')) ?? { point: FIRST, sweep: null };
}

/**
 * Stores on the run where the next pass of its place starts `step`: after `point`, or, when the
 * step read to the newest memory (null), from this run's start, the window a done pass gives. The
 * merge step stores its sweep with it (resumeMerge).
 */
export async function storePoint(
  tx: Tx,
  run: DreamRun,
  step: Step,
  point: Point | null,
  sweep: Sweep = null,
): Promise<void> {
  const column = COLUMNS[step];
  await tx.execute(sql`
    update dream_runs
       set ${column.at} = coalesce(${point?.at ?? null}::timestamptz, started_at),
           ${column.id} = ${point?.id ?? null}::uuid
           ${column.sweep ? sql`, ${column.sweep} = ${sweep}` : sql``}
     where workspace_id = ${run.workspaceId} and id = ${run.id}`);
}
