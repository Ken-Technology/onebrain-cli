import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Stack, startStack } from './acceptance/helpers.ts';

let stack: Stack;
let organizationId: string;
let admin: ReturnType<Stack['api']>;
const kenso = { params: { path: { workspace: 'kenso' } } };

beforeAll(async () => {
  stack = await startStack();
  ({ organizationId } = await stack.bootstrap('Kenso', 'admin@test'));
  admin = stack.api(await stack.token('admin@test'));
});
afterAll(() => stack?.stop());

describe('workspaces', () => {
  it("lists the owner's one organization, so the CLI needs no --org", async () => {
    const me = await admin.GET('/v1/me');
    expect(me.data?.organizations).toEqual([{ id: organizationId, name: 'Kenso', role: 'owner' }]);
  });

  it('lets an organization owner create a workspace and refuses a taken slug', async () => {
    const path = { params: { path: { organization: organizationId } } };
    const created = await admin.POST('/v1/organizations/{organization}/workspaces', {
      ...path,
      body: { name: 'Kenso', slug: 'kenso' },
    });
    expect(created.response.status).toBe(201);
    expect(created.data).toMatchObject({
      organizationId,
      name: 'Kenso',
      slug: 'kenso',
      captureFolder: 'sessions',
    });
    const again = await admin.POST('/v1/organizations/{organization}/workspaces', {
      ...path,
      body: { name: 'Again', slug: 'kenso' },
    });
    expect(again.response.status).toBe(409);
    const [key] = await stack.adminSql`
      select state from workspace_keys where workspace_id = ${created.data?.id ?? null}`;
    expect(key?.state).toBe('active');
    // seq 2 is the creator's membership, which sql/92-access-audit.sql records at commit.
    const [audit] = await stack.adminSql`
      select action from audit_events where workspace_id = ${created.data?.id ?? null}
      order by seq`;
    expect(audit?.action).toBe('workspace.create');
  });

  it('answers 404 for an organization the person does not belong to', async () => {
    const path = { params: { path: { organization: crypto.randomUUID() } } };
    const created = await admin.POST('/v1/organizations/{organization}/workspaces', {
      ...path,
      body: { name: 'Nowhere', slug: 'nowhere' },
    });
    expect(created.response.status).toBe(404);
  });
});

describe('members', () => {
  it('adds a@test and b@test as editors, who can then sign in', async () => {
    for (const email of ['a@test', 'b@test']) {
      const added = await admin.POST('/v1/workspaces/{workspace}/members', {
        ...kenso,
        body: { email, role: 'editor' },
      });
      expect(added.response.status).toBe(201);
      expect(added.data).toMatchObject({ email, role: 'editor' });
    }
    const a = stack.api(await stack.token('a@test'));
    const me = await a.GET('/v1/me');
    expect(me.data?.currentWorkspace?.slug).toBe('kenso');
    const listed = await a.GET('/v1/workspaces/{workspace}/members', kenso);
    expect(listed.data?.data.map((m) => m.email).sort()).toEqual([
      'a@test',
      'admin@test',
      'b@test',
    ]);
    const twice = await admin.POST('/v1/workspaces/{workspace}/members', {
      ...kenso,
      body: { email: 'A@test', role: 'viewer' },
    });
    expect(twice.response.status).toBe(409);
  });

  it('answers 400 to a name with a NUL in it, which Postgres cannot store, on every route that takes one', async () => {
    const name = 'Ada\u0000 Lovelace';
    const organization = { params: { path: { organization: organizationId } } };
    const answers = {
      member: await admin.POST('/v1/workspaces/{workspace}/members', {
        ...kenso,
        body: { email: 'nul@test', role: 'editor', displayName: name },
      }),
      me: await admin.PATCH('/v1/me', { body: { displayName: name } }),
      workspace: await admin.PATCH('/v1/workspaces/{workspace}', { ...kenso, body: { name } }),
      'new workspace': await admin.POST('/v1/organizations/{organization}/workspaces', {
        ...organization,
        body: { name, slug: 'nul' },
      }),
      organization: await admin.POST('/v1/organizations', { body: { name } }),
    };
    const status = Object.entries(answers).map(([route, { response }]) => [route, response.status]);
    expect(Object.fromEntries(status)).toEqual({
      member: 400,
      me: 400,
      workspace: 400,
      'new workspace': 400,
      organization: 400,
    });
    expect(answers.member.error).toMatchObject({ error: { code: 'invalid_request' } });
  });

  it('answers 400 to a NUL in any other text these routes take, and keeps nothing of it', async () => {
    const nul = 'a\u0000b';
    const made = await admin.POST('/v1/workspaces/{workspace}/agents', {
      ...kenso,
      body: { name: 'nul-bot', description: 'Before' },
    });
    const id = made.data?.id as string;
    const one = { params: { path: { workspace: 'kenso', id } } };
    const grants = '/v1/workspaces/{workspace}/grants' as const;
    const audit = '/v1/workspaces/{workspace}/audit' as const;
    const asked = <T>(query: T) => ({ params: { ...kenso.params, query } });
    const answers = {
      title: await admin.PATCH('/v1/me', { body: { title: nul } }),
      timezone: await admin.PATCH('/v1/me', { body: { timezone: nul } }),
      'new agent': await admin.POST('/v1/workspaces/{workspace}/agents', {
        ...kenso,
        body: { name: 'nul-bot-2', description: nul },
      }),
      agent: await admin.PATCH('/v1/workspaces/{workspace}/agents/{id}', {
        ...one,
        body: { description: nul },
      }),
      'grants of a principal': await admin.GET(grants, asked({ principal: nul })),
      'grants of a group': await admin.GET(grants, asked({ group: nul })),
      'new grant': await admin.PUT(grants, {
        ...kenso,
        body: { path: 'notes', principal: nul, role: 'view' },
      }),
      'grant that goes': await admin.DELETE(grants, asked({ path: 'notes', group: nul })),
      'audit action': await admin.GET(audit, asked({ action: nul })),
      'audit kind': await admin.GET(audit, asked({ resourceKind: nul })),
    };
    for (const [field, { response, error }] of Object.entries(answers)) {
      expect([field, response.status]).toEqual([field, 400]);
      expect(error, field).toMatchObject({ error: { code: 'invalid_request' } });
    }
    const listed = await admin.GET('/v1/workspaces/{workspace}/agents', kenso);
    expect(listed.data?.data.map(({ name, description }) => [name, description])).toEqual([
      ['nul-bot', 'Before'],
    ]);
  });

  it('refuses an unverified email with the same answer whether or not an admin added it', async () => {
    const added = await admin.POST('/v1/workspaces/{workspace}/members', {
      ...kenso,
      body: { email: 'lee+unverified@test', role: 'viewer' },
    });
    expect(added.response.status).toBe(201);
    // The message says what the reason says, for the clients that show only the message (the
    // MCP clients, a script): verify the email. Neither tells whether an admin added it.
    const refused = {
      error: {
        code: 'not_invited',
        message: 'The email you signed in with is not verified yet: verify it, then sign in again',
        reason: 'email_unverified',
      },
    };
    const raw: string[][] = [];
    for (const email of ['lee+unverified@test', 'nobody+unverified@test']) {
      const token = await stack.token(email);
      const me = await stack.api(token).GET('/v1/me');
      expect([email, me.response.status, me.error]).toEqual([email, 403, refused]);
      // An MCP client gets the same answer, reason and all.
      const mcp = await fetch(`${stack.url}/mcp`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      });
      const mcpBody = await mcp.text();
      expect([email, mcp.status, JSON.parse(mcpBody)]).toEqual([email, 403, refused]);
      const meAgain = await fetch(`${stack.url}/v1/me`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      raw.push([await meAgain.text(), mcpBody]);
    }
    // Byte for byte: nothing in either answer tells the added address from the stranger.
    expect(raw[0]).toEqual(raw[1]);
    expect(JSON.parse(raw[0]?.[0] ?? '')).toEqual(refused);
    // Nothing was claimed: the added person still waits for a verified sign-in.
    const [row] =
      await stack.adminSql`select subject from principals where email = 'lee+unverified@test'`;
    expect(row?.subject).toBeNull();
    // A verified email nobody added: the answer has no reason.
    const stranger = await stack.api(await stack.token('nobody@test')).GET('/v1/me');
    expect(stranger.error).toEqual({
      error: { code: 'not_invited', message: 'No one has added this email to One Brain' },
    });
  });

  it('refuses member changes from an editor and removal of the last admin', async () => {
    const a = stack.api(await stack.token('a@test'));
    const byEditor = await a.POST('/v1/workspaces/{workspace}/members', {
      ...kenso,
      body: { email: 'c@test', role: 'viewer' },
    });
    expect(byEditor.response.status).toBe(403);
    const me = await admin.GET('/v1/me');
    const last = await admin.DELETE('/v1/workspaces/{workspace}/members/{principalId}', {
      params: { path: { workspace: 'kenso', principalId: me.data?.principal.id ?? '' } },
    });
    expect(last.response.status).toBe(400);
  });
});

describe('groups', () => {
  it('creates acme-team with a@test in it', async () => {
    const group = await admin.POST('/v1/workspaces/{workspace}/groups', {
      ...kenso,
      body: { name: 'acme-team' },
    });
    expect(group.response.status).toBe(201);
    const id = group.data?.id ?? '';
    const groupPath = { params: { path: { workspace: 'kenso', id } } };
    const members = '/v1/workspaces/{workspace}/groups/{id}/members' as const;
    const added = await admin.POST(members, { ...groupPath, body: { email: 'a@test' } });
    expect(added.response.status).toBe(201);
    const twice = await admin.POST(members, { ...groupPath, body: { email: 'a@test' } });
    expect(twice.response.status).toBe(409);
    const outsider = await admin.POST(members, { ...groupPath, body: { email: 'nobody@test' } });
    expect(outsider.response.status).toBe(400);
    const groups = await admin.GET('/v1/workspaces/{workspace}/groups', kenso);
    expect(groups.data?.data).toContainEqual({ id, name: 'acme-team', memberCount: 1 });
    const duplicate = await admin.POST('/v1/workspaces/{workspace}/groups', {
      ...kenso,
      body: { name: 'acme-team' },
    });
    expect(duplicate.response.status).toBe(409);
  });

  it('removes a group member and deletes a group', async () => {
    const group = await admin.POST('/v1/workspaces/{workspace}/groups', {
      ...kenso,
      body: { name: 'temp' },
    });
    const id = group.data?.id ?? '';
    const groupPath = { params: { path: { workspace: 'kenso', id } } };
    const member = await admin.POST('/v1/workspaces/{workspace}/groups/{id}/members', {
      ...groupPath,
      body: { email: 'b@test' },
    });
    const removed = await admin.DELETE(
      '/v1/workspaces/{workspace}/groups/{id}/members/{principalId}',
      { params: { path: { workspace: 'kenso', id, principalId: member.data?.principalId ?? '' } } },
    );
    expect(removed.response.status).toBe(204);
    const listed = await admin.GET('/v1/workspaces/{workspace}/groups/{id}/members', groupPath);
    expect(listed.data?.data).toEqual([]);
    const deleted = await admin.DELETE('/v1/workspaces/{workspace}/groups/{id}', groupPath);
    expect(deleted.response.status).toBe(204);
    const gone = await admin.GET('/v1/workspaces/{workspace}/groups/{id}/members', groupPath);
    expect(gone.response.status).toBe(404);
  });

  it('removes a member with their group memberships', async () => {
    const added = await admin.POST('/v1/workspaces/{workspace}/members', {
      ...kenso,
      body: { email: 'c@test', role: 'viewer' },
    });
    const principalId = added.data?.principalId ?? '';
    const groups = await admin.GET('/v1/workspaces/{workspace}/groups', kenso);
    const acme = groups.data?.data.find((g) => g.name === 'acme-team')?.id ?? '';
    await admin.POST('/v1/workspaces/{workspace}/groups/{id}/members', {
      params: { path: { workspace: 'kenso', id: acme } },
      body: { email: 'c@test' },
    });
    const memberPath = { params: { path: { workspace: 'kenso', principalId } } };
    const removed = await admin.DELETE(
      '/v1/workspaces/{workspace}/members/{principalId}',
      memberPath,
    );
    expect(removed.response.status).toBe(204);
    const after = await admin.GET('/v1/workspaces/{workspace}/groups', kenso);
    expect(after.data?.data).toContainEqual({ id: acme, name: 'acme-team', memberCount: 1 });
    const again = await admin.DELETE(
      '/v1/workspaces/{workspace}/members/{principalId}',
      memberPath,
    );
    expect(again.response.status).toBe(404);
  });
});

describe('me', () => {
  it('switches the current workspace only to one the person belongs to', async () => {
    const path = { params: { path: { organization: organizationId } } };
    await admin.POST('/v1/organizations/{organization}/workspaces', {
      ...path,
      body: { name: 'Other', slug: 'other' },
    });
    const switched = await admin.PUT('/v1/me/workspace', { body: { workspace: 'other' } });
    expect(switched.data?.currentWorkspace?.slug).toBe('other');
    expect(switched.data?.workspaces.map((w) => [w.slug, w.role]).sort()).toEqual([
      ['kenso', 'admin'],
      ['other', 'admin'],
    ]);
    const b = stack.api(await stack.token('b@test'));
    const refused = await b.PUT('/v1/me/workspace', { body: { workspace: 'other' } });
    expect(refused.response.status).toBe(404);
  });

  it('switches to a workspace whose slug became a reserved word after it was made', async () => {
    // Made before the reserved words: only SQL can make one now.
    const [desktop] = await stack.adminSql`
      insert into workspaces (organization_id, name, slug)
      values (${organizationId}, 'Desktop', 'desktop') returning id`;
    await stack.adminSql`
      insert into workspace_members (workspace_id, principal_id, role)
      select ${desktop?.id}, id, 'admin' from principals where email = 'admin@test'`;
    const switched = await admin.PUT('/v1/me/workspace', { body: { workspace: 'desktop' } });
    expect(switched.response.status).toBe(200);
    expect(switched.data?.currentWorkspace?.slug).toBe('desktop');
    // No new workspace takes the word.
    const created = await admin.POST('/v1/organizations/{organization}/workspaces', {
      params: { path: { organization: organizationId } },
      body: { name: 'Api', slug: 'api' },
    });
    expect(created.response.status).toBe(400);
    const back = await admin.PUT('/v1/me/workspace', { body: { workspace: 'kenso' } });
    expect(back.response.status).toBe(200);
  });

  it('refuses POST /v1/organizations to someone not in ONEBRAIN_PLATFORM_ADMINS', async () => {
    const a = stack.api(await stack.token('a@test'));
    const refused = await a.POST('/v1/organizations', { body: { name: 'Nope' } });
    expect(refused.response.status).toBe(403);
  });
});
