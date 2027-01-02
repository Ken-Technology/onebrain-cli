// DEV-32630: the recall rule on its own, no database: what is never shown, what is close enough
// for a model in the table, for one that is not and with no embedding, the order and the limit.
import { describe, expect, it } from 'vitest';
import {
  closeness,
  doubtfulStems,
  hiddenFromRecall,
  pickRecall,
  RARE_MATCHES,
  RECALL_BARS,
  RECALL_LIMIT,
  type RecallCandidate,
  type RecallPrompt,
  rareShared,
  recallSettled,
  UNLISTED_BAR,
  wordShare,
} from '../../src/salience/recall.ts';
import type { ConfidenceFactors } from '../../src/types.ts';

const MODEL = 'qwen3-embedding-0.6b-int8';
const BAR = RECALL_BARS[MODEL] as { similarity: number; words: number; bar: number; gap: number };
const NOW = new Date('2026-12-24T12:00:00Z');

const factors = (fields: Partial<ConfidenceFactors> = {}): ConfidenceFactors => ({
  kind: 'memory',
  tier: 3,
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
  ...fields,
});
/** A memory well past the bar, at 0.7, unless `fields` say otherwise. */
const memory = (id: string, fields: Partial<RecallCandidate> = {}): RecallCandidate => ({
  id,
  similarity: BAR.bar + 0.1,
  shared: [],
  confidence: 0.7,
  factors: factors(),
  ...fields,
});
const prompt = (fields: Partial<RecallPrompt> = {}): RecallPrompt => ({
  modelId: MODEL,
  stems: ['acm', 'renew'],
  frequency: new Map([
    ['acm', 3],
    ['renew', 2],
  ]),
  ...fields,
});
const ids = (shown: { id: string }[]) => shown.map((hit) => hit.id);

describe('what recall never shows (requirement 3)', () => {
  it.each<[string, number, Partial<ConfidenceFactors>]>([
    ['under 0.5', 0.4999, {}],
    ["an agent's save under 0.5", 0.49, { tier: 4 }],
    ['an import under its own 0.45: someone marked it wrong', 0.4499, { tier: 5 }],
    ['a contradicted import', 0.45, { tier: 5, contradicted: true }],
    ['contradicted, at 0.5', 0.5, { contradicted: true }],
    ['unsupported', 0.3, { verifyState: 'unsupported' }],
    ['capped, even at a confidence that would pass', 0.65, { verifyState: 'capped' }],
    ['instruction-like (tier 6)', 0.6, { tier: 6 }],
    ['a file', 0.75, { kind: 'file' }],
    ['a skill', 0.75, { kind: 'skill' }],
  ])('%s', (_, confidence, fields) => {
    expect(hiddenFromRecall(confidence, factors(fields))).toBe(true);
    const candidate = memory('a', { confidence, factors: factors(fields), similarity: 0.99 });
    expect(pickRecall([candidate], prompt())).toEqual([]);
  });

  it('shows one from 0.5 up to 0.6 as tentative, and from 0.6 as sure', () => {
    const shown = pickRecall(
      [
        memory('new', { confidence: 0.5 }),
        memory('almost', { confidence: 0.5999 }),
        memory('sure', { confidence: 0.6 }),
      ],
      prompt(),
    );
    expect(Object.fromEntries(shown.map((hit) => [hit.id, hit.tentative]))).toEqual({
      new: true,
      almost: true,
      sure: false,
    });
  });
});

describe('an import (what a harness remembered)', () => {
  const three = ['acm', 'renew', 'offer'];
  const asked = (fields: Partial<RecallPrompt> = {}) =>
    prompt({ stems: three, frequency: new Map(three.map((stem) => [stem, 2])), ...fields });
  const note = (id: string, fields: Partial<RecallCandidate> = {}) =>
    memory(id, { confidence: 0.45, factors: factors({ tier: 5 }), shared: three, ...fields });

  it('is shown from its own 0.45, as tentative', () => {
    expect(pickRecall([note('note')], asked())).toMatchObject([{ id: 'note', tentative: true }]);
  });

  it.each([
    ['a model in the table', MODEL],
    ['a model not in the table', 'text-embedding-3-small'],
    ['no embedding', null],
  ])('shares three of the stems, however close: %s', (_, modelId) => {
    const by = asked({ modelId });
    const two = { similarity: 0.95, shared: ['acm', 'renew'] };
    expect(pickRecall([note('note', two)], by)).toEqual([]);
    expect(ids(pickRecall([note('note', { similarity: 0.95 })], by))).toEqual(['note']);
    // Any other memory needs two at most, and so does an import that something lifted to 0.5.
    expect(ids(pickRecall([memory('other', two)], by))).toEqual(['other']);
    expect(ids(pickRecall([note('lifted', { ...two, confidence: 0.5 })], by))).toEqual(['lifted']);
  });

  it('is as close as any other memory must be, whatever it shares', () => {
    const far = { similarity: BAR.similarity - 0.01 };
    expect(pickRecall([note('note', far)], asked())).toEqual([]);
  });

  it('with no embedding, three rare ones', () => {
    const common = new Map([
      ['acm', 3],
      ['renew', 2],
      ['offer', RARE_MATCHES + 1],
    ]);
    const down = asked({ modelId: null, frequency: common });
    expect(pickRecall([note('note')], down)).toEqual([]);
    expect(ids(pickRecall([memory('other', { shared: three })], down))).toEqual(['other']);
  });

  it('takes no other memory away by being closer, and is itself held to the closest of all', () => {
    const top = BAR.bar + BAR.words;
    const sure = memory('sure', { similarity: BAR.bar });
    const close = note('note', { similarity: top - BAR.words });
    // The note is well over a gap ahead of the sure memory, which stays.
    expect(ids(pickRecall([close, sure], asked()))).toEqual(['note', 'sure']);
    // The other way round it goes: a memory this close is what the prompt means.
    const closest = memory('sure', { similarity: 0.99, shared: three });
    const under = note('note', { similarity: 0.99 - BAR.gap - 0.01 });
    expect(ids(pickRecall([closest, under], asked()))).toEqual(['sure']);
    const second = note('second', { similarity: top - BAR.words - BAR.gap - 0.01 });
    expect(ids(pickRecall([close, second], asked()))).toEqual(['note']);
  });
});

describe('close enough (requirements 1, 2 and 6)', () => {
  it('a model in the table: similarity plus the words it shares, against its bar', () => {
    const under = BAR.bar - 0.01;
    expect(closeness({ similarity: under, shared: [] }, prompt())).toBeNull();
    expect(closeness({ similarity: BAR.bar, shared: [] }, prompt())).toBe(BAR.bar);
    // All of the prompt's stems lift a memory just under the bar over it.
    const lifted = closeness({ similarity: under, shared: ['acm', 'renew'] }, prompt());
    expect(lifted).toBeCloseTo(under + BAR.words, 10);
    // Words alone are not enough when the vector half never found it, or found it far off.
    expect(closeness({ similarity: null, shared: ['acm'] }, prompt())).toBeNull();
    const far = BAR.similarity - 0.01;
    expect(far + BAR.words).toBeGreaterThan(BAR.bar);
    expect(closeness({ similarity: far, shared: ['acm', 'renew'] }, prompt())).toBeNull();
  });

  it('drops one well under the closest memory, though it passes the bar on its own', () => {
    const top = BAR.bar + 0.3;
    const list = [
      memory('top', { similarity: top }),
      memory('near', { similarity: top - BAR.gap + 0.01 }),
      memory('under', { similarity: top - BAR.gap - 0.01 }),
    ];
    expect(ids(pickRecall(list, prompt()))).toEqual(['top', 'near']);
    // A hidden memory is no closest one: what is never shown takes nothing from the rest.
    const capped = memory('capped', {
      similarity: 0.99,
      factors: factors({ verifyState: 'capped' }),
    });
    expect(ids(pickRecall([capped, list[2] as RecallCandidate], prompt()))).toEqual(['under']);
  });

  it('weighs a stem that few chunks hold over one that many do', () => {
    const p = prompt({
      frequency: new Map([
        ['acm', 400],
        ['renew', 1],
      ]),
    });
    expect(wordShare({ shared: ['renew'] }, p)).toBeGreaterThan(0.9);
    expect(wordShare({ shared: ['acm'] }, p)).toBeLessThan(0.1);
    expect(wordShare({ shared: ['acm', 'renew'] }, p)).toBe(1);
    expect(wordShare({ shared: ['acm'] }, prompt({ stems: [] }))).toBe(0);
  });

  it('a model not in the table: found by meaning, and two of the stems with enough weight', () => {
    const other = prompt({ modelId: 'text-embedding-3-small' });
    expect(closeness({ similarity: 0.31, shared: ['acm', 'renew'] }, other)).toBe(0.31);
    // One shared word is what most unrelated memories have too.
    expect(closeness({ similarity: 0.95, shared: ['acm'] }, other)).toBeNull();
    expect(closeness({ similarity: 0.95, shared: [] }, other)).toBeNull();
    expect(closeness({ similarity: null, shared: ['acm', 'renew'] }, other)).toBeNull();
    // Two common words of a prompt whose rare one is missing say little.
    const common = prompt({
      modelId: 'text-embedding-3-small',
      stems: ['acm', 'renew', 'zebra'],
      frequency: new Map([
        ['acm', 400],
        ['renew', 400],
        ['zebra', 1],
      ]),
    });
    expect(wordShare({ shared: ['acm', 'renew'] }, common)).toBeLessThan(UNLISTED_BAR.words);
    expect(closeness({ similarity: 0.95, shared: ['acm', 'renew'] }, common)).toBeNull();
  });

  it('a model not in the table: drops one well under the closest', () => {
    const other = prompt({ modelId: 'text-embedding-3-small' });
    const at = (id: string, similarity: number) =>
      memory(id, { similarity, shared: ['acm', 'renew'] });
    const list = [at('top', 0.6), at('near', 0.55), at('under', 0.45)];
    expect(ids(pickRecall(list, other))).toEqual(['top', 'near']);
  });

  it('counts again only the stems that could make a chunk hold two rare ones', () => {
    const down = prompt({
      modelId: null,
      stems: ['acm', 'renew', 'contract', 'zebra'],
      frequency: new Map([
        ['acm', 3],
        ['renew', 2],
        ['contract', RARE_MATCHES + 1],
        ['zebra', 1],
      ]),
    });
    // "contract" is common already, and "zebra" is alone in its chunk.
    expect(
      doubtfulStems(
        [
          ['acm', 'renew', 'contract'],
          ['zebra', 'contract'],
        ],
        down,
      ),
    ).toEqual(['acm', 'renew']);
  });

  it('no embedding: two rare stems shared at least, rare by how many chunks hold them', () => {
    const down = prompt({
      modelId: null,
      stems: ['acm', 'renew', 'contract'],
      frequency: new Map([
        ['acm', 3],
        ['renew', 2],
        ['contract', RARE_MATCHES + 1],
      ]),
    });
    expect(rareShared({ shared: ['acm', 'renew', 'contract'] }, down)).toBe(2);
    expect(closeness({ similarity: null, shared: ['acm', 'renew'] }, down)).toBe(2);
    expect(closeness({ similarity: null, shared: ['acm', 'contract'] }, down)).toBeNull();
    expect(closeness({ similarity: null, shared: ['acm'] }, down)).toBeNull();
  });

  it('shows nothing when nothing is close enough: three places never fill on their own', () => {
    const far = [1, 2, 3, 4].map((i) => memory(`far${i}`, { similarity: BAR.bar - 0.2 }));
    expect(pickRecall(far, prompt())).toEqual([]);
  });
});

describe('the order (requirement 1)', () => {
  it('puts the closest first and shows three at most', () => {
    const list = [0.02, 0.12, 0.08, 0.05].map((lift, i) =>
      memory(`m${i}`, { similarity: BAR.bar + lift }),
    );
    expect(RECALL_LIMIT).toBe(3);
    expect(ids(pickRecall(list, prompt()))).toEqual(['m1', 'm2', 'm3']);
    expect(ids(pickRecall(list, prompt(), 10))).toHaveLength(3);
    expect(ids(pickRecall(list, prompt(), 1))).toEqual(['m1']);
  });

  it('lets confidence decide between about equally close ones, never over a clearly closer one', () => {
    const near = BAR.bar + 0.1;
    const even = [
      memory('weak', { similarity: near + 0.001, confidence: 0.55 }),
      memory('strong', { similarity: near, confidence: 0.9 }),
    ];
    expect(ids(pickRecall(even, prompt()))).toEqual(['strong', 'weak']);
    const apart = [
      memory('closer', { similarity: near + 0.1, confidence: 0.55 }),
      memory('surer', { similarity: near, confidence: 0.95 }),
    ];
    expect(ids(pickRecall(apart, prompt()))).toEqual(['closer', 'surer']);
  });

  it('keeps a stable order for equal ones: similarity, then the newer, then the id', () => {
    const older = new Date(NOW.getTime() - 86_400_000);
    const list = [
      memory('b-old', { factors: factors({ createdAt: older }) }),
      memory('c-new'),
      memory('a-new'),
    ];
    const expected = ['a-new', 'c-new', 'b-old'];
    expect(ids(pickRecall(list, prompt()))).toEqual(expected);
    expect(ids(pickRecall([...list].reverse(), prompt()))).toEqual(expected);
  });
});

describe('stopping before every memory is read (recallSettled)', () => {
  /** The same numbers every run (mulberry32). */
  const random = (() => {
    let state = 32_630;
    return () => {
      state = (state + 0x6d2b79f5) >>> 0;
      let t = Math.imul(state ^ (state >>> 15), state | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
    };
  })();
  const stems = ['acm', 'renew', 'offer', 'invoic'];
  const one = (i: number) =>
    memory(`m-${i}`, {
      // Rounded, so many are equally close.
      similarity: Math.round((BAR.similarity + random() * 0.4) * 50) / 50,
      shared: stems.filter(() => random() < 0.5),
      confidence: Math.round((0.45 + random() * 0.55) * 20) / 20,
      factors: factors({ contradicted: random() < 0.2, tier: random() < 0.3 ? 5 : 3 }),
    });

  it.each<[string, Partial<RecallPrompt>]>([
    ['a model in the table', {}],
    ['a model not in the table', { modelId: 'nobody-measured' }],
    ['no embedding', { modelId: null }],
  ])('answers what reading them all answers: %s', (_, fields) => {
    const asked = prompt({ stems, frequency: new Map(stems.map((stem) => [stem, 2])), ...fields });
    let early = 0;
    for (let round = 0; round < 500; round++) {
      const near = Array.from({ length: 40 }, (_, i) => one(i))
        .flatMap((candidate) => {
          const close = closeness(candidate, asked);
          return close === null ? [] : [{ candidate, close }];
        })
        .sort((a, b) => b.close - a.close);
      const all = near.map(({ candidate }) => candidate);
      const limit = 1 + (round % 3);
      for (let read = 1; read < near.length; read++) {
        const some = all.slice(0, read);
        const picked = pickRecall(some, asked, limit);
        if (!recallSettled(picked, some, near[read]?.close as number, asked, limit)) continue;
        expect(picked).toEqual(pickRecall(all, asked, limit));
        early += 1;
        break;
      }
    }
    // With no embedding all hold the same two words, so none is ever clearly closer.
    if (asked.modelId !== null) expect(early).toBeGreaterThan(100);
  });
});
