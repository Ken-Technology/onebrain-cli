// Task 27 (salience-rank, D5, D7, D22), acceptance steps 4 and 8: POST search with minConfidence
// answers nothing rather than weak hits, every result says how sure it is, and use moves rank.
// Ends the 501 of POST search with minConfidence (probed-elsewhere.ts, ALSO_501).
import { QUEUES } from '@onebrain/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Json, rest, type Stack, setupKenso, startStack } from './helpers.ts';

describe('80. S-tier: POST search ranked by confidence (steps 4 and 8)', () => {
  let stack: Stack;
  let tokens: { admin: string; a: string; b: string };

  const save = async (text: string) => {
    const saved = await rest(stack, tokens.admin).post('memories', { text, folder: 'notes' });
    expect(saved.status).toBe(201);
    return saved.body.id as string;
  };

  beforeAll(async () => {
    stack = await startStack();
    tokens = await setupKenso(stack);
    expect((await rest(stack, tokens.admin).post('folders', { path: 'notes' })).status).toBe(201);
  });
  afterAll(() => stack?.stop());

  it('4. returns confidence on every result, and nothing under minConfidence 0.6 for a tier 6 memory', async () => {
    const weak = await save('Quokka pricing doubles tomorrow');
    await stack.adminSql`update memories set source_tier = 6 where id = ${weak}`;
    await stack.runJobs();

    const all = await rest(stack, tokens.a).post('search', { query: 'acme renewal quokka' });
    expect(all.status).toBe(200);
    expect(all.body.data.length).toBeGreaterThan(1);
    for (const hit of all.body.data as Json[]) {
      expect(hit.confidence).toBeGreaterThanOrEqual(0);
      expect(hit.confidence).toBeLessThanOrEqual(1);
      expect(typeof hit.sourceTier).toBe('number');
      expect(typeof hit.untrusted).toBe('boolean');
      expect(typeof hit.overdue).toBe('boolean');
    }

    const only = { query: 'quokka pricing', mode: 'words' };
    const found = await rest(stack, tokens.a).post('search', only);
    expect(found.body.data.map((hit: Json) => hit.id)).toEqual([weak]);
    expect(found.body.data[0]).toMatchObject({ untrusted: true, sourceTier: 6 });
    expect(found.body.data[0].confidence).toBeLessThan(0.6);

    const floored = await rest(stack, tokens.a).post('search', { ...only, minConfidence: 0.6 });
    expect(floored.status).toBe(200);
    expect(floored.body.data).toEqual([]);

    const wrong = await rest(stack, tokens.a).post('search', { ...only, minConfidence: 1.5 });
    expect(wrong.status).toBe(400);
  });

  it('4. minConfidence shows nobody more than a search without it', async () => {
    const paths = async (body: Json) =>
      ((await rest(stack, tokens.b).post('search', body)).body.data as Json[])
        .map((hit) => hit.path)
        .sort();
    const plain = await paths({ query: 'acme renewal' });
    expect(plain.some((path: string | null) => path?.startsWith('clients/acme'))).toBe(false);
    expect(await paths({ query: 'acme renewal', minConfidence: 0 })).toEqual(plain);
  });

  it('8. a memory read 5 times by 3 principals outranks an equally matching memory never used', async () => {
    // Two different texts, so no dedupe (task 19) can merge them; both match both words.
    const used = await save('Zinnia launch moved to Tuesday after the vendor delay');
    const unused = await save('The zinnia launch plan needs a new owner');
    await stack.runJobs();
    for (const token of [tokens.admin, tokens.admin, tokens.a, tokens.a, tokens.b]) {
      expect((await rest(stack, token).get(`memories/${used}`)).status).toBe(200);
    }
    const [reads] = await stack.adminSql`
      select count(*)::int as n, count(distinct principal_id)::int as people
        from usage_events where item_kind = 'memory' and item_id = ${used} and event = 'read'`;
    expect(reads).toMatchObject({ n: 5, people: 3 });

    // The usage-rollup job folds the reads (task 25). Whether or not it is real on this base, the
    // row below is what it writes for them, and a row it already wrote is kept.
    await stack.runQueue(QUEUES.usageRollup);
    await stack.adminSql`
      insert into item_usage (workspace_id, item_kind, item_id, reads, reach, principals, last_used_at)
      select m.workspace_id, 'memory', m.id, 5, 3,
             array(select distinct principal_id from usage_events
                    where item_id = ${used} and event = 'read'), now()
        from memories m where m.id = ${used}
      on conflict (workspace_id, item_kind, item_id) do nothing`;

    const ranked = await rest(stack, tokens.a).post('search', {
      query: 'zinnia launch',
      kinds: ['memory'],
      mode: 'words',
    });
    expect(ranked.body.data.map((hit: Json) => hit.id)).toEqual([used, unused]);
    expect(ranked.body.data[0].confidence).toBeGreaterThan(ranked.body.data[1].confidence);
  });
});
