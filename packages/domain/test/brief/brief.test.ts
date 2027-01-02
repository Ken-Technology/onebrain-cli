// Task 31: the brief's cut to budget and its cache (D18). No database.
import { beforeEach, describe, expect, it } from 'vitest';
import { assembleBrief, BRIEF_BUDGET_DEFAULT } from '../../src/brief/brief.ts';
import {
  BRIEF_TTL_MS,
  briefKey,
  cachedBrief,
  clearBriefCache,
  keepBrief,
} from '../../src/brief/cache.ts';
import type { Brief } from '../../src/types.ts';
import { testCaller } from '../helpers.ts';

const entry = (n: number, size = 100) => ({
  line: `- ${'x'.repeat(size)} ${n}`,
  item: { kind: 'memory' as const, id: `m${n}`, confidence: 0.7 },
});

describe('assembleBrief', () => {
  it('keeps every section in order when it fits, and counts tokens as characters / 4', () => {
    const out = assembleBrief(
      1500,
      ['NOTICE', 'You are A.'],
      [
        { title: 'Recent decisions:', entries: [entry(1, 10)] },
        { title: 'Empty:', entries: [] },
        {
          title: 'Skills:',
          entries: [{ line: '- reply: How we reply', item: { kind: 'skill', id: 's1' } }],
        },
      ],
    );
    expect(out.text).toBe(
      `NOTICE\nYou are A.\n\nRecent decisions:\n- ${'x'.repeat(10)} 1\n\nSkills:\n- reply: How we reply\n`,
    );
    expect(out.tokens).toBe(Math.ceil(out.text.length / 4));
    expect(out.items.map((i) => i.id)).toEqual(['m1', 's1']);
    expect(BRIEF_BUDGET_DEFAULT).toBe(1500);
  });

  it('stops at the first line that does not fit and never passes the budget', () => {
    const many = Array.from({ length: 40 }, (_, i) => entry(i));
    const out = assembleBrief(
      200,
      ['NOTICE', 'You are A.'],
      [
        { title: 'What you should know:', entries: many },
        { title: 'Skills:', entries: [{ line: '- tiny', item: { kind: 'skill', id: 's1' } }] },
      ],
    );
    expect(out.tokens).toBeLessThanOrEqual(200);
    expect(out.text.length).toBeLessThanOrEqual(800);
    expect(out.items.length).toBeGreaterThan(0);
    expect(out.items.length).toBeLessThan(40);
    expect(out.items.some((i) => i.kind === 'skill')).toBe(false); // later sections are left out
  });
});

describe('the brief cache', () => {
  beforeEach(() => clearBriefCache());
  const brief: Brief = {
    text: 'x',
    tokens: 1,
    budget: 1500,
    scope: [],
    items: [],
    generatedAt: '2026-11-23T00:00:00.000Z',
    cached: false,
  };

  it('answers what it kept for 10 minutes, then nothing', () => {
    const key = briefKey(testCaller({}), ['clients/acme'], 1500);
    keepBrief(key, brief, 1_000);
    expect(cachedBrief(key, 1_000 + BRIEF_TTL_MS - 1)).toEqual(brief);
    expect(cachedBrief(key, 1_000 + BRIEF_TTL_MS)).toBeNull();
    expect(BRIEF_TTL_MS).toBe(600_000);
  });

  it('keys by caller, scope and budget, whatever the order of the scope', () => {
    const a = testCaller({ principalId: '00000000-0000-4000-8000-00000000000a' });
    const b = testCaller({ principalId: '00000000-0000-4000-8000-00000000000b' });
    expect(briefKey(a, ['x', 'y'], 1500)).toBe(briefKey(a, ['y', 'x'], 1500));
    expect(briefKey(a, ['x'], 1500)).not.toBe(briefKey(b, ['x'], 1500));
    expect(briefKey(a, ['x'], 1500)).not.toBe(briefKey(a, ['x'], 800));
    expect(briefKey(a, ['x'], 1500)).not.toBe(
      briefKey({ ...a, pathPrefix: 'clients' }, ['x'], 1500),
    );
  });
});
