import { describe, expect, it } from 'vitest';
import { sameFacts } from '../../../packages/domain/src/salience/facts.ts';
import {
  blockedAt,
  FLOORS,
  type Pair,
  readPairs,
  report,
  type Scored,
  SET,
  safeFloor,
  scorePairs,
} from '../../../scripts/eval/same-fact.ts';

// Corrections that change one word for its opposite (task 126): sameFacts tells each apart from what
// it corrects by its list of opposites (task 151). The set holds one pair for each.
const OPPOSITES = [
  ['imports', 'exports'],
  ['won', 'lost'],
  ['approved', 'rejected'],
  ['on', 'off'],
  ['enabled', 'disabled'],
  ['before', 'after'],
  ['increase', 'decrease'],
  ['allowed', 'forbidden'],
  ['open', 'closed'],
  ['accepted', 'declined'],
  ['internal', 'external'],
  ['paid', 'unpaid'],
  ['upgrade', 'downgrade'],
  ['required', 'optional'],
  ['public', 'private'],
  ['active', 'inactive'],
  ['succeeded', 'failed'],
];

/** The one word `a` and `b` differ in, sorted, when they differ in exactly one; else null. */
function swapped(pair: Pair): string | null {
  const [a, b] = [pair.a, pair.b].map(
    (text) => text.toLowerCase().match(/[\p{L}\p{N}'’-]+/gu) ?? [],
  );
  if (!a || !b || a.length !== b.length) return null;
  const at = a.flatMap((word, i) => (word === b[i] ? [] : [[word, b[i] ?? ''].sort().join('/')]));
  return at.length === 1 ? (at[0] ?? null) : null;
}

describe('the same-fact set (task 82)', () => {
  const pairs = readPairs(SET);

  it('has 60 or more pairs: rewordings, and corrections of every kind the rule reads', () => {
    expect(pairs.length).toBeGreaterThanOrEqual(60);
    expect(pairs.filter((pair) => pair.label === 'same').length).toBeGreaterThanOrEqual(25);
    const kinds = new Set(pairs.filter((p) => p.label === 'different').map((p) => p.kind));
    for (const kind of ['number', 'date', 'name', 'frequency', 'negation', 'unrelated']) {
      expect(kinds, kind).toContain(kind);
    }
  });

  it('walks the floors from 0.70 to 0.95', () => {
    expect(FLOORS[0]).toBe(0.7);
    expect(FLOORS.at(-1)).toBe(0.95);
    expect(FLOORS).toHaveLength(26);
  });

  it('labels every correction of one word for its opposite different, and sameFacts tells each apart (task 151)', () => {
    const opposites = new Set(OPPOSITES.map((words) => [...words].sort().join('/')));
    const found = pairs.filter((pair) => opposites.has(swapped(pair) ?? ''));
    expect(new Set(found.map(swapped))).toEqual(opposites);
    for (const pair of found) {
      expect(pair.label, pair.id).toBe('different');
      expect(sameFacts(pair.a, pair.b), pair.id).toBe(false);
    }
    // Still the same facts to it: another noun ("card", "wire transfer"). Another word order
    // ("email over phone calls" and "phone calls over email", diff-41) is told apart (task 174).
    const word = pairs.filter((pair) => pair.kind === 'word' && sameFacts(pair.a, pair.b));
    expect(word.map((pair) => pair.id)).toEqual(['diff-40']);
  });
});

describe('scoring', () => {
  const unit = (x: number) => [x, Math.sqrt(1 - x * x)];
  const pairs: Pair[] = [
    { id: 's', label: 'same', kind: 'reword', a: 'Acme pays net 90.', b: 'Acme has net 90 terms.' },
    { id: 'd', label: 'different', kind: 'number', a: 'Acme pays net 90.', b: 'Acme pays net 30.' },
  ];
  const vectors: Record<string, number[]> = {
    'Acme pays net 90.': [1, 0],
    'Acme has net 90 terms.': unit(0.8),
    'Acme pays net 30.': unit(0.85),
  };

  it('takes the cosine of the two vectors and whether sameFacts holds; the rule blocks only the same facts', async () => {
    const scored = await scorePairs(pairs, async (text) => vectors[text] ?? []);
    expect(scored.map((row) => [row.id, row.similarity.toFixed(2), row.facts])).toEqual([
      ['s', '0.80', true],
      ['d', '0.85', false],
    ]);
    expect(blockedAt(scored, 0.75, true)).toEqual({ same: 1, different: 0 });
    expect(blockedAt(scored, 0.75, false)).toEqual({ same: 1, different: 1 });
    expect(blockedAt(scored, 0.82, true)).toEqual({ same: 0, different: 0 });
    const text = report(scored, 'stub');
    expect(text).toMatch(/^0\.75 .* <- FORGET_SIMILARITY$/m);
    expect(text).toMatch(
      /^0\.95 .* <- DEDUPE_SIMILARITY {2}<- FORGOTTEN_VECTOR_ONLY \(vector alone\)$/m,
    );
    expect(text).toContain('At FORGET_SIMILARITY 0.75: corrections counted as same: none');
  });

  it('finds the lowest floor at which the rule counts no correction, and none when 0.95 counts one', () => {
    const row = (similarity: number, facts: boolean): Scored => ({
      id: `d${similarity}`,
      label: 'different',
      kind: 'word',
      a: 'The deal is won.',
      b: 'The deal is lost.',
      similarity,
      facts,
    });
    expect(safeFloor([row(0.937, true), row(0.99, false)])).toBe(0.94);
    expect(safeFloor([row(0.94, true)])).toBe(0.95);
    expect(safeFloor([row(0.96, true)])).toBeNull();
    expect(report([row(0.937, true)], 'stub')).toContain(
      'Lowest floor that counts no correction: 0.94; with the 0.01 margin: 0.95',
    );
  });

  it('finds the lowest floor at which the vector alone counts no correction, whatever sameFacts says (task 151)', () => {
    const row = (id: string, similarity: number, facts: boolean): Scored => ({
      id,
      label: 'different',
      kind: 'word',
      a: 'The deal is won.',
      b: 'The deal is lost.',
      similarity,
      facts,
    });
    const rows = [row('d1', 0.937, false), row('d2', 0.84, true)];
    expect(safeFloor(rows)).toBe(0.85);
    expect(safeFloor(rows, false)).toBe(0.94);
    expect(report(rows, 'stub')).toContain(
      'Lowest floor at which the vector alone counts no correction: 0.94; with the 0.01 margin: 0.95',
    );
  });
});
