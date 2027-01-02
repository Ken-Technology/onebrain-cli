// Task 25 (usage-rollup, D21, D26): search and reads write use events in their transaction; the
// usage-rollup job, run here through its queue, folds them into item_usage. b@test reads nothing
// in clients/acme, so none of b's requests leaves an event on the overview.
import { QUEUES } from '@onebrain/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Json, rest, type Stack, setupKenso, startStack } from './helpers.ts';

const OVERVIEW = 'clients/acme/overview.md';
const q = encodeURIComponent;

describe('80. S-tier: the usage rollup', () => {
  let stack: Stack;
  let tokens: { admin: string; a: string; b: string };

  beforeAll(async () => {
    stack = await startStack();
    tokens = await setupKenso(stack);
  });
  afterAll(() => stack?.stop());

  it('folds what search showed and what was read into one row per item', async () => {
    const found = await rest(stack, tokens.a).post('search', { query: 'renewal', mode: 'words' });
    expect(found.status).toBe(200);
    expect(found.body.data.map((hit: Json) => hit.path)).toContain(OVERVIEW);
    for (let i = 0; i < 2; i += 1) {
      expect((await rest(stack, tokens.a).get(`files?path=${q(OVERVIEW)}`)).status).toBe(200);
    }
    expect((await rest(stack, tokens.b).get(`files?path=${q(OVERVIEW)}`)).status).toBe(404);

    const [before] = await stack.adminSql`
      select count(*)::int as n from usage_events where rolled_at is null`;
    expect(before?.n).toBeGreaterThanOrEqual(3);

    await stack.runQueue(QUEUES.usageRollup);

    const [ids] = await stack.adminSql`
      select (select id from principals where email = 'a@test') as a,
             (select n.id from nodes n join workspaces w on w.id = n.workspace_id
               where w.slug = 'kenso' and n.path = ${OVERVIEW}) as overview`;
    const [row] = await stack.adminSql`
      select shown, reads, reach, principals, last_used_at from item_usage
       where item_kind = 'file' and item_id = ${ids?.overview}`;
    expect(row).toMatchObject({ shown: 1, reads: 2, reach: 1, principals: [ids?.a] });
    expect(row?.last_used_at).not.toBeNull();
    const [after] = await stack.adminSql`
      select count(*)::int as n from usage_events where rolled_at is null`;
    expect(after?.n).toBe(0);
  });

  it('counts nothing twice when the job runs again', async () => {
    await stack.runQueue(QUEUES.usageRollup);
    const [row] = await stack.adminSql`
      select u.shown, u.reads from item_usage u
        join nodes n on n.id = u.item_id
       where u.item_kind = 'file' and n.path = ${OVERVIEW}`;
    expect(row).toMatchObject({ shown: 1, reads: 2 });
  });
});
