import type { Confidence, ConfidenceFactors, ConfidencePart } from '../types.ts';
import { WEIGHTS } from './weights.ts';

const DAY_MS = 86_400_000;
const round = (value: number) => Math.round(value * 10_000) / 10_000;
const clamp = (value: number, low: number, high: number) => Math.min(Math.max(value, low), high);
/** How much of a part an amount earns: 0 at nothing, 1 from `full` on. */
const share = (amount: number, full: number) => clamp(amount, 0, full) / full;

/**
 * What is left of the use part (D11): 1, or for an unconfirmed memory (tier 4 or higher, one
 * source) a half for every halfLifeDays since it was last used, or since it was saved when it
 * never was. A memory of tier 1 to 3, one with a second source, a file and a skill never decay.
 */
function decay(factors: ConfidenceFactors, now: Date): number {
  const unconfirmed =
    factors.kind === 'memory' &&
    factors.tier >= WEIGHTS.decay.fromTier &&
    factors.corroboration <= 1;
  if (!unconfirmed) return 1;
  const since = (factors.lastUsedAt ?? factors.createdAt).getTime();
  const days = Math.max(0, (now.getTime() - since) / DAY_MS);
  return 0.5 ** (days / WEIGHTS.decay.halfLifeDays);
}

/** Where a memory starts: its tier's base, or personTurn for a tier 3 memory the person typed (F8). */
const tierPart = (factors: ConfidenceFactors) =>
  factors.tier === 3 && factors.personTurn ? WEIGHTS.personTurn : WEIGHTS.tierBase[factors.tier];

/**
 * How sure One Brain is of a memory, a file or a skill, from 0 to 1 (D5, D22): the one place the
 * weights are combined. Pure: the same factors and the same `now` give the same answer. `parts`
 * are the seven contributions before the caps, for the "why" block.
 */
export function confidenceOf(factors: ConfidenceFactors, now: Date): Confidence {
  const { outcomes, caps } = WEIGHTS;
  const parts: Record<ConfidencePart, number> = {
    tier: factors.kind !== 'memory' ? WEIGHTS.fileBase : tierPart(factors),
    verification:
      factors.verifyState === 'supported'
        ? WEIGHTS.verification * clamp(factors.verifierConfidence ?? 0, 0, 1)
        : 0,
    corroboration:
      WEIGHTS.corroboration.max * share(factors.corroboration - 1, WEIGHTS.corroboration.full),
    use: WEIGHTS.use.max * share(factors.uses, WEIGHTS.use.full) * decay(factors, now),
    reach: WEIGHTS.reach.max * share(factors.reach, WEIGHTS.reach.full),
    // From 0, not negated: no wrong signal is 0, never -0.
    outcomes: 0 - Math.min(outcomes.wrongEach * Math.max(factors.wrong, 0), outcomes.wrongMax),
    overdue: factors.overdue ? -WEIGHTS.overduePenalty : 0,
  };
  let value = 0;
  for (const part of Object.values(parts)) value += part;
  // In this order. A cap only lowers: quarantine (D7), a failed check, the spend cap (D9), then
  // a contradiction kept at low confidence (D6).
  if (factors.tier === 6) value = Math.min(value, caps.untrusted);
  if (factors.verifyState === 'unsupported') value = Math.min(value, caps.unsupported);
  if (factors.verifyState === 'capped') value = Math.min(value, caps.capped);
  if (factors.contradicted) value = Math.min(value, caps.contradicted);
  const rounded = {} as Record<ConfidencePart, number>;
  for (const [name, part] of Object.entries(parts) as [ConfidencePart, number][]) {
    rounded[name] = round(part);
  }
  return { value: round(clamp(value, 0, 1)), parts: rounded };
}

/**
 * The lowest and the highest confidence of an item once its evidence and citations are read, from the
 * factors loadFactors gives without them. Both are confidenceOf itself: the lowest with nothing more
 * found, the highest with sources and citing files without end and a line the person typed, each of
 * which can only raise it (test/salience/limits.test.ts holds the weights to that). One number for a
 * file and a skill, which have neither. A new fact from evidence or citations belongs here too, at the
 * value that raises confidence the most.
 */
export function confidenceLimits(
  early: ConfidenceFactors,
  now: Date,
): { low: number; high: number } {
  const low = confidenceOf(early, now).value;
  if (early.kind !== 'memory') return { low, high: low };
  const most = { corroboration: Number.POSITIVE_INFINITY, reach: Number.POSITIVE_INFINITY };
  return { low, high: confidenceOf({ ...early, ...most, personTurn: true }, now).value };
}
