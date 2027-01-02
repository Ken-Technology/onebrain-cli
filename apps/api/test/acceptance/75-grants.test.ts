// Web wiring, task 12 (DEV-11994): the fields of a grant and grants by grantee, over REST.
// The proof for `GET grants` by principal and by group (probed-elsewhere.ts).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Json, type Reply, rest, type Stack, setupKenso, startStack } from './helpers.ts';

const ACME = 'clients/acme';
const FILE = 'clients/acme/overview.md';
const q = encodeURIComponent;
/** A reply's body with the path the caller typed replaced: hidden and missing must be the same. */
const typed = (reply: Reply, path: string) => JSON.stringify(reply.body).replaceAll(path, '<path>');

describe('75. grants: who added them, and by grantee', () => {
  let stack: Stack;
  let admin = '';
  let a = '';
  let b = '';
  let adminId = '';

  beforeAll(async () => {
    stack = await startStack();
    ({ admin, a, b } = await setupKenso(stack));
    adminId = (await rest(stack, admin).get('/v1/me')).body.principal.id;
  });
  afterAll(() => stack?.stop());

  const as = (token: string) => rest(stack, token);

  it('a person without access gets the 404 of a missing path', async () => {
    const nothing = 'clients/acme/nothing.md';
    const hidden = await as(b).get(`grants?path=${q(FILE)}`);
    const missing = await as(b).get(`grants?path=${q(nothing)}`);
    expect([hidden.status, missing.status]).toEqual([404, 404]);
    expect(typed(hidden, FILE)).toBe(typed(missing, nothing));
  });

  it('GET grants?path= says who added each grant, when, and what kind of grantee it names', async () => {
    const reply = await as(admin).get(`grants?path=${q(FILE)}`);
    expect(reply.status).toBe(200);
    expect(reply.body.data).toHaveLength(1);
    const [grant] = reply.body.data;
    expect(grant).toMatchObject({
      path: ACME,
      granteeKind: 'group',
      grantee: { name: 'acme-team', displayName: 'acme-team', kind: 'group' },
      role: 'edit',
      inheritedFrom: ACME,
      addedBy: { id: adminId },
    });
    expect(new Date(grant.createdAt).toISOString()).toBe(grant.createdAt);
  });

  it('PUT grants answers the same fields, and a change of role keeps them', async () => {
    const first = await as(admin).put('grants', { path: ACME, principal: 'b@test', role: 'view' });
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({
      grantee: { name: 'b@test', kind: 'user' },
      role: 'view',
      addedBy: { id: adminId },
    });
    const second = await as(admin).put('grants', {
      path: ACME,
      principal: 'b@test',
      role: 'manage',
    });
    expect(second.body).toMatchObject({
      id: first.body.id,
      role: 'manage',
      createdAt: first.body.createdAt,
      addedBy: { id: adminId },
    });
  });

  it('GET grants by grantee: all for an admin, the managed paths for a manager, nothing for a member', async () => {
    const other = await as(admin).post('folders', { path: 'ops', access: 'restricted' });
    expect(other.status).toBe(201);
    const ops = await as(admin).put('grants', { path: 'ops', principal: 'b@test', role: 'view' });
    expect(ops.status).toBe(200);
    const paths = (reply: Reply) => reply.body.data.map((grant: Json) => grant.path);

    const all = await as(admin).get(`grants?principal=${q('b@test')}`);
    expect(all.status).toBe(200);
    expect(paths(all)).toEqual([ACME, 'ops']);
    expect(all.body.data.map((grant: Json) => grant.inheritedFrom)).toEqual([null, null]);
    const byGroup = await as(admin).get('grants?group=acme-team');
    expect(byGroup.status).toBe(200);
    expect(byGroup.body.data).toHaveLength(1);
    expect(byGroup.body.data[0]).toMatchObject({
      path: ACME,
      granteeKind: 'group',
      grantee: { name: 'acme-team', displayName: 'acme-team', kind: 'group' },
      inheritedFrom: null,
      addedBy: { id: adminId },
    });

    // b@test manages clients/acme and only reads ops.
    const own = await as(b).get(`grants?principal=${q('b@test')}`);
    expect(paths(own)).toEqual([ACME]);
    expect(paths(await as(b).get('grants?group=acme-team'))).toEqual([ACME]);

    // a@test manages nothing: the reply for a grantee with grants is the reply for one with none.
    const withGrants = await as(a).get(`grants?principal=${q('b@test')}`);
    const without = await as(a).get(`grants?principal=${q('admin@test')}`);
    expect([withGrants.status, without.status]).toEqual([200, 200]);
    expect(withGrants.body).toEqual({ data: [] });
    expect(JSON.stringify(withGrants.body)).toBe(JSON.stringify(without.body));
  });

  it('refuses none or two of path, principal and group, and a grantee that is not here', async () => {
    // The route's schema answers these before the domain does: the status and the code, not the message.
    for (const query of ['grants', `grants?path=${q(ACME)}&group=acme-team`]) {
      const reply = await as(admin).get(query);
      expect(reply.status, query).toBe(400);
      expect(reply.body.error.code).toBe('invalid_request');
    }
    const unknown = await as(admin).get(`grants?principal=${q('nobody@test')}`);
    expect(unknown.status).toBe(400);
    expect(unknown.body.error).toMatchObject({
      code: 'invalid_request',
      message: 'nobody@test is not a member of this workspace',
    });
    const group = await as(admin).get('grants?group=nope');
    expect(group.status).toBe(400);
    expect(group.body.error.message).toBe('No group named nope');
  });

  it('an agent key is refused', async () => {
    const agent = await as(a).post('agents', { name: 'a-claude', owner: 'a@test' });
    expect(agent.status).toBe(201);
    // Minted at run time and never written down.
    const minted = await as(a).post(`agents/${agent.body.id}/keys`, { scopes: ['read'] });
    expect(minted.status).toBe(201);
    for (const query of [`grants?path=${q(ACME)}`, `grants?principal=${q('b@test')}`]) {
      const reply = await as(minted.body.key).get(query);
      expect(reply.status, query).toBe(403);
      expect(reply.body.error.code).toBe('forbidden');
    }
  });
});
