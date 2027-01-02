// Hardening acceptance, AMEM-107. Steps 23, 24, 26 and 27 (task 09). Task 10 adds steps 25 and 28.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Reply, rest, runCli, type Stack, setupKenso, startStack } from './helpers.ts';

const PLAN = 'clients/acme/plan.md';
const q = encodeURIComponent;

describe('why can or cannot I see this (steps 23 to 28)', () => {
  let stack: Stack;
  let admin = '';
  let a = '';
  let b = '';

  beforeAll(async () => {
    stack = await startStack();
    ({ admin, a, b } = await setupKenso(stack));
    const put = await rest(stack, a).put('files', {
      path: PLAN,
      body: 'The plan.',
      baseVersion: 0,
    });
    if (put.status !== 200) throw new Error(`plan.md: ${put.status} ${JSON.stringify(put.body)}`);
  });
  afterAll(() => stack?.stop());

  const explain = (...args: string[]) =>
    runCli(stack, ['admin', 'access', 'explain', ...args], { token: admin });

  it('23. an admin asks why b@test cannot see a file in a restricted folder', async () => {
    const result = await explain('b@test', PLAN);
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain('no access');
    expect(result.stdout).toContain('clients/acme is restricted');
    expect(result.stdout).toContain(
      'onebrain admin grants put clients/acme --principal b@test --role view',
    );
    expect(result.stdout.split('\n')[0]).toBe(`b@test (person, editor) on ${PLAN}: no access`);
  });

  it('24. the same for a@test names the level and the grant to the group', async () => {
    const result = await explain('a@test', PLAN);
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout.split('\n')[0]).toBe(`a@test (person, editor) on ${PLAN}: edit`);
    expect(result.stdout).toContain(
      '- A grant of edit on clients/acme to the group acme-team reaches a@test.',
    );
    const json = await explain('a@test', PLAN, '--json');
    expect(JSON.parse(json.stdout)).toMatchObject({ level: 'edit', reason: 'grant' });
  });

  it('26. a member may not ask about someone else', async () => {
    const reply = await rest(stack, b).get(`access/explain?who=${q('a@test')}&path=${q(PLAN)}`);
    expect(reply.status).toBe(403);
    expect(reply.body.error.code).toBe('forbidden');
  });

  it('27. a path under me/ gets the private-space text, whether the file is there or not', async () => {
    const before = await explain('a@test', 'me/notes.md');
    expect(before.code, before.stderr).toBe(0);
    expect(before.stdout).toContain(
      'Paths under me/ are private to each person. Only they read their own. No role and no grant changes that.',
    );
    const put = await rest(stack, a).put('files', {
      path: 'me/notes.md',
      body: 'mine',
      baseVersion: 0,
    });
    expect(put.status).toBe(200);
    const after = await explain('a@test', 'me/notes.md');
    expect(after.code, after.stderr).toBe(0);
    expect(after.stdout).toBe(before.stdout);
  });

  it('prints usage and exits 2 without a path, and for a --for that is neither read nor write', async () => {
    const short = await explain('b@test');
    expect(short.code).toBe(2);
    expect(short.stderr).toContain('Usage: onebrain admin access explain');
    const bad = await explain('b@test', PLAN, '--for', 'delete');
    expect(bad.code).toBe(2);
    expect(bad.stderr).toContain('--for must be one of: read, write.');
  });

  it('25. a hidden file and a missing one beside it answer the same 404, readable up to clients', async () => {
    const nothing = 'clients/acme/nothing.md';
    const hidden = await rest(stack, b).get(`files?path=${q(PLAN)}`);
    const missing = await rest(stack, b).get(`files?path=${q(nothing)}`);
    expect([hidden.status, missing.status]).toEqual([404, 404]);
    expect(hidden.body.error.access.readableUpTo).toBe('clients');
    expect(missing.body.error.access.readableUpTo).toBe('clients');
    expect(hidden.body.error.access.hint).toBe(
      'Nothing readable at clients/acme/plan.md. It does not exist, or you have no access to it. You can read down to clients. If it should exist, ask a workspace admin for view access.',
    );
    // The two bodies, with the path b typed replaced: byte for byte the same.
    const typed = (reply: Reply, path: string) =>
      JSON.stringify(reply.body).replaceAll(path, '<path>');
    expect(typed(hidden, PLAN)).toBe(typed(missing, nothing));
  });

  it('28. a key with only the read scope is told the scope it lacks', async () => {
    const agent = await rest(stack, b).post('agents', { name: 'b-claude', owner: 'b@test' });
    expect(agent.status).toBe(201);
    // Minted at run time and never written down.
    const minted = await rest(stack, b).post(`agents/${agent.body.id}/keys`, { scopes: ['read'] });
    expect(minted.status).toBe(201);
    const write = await rest(stack, minted.body.key).put('files', {
      path: 'notes/step-28.md',
      body: 'from a key that may only read',
      baseVersion: 0,
    });
    expect(write.status).toBe(403);
    expect(write.body.error.code).toBe('insufficient_scope');
    expect(write.body.error.access.need).toEqual({ kind: 'scope', scope: 'write' });
  });
});
