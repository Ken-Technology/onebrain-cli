import { decide, type Scored } from './decide.ts';

/**
 * One held-out memory: a filed memory that is in no folder's profile. `folderId` is the folder it
 * is filed in (on the map or not), `sensitive` says that folder is a similarity-off folder of the
 * map or lies under one, `half` which half of the sample it is in (0 picks the floor and the
 * margin, 1 measures them), and `scored` its scores for the profiled folders of the map as a save
 * would read them (folder_score): every folder similarity may route to (`blocks` false: the
 * tuning decides which of them it may pick, tunePickable), and the strongest blocker (similarity
 * off, or under a similarity-off folder).
 */
export type Held = { folderId: string; sensitive: boolean; half: 0 | 1; scored: Scored[] };

/** The share of the routed held-out memories of the measuring half that must land in their own folder. */
export const TUNE_PRECISION = 0.95;
/**
 * The bar a floor and a margin must reach on the half that picks them. Two points above
 * TUNE_PRECISION: a pair that only just reaches the bar where it was chosen would fall under it
 * on the other half about half the time.
 */
export const TUNE_PICK_PRECISION = 0.97;
/** The newest held-out memories a tuning reads (profiles.ts). */
export const TUNE_HELD_OUT = 4_000;
/**
 * The fewest held-out memories a tuning reads. Under it the similarity step stays off: each half
 * is then under 500, and a folder that holds a twentieth of the workspace has under 25 memories in
 * a half, too few to see whether the router confuses it with its neighbour. The hold-out is 3 in 16
 * of the filed memories (profiles.ts), so 1,000 takes about 5,300 filed memories: a folder
 * of a few thousand alone does not reach it.
 */
export const TUNE_MIN_SAMPLE = 1_000;
/**
 * The fewest held-out memories the floor and the margin must route, in each half. Precision is
 * measured on these alone: at 200 routed and a true precision of 0.95 its standard error is 1.5
 * points (sqrt(0.95 * 0.05 / 200)), so a measured 0.95 means the truth is very likely above 0.92.
 * At 50 routed the error is 3 points and the number says little.
 */
export const TUNE_MIN_ROUTED = 200;
/**
 * The fewest held-out memories filed in a folder, in each half, for similarity to pick it. The bar
 * holds per folder (tune), and a folder's own numbers say something only from about this many: a
 * folder the router sends one memory in ten of to a neighbour shows about 5 wrong in 50, and
 * passes both halves' bars (at most 1 wrong of 50 to pick, 2 to measure) well under 1% of the
 * time; at 20, the reviewer's skewed sample, it passes about 5% of the time. A folder under it is
 * never picked, and a memory that looks like it lands, as for a similarity-off folder: it is
 * scored as a blocker, at a save (folder_route reads `pickable` from its profile) and here.
 */
export const TUNE_MIN_FOLDER = 50;
/**
 * The fewest held-out memories the floor and the margin must route into a folder, in each half,
 * for similarity to keep picking it. TUNE_MIN_FOLDER counts what is filed in a folder; this counts
 * what the chosen point sends there, the picks whose precision the per-folder bar measures: a
 * folder the point routes nothing into would pass that bar with no pick measured (review rvE2), and
 * a live save that clears the margin for it would be filed there unmeasured. At 30 a folder that
 * gets one wrong memory in ten of what it is sent passes both halves' bars (no wrong one of 30 to
 * pick, at most 1 to measure) 0.8% of the time, the standard TUNE_MIN_FOLDER sets; at 20 it passes
 * about 5% of the time. A folder under it blocks, as one with too few filed memories does.
 */
export const TUNE_MIN_ROUTED_FOLDER = 30;
/** The floors and margins tried, in hundredths: floor 0.30 to 0.95, margin 0.00 to 0.30. */
const FLOORS = { from: 30, to: 95 };
const MARGINS = { from: 0, to: 30 };
/** Shares are compared as fractions of small counts: one that equals the bar reaches it. */
const EPSILON = 1e-9;

/** Why a tuning left the similarity step off. */
export type TuneReason =
  /** Fewer than TUNE_MIN_SAMPLE held-out memories. */
  | 'sample_too_small'
  /** The held-out memories are all of one folder: nothing to tell apart. */
  | 'one_folder'
  /** No folder similarity may route to has TUNE_MIN_FOLDER held-out memories in each half. */
  | 'folders_too_small'
  /** No floor and margin routes TUNE_MIN_ROUTED of the picking half, or the pick routes fewer of the measuring half. */
  | 'too_few_routed'
  /** None that routes enough reaches TUNE_PICK_PRECISION on the picking half, or the pick is under TUNE_PRECISION on the measuring half. */
  | 'precision_below_target'
  /**
   * Overall the point is precise enough, but not for every folder: the memories it sends to one
   * folder, or a map folder's own memories it routes, are under the bar.
   */
  | 'folder_below_target'
  /** The pick routes a memory filed in or under a similarity-off folder, or every precise point does. */
  | 'restricted_routed'
  /**
   * A similarity-off folder has no vector for its description as it is now (profiles.ts): a
   * memory that belongs there could not be told from a team folder's, so nothing is tuned.
   */
  | 'restricted_unprofiled';

/**
 * One map folder's numbers in a tuning, for the admin: how many held-out memories are filed in
 * it (both halves), whether similarity may pick it, and on the measuring half at the point the
 * tuning reports: how many it routed into the folder, how many of those are filed there, and how
 * many of the folder's own it routed elsewhere.
 */
export type FolderTuning = {
  folderId: string;
  held: number;
  pickable: boolean;
  routedHere: number;
  rightHere: number;
  routedAway: number;
};

export type Tuning = {
  /** Null: the similarity step stays off, and `reason` says why. */
  floor: number | null;
  margin: number | null;
  /**
   * Measured on the measuring half at the pick, or at the best point tried when none qualifies:
   * the share of the routed ones that went to their own folder, and the share routed at all.
   */
  precision: number | null;
  coverage: number | null;
  /** The held-out memories read, both halves, and how many of the measuring half the point routed. */
  sample: number;
  routed: number;
  reason: TuneReason | null;
  /** Each map folder similarity may route to, with its numbers (FolderTuning), by id. */
  folders: FolderTuning[];
};

type Count = {
  routed: number;
  right: number;
  leaked: boolean;
  /** By folder: routed into it, and of those filed there. */
  here: Map<string, { routed: number; right: number }>;
  /** By the folder a memory is filed in: how many of its own were routed anywhere. */
  own: Map<string, number>;
};

/** How the save's own rule (decide) does on `held` at one floor and margin. */
function measure(held: Held[], floor: number, margin: number): Count {
  const count: Count = { routed: 0, right: 0, leaked: false, here: new Map(), own: new Map() };
  for (const memory of held) {
    const { pick } = decide(memory.scored, floor, margin);
    if (pick === null) continue;
    count.routed += 1;
    const into = count.here.get(pick) ?? { routed: 0, right: 0 };
    into.routed += 1;
    count.here.set(pick, into);
    count.own.set(memory.folderId, (count.own.get(memory.folderId) ?? 0) + 1);
    if (memory.sensitive) count.leaked = true;
    else if (pick === memory.folderId) {
      count.right += 1;
      into.right += 1;
    }
  }
  return count;
}

const share = (right: number, of: number) => (of === 0 ? 1 : right / of);

/**
 * Whether every folder holds `bar` at one point (TUNE_MIN_FOLDER's reason): each folder the point
 * routes into gets at least `bar` of what it is sent from its own memories, and each map folder
 * (`mapped`) keeps at least `bar` of its own memories the point routes. A map folder similarity may
 * not pick keeps none of them, so it holds only while none of its memories is routed.
 */
function foldersHold(count: Count, mapped: ReadonlySet<string>, bar: number): boolean {
  for (const { routed, right } of count.here.values()) {
    if (share(right, routed) < bar - EPSILON) return false;
  }
  for (const folderId of mapped) {
    const own = count.own.get(folderId) ?? 0;
    if (share(count.here.get(folderId)?.right ?? 0, own) < bar - EPSILON) return false;
  }
  return true;
}

/**
 * The folders similarity may pick before a tuning round: those `held` scores as ones it may route
 * to (`blocks` false) with at least TUNE_MIN_FOLDER held-out memories filed in them in each half.
 * tune() then blocks those its point routes too few into; every save reads what is left from the
 * profiles (folder_profiles.pickable, profiles.ts).
 */
export function tunePickable(held: Held[]): Set<string> {
  const halves = new Map<string, [number, number]>();
  for (const memory of held) {
    const counts = halves.get(memory.folderId) ?? [0, 0];
    counts[memory.half] += 1;
    halves.set(memory.folderId, counts);
  }
  const pickable = new Set<string>();
  for (const memory of held) {
    for (const row of memory.scored) {
      if (row.blocks || pickable.has(row.folderId)) continue;
      const [first, second] = halves.get(row.folderId) ?? [0, 0];
      if (Math.min(first, second) >= TUNE_MIN_FOLDER) pickable.add(row.folderId);
    }
  }
  return pickable;
}

/**
 * Picks the floor and the margin of the similarity step from held-out filed memories, on one half,
 * and measures them on the other, which had no say: a pair fitted to one half's noise does not
 * pass the other, and the numbers recorded are the measuring half's.
 *
 * First which folders similarity may pick (tunePickable): a folder it may route to with fewer
 * than TUNE_MIN_FOLDER held-out memories in a half is scored as a blocker instead, as a save scores
 * it, so a memory that looks like it lands. `mapped` holds the map's folders similarity may route
 * to (left out: every folder `held` scores as one), whether it may pick them or not.
 *
 * On the picking half every point of the grid is replayed with the save's own rule (decide): a
 * memory it routes is right when the pick is the folder it is filed in. A point qualifies when it
 * routes at least TUNE_MIN_ROUTED, at least TUNE_PICK_PRECISION of them right, no memory filed in
 * or under a similarity-off folder (finance, people), and the bar holds per folder (foldersHold):
 * a sample dominated by one folder cannot carry a small folder whose memories all go wrong. Of
 * those the one that routes the most wins; a tie goes to the more right, then the higher floor,
 * then the wider margin. The measuring half then has to route at least TUNE_MIN_ROUTED at that
 * point, at least TUNE_PRECISION of them right overall and per folder, and none filed in or under
 * a similarity-off folder. Otherwise the step stays off and the numbers of the point (or of the
 * best point tried, when none qualifies) are still answered, so an admin reads how far it is.
 *
 * A folder the passing point routes fewer than TUNE_MIN_ROUTED_FOLDER into, in either half, would
 * be picked with its precision unmeasured: it is made a blocker, and the tuning runs again on the
 * folders left, until every folder similarity may pick has that many routed into it in each half
 * at the point the tuning reports. Each round blocks at least one more folder, so it ends. No
 * model call, and nothing here reads a memory's text.
 */
export function tune(held: Held[], mapped?: Iterable<string>): Tuning {
  const sample = held.length;
  const routable = new Set(mapped ?? []);
  if (!mapped) {
    for (const memory of held) {
      for (const row of memory.scored) if (!row.blocks) routable.add(row.folderId);
    }
  }
  const pickable = tunePickable(held);
  const off = (reason: TuneReason): Tuning => ({
    floor: null,
    margin: null,
    precision: null,
    coverage: null,
    sample,
    routed: 0,
    reason,
    folders: folderLines(held, routable, pickable, null),
  });
  if (sample < TUNE_MIN_SAMPLE) return off('sample_too_small');
  if (new Set(held.map((memory) => memory.folderId)).size < 2) return off('one_folder');
  if (pickable.size === 0) return off('folders_too_small');
  for (;;) {
    const round = tuneRound(held, routable, pickable);
    if (round.tuning.floor === null || round.thin.length === 0) return round.tuning;
    for (const folderId of round.thin) pickable.delete(folderId);
  }
}

/** Each map folder's line of a tuning (FolderTuning), at the measuring half's count. */
function folderLines(
  held: Held[],
  routable: ReadonlySet<string>,
  pickable: ReadonlySet<string>,
  count: Count | null,
): FolderTuning[] {
  const counts = new Map<string, number>();
  for (const memory of held) counts.set(memory.folderId, (counts.get(memory.folderId) ?? 0) + 1);
  return [...routable].sort().map((folderId) => ({
    folderId,
    held: counts.get(folderId) ?? 0,
    pickable: pickable.has(folderId),
    routedHere: count?.here.get(folderId)?.routed ?? 0,
    rightHere: count?.here.get(folderId)?.right ?? 0,
    routedAway: (count?.own.get(folderId) ?? 0) - (count?.here.get(folderId)?.right ?? 0),
  }));
}

/**
 * One round of tune() with the folders similarity may pick fixed: the grid on the picking half,
 * then the measuring half. `thin` names the folders it may pick that the passing point routes
 * fewer than TUNE_MIN_ROUTED_FOLDER into in either half (none when it did not pass).
 */
function tuneRound(
  held: Held[],
  routable: ReadonlySet<string>,
  pickable: ReadonlySet<string>,
): { tuning: Tuning; thin: string[] } {
  const sample = held.length;
  // As a save scores them: a folder similarity may not pick blocks.
  const scored = held.map((memory) => ({
    ...memory,
    scored: memory.scored.map((row) =>
      row.blocks || pickable.has(row.folderId) ? row : { ...row, blocks: true },
    ),
  }));
  const picking = scored.filter((memory) => memory.half === 0);
  const measuring = scored.filter((memory) => memory.half === 1);

  type Point = Count & { floor: number; margin: number };
  const precisionOf = (point: Count) => (point.routed === 0 ? 0 : point.right / point.routed);
  const better = (a: Point, b: Point | null) =>
    b === null ||
    a.routed > b.routed ||
    (a.routed === b.routed &&
      (a.right > b.right ||
        (a.right === b.right &&
          (a.floor > b.floor || (a.floor === b.floor && a.margin > b.margin)))));
  /** Why a point that routes enough does not qualify at `bar`, or null when it does. */
  const fault = (point: Count, bar: number): TuneReason | null => {
    if (point.leaked) return 'restricted_routed';
    if (precisionOf(point) < bar - EPSILON) return 'precision_below_target';
    if (!foldersHold(point, routable, bar)) return 'folder_below_target';
    return null;
  };
  let pick: Point | null = null;
  // The most precise point that routes enough but does not qualify: what an admin is shown instead.
  let near: Point | null = null;
  for (let f = FLOORS.from; f <= FLOORS.to; f += 1) {
    for (let m = MARGINS.from; m <= MARGINS.to; m += 1) {
      const point: Point = {
        floor: f / 100,
        margin: m / 100,
        ...measure(picking, f / 100, m / 100),
      };
      if (point.routed < TUNE_MIN_ROUTED) continue;
      if (fault(point, TUNE_PICK_PRECISION) === null) {
        if (better(point, pick)) pick = point;
      } else if (
        near === null ||
        precisionOf(point) > precisionOf(near) ||
        (precisionOf(point) === precisionOf(near) && point.routed > near.routed)
      ) {
        near = point;
      }
    }
  }
  const shown = pick ?? near;
  const none = {
    floor: null,
    margin: null,
    precision: null,
    coverage: null,
    sample,
    routed: 0,
    folders: folderLines(held, routable, pickable, null),
  };
  if (!shown) return { tuning: { ...none, reason: 'too_few_routed' }, thin: [] };
  const checked = measure(measuring, shown.floor, shown.margin);
  const measured = {
    precision: checked.routed === 0 ? null : precisionOf(checked),
    coverage: measuring.length === 0 ? null : checked.routed / measuring.length,
    sample,
    routed: checked.routed,
    folders: folderLines(held, routable, pickable, checked),
  };
  const off = (reason: TuneReason) => ({
    tuning: { floor: null, margin: null, ...measured, reason },
    thin: [],
  });
  // Every point that routes enough misses the bar somewhere: why, at the one shown.
  if (!pick) return off(fault(shown, TUNE_PICK_PRECISION) ?? 'precision_below_target');
  if (checked.routed < TUNE_MIN_ROUTED) return off('too_few_routed');
  const missed = fault(checked, TUNE_PRECISION);
  if (missed) return off(missed);
  const into = (count: Count, folderId: string) => count.here.get(folderId)?.routed ?? 0;
  const thin = [...pickable].filter(
    (folderId) => Math.min(into(pick, folderId), into(checked, folderId)) < TUNE_MIN_ROUTED_FOLDER,
  );
  return { tuning: { floor: pick.floor, margin: pick.margin, ...measured, reason: null }, thin };
}
