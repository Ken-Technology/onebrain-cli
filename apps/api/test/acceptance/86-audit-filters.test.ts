import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Json, rest, runCli, type Stack, setupKenso, startStack } from './helpers.ts';

// Web task 23: GET audit takes actor, resourceKind, resourceId, outcome, since and until, and a
// filtered page equals the unfiltered log with the same rule applied. Admins only; a member gets
// 403, a person outside the workspace gets what a missing workspace gets.
describe('86. the audit log filters', () => {
  let stack: Stack;
  let tokens: { admin: string; a: string; b: string };
  const ids = { a: '', b: '', overview: '' };

  beforeAll(async () => {
    stack = await startStack();
    tokens = await setupKenso(stack);
    const other = await runCli(stack, ['admin', 'workspace', 'create', 'other'], {
      token: tokens.admin,
    });
    if (other.code !== 0) throw new Error(other.stderr);
    const people = await stack.adminSql`
      select id, email from principals where email in ('a@test', 'b@test')`;
    ids.a = people.find((row) => row.email === 'a@test')?.id;
    ids.b = people.find((row) => row.email === 'b@test')?.id;
    const [node] = await stack.adminSql`
      select n.id from nodes n join workspaces w on w.id = n.workspace_id
       where w.slug = 'kenso' and n.path = 'clients/acme/overview.md'`;
    ids.overview = node?.id;
    // b@test is not an admin: this 403 writes an access.denied event with b@test as actor.
    expect((await rest(stack, tokens.b).get('audit')).status).toBe(403);
  });
  afterAll(() => stack?.stop());

  const audit = async (query: string, token = tokens.admin) => {
    const reply = await rest(stack, token).get(`audit?limit=200&${query}`);
    expect(reply.status).toBe(200);
    return reply.body as { data: Json[]; nextCursor: string | null };
  };

  it('GET audit: a filter answers what the unfiltered log holds for that rule', async () => {
    const all = await audit('');
    expect(all.nextCursor).toBeNull(); // the whole log fits one page, so the rule sees all of it
    const byA = await audit(`actor=${ids.a}`);
    expect(byA.data.length).toBeGreaterThan(0);
    expect(byA.data.map((e) => e.seq)).toEqual(
      all.data.filter((e) => e.actor.id === ids.a).map((e) => e.seq),
    );
    expect(byA.nextCursor).toBeNull();
    const files = await audit('resourceKind=file');
    expect(files.data.length).toBeGreaterThan(0);
    expect(files.data.map((e) => e.seq)).toEqual(
      all.data.filter((e) => e.resourceKind === 'file').map((e) => e.seq),
    );
  });

  it('GET audit: finds the write of one file by resource kind and id', async () => {
    const { data } = await audit(`resourceKind=file&resourceId=${ids.overview}`);
    expect(data.map((e) => [e.action, e.resourceKind, e.resourceId, e.actor.id])).toEqual([
      ['file.write', 'file', ids.overview, ids.a],
    ]);
  });

  it("GET audit: finds b@test's refused request by outcome and actor", async () => {
    const { data } = await audit(`outcome=denied&actor=${ids.b}`);
    expect(data.map((e) => [e.action, e.outcome, e.resourceKind])).toEqual([
      ['access.denied', 'denied', 'route'],
    ]);
  });

  it('GET audit: answers nothing outside the time range', async () => {
    const future = encodeURIComponent('2999-01-01T00:00:00Z');
    const past = encodeURIComponent('2000-01-01T00:00:00Z');
    expect(await audit(`since=${future}`)).toEqual({ data: [], nextCursor: null });
    expect(await audit(`until=${past}`)).toEqual({ data: [], nextCursor: null });
    expect(
      (await audit(`since=${past}&until=${future}&outcome=denied&actor=${ids.b}`)).data,
    ).toHaveLength(1);
  });

  it('GET audit: refuses a value it cannot read', async () => {
    const cases: [string, string][] = [
      ['actor=not-a-uuid', 'actor is not an id'],
      ['resourceId=x', 'resourceId is not an id'],
      ['outcome=maybe', 'outcome is ok or denied'],
      ['since=yesterday', 'since is not a time'],
      ['until=soon', 'until is not a time'],
      ['since=2026-03-01&until=2026-02-01', 'since is before until'],
    ];
    for (const [query, message] of cases) {
      const reply = await rest(stack, tokens.admin).get(`audit?${query}`);
      expect([query, reply.status, reply.body?.error?.code, reply.body?.error?.message]).toEqual([
        query,
        400,
        'invalid_request',
        message,
      ]);
    }
  });

  it('GET audit: a member who is not an admin gets 403', async () => {
    const reply = await rest(stack, tokens.a).get(`audit?actor=${ids.a}`);
    expect([reply.status, reply.body?.error?.code]).toEqual([403, 'forbidden']);
  });

  it('GET audit: a person outside the workspace gets what a workspace that does not exist gets', async () => {
    const query = `audit?actor=${ids.a}&outcome=ok`;
    const outside = await rest(stack, tokens.a, 'other').get(query);
    const missing = await rest(stack, tokens.a, 'no-such-workspace').get(query);
    expect(outside.status).toBe(404);
    expect([outside.status, outside.body]).toEqual([missing.status, missing.body]);
  });
});
