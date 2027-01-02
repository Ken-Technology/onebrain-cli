import type { Caller, Tx } from '@onebrain/db';
import { DomainError } from '../errors.ts';
import type { ConfidenceFactors, ItemRef, Ranked } from '../types.ts';
import { confidenceLimits, confidenceOf } from './confidence.ts';
import { loadEvidence, loadFactors, type Told } from './factors.ts';
import { WEIGHTS } from './weights.ts';

/**
 * reverifyDays: the loop's (thresholds(env).reverifyDays), for a file's overdue (overdueFile).
 * limit: the caller shows only this many, the best by score with ties in any order it likes, so the
 * others may be left out (contenders). Without it every candidate is ranked.
 */
export type RankOptions = {
  minConfidence?: number;
  now: Date;
  reverifyDays?: number;
  limit?: number;
};

const keyOf = (item: ItemRef) => `${item.kind}:${item.id}`;
const scoreOf = (item: Ranked, confidence: number) =>
  item.score * (WEIGHTS.scoreFloor + confidence);

/**
 * The ranking options of a search, checked before anything is read: `minConfidence` is a number
 * from 0 to 1 (D5). `now` is the one clock reading the whole ranking uses.
 */
export function rankOptions(input: { minConfidence?: number }, now: Date): RankOptions {
  const floor = input.minConfidence;
  if (floor === undefined) return { now };
  if (typeof floor !== 'number' || !Number.isFinite(floor) || floor < 0 || floor > 1) {
    throw new DomainError('invalid_request', 'minConfidence is a number from 0 to 1');
  }
  return { minConfidence: floor, now };
}

/**
 * Search candidates ranked by how sure One Brain is of each (D5, D22): the fused score times
 * (WEIGHTS.scoreFloor + confidence), and confidence, source tier, untrusted (tier 6, D7) and
 * overdue on every item; archived, memory kind and the factors on a memory. A candidate below
 * `minConfidence` is dropped, so a floor gives nothing rather than weak hits; so is one
 * loadFactors does not see (deleted since, or not readable). With a `limit` smaller than their number,
 * so may be one that cannot be among that many best (contenders). Keeps the input order: the caller
 * sorts. Runs in the caller's transaction, under its row-level security.
 */
export async function rankResults(
  tx: Tx,
  _caller: Caller,
  fused: Ranked[],
  options: RankOptions,
): Promise<Ranked[]> {
  if (fused.length === 0) return [];
  const memories: Told = new Map();
  const factors =
    options.limit !== undefined && fused.length > options.limit
      ? await contenders(tx, fused, options.limit, options, memories)
      : await loadFactors(tx, fused, options.reverifyDays, memories);

  const ranked: Ranked[] = [];
  for (const item of fused) {
    const found = factors.get(keyOf(item));
    if (!found) continue;
    const confidence = confidenceOf(found, options.now).value;
    if (options.minConfidence !== undefined && confidence < options.minConfidence) continue;
    const memory = item.kind === 'memory' ? memories.get(item.id) : undefined;
    ranked.push({
      ...item,
      score: scoreOf(item, confidence),
      confidence,
      sourceTier: found.tier,
      untrusted: found.tier === 6,
      overdue: found.overdue,
      ...(memory ? { archived: memory.status === 'archived' } : {}),
      ...(memory?.kind ? { memoryKind: memory.kind } : {}),
      ...(item.kind === 'memory' ? { factors: found } : {}),
    });
  }
  return ranked;
}

/**
 * loadFactors for the candidates that can still be among the `limit` best, and for no other
 * (DEV-34462). Most of what it reads of a memory is its evidence and citations, and most candidates
 * are never shown. So it first reads all of them without, which gives each a lowest and a highest
 * score. `limit` of them are sure to score at least the bar, so one whose highest is under it has no
 * place left. One that may yet fall under the floor holds no place, and one that ties with the bar
 * may win by its id: that is the caller's to say. No score is under 0, so a higher confidence is never
 * a lower score.
 * A memory is answered with its evidence read (loadEvidence) or not at all; a file and a skill have
 * none, so the first read has all of theirs.
 */
async function contenders(
  tx: Tx,
  fused: Ranked[],
  limit: number,
  { minConfidence = 0, now, reverifyDays }: RankOptions,
  told: Told,
): Promise<Map<string, ConfidenceFactors>> {
  const early = await loadFactors(tx, fused, reverifyDays, told, false);
  const possible = fused.flatMap((item) => {
    const factors = early.get(keyOf(item));
    return factors ? [{ item, factors, ...confidenceLimits(factors, now) }] : [];
  });
  const sure = possible
    .filter(({ low }) => low >= minConfidence)
    .map(({ item, low }) => scoreOf(item, low))
    .sort((a, b) => b - a);
  const bar = sure[limit - 1] ?? Number.NEGATIVE_INFINITY;
  const inReach = possible.filter(({ item, high }) => scoreOf(item, high) >= bar);

  const memories = inReach.filter(({ item }) => item.kind === 'memory');
  const found = await loadEvidence(
    tx,
    memories.map(({ item: { id }, factors }) => ({
      id,
      sourceItemId: told.get(id)?.sourceItemId ?? null,
      factors,
    })),
  );
  for (const { item, factors } of inReach) {
    if (item.kind !== 'memory') found.set(keyOf(item), factors);
  }
  return found;
}
