// A search that asks "who" (S-tier D27, task 47): expertResults gives at most three people, as
// results of kind person, from the caller's transaction. parsed.who is set by task 30's parser;
// this test sets it by hand. The topic goes through search's ranking first: an item below
// minConfidence credits nobody, and a person carries the best confidence of what credits them.
import { withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { expertResults } from '../../src/experts/search.ts';
import { putFile } from '../../src/files/put.ts';
import { remember } from '../../src/memories/remember.ts';
import type { RankOptions } from '../../src/salience/rank.ts';
import { filters } from '../../src/search/query.ts';
import type { ParsedQuery } from '../../src/types.ts';
import { type LoopFixture, loopFixture } from '../loop/helpers.ts';

// filters itself, watched: the parsed time range and memory kinds must reach the topic's filter.
vi.mock('../../src/search/query.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/search/query.ts')>();
  return { ...actual, filters: vi.fn(actual.filters) };
});

let fx: LoopFixture;

beforeAll(async () => {
  fx = await loopFixture({ on: false });
  await putFile(fx.ctx, fx.asA, {
    path: 'clients/acme/pricing.md',
    body: '# Pricing\nAcme pays 30 dollars.',
    baseVersion: 0,
  });
  await putFile(fx.ctx, fx.asB, {
    path: 'clients/acme/pricing.md',
    body: '# Pricing\nAcme pays 25 dollars.',
    baseVersion: 1,
  });
  const { id: version } = await fx.one<{ id: string }>(sql`
    select fv.id from file_versions fv join nodes n on n.id = fv.node_id and fv.version = n.current_version
     where n.path = 'clients/acme/pricing.md'`);
  await fx.index({ kind: 'file_version', id: version });
  const save = async (caller: typeof fx.asA, text: string, untrusted = false) => {
    const id = (await remember(fx.ctx, caller, { text, folder: 'clients/acme' })).memory.id;
    // Tier 6 (D7): confidence 0.2, under any floor above it.
    if (untrusted)
      await fx.admin.execute(sql`update memories set source_tier = 6 where id = ${id}`);
    await fx.index({ kind: 'memory', id });
  };
  await save(fx.asA, 'Acme pricing moved to 25 dollars.');
  await save(fx.asA, 'Zebrafish tanks are cleaned on Mondays.', true);
  await save(fx.asA, 'Zebrafish need warm water.');
  await save(fx.asB, 'Zebrafish eat twice a day.', true);
});
afterAll(() => fx?.close());

const ask = (
  text: string,
  who: boolean,
  limit = 10,
  options: RankOptions = { now: new Date() },
  parsed: Partial<ParsedQuery> = {},
) =>
  withPrincipal(fx.ctx.db, fx.asA, (tx) =>
    expertResults(tx, fx.asA, { text, who, ...parsed }, limit, options),
  );

describe('expertResults', () => {
  it('answers a who question with people, best first, as results of kind person', async () => {
    expect(await ask('who knows about pricing', true)).toEqual([
      {
        id: fx.a,
        kind: 'person',
        path: null,
        title: 'a@test',
        snippet: '1 file, 1 memory',
        status: 'accepted',
        source: null,
        score: 5,
        confidence: 0.75,
      },
      {
        id: fx.b,
        kind: 'person',
        path: null,
        title: 'b@test',
        snippet: '1 file, 1 edit',
        status: 'accepted',
        source: null,
        score: 4,
        confidence: 0.75,
      },
    ]);
  });

  it('gives at most the limit, never more than three, and nothing when the query does not ask who', async () => {
    expect(await ask('who knows pricing', true, 1)).toHaveLength(1);
    expect(await ask('pricing', false)).toEqual([]);
    expect(await ask('who knows', true)).toEqual([]);
  });

  it('gives each person the best confidence of the items that credit them', async () => {
    const people = await ask('who knows about zebrafish', true);
    expect(people.map((p) => [p.title, p.snippet, p.score, p.confidence])).toEqual([
      ['a@test', '2 memories', 4, 0.75],
      ['b@test', '1 memory', 2, 0.2],
    ]);
  });

  it('drops the items below minConfidence before it counts, so nobody rests on weak hits', async () => {
    const floor: RankOptions = { minConfidence: 0.6, now: new Date() };
    const people = await ask('who knows about zebrafish', true, 10, floor);
    // b@test is credited only by a tier 6 memory; a@test keeps the one memory above the floor.
    expect(people.map((p) => [p.title, p.snippet, p.score, p.confidence])).toEqual([
      ['a@test', '1 memory', 2, 0.75],
    ]);
  });

  it("keeps the topic to the query's time range and memory kinds", async () => {
    const range = {
      from: new Date('2026-01-01T00:00:00Z'),
      to: new Date('2026-02-01T00:00:00Z'),
      memoryKinds: ['decision' as const],
    };
    vi.mocked(filters).mockClear();
    await ask('who decided pricing', true, 10, { now: new Date() }, range);
    expect(vi.mocked(filters)).toHaveBeenCalledWith(
      ['file', 'skill', 'memory'],
      null,
      fx.asA.pathPrefix,
      {},
      range,
    );
  });
});
