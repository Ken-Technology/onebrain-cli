// Web wiring, task 18 (DEV-11994): a member's new fields, role changes and leaving, over REST.
// Probes GET members (members?activity=true), PATCH members/{principalId} and POST leave.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type Json,
  type Reply,
  repoRoot,
  rest,
  type Stack,
  setupKenso,
  startStack,
} from './helpers.ts';

/** A list reply as a map from email to member. */
const byEmail = (reply: Reply): Record<string, Json> =>
  Object.fromEntries(reply.body.data.map((member: Json) => [member.email, member]));

describe('81. members: who signed in, roles and leaving', () => {
  let stack: Stack;
  let admin = '';
  let a = '';
  let b = '';
  let c = ''; // a member of the workspace "other" only
  const ids = { admin: '', a: '', b: '', c: '' };

  beforeAll(async () => {
    stack = await startStack();
    ({ admin, a, b } = await setupKenso(stack));
    const me = (await rest(stack, admin).get('/v1/me')).body;
    const other = await rest(stack, admin).post(
      `/v1/organizations/${me.organizations[0].id}/workspaces`,
      { name: 'Other', slug: 'other' },
    );
    if (other.status !== 201)
      throw new Error(`other: ${other.status} ${JSON.stringify(other.body)}`);
    const added = await rest(stack, admin, 'other').post('members', {
      email: 'c@test',
      role: 'editor',
    });
    if (added.status !== 201)
      throw new Error(`c@test: ${added.status} ${JSON.stringify(added.body)}`);
    c = await stack.token('c@test');
    const members = byEmail(await rest(stack, admin).get('members'));
    ids.admin = members['admin@test'].principalId;
    ids.a = members['a@test'].principalId;
    ids.b = members['b@test'].principalId;
    ids.c = added.body.principalId;
  });
  afterAll(() => stack?.stop());

  const as = (token: string, workspace = 'kenso') => rest(stack, token, workspace);

  it('a person outside the workspace gets the 404 of a workspace that does not exist', async () => {
    const hidden = await as(c).get('members?activity=true');
    const missing = await as(c, 'nope').get('members?activity=true');
    expect([hidden.status, missing.status]).toEqual([404, 404]);
    expect(JSON.stringify(hidden.body)).toBe(JSON.stringify(missing.body));
    const patch = await as(c).patch(`members/${ids.b}`, { role: 'viewer' });
    const leave = await as(c).post('leave');
    expect([patch.status, leave.status]).toEqual([404, 404]);
    expect(patch.body.error).toMatchObject({ code: 'not_found', message: 'No such workspace' });
    expect(JSON.stringify(leave.body)).toBe(JSON.stringify(patch.body));
  });

  it('a NUL in the workspace part of an address: the 404 of a workspace that does not exist, on every route', async () => {
    const { paths } = JSON.parse(
      readFileSync(join(repoRoot, 'packages/sdk/openapi.json'), 'utf8'),
    ) as { paths: Record<string, object> };
    const routes = Object.entries(paths).flatMap(([path, methods]) =>
      path.startsWith('/v1/workspaces/{workspace}')
        ? Object.keys(methods).map((method) => [method.toUpperCase(), path] as const)
        : [],
    );
    expect(routes.length).toBeGreaterThan(100);
    const ask = async (method: string, path: string, workspace: string) => {
      const response = await fetch(
        stack.url + path.replace('{workspace}', workspace).replaceAll(/\{\w+\}/g, 'x'),
        { method, headers: { Authorization: `Bearer ${admin}` } },
      );
      return [method, path, response.status, await response.text()];
    };
    // Ten routes at a time: one after another, over 450 requests outlast the test's time on a busy runner.
    for (let at = 0; at < routes.length; at += 10) {
      await Promise.all(
        routes.slice(at, at + 10).map(async ([method, path]) => {
          const missing = await ask(method, path, 'nope');
          expect(missing[2]).toBe(404);
          for (const nul of ['%00', 'kenso%00'])
            expect(await ask(method, path, nul)).toEqual(missing);
        }),
      );
    }
  });

  it('GET members says who has signed in, who owns the organization, and title and time zone', async () => {
    const members = byEmail(await as(admin).get('members'));
    expect(members['admin@test']).toMatchObject({
      role: 'admin',
      joined: true,
      orgRole: 'owner',
      title: null,
      timezone: null,
      lastActiveAt: null,
    });
    expect(members['a@test']).toMatchObject({ role: 'editor', joined: true, orgRole: null });
    // b@test has made no request yet, so has not signed in.
    expect(members['b@test']).toMatchObject({ joined: false, lastActiveAt: null });
    expect((await as(b).get('/v1/me')).status).toBe(200);
    expect(byEmail(await as(admin).get('members'))['b@test'].joined).toBe(true);
  });

  it('activity=true gives an admin when each member was last active, and nobody else', async () => {
    const members = byEmail(await as(admin).get('members?activity=true'));
    const seen: string = members['a@test'].lastActiveAt; // a@test wrote clients/acme/overview.md
    expect(new Date(seen).toISOString()).toBe(seen);
    expect(members['admin@test'].lastActiveAt).not.toBeNull();
    expect(members['b@test'].lastActiveAt).toBeNull(); // GET /v1/me records no event
    const asA = await as(a).get('members?activity=true');
    expect(asA.status).toBe(200);
    expect(asA.body.data.map((member: Json) => member.lastActiveAt)).toEqual([null, null, null]);
  });

  it('an admin changes a role; nobody else can, and the last admin keeps theirs', async () => {
    const changed = await as(admin).patch(`members/${ids.b}`, { role: 'viewer' });
    expect(changed.status).toBe(200);
    expect(changed.body).toMatchObject({
      principalId: ids.b,
      email: 'b@test',
      role: 'viewer',
      joined: true,
      orgRole: null,
      lastActiveAt: null,
    });
    const refused = await as(a).patch(`members/${ids.b}`, { role: 'admin' });
    expect(refused.status).toBe(403);
    expect(refused.body.error).toMatchObject({
      code: 'forbidden',
      message: 'Only a workspace admin can do this',
    });
    const last = await as(admin).patch(`members/${ids.admin}`, { role: 'editor' });
    expect(last.status).toBe(409);
    expect(last.body.error).toMatchObject({
      code: 'conflict',
      message: 'A workspace needs at least one admin',
    });
  });

  it('a member of another workspace is the 404 of a principal that does not exist', async () => {
    const hidden = await as(admin).patch(`members/${ids.c}`, { role: 'viewer' });
    const missing = await as(admin).patch(`members/${randomUUID()}`, { role: 'viewer' });
    expect([hidden.status, missing.status]).toEqual([404, 404]);
    expect(hidden.body.error).toMatchObject({ code: 'not_found', message: 'No such member' });
    expect(JSON.stringify(hidden.body)).toBe(JSON.stringify(missing.body));
  });

  it('an agent key is refused', async () => {
    const agent = await as(a).post('agents', { name: 'a-claude', owner: 'a@test' });
    expect(agent.status).toBe(201);
    // Minted at run time and never written down.
    const minted = await as(a).post(`agents/${agent.body.id}/keys`, {});
    expect(minted.status).toBe(201);
    const key: string = minted.body.key;
    const replies = [
      await as(key).patch(`members/${ids.b}`, { role: 'editor' }),
      await as(key).post('leave'),
      await as(key).get('members?activity=true'),
    ];
    expect(replies.map((reply) => [reply.status, reply.body.error?.code])).toEqual([
      [403, 'forbidden'],
      [403, 'forbidden'],
      [403, 'forbidden'],
    ]);
  });

  it('a member leaves and the workspace is no longer theirs; the last admin cannot leave', async () => {
    const left = await as(b).post('leave');
    expect(left.status).toBe(204);
    expect((await as(b).get('members')).status).toBe(404);
    expect(Object.keys(byEmail(await as(admin).get('members')))).not.toContain('b@test');
    const lastAdmin = await as(admin).post('leave');
    expect(lastAdmin.status).toBe(409);
    expect(lastAdmin.body.error).toMatchObject({
      code: 'conflict',
      message: 'A workspace needs at least one admin',
    });
  });
});
