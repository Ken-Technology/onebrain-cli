import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openApiInfo } from '../src/app.ts';
import { rest, type Stack, setupKenso, startStack } from './acceptance/helpers.ts';
import { testApp } from './helpers.ts';

const OVERVIEW = 'clients/acme/overview.md';
const q = encodeURIComponent;
let stack: Stack;
let admin = '';
let a = '';
let b = '';
let bId = '';

const explain = (token: string, query: string) => rest(stack, token).get(`access/explain?${query}`);

beforeAll(async () => {
  stack = await startStack();
  ({ admin, a, b } = await setupKenso(stack));
  const members = await rest(stack, admin).get('members');
  bId = members.body.data.find(
    (member: { email: string }) => member.email === 'b@test',
  ).principalId;
});
afterAll(() => stack?.stop());

describe('GET access/explain', () => {
  it('is in the OpenAPI document with its operation id', () => {
    const doc = testApp().getOpenAPI31Document(openApiInfo) as unknown as {
      paths: Record<string, Record<string, { operationId?: string }>>;
    };
    expect(doc.paths['/v1/workspaces/{workspace}/access/explain']?.get?.operationId).toBe(
      'explainAccess',
    );
  });

  it('tells an admin why a member has no access, and records one access.explain event', async () => {
    const reply = await explain(admin, `who=${q('b@test')}&path=${q(OVERVIEW)}`);
    expect(reply.status).toBe(200);
    expect(reply.body).toMatchObject({
      found: true,
      path: OVERVIEW,
      action: 'read',
      subject: { id: bId, kind: 'user', name: 'b@test', role: 'editor' },
      level: 'none',
      reason: 'restricted_no_grant',
      restrictedAt: 'clients/acme',
      need: { command: 'onebrain admin grants put clients/acme --principal b@test --role view' },
      keys: null,
    });
    const audit = await rest(stack, admin).get('audit?action=access.explain');
    expect(audit.status).toBe(200);
    expect(audit.body.data).toHaveLength(1);
    expect(audit.body.data[0]).toMatchObject({
      action: 'access.explain',
      resourceKind: 'node',
      resourceId: reply.body.nodeId,
      detail: { subjectId: bId, nodeId: reply.body.nodeId, level: 'none' },
    });
  });

  it('takes a principal id for who, and write for for', async () => {
    const reply = await explain(admin, `who=${bId}&path=${q(OVERVIEW)}&for=write`);
    expect(reply.status).toBe(200);
    expect(reply.body).toMatchObject({ action: 'write', subject: { name: 'b@test' } });
    expect(reply.body.need.command).toContain('--role edit');
  });

  it('lets anyone ask about themselves by leaving who out', async () => {
    const mine = await explain(a, `path=${q(OVERVIEW)}`);
    expect(mine.status).toBe(200);
    expect(mine.body).toMatchObject({
      found: true,
      subject: { name: 'a@test' },
      level: 'edit',
      reason: 'grant',
    });
    expect(mine.body.grants).toEqual([
      expect.objectContaining({
        path: 'clients/acme',
        role: 'edit',
        through: 'group',
        group: 'acme-team',
      }),
    ]);
    const named = await explain(a, `who=${q('a@test')}&path=${q(OVERVIEW)}`);
    expect(named.status).toBe(200);
    // Hidden and missing answer the same to someone who reads neither.
    const hidden = await explain(b, `path=${q(OVERVIEW)}`);
    const missing = await explain(b, `path=${q('clients/acme/nothing.md')}`);
    expect(hidden.status).toBe(200);
    expect(hidden.body).toMatchObject({
      found: false,
      reason: 'not_found',
      level: null,
      nodeId: null,
    });
    expect(JSON.stringify(missing.body).replaceAll('clients/acme/nothing.md', OVERVIEW)).toBe(
      JSON.stringify(hidden.body),
    );
  });

  it('refuses a member who asks about someone else, before looking anyone up', async () => {
    const other = await explain(b, `who=${q('a@test')}&path=${q(OVERVIEW)}`);
    expect(other.status).toBe(403);
    expect(other.body.error.code).toBe('forbidden');
    const nobody = await explain(b, `who=${q('nobody@test')}&path=${q(OVERVIEW)}`);
    expect(nobody.status).toBe(403);
    expect(nobody.body).toEqual(other.body);
  });

  it('answers 404 to an admin for a who that is no member and no agent', async () => {
    for (const who of ['nobody@test', 'no-such-agent', randomUUID()]) {
      const reply = await explain(admin, `who=${q(who)}&path=${q(OVERVIEW)}`);
      expect([who, reply.status]).toEqual([who, 404]);
      expect(reply.body.error).toEqual({ code: 'not_found', message: 'No such member or agent' });
    }
  });

  it('answers a path under me/ from the rule, the same whether the file is there or not', async () => {
    const before = await explain(admin, `who=${q('a@test')}&path=${q('me/notes.md')}`);
    expect(before.status).toBe(200);
    expect(before.body).toMatchObject({
      found: false,
      reason: 'private_space',
      why: [
        'Paths under me/ are private to each person. Only they read their own. No role and no grant changes that.',
      ],
    });
    const put = await rest(stack, a).put('files', {
      path: 'me/notes.md',
      body: 'mine',
      baseVersion: 0,
    });
    expect(put.status).toBe(200);
    const after = await explain(admin, `who=${q('a@test')}&path=${q('me/notes.md')}`);
    expect(after.body).toEqual(before.body);
    expect((await explain(a, `path=${q('me/notes.md')}`)).body).toMatchObject({
      found: true,
      level: 'manage',
      reason: 'private_owner',
    });
  });

  it('explains an agent with its keys to an admin, and keeps a key inside its prefix', async () => {
    const agent = await rest(stack, a).post('agents', { name: 'a-claude', owner: 'a@test' });
    expect(agent.status).toBe(201);
    const key = await rest(stack, a).post(`agents/${agent.body.id}/keys`, {
      pathPrefix: 'clients',
    });
    expect(key.status).toBe(201);
    const asked = await explain(admin, `who=a-claude&path=${q(OVERVIEW)}`);
    expect(asked.status).toBe(200);
    expect(asked.body).toMatchObject({
      subject: { kind: 'agent', name: 'a-claude', actsAs: { name: 'a@test' } },
      level: 'edit',
      keys: [{ keyId: key.body.keyId, pathPrefix: 'clients', state: 'active', covers: true }],
    });
    const own = await explain(key.body.key, `path=${q(OVERVIEW)}`);
    expect(own.status).toBe(200);
    expect(own.body).toMatchObject({ subject: { name: 'a-claude' }, level: 'edit', keys: null });
    const outside = await explain(key.body.key, `path=${q('notes/x.md')}`);
    expect(outside.status).toBe(403);
    expect(outside.body.error.code).toBe('insufficient_scope');
    const other = await explain(key.body.key, `who=${q('b@test')}&path=${q(OVERVIEW)}`);
    expect(other.status).toBe(403);
    expect(other.body.error.code).toBe('forbidden');
  });

  it('answers 400 for a missing path and for a for that is neither read nor write', async () => {
    expect((await explain(admin, `who=${q('b@test')}`)).status).toBe(400);
    expect((await explain(admin, `path=${q(OVERVIEW)}&for=delete`)).status).toBe(400);
  });
});
