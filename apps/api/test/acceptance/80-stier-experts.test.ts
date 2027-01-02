import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { rest, type Stack, setupKenso, startStack } from './helpers.ts';

// S-tier D27 (task 47): GET experts. a@test writes and saves on pricing in the
// restricted clients/acme; b@test writes on pricing in the open notes/. Each sees the experts of
// what they may read: b@test cannot read clients/acme, so a@test is no expert to b@test.
describe('80. GET experts: who knows what, per reader', () => {
  let stack: Stack;
  let tokens: { admin: string; a: string; b: string };
  const ids = { a: '', b: '' };

  beforeAll(async () => {
    stack = await startStack();
    tokens = await setupKenso(stack);
    const people =
      await stack.adminSql`select id, email from principals where email in ('a@test', 'b@test')`;
    ids.a = people.find((row) => row.email === 'a@test')?.id;
    ids.b = people.find((row) => row.email === 'b@test')?.id;
    const ok = (reply: { status: number; body: unknown }, status: number) =>
      expect(reply.status, JSON.stringify(reply.body)).toBe(status);
    ok(
      await rest(stack, tokens.a).put('files', {
        path: 'clients/acme/pricing.md',
        body: '# Pricing\nAcme pays 30 dollars.',
        baseVersion: 0,
      }),
      200,
    );
    ok(
      await rest(stack, tokens.a).post('memories', {
        text: 'Acme pricing moved to 25 dollars.',
        folder: 'clients/acme',
      }),
      201,
    );
    ok(
      await rest(stack, tokens.b).put('files', {
        path: 'notes/pricing.md',
        body: '# Pricing\nGlobex pays 40 dollars.',
        baseVersion: 0,
      }),
      200,
    );
    await stack.runJobs(); // the chunk jobs: search finds nothing before they ran
  });
  afterAll(() => stack?.stop());

  it('GET experts: a@test sees both writers, best first', async () => {
    const reply = await rest(stack, tokens.a).get('experts?q=pricing');
    expect(reply.status, JSON.stringify(reply.body)).toBe(200);
    expect(
      reply.body.data.map((e: { principalId: string; score: number }) => [e.principalId, e.score]),
    ).toEqual([
      [ids.a, 5],
      [ids.b, 3],
    ]);
    expect(reply.body.data[0]).toMatchObject({
      kind: 'user',
      files: 1,
      memories: 1,
      citations: 0,
      edits: 0,
    });
    const limited = await rest(stack, tokens.a).get('experts?q=pricing&limit=1');
    expect(limited.body.data).toHaveLength(1);
  });

  it('GET experts: b@test sees only what b@test can read', async () => {
    const reply = await rest(stack, tokens.b).get('experts?q=pricing');
    expect(reply.status).toBe(200);
    expect(reply.body.data.map((e: { principalId: string }) => e.principalId)).toEqual([ids.b]);
  });

  it('GET experts refuses a missing or long topic and records the count only', async () => {
    expect((await rest(stack, tokens.a).get('experts')).status).toBe(400);
    expect((await rest(stack, tokens.a).get(`experts?q=${'x'.repeat(201)}`)).status).toBe(400);
    const [last] = await stack.adminSql`
      select detail from audit_events where action = 'experts.search' order by occurred_at desc, seq desc limit 1`;
    expect(Object.keys(last?.detail ?? {})).toEqual(['results']);
  });
});
