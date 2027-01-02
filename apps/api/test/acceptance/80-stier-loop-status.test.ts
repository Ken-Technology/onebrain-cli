import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Json, rest, type Stack, setupKenso, startStack } from './helpers.ts';

// S-tier task 07 (D1): nothing is called "waiting for review". GET loop/status and GET
// loop/overview count what the loop's gate holds (deferred), what it dropped and what it applied,
// next to what is still pending. The admin's status counts the whole workspace; the overview
// counts what the caller may read: b@test is outside acme-team and reads nothing in clients/acme.
describe('80-stier-loop-status. the loop says what it applied, dropped and holds', () => {
  let stack: Stack;
  let tokens: { admin: string; a: string; b: string };
  let ws = '';
  let agent = ''; // the workspace's one-brain agent
  let notes = ''; // notes/plan.md: every member reads it
  let acme = ''; // clients/acme/overview.md: a@test reads it, b@test does not

  beforeAll(async () => {
    stack = await startStack();
    tokens = await setupKenso(stack);
    const plan = await rest(stack, tokens.admin).put('files', {
      path: 'notes/plan.md',
      body: '# Plan\nShip in May.',
      baseVersion: 0,
    });
    expect(plan.status, JSON.stringify(plan.body)).toBe(200);
    const on = await rest(stack, tokens.admin).put('loop/settings', {
      enabled: true,
      mode: 'direct',
      endpoint: 'fake',
      monthlyCapCents: 500,
    });
    expect(on.status, JSON.stringify(on.body)).toBe(200);
    // The first switch-on's loop-run job, done before any row is written: against the image the
    // worker runs it on its own, and it must not meet the rows below.
    await stack.runJobs();
    const rows = await stack.adminSql`
      select n.workspace_id, n.id, n.path, s.agent_id from nodes n
        join workspaces w on w.id = n.workspace_id
        join loop_settings s on s.workspace_id = n.workspace_id
       where w.slug = 'kenso' and n.path in ('notes/plan.md', 'clients/acme/overview.md')`;
    ws = rows[0]?.workspace_id;
    agent = rows[0]?.agent_id;
    notes = rows.find((row) => row.path === 'notes/plan.md')?.id;
    acme = rows.find((row) => row.path === 'clients/acme/overview.md')?.id;
  }, 120_000);
  afterAll(() => stack?.stop());

  /** A change of the loop on `node`, written as the database owner as the gate would leave it. */
  const change = (
    node: string,
    status: 'deferred' | 'dropped' | 'accepted',
    applied: number | null = null,
  ) =>
    stack.adminSql`
      insert into improvements (workspace_id, node_id, base_version, title_enc, why_enc, new_body_enc,
                                status, proposed_by, origin, deferred_reason, drop_reason, decided_at, applied_version)
      values (${ws}, ${node}, 1, decode('00', 'hex'), decode('00', 'hex'), decode('00', 'hex'),
              ${status}, ${agent}, 'draft',
              ${status === 'deferred' ? 'uncalibrated' : null},
              ${status === 'dropped' ? 'unsupported' : null},
              ${status === 'deferred' ? null : new Date().toISOString()}::timestamptz, ${applied})`;

  it('GET loop/status: the admin reads deferred and dropped beside pending and applied, numbers only', async () => {
    const before = (await rest(stack, tokens.admin).get('loop/status')).body as Json;
    expect(before.proposals).toEqual({
      pending: expect.any(Number),
      applied: expect.any(Number),
      deferred: expect.any(Number),
      dropped: expect.any(Number),
      deferredByReason: expect.any(Object), // task 132: what the deferred ones wait for
    });
    await change(notes, 'deferred');
    await change(acme, 'deferred');
    await change(notes, 'dropped');
    await change(acme, 'dropped');
    await change(notes, 'accepted', 2);
    const after = await rest(stack, tokens.admin).get('loop/status');
    expect(after.status).toBe(200);
    expect(after.body.proposals).toEqual({
      pending: before.proposals.pending, // a change the gate holds is never pending
      applied: before.proposals.applied + 1,
      deferred: before.proposals.deferred + 2,
      dropped: before.proposals.dropped + 2,
      deferredByReason: {
        ...before.proposals.deferredByReason,
        uncalibrated: (before.proposals.deferredByReason.uncalibrated ?? 0) + 2,
      },
    });
    // Numbers only: a wait's reason is the key of a count, never a row's; no drop reason, no path.
    const text = JSON.stringify(after.body);
    for (const word of [notes, acme, 'unsupported', 'clients/acme']) {
      expect(text).not.toContain(word);
    }
    expect((await rest(stack, tokens.a).get('loop/status')).status).toBe(403);
  });

  it('GET loop/overview: each member counts deferred, dropped and applied over what they may read', async () => {
    const read = async (token: string) => {
      const reply = await rest(stack, token).get('loop/overview');
      expect(reply.status).toBe(200);
      return reply.body as Json;
    };
    const before = { a: await read(tokens.a), b: await read(tokens.b) };
    for (const reply of [before.a, before.b]) {
      expect(reply).toMatchObject({
        deferred: expect.any(Number),
        dropped: expect.any(Number),
        applied: expect.any(Number),
      });
    }
    await change(notes, 'deferred');
    await change(acme, 'deferred');
    await change(notes, 'dropped');
    await change(acme, 'dropped');
    await change(notes, 'accepted', 2);
    await change(acme, 'accepted', 2);
    const after = { a: await read(tokens.a), b: await read(tokens.b) };
    expect(after.b).toEqual({
      ...before.b,
      deferred: before.b.deferred + 1,
      dropped: before.b.dropped + 1,
      applied: before.b.applied + 1,
      acceptedThisWeek: before.b.acceptedThisWeek + 1,
    });
    expect(after.a).toEqual({
      ...before.a,
      deferred: before.a.deferred + 2,
      dropped: before.a.dropped + 2,
      applied: before.a.applied + 2,
      acceptedThisWeek: before.a.acceptedThisWeek + 2,
    });
  });
});
