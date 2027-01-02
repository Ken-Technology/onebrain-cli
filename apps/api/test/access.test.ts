import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { testCaller } from '../../../packages/domain/test/helpers.ts';
import { type Stack, startStack } from './acceptance/helpers.ts';
import { send, testApp, W } from './helpers.ts';

let stack: Stack;
const api = {} as Record<'admin' | 'a' | 'b' | 'v', ReturnType<Stack['api']>>;
const kenso = { params: { path: { workspace: 'kenso' } } };
const at = (path: string) => ({ params: { path: { workspace: 'kenso' }, query: { path } } });
const put = (
  who: keyof typeof api,
  path: string,
  body: string,
  baseVersion: number,
  visibility?: 'private',
) =>
  api[who].PUT('/v1/workspaces/{workspace}/files', {
    ...kenso,
    body: { path, body, baseVersion, ...(visibility ? { visibility } : {}) },
  });

beforeAll(async () => {
  stack = await startStack();
  await stack.bootstrap('Kenso', 'admin@test', 'kenso');
  const [ws] = await stack.adminSql`select id from workspaces where slug = 'kenso'`;
  const ids: Record<string, string> = {};
  const people = [
    ['a@test', 'editor'],
    ['b@test', 'editor'],
    ['v@test', 'viewer'],
  ] as const;
  for (const [email, role] of people) {
    const [person] = await stack.adminSql`
      insert into principals (kind, email, display_name) values ('user', ${email}, ${email}) returning id`;
    ids[email] = person?.id;
    await stack.adminSql`
      insert into workspace_members (workspace_id, principal_id, role) values (${ws?.id}, ${person?.id}, ${role})`;
  }
  const [team] = await stack.adminSql`
    insert into groups (workspace_id, name) values (${ws?.id}, 'acme-team') returning id`;
  await stack.adminSql`
    insert into group_members (workspace_id, group_id, principal_id) values (${ws?.id}, ${team?.id}, ${ids['a@test'] ?? null})`;
  await stack.adminSql`
    insert into principals (kind, display_name, workspace_id, owner_kind, owner_principal_id)
    values ('agent', 'b-claude', ${ws?.id}, 'user', ${ids['b@test'] ?? null})`;
  for (const name of ['admin', 'a', 'b', 'v'] as const) {
    api[name] = stack.api(await stack.token(`${name}@test`));
  }
});
afterAll(() => stack?.stop());

describe('access through the API', () => {
  it('step 2: an admin creates a restricted folder and grants a group edit on it', async () => {
    const folder = await api.admin.POST('/v1/workspaces/{workspace}/folders', {
      ...kenso,
      body: { path: 'clients/acme', access: 'restricted' },
    });
    expect(folder.response.status).toBe(201);
    expect(folder.data).toMatchObject({
      path: 'clients/acme',
      kind: 'folder',
      access: 'restricted',
    });
    const grantAs = (role: 'view' | 'edit') =>
      api.admin.PUT('/v1/workspaces/{workspace}/grants', {
        ...kenso,
        body: { path: 'clients/acme', group: 'acme-team', role },
      });
    const first = await grantAs('view');
    const grant = await grantAs('edit'); // replaces the role of the same grant
    expect(grant.response.status).toBe(200);
    expect(grant.data).toMatchObject({
      id: first.data?.id,
      path: 'clients/acme',
      granteeKind: 'group',
      grantee: { name: 'acme-team' },
      role: 'edit',
      inheritedFrom: null,
    });
  });

  it('lets a group member write there and answers 404 to a reader without access', async () => {
    const body = '# Acme\nRenewal is in March. Pricing tier: Growth.';
    expect((await put('a', 'clients/acme/overview.md', body, 0)).response.status).toBe(200);
    const read = await api.b.GET(
      '/v1/workspaces/{workspace}/files',
      at('clients/acme/overview.md'),
    );
    expect(read.response.status).toBe(404);
    expect(read.error).toMatchObject({ error: { code: 'not_found' } });
  });

  it('answers 404, not 403, to a write into a folder the caller cannot see', async () => {
    expect((await put('b', 'clients/acme/overview.md', 'x', 1)).response.status).toBe(404);
  });

  it('answers 403 to a viewer writing a shared file it can read, or a new one, and 200 in its own me/', async () => {
    expect((await put('admin', 'notes/team.md', 'Team notes', 0)).response.status).toBe(200);
    const write = await put('v', 'notes/team.md', 'changed', 1);
    expect(write.response.status).toBe(403);
    expect(write.error).toMatchObject({ error: { code: 'forbidden' } });
    expect((await put('v', 'notes/new.md', 'new', 0)).response.status).toBe(403);
    expect((await put('v', 'me/notes.md', 'v private', 0)).response.status).toBe(200);
    expect((await put('v', 'top.md', 'top', 0)).response.status).toBe(403);
  });

  it('step 10: refuses a grant to an agent owned by a person', async () => {
    const grant = await api.admin.PUT('/v1/workspaces/{workspace}/grants', {
      ...kenso,
      body: { path: 'clients/acme', principal: 'b-claude', role: 'view' },
    });
    expect(grant.response.status).toBe(400);
    expect(grant.error).toMatchObject({ error: { code: 'agent_is_owned' } });
  });

  it('step 13: hides a private file from an admin', async () => {
    expect((await put('a', 'me/notes.md', 'private note', 0, 'private')).response.status).toBe(200);
    expect(
      (await api.admin.GET('/v1/workspaces/{workspace}/files', at('me/notes.md'))).response.status,
    ).toBe(404);
    expect(
      (await api.a.GET('/v1/workspaces/{workspace}/files', at('me/notes.md'))).response.status,
    ).toBe(200);
  });

  it("keeps two people's me/notes.md apart, and refuses a visibility that contradicts the path", async () => {
    expect((await put('b', 'me/notes.md', 'b private', 0)).response.status).toBe(200); // under me/ the path alone makes it private
    expect(
      (await api.a.GET('/v1/workspaces/{workspace}/files', at('me/notes.md'))).data,
    ).toMatchObject({ body: 'private note' });
    expect(
      (await api.b.GET('/v1/workspaces/{workspace}/files', at('me/notes.md'))).data,
    ).toMatchObject({ body: 'b private', visibility: 'private' });
    const shared = await api.a.POST('/v1/workspaces/{workspace}/folders', {
      ...kenso,
      body: { path: 'me/team', visibility: 'workspace' },
    });
    expect(shared.response.status).toBe(400);
    const outside = await api.a.POST('/v1/workspaces/{workspace}/folders', {
      ...kenso,
      body: { path: 'notes/mine', visibility: 'private' },
    });
    expect(outside.response.status).toBe(400);
    expect(
      (
        await api.a.POST('/v1/workspaces/{workspace}/folders', {
          ...kenso,
          body: { path: 'me/drafts' },
        })
      ).data,
    ).toMatchObject({ path: 'me/drafts', visibility: 'private' });
    const grant = await api.a.PUT('/v1/workspaces/{workspace}/grants', {
      ...kenso,
      body: { path: 'me/drafts', principal: 'b@test', role: 'view' },
    });
    expect(grant.response.status).toBe(400);
  });

  it('changes folder flags only with manage', async () => {
    const body = { path: 'clients/acme', writePolicy: 'direct' as const };
    expect(
      (await api.a.PATCH('/v1/workspaces/{workspace}/folders', { ...kenso, body })).response.status,
    ).toBe(403);
    const patched = await api.admin.PATCH('/v1/workspaces/{workspace}/folders', { ...kenso, body });
    expect(patched.data).toMatchObject({
      path: 'clients/acme',
      writePolicy: 'direct',
      access: 'restricted',
    });
  });

  it('lists the grants a file inherits, with the folder they come from', async () => {
    const grants = await api.a.GET(
      '/v1/workspaces/{workspace}/grants',
      at('clients/acme/overview.md'),
    );
    expect(grants.data?.data).toContainEqual(
      expect.objectContaining({
        grantee: expect.objectContaining({ name: 'acme-team' }),
        role: 'edit',
        inheritedFrom: 'clients/acme',
      }),
    );
  });

  it('creates an open folder with write, a restricted one only with manage, never twice, and 404 over a hidden one', async () => {
    const create = (path: string, access?: 'restricted') =>
      api.b.POST('/v1/workspaces/{workspace}/folders', {
        ...kenso,
        body: { path, ...(access ? { access } : {}) },
      });
    expect((await create('notes/hidden', 'restricted')).response.status).toBe(403);
    expect((await create('notes/sub')).response.status).toBe(201);
    expect((await create('notes/sub')).response.status).toBe(409);
    expect((await create('clients/acme')).response.status).toBe(404);
  });

  it('refuses an agent key on GET grants, whatever its person', async () => {
    // Agent keys are task 06's, so the caller is injected; requirePerson runs before any query.
    const app = testApp(async () =>
      testCaller({ kind: 'agent', role: 'admin', ownerPrincipalId: randomUUID() }),
    );
    const response = await send(app, ['GET', `${W}/grants?path=clients/acme`]);
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: { code: 'forbidden' } });
  });

  it('hides the folder again once the grant is removed', async () => {
    const removed = await api.admin.DELETE('/v1/workspaces/{workspace}/grants', {
      params: { path: { workspace: 'kenso' }, query: { path: 'clients/acme', group: 'acme-team' } },
    });
    expect(removed.response.status).toBe(204);
    expect(
      (await api.a.GET('/v1/workspaces/{workspace}/files', at('clients/acme/overview.md'))).response
        .status,
    ).toBe(404);
  });
});
