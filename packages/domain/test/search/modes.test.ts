import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { encryptField } from '../../src/crypto/index.ts';
import { search } from '../../src/search/search.ts';
import { memoryTitle } from '../../src/search/snippet.ts';
import { basis, type Fixture, setup } from './fixture.ts';

const LONG =
  'Acme renewal moved to April after the board met on Tuesday and agreed the budget for the next season, so the team plans for it now';
let fx: Fixture;
let calls = 0;

beforeAll(async () => {
  fx = await setup();
  await fx.file('clients/acme/overview.md', '# Acme\nRenewal is in March.', {
    embedding: basis(1),
  });
  await fx.file('ops/quarterly.md', 'Quarterly numbers look healthy.', { embedding: basis(9) });
  await fx.file(
    'skills/reply-pricing/SKILL.md',
    '---\nname: reply-pricing\ndescription: How to answer pricing questions.\n---\n# Reply pricing\nQuote the Growth tier.',
  );
  await fx.admin.execute(sql`update nodes set kind = 'skill' where path = 'skills/reply-pricing'`);
  await fx.memory(LONG, 'clients/acme', 'accepted');
  await fx.memory('Pricing calls go to Dana', 'clients/acme', 'unreviewed');
});
afterAll(() => fx?.close());

type Input = Parameters<typeof search>[2];
/** search as a@test; `vector` is what the embedder answers for the query, counted in `calls`. */
const run = (input: Input, vector: number[] | null = null) =>
  search(
    {
      ...fx.ctx,
      embed: async () => {
        calls += 1;
        return vector && { embedding: vector, modelId: 'fake' };
      },
    },
    fx.asA,
    input,
  );
const byPath = <T extends { path: string | null }>(data: T[], path: string) =>
  data.find((result) => result.path === path);

describe('search modes', () => {
  it('words never calls the embedder and matches on words only', async () => {
    calls = 0;
    const result = await run({ query: 'quarterly', mode: 'words' }, basis(9));
    expect(calls).toBe(0);
    expect(result.vector).toBe(false);
    expect(result.data.map((r) => [r.path, r.match])).toEqual([['ops/quarterly.md', 'words']]);
  });

  it('hybrid says both, words or meaning for each result', async () => {
    calls = 0;
    const both = await run({ query: 'quarterly' }, basis(9));
    expect(calls).toBe(1);
    expect(both.vector).toBe(true);
    expect(byPath(both.data, 'ops/quarterly.md')?.match).toBe('both');

    const meaning = await run({ query: 'zzzz' }, basis(9)); // no word matches
    expect(meaning.data.map((r) => [r.path, r.match])).toEqual([['ops/quarterly.md', 'meaning']]);

    const mixed = await run({ query: 'renewal' }, basis(9));
    expect(byPath(mixed.data, 'clients/acme/overview.md')?.match).toBe('words');
    expect(byPath(mixed.data, 'ops/quarterly.md')?.match).toBe('meaning');
  });

  it('is both when the full-text list ranked one chunk of a file and the vector list another', async () => {
    await fx.file('ops/roadmap.md', 'Roadmap for the year.');
    // A second chunk of the same version, found only by its vector.
    await fx.admin.transaction(async (tx) => {
      const [chunk0] = await tx.execute<{ owner_id: string; node_id: string }>(sql`
        select c.owner_id, c.node_id from chunks c join nodes n on n.id = c.node_id
        where n.path = 'ops/roadmap.md' and n.workspace_id = ${fx.kenso}`);
      const id = randomUUID();
      const text = 'Second part, about hiring.';
      const textEnc = Buffer.from(
        await encryptField(tx, fx.ctx, fx.kenso, 'chunks.text_enc', id, text),
      );
      await tx.execute(sql`
        insert into chunks (id, workspace_id, owner_kind, owner_id, node_id, ordinal, text_enc, search)
        values (${id}, ${fx.kenso}, 'file_version', ${chunk0?.owner_id}, ${chunk0?.node_id}, 1,
                ${textEnc}, to_tsvector('english', ${text}))`);
      await tx.execute(sql`
        insert into chunk_embeddings (workspace_id, chunk_id, node_id, model_id, embedding)
        values (${fx.kenso}, ${id}, ${chunk0?.node_id}, 'fake', ${`[${basis(20).join(',')}]`}::halfvec(1024))`);
    });

    const { data } = await run({ query: 'roadmap' }, basis(20));
    expect(data.map((r) => [r.path, r.match])).toEqual([['ops/roadmap.md', 'both']]);
    const words = await run({ query: 'roadmap', mode: 'words' }, basis(20));
    expect(words.data.map((r) => [r.path, r.match])).toEqual([['ops/roadmap.md', 'words']]);
  });

  it('is words for every result when the embedder gives no vector', async () => {
    const result = await run({ query: 'renewal' }, null);
    expect(result.vector).toBe(false);
    expect(result.data.length).toBeGreaterThan(0);
    expect(result.data.every((r) => r.match === 'words')).toBe(true);
  });

  it('titles a file by its name, a skill by its name and a memory by its text', async () => {
    const files = await run({ query: 'renewal quarterly growth', mode: 'words' });
    expect(byPath(files.data, 'clients/acme/overview.md')?.title).toBe('overview.md');
    expect(byPath(files.data, 'ops/quarterly.md')?.title).toBe('quarterly.md');
    expect(byPath(files.data, 'skills/reply-pricing/SKILL.md')).toMatchObject({
      kind: 'skill',
      title: 'reply-pricing',
    });
    const memories = await run({ query: 'board pricing', kinds: ['memory'], mode: 'words' });
    expect(memories.data.map((r) => r.title).sort()).toEqual([
      'Acme renewal moved to April after the board met on Tuesday and agreed the budget for the next season, so the team plans...',
      'Pricing calls go to Dana',
    ]);
  });

  it("gives a file its node's updated_at and a memory its created_at", async () => {
    const { data } = await run({ query: 'renewal', mode: 'words' });
    const [node] = await fx.admin.execute<{ updated_at: string | Date }>(
      sql`select updated_at from nodes where path = 'clients/acme/overview.md' and workspace_id = ${fx.kenso}`,
    );
    const [memory] = await fx.admin.execute<{ created_at: string | Date }>(
      sql`select created_at from memories where workspace_id = ${fx.kenso} and status = 'accepted'`,
    );
    expect(byPath(data, 'clients/acme/overview.md')?.updatedAt).toBe(
      new Date(node?.updated_at as string).toISOString(),
    );
    expect(data.find((r) => r.kind === 'memory')?.updatedAt).toBe(
      new Date(memory?.created_at as string).toISOString(),
    );
  });

  it('refuses a mode it does not know', async () => {
    await expect(
      run({ query: 'renewal', mode: 'fuzzy' as unknown as 'words' }),
    ).rejects.toMatchObject({ code: 'invalid_request' });
  });
});

describe('memoryTitle', () => {
  it('collapses white space and cuts at a word with ...', () => {
    expect(memoryTitle('  Short\n note  ')).toBe('Short note');
    expect(memoryTitle(LONG)).toBe(
      'Acme renewal moved to April after the board met on Tuesday and agreed the budget for the next season, so the team plans...',
    );
    expect(memoryTitle('x'.repeat(130))).toBe(`${'x'.repeat(120)}...`);
  });
});
