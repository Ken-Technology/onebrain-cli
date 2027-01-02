// Web wiring, task 11 (DEV-11994): who can read a path, and its access history, over REST.
// This file is the probe of two operations the web contract declared (probed-elsewhere.ts):
// GET readers and GET access/history.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Json, type Reply, rest, type Stack, setupKenso, startStack } from './helpers.ts';

const ACME = 'clients/acme';
const FILE = 'clients/acme/overview.md';
const q = encodeURIComponent;
/** A reply's body with the path the caller typed replaced: hidden and missing must be the same. */
const typed = (reply: Reply, path: string) => JSON.stringify(reply.body).replaceAll(path, '<path>');

describe('74. readers of a path and its access history', () => {
  let stack: Stack;
  let admin = '';
  let a = '';
  let b = '';

  beforeAll(async () => {
    stack = await startStack();
    ({ admin, a, b } = await setupKenso(stack));
  });
  afterAll(() => stack?.stop());

  const readers = (token: string, path: string) =>
    rest(stack, token).get(`readers?path=${q(path)}`);
  const history = (token: string, path: string, more = '') =>
    rest(stack, token).get(`access/history?path=${q(path)}${more}`);
  const names = (reply: Reply) => reply.body.data.map((row: Json) => row.principal.name).sort();
  const shape = (reply: Reply) =>
    reply.body.data.map((e: Json) => [e.action, e.grantee?.displayName ?? null, e.level]);

  it('GET readers and GET access/history: a person without access gets the 404 of a missing path', async () => {
    const nothing = 'clients/acme/nothing.md';
    for (const ask of [readers, history]) {
      const hidden = await ask(b, FILE);
      const missing = await ask(b, nothing);
      expect([hidden.status, missing.status]).toEqual([404, 404]);
      expect(hidden.body.error.code).toBe('not_found');
      expect(typed(hidden, FILE)).toBe(typed(missing, nothing));
    }
  });

  it('GET readers: an admin sees each reader with a level and the reasons', async () => {
    const reply = await readers(admin, FILE);
    expect(reply.status).toBe(200);
    expect(reply.body.count).toBe(2);
    expect(names(reply)).toEqual(['a@test', 'admin@test']);
    const row = (name: string) => reply.body.data.find((r: Json) => r.principal.name === name);
    expect(row('admin@test')).toMatchObject({ level: 'manage', reasons: ['Workspace admin'] });
    expect(row('a@test')).toMatchObject({
      principal: { kind: 'user', email: 'a@test' },
      level: 'edit',
      reasons: ['Grant of edit on clients/acme through the group acme-team'],
    });
  });

  it('GET readers: a reader who does not manage sees the same names and count, and no level or reason', async () => {
    const reply = await readers(a, FILE);
    expect(reply.status).toBe(200);
    expect(reply.body.count).toBe(2);
    expect(names(reply)).toEqual(['a@test', 'admin@test']);
    expect(reply.body.data.map((row: Json) => [row.level, row.reasons])).toEqual([
      [null, null],
      [null, null],
    ]);
  });

  it('GET access/history is for managers: 403 to a reader, the changes to an admin', async () => {
    const refused = await history(a, ACME);
    expect(refused.status).toBe(403);
    expect(refused.body.error).toMatchObject({
      code: 'forbidden',
      message: 'Only someone who manages this can read its access history',
    });
    const reply = await history(admin, ACME);
    expect(reply.status).toBe(200);
    expect(reply.body.nextCursor).toBeNull();
    expect(shape(reply)).toEqual([
      ['grant.add', 'acme-team', 'edit'],
      ['folder.restrict', null, null],
    ]);
    const me = await rest(stack, admin).get('/v1/me');
    expect(reply.body.data[0].actor.id).toBe(me.body.principal.id);
  });

  it('GET access/history pages by limit and cursor, and refuses a cursor that is not a seq', async () => {
    const first = await history(admin, ACME, '&limit=1');
    expect(first.status).toBe(200);
    expect(shape(first)).toEqual([['grant.add', 'acme-team', 'edit']]);
    expect(first.body.nextCursor).toMatch(/^\d+$/);
    const second = await history(admin, ACME, `&limit=1&cursor=${first.body.nextCursor}`);
    expect(second.status).toBe(200);
    expect(shape(second)).toEqual([['folder.restrict', null, null]]);
    expect(second.body.nextCursor).toBeNull();
    // 30 digits pass the schema's length and are no seq; a limit out of range stops at the schema.
    for (const more of ['&cursor=x', `&cursor=${'1'.repeat(30)}`, '&limit=0', '&limit=201']) {
      const bad = await history(admin, ACME, more);
      expect([more, bad.status, bad.body.error?.code]).toEqual([more, 400, 'invalid_request']);
    }
  });

  it('a manage grant makes a member a manager: levels, reasons and the history', async () => {
    const grant = await rest(stack, admin).put('grants', {
      path: ACME,
      principal: 'b@test',
      role: 'manage',
    });
    expect(grant.status).toBe(200);
    const reply = await readers(b, FILE);
    expect(reply.status).toBe(200);
    expect(names(reply)).toEqual(['a@test', 'admin@test', 'b@test']);
    const own = reply.body.data.find((r: Json) => r.principal.name === 'b@test');
    expect(own).toMatchObject({ level: 'manage', reasons: ['Grant of manage on clients/acme'] });
    const changes = await history(b, ACME);
    expect(changes.status).toBe(200);
    expect(changes.body.data[0]).toMatchObject({
      action: 'grant.add',
      grantee: { displayName: expect.any(String) },
      level: 'manage',
    });
  });

  it('an agent key is refused on both routes', async () => {
    const agent = await rest(stack, a).post('agents', { name: 'a-claude', owner: 'a@test' });
    expect(agent.status).toBe(201);
    // Minted at run time and never written down.
    const minted = await rest(stack, a).post(`agents/${agent.body.id}/keys`, {});
    expect(minted.status).toBe(201);
    for (const reply of [
      await readers(minted.body.key, FILE),
      await history(minted.body.key, ACME),
    ]) {
      expect(reply.status).toBe(403);
      expect(reply.body.error).toMatchObject({
        code: 'forbidden',
        message: 'Only a person can do this, not an agent',
      });
    }
  });
});
