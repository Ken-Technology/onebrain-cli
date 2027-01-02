// DEV-34462: a plain search reads evidence and citations only for the candidates that can still be
// among the results it shows. Random factors, no database: loadFactors and loadEvidence are replaced by
// ones that answer from a list. test/search/contenders.test.ts does the same on real rows.
import type { Caller, Tx } from '@onebrain/db';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { confidenceLimits, confidenceOf } from '../../src/salience/confidence.ts';
import { type RankOptions, rankResults } from '../../src/salience/rank.ts';
import { WEIGHTS } from '../../src/salience/weights.ts';
import type { ConfidenceFactors, ItemRef, Ranked, SourceTier } from '../../src/types.ts';
import { numbers, oneOf } from '../helpers.ts';

const db = vi.hoisted(() => ({
  /** What is true of each item, and what is known of it before its evidence and citations are read. */
  rows: new Map<string, { full: unknown; early: unknown }>(),
  reads: [] as { evidence: boolean; ids: string[] }[],
}));
vi.mock('../../src/salience/factors.ts', () => ({
  loadFactors: async (
    _tx: unknown,
    items: ItemRef[],
    _reverifyDays?: number,
    told?: Map<string, { status: string; kind: null; sourceItemId: null }>,
    evidence = true,
  ) => {
    db.reads.push({ evidence, ids: items.map((item) => item.id) });
    const found = new Map<string, unknown>();
    for (const { kind, id } of items) {
      const row = db.rows.get(`${kind}:${id}`);
      if (!row) continue;
      if (kind === 'memory') told?.set(id, { status: 'accepted', kind: null, sourceItemId: null });
      found.set(`${kind}:${id}`, evidence ? row.full : row.early);
    }
    return found;
  },
  loadEvidence: async (_tx: unknown, memories: { id: string }[]) => {
    db.reads.push({ evidence: true, ids: memories.map(({ id }) => id) });
    return new Map(memories.map(({ id }) => [`memory:${id}`, db.rows.get(`memory:${id}`)?.full]));
  },
}));

const NOW = new Date('2026-12-27T12:00:00Z');

type Random = () => number;
const below = (random: Random, end: number) => Math.floor(random() * end);

/**
 * One item with random factors: `early` as loadFactors gives them without evidence and citations, and
 * `full` with them. **A new fact that loadFactors takes from memory_evidence, memory_targets or
 * improvements belongs in `full` here, at a random value, and in confidenceLimits**: this test is what
 * says that no such fact takes a memory's confidence out of its two limits, and a search shows wrong
 * results without a word when one does.
 */
function randomItem(random: Random): { early: ConfidenceFactors; full: ConfidenceFactors } {
  const daysAgo = (most: number) => new Date(NOW.getTime() - random() * most * 86_400_000);
  const kind = oneOf(random, ['memory', 'memory', 'memory', 'memory', 'file', 'skill'] as const);
  const early: ConfidenceFactors = {
    kind,
    tier: kind === 'memory' ? (oneOf(random, [1, 2, 3, 3, 4, 4, 5, 6]) as SourceTier) : 1,
    corroboration: 1,
    verifyState:
      kind === 'memory'
        ? oneOf(random, [null, null, null, 'supported', 'supported', 'unsupported', 'capped'])
        : null,
    verifierConfidence: oneOf(random, [null, 0, 0.7, 0.9, 1, random()]),
    uses: oneOf(random, [0, 0, 1, 2, 5, 9]),
    lastUsedAt: oneOf(random, [null, daysAgo(5), daysAgo(200)]),
    createdAt: daysAgo(400),
    reach: oneOf(random, [0, 0, 1, 3, 5, 8]),
    wrong: oneOf(random, [0, 0, 0, 0, 1, 2, 5]),
    overdue: kind === 'file' && random() < 0.2,
    contradicted: kind === 'memory' && random() < 0.1,
    ...(kind === 'memory' ? { personTurn: false } : {}),
  };
  if (kind !== 'memory') return { early, full: early };
  return {
    early,
    full: {
      ...early,
      corroboration: oneOf(random, [1, 1, 1, 2, 3, 4, 7]),
      reach: early.reach + oneOf(random, [0, 0, 0, 1, 2, 6]),
      personTurn: random() < 0.3,
    },
  };
}

/** How many of `count` random items have a confidence outside the two limits of their early factors. */
function outside(count: number): number {
  const random = numbers(34462);
  let missed = 0;
  for (let i = 0; i < count; i += 1) {
    const { early, full } = randomItem(random);
    const { low, high } = confidenceLimits(early, NOW);
    const { value } = confidenceOf(full, NOW);
    if (!(low <= value && value <= high)) missed += 1;
  }
  return missed;
}

describe('the two limits of a confidence', () => {
  // Holds for the facts randomItem knows. A new one from evidence or citations is added there by hand.
  it('hold every confidence that evidence and citations can still make of it', () => {
    expect(outside(50_000)).toBe(0);
  });

  it('are one number for a file and a skill, which have neither', () => {
    const random = numbers(1);
    for (let i = 0; i < 500; i += 1) {
      const { early } = randomItem(random);
      if (early.kind === 'memory') continue;
      const { value } = confidenceOf(early, NOW);
      expect(confidenceLimits(early, NOW)).toEqual({ low: value, high: value });
    }
  });

  // What the test above is for: it must see each fact the first read leaves out, not only pass.
  const weights = WEIGHTS as unknown as {
    personTurn: number;
    corroboration: { max: number };
    reach: { max: number };
    decay: { halfLifeDays: number };
  };
  it.each<[string, () => () => void]>([
    [
      'a second source takes from it',
      () => {
        const { max } = weights.corroboration;
        weights.corroboration.max = -max;
        return () => {
          weights.corroboration.max = max;
        };
      },
    ],
    [
      'a file that cites it takes from it',
      () => {
        const { max } = weights.reach;
        weights.reach.max = -max;
        return () => {
          weights.reach.max = max;
        };
      },
    ],
    [
      "a person's own line takes from it",
      () => {
        const { personTurn } = weights;
        weights.personTurn = 0.4;
        return () => {
          weights.personTurn = personTurn;
        };
      },
    ],
    [
      'a memory with one source gains with time, and one with two does not',
      () => {
        const { halfLifeDays } = weights.decay;
        weights.decay.halfLifeDays = -halfLifeDays;
        return () => {
          weights.decay.halfLifeDays = halfLifeDays;
        };
      },
    ],
  ])('would not hold it if %s', (_what, change) => {
    const restore = change();
    try {
      expect(outside(5_000)).toBeGreaterThan(0);
    } finally {
      restore();
    }
    expect(outside(5_000)).toBe(0);
  });
});

describe('rankResults for the best few', () => {
  const keyOf = (item: ItemRef) => `${item.kind}:${item.id}`;
  const idOf = (i: number) => `id-${String(i).padStart(3, '0')}`;
  const rank = async (fused: Ranked[], options: RankOptions) => {
    db.reads.length = 0;
    const ranked = await rankResults({} as Tx, {} as Caller, fused, options);
    return { ranked, reads: [...db.reads] };
  };
  /** What search() does with them: the best first, ties by id, and the first `limit`. */
  const shown = (ranked: Ranked[], limit: number) =>
    [...ranked]
      .sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .slice(0, limit);

  beforeEach(() => db.rows.clear());

  /** Candidates with random factors. Some the caller cannot read, and many with the same score. */
  function candidates(random: Random, count: number): Ranked[] {
    db.rows.clear();
    const flat = random() < 0.3;
    const fused: Ranked[] = [];
    for (let i = 0; i < count; i += 1) {
      const item = randomItem(random);
      const place = flat ? below(random, 3) : below(random, 100);
      fused.push({
        id: idOf(i),
        kind: item.full.kind,
        score: 1 / (61 + place) + (random() < 0.4 ? 1 / (61 + below(random, 50)) : 0),
        accepted: random() < 0.5,
      });
      if (random() < 0.95) db.rows.set(keyOf(fused[i] as Ranked), item);
    }
    return fused;
  }

  it('shows what ranking every candidate shows, for any limit and floor, field by field', async () => {
    const random = numbers(20261227);
    let fewer = 0;
    for (let round = 0; round < 4_000; round += 1) {
      const fused = candidates(random, 1 + below(random, 100));
      const limit = oneOf(random, [1, 3, 10, 10, 10, 50, 1 + below(random, 50)]);
      // Half of the floors are the exact confidence of a candidate, or one of its two limits.
      const some = db.rows.get(keyOf(oneOf(random, fused))) as
        | { early: ConfidenceFactors; full: ConfidenceFactors }
        | undefined;
      const exact = some
        ? oneOf(random, [
            confidenceOf(some.full, NOW).value,
            confidenceLimits(some.early, NOW).low,
            confidenceLimits(some.early, NOW).high,
          ])
        : 0.5;
      const minConfidence = oneOf(random, [undefined, undefined, 0, 0.6, random(), exact, exact]);
      const options = { now: NOW, ...(minConfidence === undefined ? {} : { minConfidence }) };

      const all = await rank(fused, options);
      const best = await rank(fused, { ...options, limit });
      expect(shown(best.ranked, limit), `round ${round}`).toEqual(shown(all.ranked, limit));
      // Of every item it returns, not only of those shown: no factors without their evidence.
      for (const item of best.ranked) {
        if (item.kind === 'memory') {
          expect(item.factors).toBe((db.rows.get(keyOf(item)) as { full: unknown }).full);
        }
      }
      if (best.ranked.length < all.ranked.length) fewer += 1;
    }
    // And it does leave candidates out: in most rounds with more of them than are shown.
    expect(fewer).toBeGreaterThan(1_000);
  });

  it('reads the evidence of the contenders only, and nothing about a file twice', async () => {
    const random = numbers(7);
    const fused = candidates(random, 97);
    const { reads } = await rank(fused, { now: NOW, limit: 10 });
    expect(reads.map((read) => read.evidence)).toEqual([false, true]);
    expect(reads[0]?.ids).toHaveLength(97);
    const kinds = new Map(fused.map((item) => [item.id, item.kind]));
    expect(new Set(reads[1]?.ids.map((id) => kinds.get(id)))).toEqual(new Set(['memory']));
    expect(reads[1]?.ids.length).toBeLessThan(60);
  });

  it('reads everything at once when no more candidates came than are shown, or no limit is given', async () => {
    const fused = candidates(numbers(8), 10);
    for (const options of [{ limit: 10 }, { limit: 50 }, {}]) {
      const { reads } = await rank(fused, { now: NOW, ...options });
      expect(reads).toEqual([{ evidence: true, ids: fused.map((item) => item.id) }]);
    }
  });

  /** `count` tier 4 memories saved now that nothing is known of, all with the same score. */
  const equal = (count: number): Ranked[] =>
    Array.from({ length: count }, (_, i) => {
      const early: ConfidenceFactors = {
        kind: 'memory',
        tier: 4,
        corroboration: 1,
        verifyState: null,
        verifierConfidence: null,
        uses: 0,
        lastUsedAt: null,
        createdAt: NOW,
        reach: 0,
        wrong: 0,
        overdue: false,
        contradicted: false,
        personTurn: false,
      };
      db.rows.set(`memory:${idOf(i)}`, { early, full: early });
      return { id: idOf(i), kind: 'memory', score: 1 / 61, accepted: true };
    });

  it('reads one that can only tie with the last place', async () => {
    // The first by its id. A failed check caps it at 0.3 whatever its evidence says, and with that it
    // scores what the others score at their lowest, so it is shown before them.
    const fused = equal(3);
    const worse: ConfidenceFactors = {
      ...(db.rows.get(`memory:${idOf(0)}`) as { early: ConfidenceFactors }).early,
      verifyState: 'unsupported',
    };
    db.rows.set(`memory:${idOf(0)}`, { early: worse, full: { ...worse, corroboration: 4 } });
    const { high } = confidenceLimits(worse, NOW);
    const { low } = confidenceLimits(
      (db.rows.get(`memory:${idOf(1)}`) as { early: ConfidenceFactors }).early,
      NOW,
    );
    const tied = (fused[0] as Ranked).score * (WEIGHTS.scoreFloor + high);
    for (const item of fused.slice(1)) item.score = tied / (WEIGHTS.scoreFloor + low);
    const all = await rank(fused, { now: NOW });
    const best = await rank(fused, { now: NOW, limit: 2 });
    expect(best.reads[1]?.ids).toContain(idOf(0));
    expect(shown(best.ranked, 2)).toEqual(shown(all.ranked, 2));
  });

  it('counts only those sure to pass the floor towards the last place', async () => {
    // Ten strong matches that may or may not reach 0.55, and none does; one weak match that does.
    const fused = equal(11);
    const last = fused[10] as Ranked;
    last.score = 1 / 200;
    const row = db.rows.get(keyOf(last)) as { early: ConfidenceFactors };
    const sure: ConfidenceFactors = { ...row.early, tier: 1 };
    db.rows.set(keyOf(last), { early: sure, full: sure });
    const { ranked } = await rank(fused, { now: NOW, limit: 10, minConfidence: 0.55 });
    expect(ranked.map((item) => item.id)).toEqual([last.id]);
  });
});
