import type { SourceTier } from '../types.ts';

/**
 * Every number behind confidence (D22). confidenceOf (confidence.ts) is the only place they are
 * combined, and rankResults (rank.ts) the only reader of scoreFloor. Change a number here and
 * nowhere else; salience/confidence.test.ts pins what each one must still satisfy, and
 * salience/limits.test.ts that evidence and citations only ever raise a confidence.
 */
export const WEIGHTS = {
  // Where an item starts, by source tier (D6). 1 a person's own words and uploads in the web app,
  // 2 tool output in a session, 3 conversation in a session, 4 an agent's save or upload, 5
  // imports, 6 untrusted.
  tierBase: { 1: 0.75, 2: 0.65, 3: 0.55, 4: 0.5, 5: 0.45, 6: 0.2 } as Record<SourceTier, number>,
  // Where a tier 3 memory starts instead when a quote of it is a line the person typed in the
  // session (F8): at the recall floor, which reads and sources it could not otherwise earn there.
  personTurn: 0.6,
  fileBase: 0.75, // a file or a skill
  verification: 0.15, // x the verifier's own confidence, when it answered supported
  corroboration: { max: 0.1, full: 3 }, // full at 3 sources beyond the first
  use: { max: 0.1, full: 5 }, // full at 5 uses
  // D11: the use part of a memory of this tier or higher with one source halves every
  // halfLifeDays without use. Tier 1 to 3 memories and files never decay.
  decay: { fromTier: 4, halfLifeDays: 30 },
  reach: { max: 0.05, full: 5 }, // distinct principals plus files citing it
  // A wrong signal is a reader who marked it wrong, counted once (task 81).
  // wrongMax bounds what they take in all: three readers reach it, and more take no more.
  outcomes: { wrongEach: 0.15, wrongMax: 0.45 },
  overduePenalty: 0.15, // a file past its review date
  // Upper limits, applied in this order after the parts are added.
  caps: { untrusted: 0.3, unsupported: 0.3, capped: 0.4, contradicted: 0.5 },
  scoreFloor: 0.5, // final search score = fused x (scoreFloor + confidence)
} as const;

/** The shape of WEIGHTS, for code that takes a set of weights (task 72 declared the name). */
export type Weights = typeof WEIGHTS;

/** The default of RECALL_MIN_CONFIDENCE: the floor for the brief and for per-turn recall (D5). */
export const RECALL_FLOOR_DEFAULT = 0.6;

/**
 * Vector similarity from which two memories in one place are the same statement (D14, D15, D12),
 * with sameFacts. Measured on the local model (task 126, scripts/eval/same-fact.ts): a
 * correction of one ordinary word ("invoice before delivery" and "after delivery") scores up to
 * 0.937, so 0.94 was the lowest floor that counted none as the same, and this is that plus a 0.01
 * margin. sameFacts now sees such a correction itself (task 151: a word where the other text holds
 * its opposite), which makes 0.91 safe on the same set, but 0.91 would catch only 2 more of the 46
 * rewordings, so the floor stays 0.95. A lost correction is worse than a kept duplicate: most
 * rewordings score 0.78 to 0.91, so they stay two memories.
 */
export const DEDUPE_SIMILARITY = 0.95;
