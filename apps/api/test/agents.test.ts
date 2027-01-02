import { once } from 'node:events';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { serve } from '@hono/node-server';
import type { Ctx } from '@onebrain/domain';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.ts';
import { type Stack, startStack } from './acceptance/helpers.ts';

let stack: Stack;
let admin: ReturnType<Stack['api']>;
const kenso = { params: { path: { workspace: 'kenso' } } };
const agentPath = (id: string) => ({ params: { path: { workspace: 'kenso', id } } });
const file = (workspace: string, path: string) => ({
  params: { path: { workspace }, query: { path } },
});
const ids: Record<string, string> = {};
const keys: Record<string, string> = {};

// An owned agent and its keys are made by its owner, a workspace agent by the admin.
async function agentWithKey(
  name: string,
  owner?: string,
  body: { scopes?: ('read' | 'write' | 'remember')[]; pathPrefix?: string } = {},
) {
  const maker = owner ? stack.api(await stack.token(owner)) : admin;
  if (!ids[name]) {
    const agent = await maker.POST('/v1/workspaces/{workspace}/agents', {
      ...kenso,
      body: { name, ...(owner ? { owner } : {}) },
    });
    expect(agent.response.status).toBe(201);
    ids[name] = agent.data?.id ?? '';
  }
  const key = await maker.POST('/v1/workspaces/{workspace}/agents/{id}/keys', {
    ...agentPath(ids[name] ?? ''),
    body,
  });
  expect(key.response.status).toBe(201);
  return key.data;
}

beforeAll(async () => {
  stack = await startStack();
  await stack.bootstrap('Kenso', 'admin@test', 'kenso');
  admin = stack.api(await stack.token('admin@test'));
  const [ws] =
    await stack.adminSql`select id, organization_id from workspaces where slug = 'kenso'`;
  // Members are task 05's: seeded directly so this file does not depend on it.
  for (const [email, role] of [
    ['a@test', 'editor'],
    ['b@test', 'editor'],
    ['v@test', 'viewer'],
  ] as const) {
    const [person] =
      await stack.adminSql`insert into principals (kind, email, display_name) values ('user', ${email}, ${email}) returning id`;
    await stack.adminSql`insert into workspace_members (workspace_id, principal_id, role) values (${ws?.id}, ${person?.id}, ${role})`;
  }
  await stack.adminSql`insert into workspaces (organization_id, name, slug) values (${ws?.organization_id}, 'Other', 'other')`;
  const put = await admin.PUT('/v1/workspaces/{workspace}/files', {
    ...kenso,
    body: { path: 'notes/hello.md', body: '# Hello', baseVersion: 0 },
  });
  expect(put.response.status).toBe(200);
});
afterAll(() => stack?.stop());

describe('agents and keys', () => {
  it('creates a-claude for a@test and b-claude for b@test, each with a key shown once', async () => {
    const aKey = await agentWithKey('a-claude', 'a@test');
    expect(aKey?.key).toMatch(/^ob_[0-9A-Za-z]{12}_[0-9A-Za-z]{32}$/);
    expect(aKey?.scopes).toEqual(['read', 'write', 'remember']);
    keys.a = aKey?.key ?? '';
    keys.b = (await agentWithKey('b-claude', 'b@test'))?.key ?? '';
    const agents = await admin.GET('/v1/workspaces/{workspace}/agents', kenso);
    expect(agents.data?.data).toContainEqual(
      expect.objectContaining({
        name: 'a-claude',
        ownerKind: 'user',
        owner: expect.objectContaining({ email: 'a@test' }),
      }),
    );
    const listed = await admin.GET(
      '/v1/workspaces/{workspace}/agents/{id}/keys',
      agentPath(ids['a-claude'] ?? ''),
    );
    expect(listed.response.status).toBe(200);
    expect(JSON.stringify(listed.data)).not.toContain(keys.a.slice(16));
    const duplicate = await admin.POST('/v1/workspaces/{workspace}/agents', {
      ...kenso,
      body: { name: 'a-claude' },
    });
    expect(duplicate.response.status).toBe(409);
    const stranger = await admin.POST('/v1/workspaces/{workspace}/agents', {
      ...kenso,
      body: { name: 'x-claude', owner: 'nobody@test' },
    });
    expect(stranger.response.status).toBe(400);
  });

  // Read as no body, it would make a key with every scope and no folder (DEV-33894). Sent as bytes,
  // so fetch names no type, and with its length. The app is served as index.ts serves it, with
  // Node's request beside the web one: only then is a small body read the lighter way (gate.ts).
  it('makes no key from a body that names no Content-Type', async () => {
    await agentWithKey('a-claude', 'a@test');
    const app = createApp({ ctx: stack.ctx as Ctx });
    const server = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }) as Server;
    if (!server.listening) await once(server, 'listening');
    const { port } = server.address() as AddressInfo;
    const path = `http://127.0.0.1:${port}/v1/workspaces/kenso/agents/${ids['a-claude']}/keys`;
    const headers = { Authorization: `Bearer ${await stack.token('a@test')}` };
    const keysNow = async () => (await fetch(path, { headers })).json();
    try {
      const before = await keysNow();
      for (const type of [undefined, '']) {
        const answer = await fetch(path, {
          method: 'POST',
          headers: { ...headers, ...(type === undefined ? {} : { 'Content-Type': type }) },
          body: new TextEncoder().encode('{"scopes":["read"],"pathPrefix":"clients/globex/"}'),
        });
        expect([type, answer.status, await answer.json()]).toEqual([
          type,
          415,
          { error: { code: 'unsupported_media_type', message: 'Unsupported Media Type' } },
        ]);
      }
      expect(await keysNow()).toEqual(before);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('lets the a-claude key read kenso and answers 404 for workspace other', async () => {
    const agent = stack.api(keys.a ?? '');
    const read = await agent.GET(
      '/v1/workspaces/{workspace}/files',
      file('kenso', 'notes/hello.md'),
    );
    expect(read.response.status).toBe(200);
    const elsewhere = await agent.GET(
      '/v1/workspaces/{workspace}/files',
      file('other', 'notes/hello.md'),
    );
    expect(elsewhere.response.status).toBe(404);
    const search = await agent.POST('/v1/workspaces/{workspace}/search', {
      params: { path: { workspace: 'other' } },
      body: { query: 'acme renewal', limit: 10 },
    });
    expect(search.response.status).toBe(404);
  });

  it('stops a read-only key from writing and a prefixed key outside its prefix', async () => {
    const readOnly = stack.api(
      (await agentWithKey('a-claude', 'a@test', { scopes: ['read'] }))?.key ?? '',
    );
    const write = await readOnly.PUT('/v1/workspaces/{workspace}/files', {
      ...kenso,
      body: { path: 'notes/new.md', body: 'x', baseVersion: 0 },
    });
    expect(write.response.status).toBe(403);
    expect(write.error).toMatchObject({ error: { code: 'insufficient_scope' } });
    const prefixed = stack.api(
      (await agentWithKey('a-claude', 'a@test', { pathPrefix: 'notes' }))?.key ?? '',
    );
    const outside = await prefixed.PUT('/v1/workspaces/{workspace}/files', {
      ...kenso,
      body: { path: 'clients/x.md', body: 'x', baseVersion: 0 },
    });
    expect(outside.response.status).toBe(403);
    // Intended: a prefixed key reads only inside its prefix; requirePath refuses before any lookup.
    const readOutside = await prefixed.GET(
      '/v1/workspaces/{workspace}/files',
      file('kenso', 'clients/x.md'),
    );
    expect(readOutside.response.status).toBe(403);
    expect(readOutside.error).toMatchObject({ error: { code: 'insufficient_scope' } });
    const inside = await prefixed.PUT('/v1/workspaces/{workspace}/files', {
      ...kenso,
      body: { path: 'notes/ok.md', body: 'x', baseVersion: 0 },
    });
    expect(inside.response.status).toBe(200);
  });

  it('refuses agent and key changes from an editor and from an admin agent', async () => {
    const a = stack.api(await stack.token('a@test'));
    const byEditor = await a.POST('/v1/workspaces/{workspace}/agents', {
      ...kenso,
      body: { name: 'x-bot' },
    });
    expect(byEditor.response.status).toBe(403);
    const bot = stack.api((await agentWithKey('admin-claude', 'admin@test'))?.key ?? '');
    const minted = await bot.POST('/v1/workspaces/{workspace}/agents/{id}/keys', {
      ...agentPath(ids['admin-claude'] ?? ''),
      body: {},
    });
    expect(minted.response.status).toBe(403);
  });

  it('revokes a key', async () => {
    const listed = await admin.GET(
      '/v1/workspaces/{workspace}/agents/{id}/keys',
      agentPath(ids['b-claude'] ?? ''),
    );
    const keyId = listed.data?.data[0]?.keyId ?? '';
    const revoked = await admin.DELETE('/v1/workspaces/{workspace}/agents/{id}/keys/{keyId}', {
      params: { path: { workspace: 'kenso', id: ids['b-claude'] ?? '', keyId } },
    });
    expect(revoked.response.status).toBe(204);
    const after = await stack
      .api(keys.b ?? '')
      .GET('/v1/workspaces/{workspace}/files', file('kenso', 'notes/hello.md'));
    expect(after.response.status).toBe(401);
  });

  it('deletes a workspace-owned agent that owns a folder, stops its key and frees its name', async () => {
    const ciKey = await agentWithKey('ci-bot');
    const ciId = ids['ci-bot'] ?? '';
    const agents = await admin.GET('/v1/workspaces/{workspace}/agents', kenso);
    expect(agents.data?.data).toContainEqual(
      expect.objectContaining({ name: 'ci-bot', ownerKind: 'workspace', owner: null }),
    );
    // What a workspace-owned agent writes is its own; seeded here so the test does not depend on tasks 07 and 11.
    const [ws] = await stack.adminSql`select id from workspaces where slug = 'kenso'`;
    await stack.adminSql`insert into nodes (workspace_id, kind, name, path, owner_principal_id, access, write_policy)
      values (${ws?.id}, 'folder', 'ci', 'ci', ${ciId}, 'open', 'inherit')`;
    const deleted = await admin.DELETE('/v1/workspaces/{workspace}/agents/{id}', agentPath(ciId));
    expect(deleted.response.status).toBe(204);
    const after = await stack
      .api(ciKey?.key ?? '')
      .GET('/v1/workspaces/{workspace}/files', file('kenso', 'notes/hello.md'));
    expect(after.response.status).toBe(401);
    const remaining = await admin.GET('/v1/workspaces/{workspace}/agents', kenso);
    expect(remaining.data?.data.map((agent) => agent.name)).not.toContain('ci-bot');
    const [row] =
      await stack.adminSql`select deleted_at is not null as deleted from principals where id = ${ciId}`;
    expect(row?.deleted).toBe(true);
    const [folder] = await stack.adminSql`select owner_principal_id from nodes where path = 'ci'`;
    expect(folder?.owner_principal_id).toBe(ciId);
    const again = await admin.DELETE('/v1/workspaces/{workspace}/agents/{id}', agentPath(ciId));
    expect(again.response.status).toBe(404);
    const reused = await admin.POST('/v1/workspaces/{workspace}/agents', {
      ...kenso,
      body: { name: 'ci-bot' },
    });
    expect(reused.response.status).toBe(201);
  });
});

describe("an owned agent is its owner's", () => {
  const keysOf = (api: ReturnType<Stack['api']>, name: string) =>
    api.GET('/v1/workspaces/{workspace}/agents/{id}/keys', agentPath(ids[name] ?? ''));
  const keyPath = (name: string, keyId: string) => ({
    params: { path: { workspace: 'kenso', id: ids[name] ?? '', keyId } },
  });

  it('refuses an admin who creates an agent owned by someone else, and creates none', async () => {
    const refused = await admin.POST('/v1/workspaces/{workspace}/agents', {
      ...kenso,
      body: { name: 'spy-claude', owner: 'a@test' },
    });
    expect(refused.response.status).toBe(400);
    expect(refused.error).toEqual({
      error: {
        code: 'invalid_request',
        message: 'You can only create an agent you own, or a workspace agent',
      },
    });
    const [row] =
      await stack.adminSql`select count(*)::int as n from principals where display_name = 'spy-claude'`;
    expect(row?.n).toBe(0);
  });

  it('lets an editor and a viewer each create an agent they own and mint its key', async () => {
    expect((await agentWithKey('a-claude', 'a@test'))?.key).toMatch(/^ob_/);
    expect((await agentWithKey('v-claude', 'v@test', { scopes: ['read'] }))?.key).toMatch(/^ob_/);
    const agents = await admin.GET('/v1/workspaces/{workspace}/agents', kenso);
    expect(agents.data?.data).toContainEqual(
      expect.objectContaining({
        name: 'v-claude',
        owner: expect.objectContaining({ email: 'v@test' }),
      }),
    );
  });

  it('refuses the admin a key for it, but lets the admin list and revoke its keys and delete it', async () => {
    const minted = await admin.POST('/v1/workspaces/{workspace}/agents/{id}/keys', {
      ...agentPath(ids['a-claude'] ?? ''),
      body: {},
    });
    expect(minted.response.status).toBe(403);
    expect(minted.error).toEqual({
      error: { code: 'forbidden', message: "Only the agent's owner can create its keys" },
    });
    expect((await keysOf(admin, 'a-claude')).response.status).toBe(200);

    const spare = await agentWithKey('a-claude', 'a@test');
    const revoked = await admin.DELETE(
      '/v1/workspaces/{workspace}/agents/{id}/keys/{keyId}',
      keyPath('a-claude', spare?.keyId ?? ''),
    );
    expect(revoked.response.status).toBe(204);
    const after = await stack
      .api(spare?.key ?? '')
      .GET('/v1/workspaces/{workspace}/files', file('kenso', 'notes/hello.md'));
    expect(after.response.status).toBe(401);

    const deleted = await admin.DELETE(
      '/v1/workspaces/{workspace}/agents/{id}',
      agentPath(ids['v-claude'] ?? ''),
    );
    expect(deleted.response.status).toBe(204);
  });

  it('refuses another member its keys, and lets the owner list and revoke them', async () => {
    const b = stack.api(await stack.token('b@test'));
    expect((await keysOf(b, 'a-claude')).response.status).toBe(403);
    const a = stack.api(await stack.token('a@test'));
    const spare = await agentWithKey('a-claude', 'a@test');
    const listed = await keysOf(a, 'a-claude');
    expect(listed.data?.data.map((key) => key.keyId)).toContain(spare?.keyId);
    const revoked = await a.DELETE(
      '/v1/workspaces/{workspace}/agents/{id}/keys/{keyId}',
      keyPath('a-claude', spare?.keyId ?? ''),
    );
    expect(revoked.response.status).toBe(204);
  });

  it("reads a@test's me/notes.md with the key a@test minted, and with no key the admin can get", async () => {
    const a = stack.api(await stack.token('a@test'));
    const put = await a.PUT('/v1/workspaces/{workspace}/files', {
      ...kenso,
      body: { path: 'me/notes.md', body: 'private note', baseVersion: 0 },
    });
    expect(put.response.status).toBe(200);
    const mine = await stack
      .api((await agentWithKey('a-claude', 'a@test'))?.key ?? '')
      .GET('/v1/workspaces/{workspace}/files', file('kenso', 'me/notes.md'));
    expect(mine.response.status).toBe(200);
    expect(mine.data?.body).toBe('private note');
    // The admin's own agent and a workspace agent: the only keys an admin can mint.
    for (const key of [
      (await agentWithKey('admin-claude', 'admin@test'))?.key,
      (await agentWithKey('w-bot'))?.key,
    ]) {
      const read = await stack
        .api(key ?? '')
        .GET('/v1/workspaces/{workspace}/files', file('kenso', 'me/notes.md'));
      expect(read.response.status).not.toBe(200);
      expect(JSON.stringify(read.error)).not.toContain('private note');
    }
  });

  it('backs the rule in Postgres: create_agent and a key insert for another owner raise OB403', async () => {
    const [ws] = await stack.adminSql`select id from workspaces where slug = 'kenso'`;
    const [adminId] = await stack.adminSql`select id from principals where email = 'admin@test'`;
    const [aId] = await stack.adminSql`select id from principals where email = 'a@test'`;
    // As onebrain_app, scoped to the admin the way withPrincipal scopes a transaction.
    const asAdmin = (statement: string, params: (string | null)[]) =>
      stack.adminSql.begin(async (sql) => {
        await sql`select set_config('app.workspace_id', ${ws?.id}, true),
                         set_config('app.principal_id', ${adminId?.id}, true),
                         set_config('app.acts_as', ${adminId?.id}, true)`;
        await sql`set local role onebrain_app`;
        return sql.unsafe(statement, params);
      });
    await expect(
      asAdmin('select create_agent($1, $2::uuid)', ['sql-spy', aId?.id ?? null]),
    ).rejects.toMatchObject({ code: 'OB403' });
    await expect(
      asAdmin(
        `insert into agent_keys (workspace_id, agent_principal_id, key_id, secret_hash, scopes)
         values ($1, $2, 'sqlSpyKey001', 'x', '{read}')`,
        [ws?.id ?? null, ids['a-claude'] ?? null],
      ),
    ).rejects.toMatchObject({ code: 'OB403' });
  });
});
