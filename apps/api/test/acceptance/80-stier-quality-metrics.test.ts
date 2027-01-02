import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { rest, type Stack, setupKenso, startStack } from './helpers.ts';

// S-tier D36 (task 44): GET analytics/quality, fed by the quality-rollup job. Use events and
// judge labels are planted as the owner role at yesterday 12:00 UTC, the job runs, and each
// member reads the rates of what they may read. b@test is outside acme-team, so the accuracy of
// clients/acme is a@test's and never b@test's.
describe('80. GET analytics/quality: the measured rates, per member', () => {
  let stack: Stack;
  let tokens: { admin: string; a: string; b: string };
  let ws = '';
  let acme = '';
  let overview = '';
  let aId = '';
  const noon = (minutes: number) =>
    `((date_trunc('day', now() at time zone 'UTC') - interval '12 hours') at time zone 'UTC') + interval '${minutes} minutes'`;

  beforeAll(async () => {
    stack = await startStack();
    tokens = await setupKenso(stack);
    const nodes = await stack.adminSql`
      select n.workspace_id, n.id, n.path from nodes n join workspaces w on w.id = n.workspace_id
       where w.slug = 'kenso' and n.path in ('clients/acme', 'clients/acme/overview.md')`;
    ws = nodes[0]?.workspace_id;
    acme = nodes.find((row) => row.path === 'clients/acme')?.id;
    overview = nodes.find((row) => row.path === 'clients/acme/overview.md')?.id;
    const [person] = await stack.adminSql`select id from principals where email = 'a@test'`;
    aId = person?.id;

    // One search by a@test that showed the overview, read 5 minutes later.
    await stack.adminSql.unsafe(
      `insert into usage_events (workspace_id, item_kind, item_id, principal_id, event, request_id, at)
       values ($1, 'file', $2, $3, 'shown', gen_random_uuid(), ${noon(0)}),
              ($1, 'file', $2, $3, 'read', null, ${noon(5)})`,
      [ws, overview, aId],
    );
    // Two judge labels: one right in clients/acme, one wrong on a private memory.
    await stack.adminSql.unsafe(
      `insert into quality_samples (workspace_id, item_kind, item_id, folder_node_id, label, writer_kind, source_kind, endpoint, sampled_at)
       values ($1, 'memory', gen_random_uuid(), $2, 'right', 'agent', 'agent_save', 'fake', ${noon(30)}),
              ($1, 'memory', gen_random_uuid(), null, 'wrong', 'loop', 'session', 'fake', ${noon(30)})`,
      [ws, acme],
    );
    await stack.runQueue('quality-rollup');
  });
  afterAll(() => stack?.stop());

  it('GET analytics/quality: a@test reads the hit rate and the accuracy of clients/acme', async () => {
    const reply = await rest(stack, tokens.a).get('analytics/quality');
    expect(reply.status, JSON.stringify(reply.body)).toBe(200);
    expect(reply.body.days).toBe(30);
    expect(reply.body.rates.hit).toEqual({ numerator: 1, denominator: 1 });
    expect(reply.body.rates.usedAfterRecall).toEqual({ numerator: 1, denominator: 1 });
    expect(reply.body.rates.accuracy).toEqual({ numerator: 1, denominator: 2 });
    expect(reply.body.byFolder).toEqual([
      { path: 'clients/acme', accuracy: { numerator: 1, denominator: 1 } },
    ]);
    expect(reply.body.junk).toEqual(
      expect.arrayContaining([
        { writerKind: 'agent', sourceKind: 'agent_save', numerator: 0, denominator: 1 },
        { writerKind: 'loop', sourceKind: 'session', numerator: 1, denominator: 1 },
      ]),
    );
  });

  it('b@test sees the workspace rates and no folder it cannot read', async () => {
    const reply = await rest(stack, tokens.b).get('analytics/quality?days=7');
    expect(reply.status).toBe(200);
    expect(reply.body.days).toBe(7);
    expect(reply.body.rates.hit).toEqual({ numerator: 1, denominator: 1 });
    expect(reply.body.rates.accuracy).toEqual({ numerator: 0, denominator: 1 });
    expect(reply.body.byFolder).toEqual([]);
  });

  it('refuses a window past 90 days, and a key limited to a folder', async () => {
    const tooLong = await rest(stack, tokens.a).get('analytics/quality?days=91');
    expect(tooLong.status).toBe(400);
    const made = await rest(stack, tokens.a).post('agents', { name: 'a-claude', owner: 'a@test' });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const minted = await rest(stack, tokens.a).post(`agents/${made.body.id}/keys`, {
      pathPrefix: 'clients',
    });
    expect(minted.status).toBe(201);
    const limited = await rest(stack, minted.body.key as string).get('analytics/quality');
    expect([limited.status, limited.body?.error?.code]).toEqual([403, 'insufficient_scope']);
  });
});
