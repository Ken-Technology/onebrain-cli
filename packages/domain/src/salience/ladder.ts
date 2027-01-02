import type { LadderSide } from '../types.ts';

/**
 * Which of two contradicting statements stays (D6): the lower tier number; on the same tier the
 * newer source. `newer_low` when tier and time cannot separate them: the caller keeps the one it
 * saved last, live at reduced confidence, and supersedes the other.
 */
export function ladderWinner(a: LadderSide, b: LadderSide): 'a' | 'b' | 'newer_low' {
  if (a.tier !== b.tier) return a.tier < b.tier ? 'a' : 'b';
  const [atA, atB] = [a.at.getTime(), b.at.getTime()];
  if (atA !== atB) return atA > atB ? 'a' : 'b';
  return 'newer_low';
}
