import type { Caller } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createEmbedder, fakeEmbedding } from '../../src/search/embed.ts';
import { search } from '../../src/search/search.ts';
import { basis, type Fixture, setup } from './fixture.ts';

let fx: Fixture;
beforeAll(async () => {
  fx = await setup();
  await fx.file('clients/acme/overview.md', '# Acme\nRenewal is in March. Pricing tier: Growth.');
  await fx.file('clients/globex/notes.md', '# Globex\nThey asked about pricing for next year.');
  await fx.file('ops/quarterly.md', 'Quarterly numbers look healthy.', { embedding: basis(9) });
  await fx.file('ops/board.md', 'Board deck draft.', {
    embedding: basis(10),
    modelId: 'some-other-model',
  });
  await fx.file(
    'skills/reply-pricing/SKILL.md',
    '---\nname: reply-pricing\ndescription: How to answer pricing questions.\n---\n# Reply pricing\nQuote the Growth tier.',
  );
  await fx.admin.execute(sql`update nodes set kind = 'skill' where path = 'skills/reply-pricing'`);
  await fx.memory('Acme renewal moved to April', 'clients/acme', 'unreviewed');
  await fx.memory('Acme renewal moved to April', 'clients/acme', 'accepted');
  await fx.memory('Acme renewal was in February', 'clients/acme', 'retired');
  await fx.memory('My private renewal note', null, 'unreviewed');
  await fx.file('clients/acme/overview.md', 'Acme in another workspace, a secret tier', {
    caller: fx.asAInOther,
  });
});
afterAll(() => fx?.close());

type Input = Parameters<typeof search>[2];
const run = (
  input: Input,
  embed: (text: string) => Promise<number[] | null> = async () => null,
  caller: Caller = fx.asA,
) =>
  search(
    {
      ...fx.ctx,
      embed: async (text) => {
        const vector = await embed(text);
        return vector && { embedding: vector, modelId: 'fake' };
      },
    },
    caller,
    input,
  );

describe('search', () => {
  it('finds a file by any query term, best first, on full text when the worker does not answer', async () => {
    const result = await run({ query: 'acme pricing tier' });
    expect(result).toMatchObject({ vector: false, workspace: 'kenso' });
    expect(result.data[0]).toMatchObject({
      kind: 'file',
      path: 'clients/acme/overview.md',
      status: 'accepted',
      source: { kind: 'file', ref: 'clients/acme/overview.md' },
    });
    expect(result.data.map((r) => r.path)).toContain('clients/globex/notes.md');
    const failing = await run({ query: 'acme' }, async () => {
      throw new Error('worker down');
    });
    expect(failing.vector).toBe(false);
    expect(failing.data.length).toBeGreaterThan(0);
  });

  it('adds vector matches at similarity 0.3 or more, from the current model only', async () => {
    const hit = await run({ query: 'zzzz' }, async () => basis(9));
    expect(hit.vector).toBe(true);
    expect(hit.data.map((r) => r.path)).toEqual(['ops/quarterly.md']);
    expect(hit.data[0]?.score).toBeCloseTo(1.25 / 61, 10);
    expect((await run({ query: 'zzzz' }, async () => basis(10))).data).toEqual([]);
  });

  it('matches a fake query vector to the fake document vector of the same text', async () => {
    await fx.file('ops/fake.md', 'Zebra logistics', { embedding: fakeEmbedding('qqxx') });
    // fx.ctx.embed answers null, and full text alone finds nothing.
    expect(await run({ query: 'qqxx' })).toMatchObject({ data: [], vector: false });
    const embedded = await search({ ...fx.ctx, embed: createEmbedder(fx.ctx.env) }, fx.asA, {
      query: 'qqxx',
    });
    expect(embedded.vector).toBe(true);
    expect(embedded.data.map((r) => r.path)).toEqual(['ops/fake.md']);
  });

  it('adds the two lists by reciprocal rank when a chunk is in both', async () => {
    const both = await run({ query: 'quarterly' }, async () => basis(9));
    expect(both.data.map((r) => r.path)).toEqual(['ops/quarterly.md']);
    expect(both.data[0]?.score).toBeCloseTo((2 * 1.25) / 61, 10);
  });

  it('ranks by confidence, not by status: an accepted copy gets no boost', async () => {
    const result = await run({ query: 'renewal april', kinds: ['memory'] });
    const april = result.data.filter((r) => r.snippet.includes('April'));
    expect(april.map((r) => r.status).sort()).toEqual(['accepted', 'unreviewed']);
    // Both tier 4 with no use (x 1.0) at reciprocal ranks 1 and 2; a 1.2 boost would pass 1/61.
    for (const copy of april) expect(copy.score).toBeLessThanOrEqual(1 / 61 + 1e-12);
    expect(april.find((r) => r.status === 'accepted')).toMatchObject({
      kind: 'memory',
      path: 'clients/acme',
      source: null,
      confidence: 0.5,
    });
    expect(result.data.map((r) => r.snippet)).toContain('My private renewal note');
    expect(result.data.find((r) => r.snippet === 'My private renewal note')?.path).toBeNull();
  });

  it("gives a memory its source item's kind and external ref", async () => {
    const item = await fx.sourceItem('session', 'https://example.test/call/7');
    const id = await fx.memory('Globex prefers quarterly invoices', 'clients/globex', 'accepted', {
      sourceItemId: item,
    });
    const [hit] = (await run({ query: 'invoices' })).data;
    expect(hit).toMatchObject({
      id,
      kind: 'memory',
      path: 'clients/globex',
      status: 'accepted',
      source: { kind: 'session', ref: 'https://example.test/call/7' },
    });
  });

  it('leaves out retired and expired memories, old file versions and deleted files', async () => {
    expect((await run({ query: 'february' })).data).toEqual([]);
    const expired = await fx.memory('Acme promised a discount', 'clients/acme', 'accepted');
    await fx.admin.execute(
      sql`update memories set valid_to = now() - interval '1 day' where id = ${expired}`,
    );
    expect((await run({ query: 'discount' })).data).toEqual([]);
    await fx.file('clients/acme/history.md', 'Kickoff was in January.');
    await fx.file('clients/acme/history.md', 'Kickoff moved to June.');
    expect((await run({ query: 'january' })).data).toEqual([]);
    expect((await run({ query: 'june' })).data.map((r) => r.path)).toEqual([
      'clients/acme/history.md',
    ]);
    await fx.file('ops/roadmap.md', 'Old roadmap draft.');
    await fx.admin.execute(sql`update nodes set deleted_at = now() where path = 'ops/roadmap.md'`);
    expect((await run({ query: 'roadmap' })).data).toEqual([]);
  });

  it('filters by kind, by folder and by a key path prefix', async () => {
    const skills = await run({ query: 'pricing', kinds: ['skill'] });
    expect(skills.data.map((r) => [r.kind, r.path])).toEqual([
      ['skill', 'skills/reply-pricing/SKILL.md'],
    ]);
    const files = await run({ query: 'pricing', kinds: ['file'] });
    expect(files.data.length).toBeGreaterThan(0);
    expect(files.data.every((r) => r.kind === 'file')).toBe(true);
    const inAcme = await run({ query: 'acme renewal pricing', folder: '/clients/acme/' });
    expect(inAcme.data.length).toBeGreaterThan(0);
    expect(inAcme.data.every((r) => r.path?.startsWith('clients/acme'))).toBe(true);
    const limited = { ...fx.asA, kind: 'agent' as const, pathPrefix: 'clients/globex/' };
    expect((await run({ query: 'pricing' }, undefined, limited)).data.map((r) => r.path)).toEqual([
      'clients/globex/notes.md',
    ]);
    // A path under me/ is private to its person: putFile makes me and me/plan.md private to a@test.
    await fx.file('me/plan.md', 'My own pricing plan');
    expect((await run({ query: 'pricing', folder: 'me' })).data.map((r) => r.path)).toEqual([
      'me/plan.md',
    ]);
  });

  it('never returns another workspace', async () => {
    expect((await run({ query: 'secret' })).data).toEqual([]);
  });

  it('returns at most limit results, 10 by default, and refuses bad input', async () => {
    for (let i = 0; i < 12; i++) await fx.file(`bulk/item-${i}.md`, `Bulk widget number ${i}`);
    expect((await run({ query: 'widget' })).data).toHaveLength(10);
    expect((await run({ query: 'widget', limit: 3 })).data).toHaveLength(3);
    await expect(run({ query: 'widget', limit: 51 })).rejects.toMatchObject({
      code: 'invalid_request',
    });
    await expect(run({ query: 'widget', limit: 1.5 })).rejects.toMatchObject({
      code: 'invalid_request',
    });
    await expect(run({ query: '   ' })).rejects.toMatchObject({ code: 'invalid_request' });
    await expect(run({ query: 'widget', folder: 'bad//../path' })).rejects.toMatchObject({
      code: 'invalid_request',
    });
  });

  it('builds a short snippet around the first match', async () => {
    await fx.file(
      'docs/long.md',
      `${'Filler sentence here. '.repeat(40)}The escalation contact is Dana. ${'More filler. '.repeat(40)}`,
    );
    const [hit] = (await run({ query: 'escalation contact' })).data;
    expect(hit?.snippet).toContain('escalation contact');
    expect(hit?.snippet.startsWith('...')).toBe(true);
    expect(hit?.snippet.endsWith('...')).toBe(true);
    expect(hit?.snippet.length).toBeLessThanOrEqual(250);
  });

  it('records one search event with ids, count and vector, and no text', async () => {
    const result = await run({ query: 'acme pricing tier' });
    const [audit] = await fx.admin.execute<{
      actor_principal_id: string;
      resource_kind: string;
      detail: Record<string, unknown>;
    }>(
      sql`select actor_principal_id, resource_kind, detail from audit_events
          where action = 'search' and workspace_id = ${fx.kenso} order by seq desc limit 1`,
    );
    expect(audit?.actor_principal_id).toBe(fx.a);
    expect(audit?.resource_kind).toBe('search');
    expect(audit?.detail).toEqual({
      resultIds: result.data.map((r) => r.id),
      count: result.data.length,
      vector: false,
    });
  });

  it('answers 423 once the workspace key is revoked, even when nothing would match', async () => {
    await fx.admin.execute(
      sql`update workspace_keys set state = 'revoked' where workspace_id = ${fx.other}`,
    );
    await expect(run({ query: 'secret' }, undefined, fx.asAInOther)).rejects.toMatchObject({
      code: 'key_revoked',
    });
    await expect(run({ query: 'zzzz' }, undefined, fx.asAInOther)).rejects.toMatchObject({
      code: 'key_revoked',
    });
  });
});
