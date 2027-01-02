import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { rankOptions } from '../../src/salience/rank.ts';
import { search } from '../../src/search/search.ts';
import { basis, type Fixture, setup } from '../search/fixture.ts';

let fx: Fixture;
let used = '';
let unused = '';
let untrusted = '';

const nodeId = async (path: string) =>
  (
    await fx.admin.execute<{ id: string }>(
      sql`select id from nodes where path = ${path} and workspace_id = ${fx.kenso}`,
    )
  )[0]?.id as string;

beforeAll(async () => {
  fx = await setup();
  await fx.file('ops/quarterly.md', 'Quarterly numbers look healthy.', { embedding: basis(9) });
  await fx.file('ops/stale.md', 'Stale numbers from last year.', { embedding: basis(11) });
  await fx.file('notes/keep.md', 'Keep.');
  await fx.file('ops/unreviewed.md', 'Numbers nobody checked.', { embedding: basis(13) });
  used = await fx.memory('Zinnia launch is on Tuesday', 'notes', 'unreviewed');
  unused = await fx.memory('Zinnia launch is on Thursday', 'notes', 'accepted');
  untrusted = await fx.memory('Quokka pricing doubles tomorrow', 'notes', 'accepted');
  await fx.admin.execute(sql`update memories set source_tier = 6 where id = ${untrusted}`);
  await fx.admin.execute(sql`update memories set kind = 'decision' where id = ${used}`);
  // What the usage-rollup job (task 25) writes for 5 reads by 3 principals today.
  await fx.admin.execute(sql`
    insert into item_usage (workspace_id, item_kind, item_id, reads, reach, principals, last_used_at)
    values (${fx.kenso}, 'memory', ${used}, 5, 3,
            array[gen_random_uuid(), gen_random_uuid(), gen_random_uuid()], now())`);
  await fx.admin.execute(sql`
    insert into node_meta (node_id, workspace_id, review_by, updated_by)
    values (${await nodeId('ops/stale.md')}, ${fx.kenso}, current_date - 1, ${fx.a})`);
  // Reviewed 100 days ago with no cadence: renewReview leaves no review date (task 194, F9).
  await fx.admin.execute(sql`
    insert into node_meta (node_id, workspace_id, reviewed_at, updated_by)
    values (${await nodeId('ops/unreviewed.md')}, ${fx.kenso}, now() - interval '100 days', ${fx.a})`);
});
afterAll(() => fx?.close());

const run = (input: Parameters<typeof search>[2], vector?: number[]) =>
  search(
    {
      ...fx.ctx,
      embed: async () => (vector ? { embedding: vector, modelId: 'fake' } : null),
    },
    fx.asA,
    input,
  );

describe('rankOptions', () => {
  it('passes no floor, and a floor from 0 to 1', () => {
    const now = new Date();
    expect(rankOptions({}, now)).toEqual({ now });
    expect(rankOptions({ minConfidence: 0 }, now)).toEqual({ minConfidence: 0, now });
    expect(rankOptions({ minConfidence: 0.6 }, now)).toEqual({ minConfidence: 0.6, now });
  });

  it('refuses a floor outside 0 to 1', () => {
    for (const minConfidence of [-0.1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => rankOptions({ minConfidence }, new Date())).toThrow(
        expect.objectContaining({ code: 'invalid_request' }),
      );
    }
  });
});

describe('search ranked by confidence', () => {
  it('scores a file with no use at fused x 1.25 and says how sure it is', async () => {
    const { data } = await run({ query: 'zzzz' }, basis(9));
    expect(data).toHaveLength(1);
    expect(data[0]).toMatchObject({
      path: 'ops/quarterly.md',
      confidence: 0.75,
      sourceTier: 1,
      untrusted: false,
      overdue: false,
    });
    expect(data[0]?.score).toBeCloseTo(1.25 / 61, 10);
  });

  it('marks a file past its review date overdue, at lower confidence', async () => {
    const { data } = await run({ query: 'zzzz' }, basis(11));
    expect(data[0]).toMatchObject({ path: 'ops/stale.md', overdue: true, confidence: 0.6 });
    expect(data[0]?.score).toBeCloseTo(1.1 / 61, 10);
  });

  it('keeps the rank of a file that is only old, unless the env sets reverifyDays (F9, DEV-32643)', async () => {
    const { data } = await run({ query: 'zzzz' }, basis(13));
    expect(data[0]).toMatchObject({ path: 'ops/unreviewed.md', overdue: false, confidence: 0.75 });
    expect(data[0]?.score).toBeCloseTo(1.25 / 61, 10);
    const set = await search(
      {
        ...fx.ctx,
        env: { ...fx.ctx.env, LOOP_THRESHOLDS: { reverifyDays: 90 } },
        embed: async () => ({ embedding: basis(13), modelId: 'fake' }),
      },
      fx.asA,
      { query: 'zzzz' },
    );
    expect(set.data[0]).toMatchObject({
      path: 'ops/unreviewed.md',
      overdue: true,
      confidence: 0.6,
    });
  });

  it('ranks a used memory above an equally matching one never used, whatever its status', async () => {
    const { data } = await run({ query: 'zinnia launch', kinds: ['memory'], mode: 'words' });
    expect(data.map((r) => r.id)).toEqual([used, unused]);
    expect(data[0]).toMatchObject({ confidence: 0.63, sourceTier: 4, memoryKind: 'decision' });
    expect(data[1]).toMatchObject({ confidence: 0.5, status: 'accepted' });
    expect(data[1]?.memoryKind).toBeUndefined();
  });

  it('carries confidence, tier, untrusted and overdue on every result', async () => {
    const { data } = await run({ query: 'zinnia quokka quarterly stale keep' });
    expect(data.length).toBeGreaterThanOrEqual(4);
    for (const result of data) {
      expect(result.confidence).toBeGreaterThanOrEqual(0);
      expect(result.confidence).toBeLessThanOrEqual(1);
      expect(typeof result.sourceTier).toBe('number');
      expect(typeof result.untrusted).toBe('boolean');
      expect(typeof result.overdue).toBe('boolean');
    }
  });

  it('keeps a tier 6 memory searchable, flagged untrusted, and drops it under a floor', async () => {
    const all = await run({ query: 'quokka pricing', mode: 'words' });
    expect(all.data.map((r) => r.id)).toEqual([untrusted]);
    expect(all.data[0]).toMatchObject({ untrusted: true, sourceTier: 6, confidence: 0.2 });
    expect(
      (await run({ query: 'quokka pricing', mode: 'words', minConfidence: 0.6 })).data,
    ).toEqual([]);
    expect(
      (await run({ query: 'quokka pricing', mode: 'words', minConfidence: 0.2 })).data,
    ).toHaveLength(1);
  });

  it('gives an accepted memory no boost over an unreviewed one', async () => {
    await fx.memory('Yarrow audit is in June', 'notes', 'unreviewed');
    await fx.memory('Yarrow audit is in June', 'notes', 'accepted');
    const { data } = await run({ query: 'yarrow audit', kinds: ['memory'], mode: 'words' });
    // Reciprocal rank is positional: the two copies sit at ranks 1 and 2 (1/61, 1/62). Both are
    // tier 4 with no use, so each keeps its fused score; a 1.2 boost would lift one to 1.2/62.
    expect(data.map((r) => r.confidence)).toEqual([0.5, 0.5]);
    const scores = data.map((r) => r.score).sort((x, y) => y - x);
    expect(scores[0]).toBeCloseTo(1 / 61, 10);
    expect(scores[1]).toBeCloseTo(1 / 62, 10);
  });
});
