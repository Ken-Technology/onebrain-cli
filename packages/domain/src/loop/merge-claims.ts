// In memory, per worker process, like the chain's failure counts (models/chain.ts): the candidates
// the merge jobs of this process are labelling or have just saved, by the place their memories go
// to. Vectors and ids only, never text. A restart forgets them, and nothing is being labelled then.

/** One pass of one merge job over its row. `saved` is null while it runs, then the ids it wrote. */
type Round = { saved: string[] | null; endedAt: number; ended: Promise<void> };
type Claim = { vector: number[]; round: Round };

const claimed = new Map<string, Set<Claim>>();

/**
 * How far under mergeFloor a claim already holds: the neighbour search compares half-precision vectors
 * in Postgres and this compares the embedder's numbers. It only makes a merge wait more often.
 */
const CLAIM_MARGIN = 0.02;
/**
 * How long a claim stands after its merge ended. The chunk job embeds a saved memory within
 * seconds; after this long a claim nobody asked about is dropped, found or not.
 */
export const SAVED_CLAIM_MS = 30_000;

function cosine(a: number[], b: number[]): number {
  let dot = 0;
  let aa = 0;
  let bb = 0;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    dot += x * y;
    aa += x * x;
    bb += y * y;
  }
  return aa === 0 || bb === 0 ? 0 : dot / Math.sqrt(aa * bb);
}

/** What stands in a candidate's way: claims near it that other merges hold. */
export type Near = {
  /** One promise per merge that is still labelling a candidate near this one: it ends with that merge's pass. */
  running: Promise<void>[];
  /** The memories that merges which ended wrote while they held a claim near this one. */
  saved: string[];
  /** Drops the claims of the merges that ended: what they saved can be found now, or was waited for long enough. */
  forget(): void;
};

export type MergeClaims = {
  /**
   * Claims a candidate by its embedding and answers null, or claims nothing and answers what is in the
   * way: a claim near it (cosine mergeFloor or more, less CLAIM_MARGIN) of another merge of this place.
   * Synchronous, so of two near candidates one always sees the other's claim.
   */
  claim(vector: number[], mergeFloor: number): Near | null;
  /**
   * This pass ended. `saved` are the memories it wrote. Its claims stand on for SAVED_CLAIM_MS, or
   * until a merge that met one saw those memories found; with nothing saved they go at once.
   */
  release(saved: string[]): void;
};

/** With one merge at a time (LOOP_CONCURRENCY 1) nothing is claimed and nothing waits. */
export const NO_CLAIMS: MergeClaims = { claim: () => null, release: () => {} };

/**
 * The claims of one pass of one merge job over the candidates of one place.
 *
 * Why: a merge labels a candidate against saved, embedded memories near it (nearestMemories), calls a
 * model with no transaction open and saves afterwards. Two merges at once whose candidates say nearly
 * the same in other words would each find nothing, answer `new`, and save near-duplicates.
 *
 * So a merge claims a candidate's embedding before reading its neighbours, until what it saved can be
 * found by a neighbour search. A candidate near another merge's claim is not labelled yet: while that
 * merge runs, this one applies what it labelled, ends its pass and waits with no claim open; once it
 * ended, this one waits until its memories are embedded (waitUntilFound). "Near" is the neighbour
 * search's own floor, and different places are independent. No two merges wait for each other: one
 * only waits after its own pass ended. Holds inside one worker process and assumes there is one.
 */
export function openClaims(place: string, now: () => number = Date.now): MergeClaims {
  let end: () => void = () => {};
  const round: Round = {
    saved: null,
    endedAt: 0,
    ended: new Promise((resolve) => {
      end = resolve;
    }),
  };
  const mine: Claim[] = [];
  const drop = (claims: Set<Claim>, claim: Claim) => {
    claims.delete(claim);
    if (claims.size === 0 && claimed.get(place) === claims) claimed.delete(place);
  };
  return {
    claim(vector, mergeFloor) {
      const claims = claimed.get(place) ?? new Set<Claim>();
      const running = new Set<Promise<void>>();
      const ended: Claim[] = [];
      for (const other of [...claims]) {
        if (other.round === round) continue;
        if (other.round.saved !== null && now() - other.round.endedAt >= SAVED_CLAIM_MS) {
          drop(claims, other);
          continue;
        }
        if (cosine(other.vector, vector) < mergeFloor - CLAIM_MARGIN) continue;
        if (other.round.saved === null) running.add(other.round.ended);
        else ended.push(other);
      }
      if (running.size > 0 || ended.length > 0) {
        return {
          running: [...running],
          saved: [...new Set(ended.flatMap((claim) => claim.round.saved ?? []))],
          forget: () => {
            for (const claim of ended) drop(claims, claim);
          },
        };
      }
      const claim = { vector, round };
      claims.add(claim);
      claimed.set(place, claims);
      mine.push(claim);
      return null;
    },
    release(saved) {
      round.saved = saved;
      round.endedAt = now();
      const claims = claimed.get(place);
      if (claims && saved.length === 0) for (const claim of mine) drop(claims, claim);
      end();
    },
  };
}
