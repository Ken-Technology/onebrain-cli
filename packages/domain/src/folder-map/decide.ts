/**
 * A map folder's score for one vector (folder_score, sql/361-folder-map.sql). `blocks`: the folder
 * has similarity off, so it is never picked and a memory that looks like it is not routed.
 */
export type Scored = { folderId: string; score: number; blocks: boolean };

/**
 * Scores, floors and margins are single-precision numbers read back from Postgres: a score right
 * at the floor or the margin counts as reaching it, and a blocking folder right at the margin
 * blocks.
 */
const EPSILON = 1e-6;

/** What the similarity step decides for one vector. */
export type Decision = {
  /** The folder it routes to, or null: the landing folder. */
  pick: string | null;
  /** A blocking folder scored best, or within the margin of the best: left for the sweep. */
  blocked: boolean;
};

/**
 * The similarity step's rule, for the scores of one vector against every profiled folder of the
 * map. The best folder that may be picked wins when it clears `floor` and beats the second by
 * `margin`. It does not when a blocking folder (similarity off: finance, people) scores best or
 * within `margin` of the best: a memory that looks sensitive goes to the landing folder, never to
 * the next-best team folder, and the sweep's classifier files it.
 *
 * One function for both uses: a save (route.ts) and the tuning, which replays it over held-out
 * memories for each floor and margin it tries (tune.ts). Ties go to the smaller folder id, the
 * order folder_route checks the write right in.
 */
export function decide(scored: Scored[], floor: number, margin: number): Decision {
  let best: Scored | null = null;
  let second = Number.NEGATIVE_INFINITY;
  let blocker = Number.NEGATIVE_INFINITY;
  for (const row of scored) {
    if (!Number.isFinite(row.score)) continue;
    if (row.blocks) {
      if (row.score > blocker) blocker = row.score;
      continue;
    }
    if (
      best === null ||
      row.score > best.score ||
      (row.score === best.score && row.folderId < best.folderId)
    ) {
      if (best !== null) second = Math.max(second, best.score);
      best = row;
    } else if (row.score > second) {
      second = row.score;
    }
  }
  if (best === null || best.score < floor - EPSILON) return { pick: null, blocked: false };
  if (blocker >= best.score - margin - EPSILON) return { pick: null, blocked: true };
  if (best.score - second < margin - EPSILON) return { pick: null, blocked: false };
  return { pick: best.folderId, blocked: false };
}
