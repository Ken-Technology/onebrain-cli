import { closeDb, createDb } from '@onebrain/db';
import { type Ctx, runWorkspaceDelete } from '@onebrain/domain';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.ts';
import { type Stack, startStack } from './acceptance/helpers.ts';

let stack: Stack;
let admin: string; // admin@test, admin of kenso
let other: string; // other@test, admin of other
let editor: string; // editor@test, editor in kenso

const call = (token: string, slug: string, method: string, path: string, body?: unknown) =>
  fetch(`${stack.url}/v1/workspaces/${slug}${path === '' ? '' : `/${path}`}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

/** One MCP tool call with a person's token, in their current workspace: the tool's JSON payload. */
async function tool(token: string, name: string, args: unknown): Promise<unknown> {
  const response = await fetch(`${stack.url}/mcp`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args },
    }),
  });
  const { result } = (await response.json()) as { result: { content: { text: string }[] } };
  return JSON.parse(result.content[0]?.text ?? 'null');
}

const workspaceId = async (slug: string): Promise<string> =>
  (await stack.adminSql`select id from workspaces where slug = ${slug}`)[0]?.id;

async function count(table: string, slug: string): Promise<number> {
  const [row] = await stack.adminSql`
    select count(*)::int as n from ${stack.adminSql(table)} t
    join workspaces w on w.id = t.workspace_id where w.slug = ${slug}`;
  return row?.n ?? -1;
}

// One chunk and its embedding, seeded with SQL so the workspace surely has search data whatever
// the chunk job writes. Its own owner id, so it never collides with a chunk the job wrote.
async function seedChunk(slug: string): Promise<void> {
  const [version] = await stack.adminSql`
    select fv.node_id, fv.workspace_id from file_versions fv
    join workspaces w on w.id = fv.workspace_id where w.slug = ${slug} limit 1`;
  const [chunk] = await stack.adminSql`
    insert into chunks (workspace_id, owner_kind, owner_id, node_id, ordinal, text_enc, search)
    values (${version?.workspace_id}, 'file_version', gen_random_uuid(), ${version?.node_id}, 0,
            decode('00', 'hex'), to_tsvector('english', 'seed'))
    returning id`;
  await stack.adminSql`
    insert into chunk_embeddings (workspace_id, chunk_id, node_id, model_id, embedding)
    values (${version?.workspace_id}, ${chunk?.id}, ${version?.node_id}, 'fake',
            array_fill(0.1::real, array[1024])::halfvec)`;
}

beforeAll(async () => {
  stack = await startStack();
  // Workspace creation is another task's work, so each workspace comes from bootstrap.
  await stack.bootstrap('Kenso', 'admin@test', 'kenso');
  await stack.bootstrap('Other', 'other@test', 'other');
  admin = await stack.token('admin@test');
  other = await stack.token('other@test');
  const [person] = await stack.adminSql`
    insert into principals (kind, display_name, email) values ('user', 'Editor', 'editor@test') returning id`;
  await stack.adminSql`
    insert into workspace_members (workspace_id, principal_id, role)
    values (${await workspaceId('kenso')}, ${person?.id}, 'editor')`;
  editor = await stack.token('editor@test');
  const put = (token: string, slug: string, path: string, body: string) =>
    call(token, slug, 'PUT', 'files', { path, body, baseVersion: 0 });
  expect((await put(admin, 'kenso', 'notes/one.md', 'Kenso note one')).status).toBe(200);
  expect((await put(other, 'other', 'notes/x.md', 'Other workspace note')).status).toBe(200);
  // The two chunk jobs, while every key is still active. Later runJobs() calls then play back
  // only what came after, the key-revoke jobs included.
  await stack.runJobs();
  await seedChunk('kenso');
  await seedChunk('other');
});

afterAll(() => stack?.stop());

describe('POST key/revoke', () => {
  it('is for a workspace admin only', async () => {
    expect((await call(editor, 'kenso', 'POST', 'key/revoke')).status).toBe(403);
    expect((await call(admin, 'kenso', 'GET', 'files?path=notes/one.md')).status).toBe(200);
  });

  it('locks the workspace at once and leaves the others alone', async () => {
    const response = await call(other, 'other', 'POST', 'key/revoke');
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ state: 'revoked' });
    const read = await call(other, 'other', 'GET', 'files?path=notes/x.md');
    expect(read.status).toBe(423);
    expect(await read.json()).toMatchObject({ error: { code: 'key_revoked' } });
    expect((await call(admin, 'kenso', 'GET', 'files?path=notes/one.md')).status).toBe(200);
    const id = await workspaceId('other');
    const [key] = await stack.adminSql`
      select state, length(wrapped_key)::int as wrapped from workspace_keys where workspace_id = ${id}`;
    expect(key).toMatchObject({ state: 'revoked', wrapped: 0 });
    const [events] = await stack.adminSql`
      select count(*)::int as n from audit_events where action = 'workspace.key_revoke' and workspace_id = ${id}`;
    expect(events?.n).toBe(1);
  });

  it('answers 423 on content that decrypts nothing, and keeps administration open', async () => {
    const unknown = '00000000-0000-4000-8000-000000000000';
    const content: [string, string, unknown?][] = [
      ['GET', 'tree'],
      ['GET', 'files/versions?path=notes/x.md'],
      ['POST', 'folders', { path: 'more' }],
      ['PATCH', 'folders', { path: 'notes', writePolicy: 'direct' }],
      ['DELETE', 'nodes?path=notes/x.md'],
      ['POST', 'nodes/move', { path: 'notes/x.md', to: 'notes/y.md' }],
      // Nothing to decrypt here: the lists are empty and the ids are unknown.
      ['GET', 'skills'],
      ['GET', 'skills/missing'],
      ['GET', 'improvements'],
      ['GET', `improvements/${unknown}`],
      ['POST', `improvements/${unknown}/accept`, {}],
      ['POST', `improvements/${unknown}/dismiss`, {}],
      ['GET', `memories/${unknown}`],
      ['DELETE', `sources/${unknown}`], // hardening 36
    ];
    for (const [method, path, body] of content) {
      const response = await call(other, 'other', method, path, body);
      expect([method, path, response.status]).toEqual([method, path, 423]);
    }
    // The move's 423 is the revoked key's, not the route's: with an active key it gets past the
    // check (501 until the move task, then 404 for this path, which is not there).
    const move = { path: 'no-such-folder/one.md', to: 'no-such-folder/two.md' };
    expect((await call(admin, 'kenso', 'POST', 'nodes/move', move)).status).not.toBe(423);
    expect(await tool(other, 'list', {})).toMatchObject({ error: { code: 'key_revoked' } });
    for (const path of ['members', 'audit']) {
      expect([path, (await call(other, 'other', 'GET', path)).status]).toEqual([path, 200]);
    }
  });

  it('answers the same when the key is already revoked', async () => {
    const response = await call(other, 'other', 'POST', 'key/revoke');
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ state: 'revoked' });
  });
});

describe('the key-revoke job', () => {
  // At least one, not exactly one: once the chunking task lands, the chunk jobs in beforeAll
  // also chunk the files.
  it('deletes the revoked workspace search data and nothing else', async () => {
    await stack.runJobs(); // the key-revoke jobs the two revokes above sent
    expect(await count('chunks', 'other')).toBe(0);
    expect(await count('chunk_embeddings', 'other')).toBe(0);
    expect(await count('chunks', 'kenso')).toBeGreaterThan(0);
    expect(await count('chunk_embeddings', 'kenso')).toBeGreaterThan(0);
  });
});

describe('GET export', () => {
  it('returns a zip of what the caller can read and records the export', async () => {
    // The caller's own private file: under me/, so PUT files makes it private to admin@test.
    const own = { path: 'me/todo.md', body: 'Private todo', baseVersion: 0 };
    expect((await call(admin, 'kenso', 'PUT', 'files', own)).status).toBe(200);
    const response = await call(admin, 'kenso', 'GET', 'export');
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('application/zip');
    expect(response.headers.get('content-disposition')).toContain('kenso-export.zip');
    const bytes = Buffer.from(await response.arrayBuffer());
    expect(bytes.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04]))).toBe(true);
    // A zip stores entry names uncompressed.
    expect(bytes.includes('files/notes/one.md')).toBe(true);
    expect(bytes.includes('private/admin@test/me/todo.md')).toBe(true);
    expect(bytes.includes('manifest.json')).toBe(true);
    const [event] = await stack.adminSql`
      select detail from audit_events
      where action = 'workspace.export' and workspace_id = ${await workspaceId('kenso')}`;
    expect(event?.detail).toMatchObject({ files: 2, memories: 0, sources: 0, improvements: 0 });
  });

  it('runs two at once on a pool of 10, answers the rest 429, and the API keeps answering', async () => {
    // A second app on the stack's context with the production pool size, called in process: the
    // two exports that run are never read until the end, so each holds its export slot meanwhile
    // (and no connection between its pages, DEV-17152).
    const db = createDb(stack.appUrl, { max: 10 });
    const app = createApp({ ctx: { ...(stack.ctx as Ctx), db } });
    const get = async (path: string) =>
      app.request(`/v1/workspaces/kenso/${path}`, {
        headers: { Authorization: `Bearer ${admin}` },
      });
    try {
      const responses = await Promise.all(Array.from({ length: 10 }, () => get('export')));
      const running = responses.filter((response) => response.status === 200);
      const refused = responses.filter((response) => response.status === 429);
      expect([running.length, refused.length]).toEqual([2, 8]);
      for (const response of refused) {
        expect(response.headers.get('retry-after')).toBe('30');
        expect(await response.json()).toEqual({
          error: { code: 'too_many_requests', message: expect.any(String) },
        });
      }
      expect((await get('files?path=notes/one.md')).status).toBe(200);
      for (const response of running) {
        const bytes = Buffer.from(await response.arrayBuffer());
        expect(bytes.includes('files/notes/one.md')).toBe(true);
      }
      // Both have ended, so another export runs.
      const again = async () => {
        const response = await get('export');
        await response.arrayBuffer();
        return response.status;
      };
      await expect.poll(again).toBe(200);
    } finally {
      await closeDb(db);
    }
  });

  it('answers 423 in a workspace whose key is revoked, even one with nothing to decrypt', async () => {
    expect((await call(other, 'other', 'GET', 'export')).status).toBe(423);
    await stack.bootstrap('Empty', 'empty@test', 'empty');
    const empty = await stack.token('empty@test');
    expect((await call(empty, 'empty', 'POST', 'key/revoke')).status).toBe(200);
    const response = await call(empty, 'empty', 'GET', 'export');
    expect(response.status).toBe(423);
    expect(await response.json()).toMatchObject({ error: { code: 'key_revoked' } });
  });
});

describe('the definer functions', () => {
  // The second wall behind requireAdmin: called as onebrain_app the way withPrincipal calls them.
  const asApp = async (email: string, scope: string, fn: string, target: string) => {
    const [who] = await stack.adminSql`select id from principals where email = ${email}`;
    const scopeId = await workspaceId(scope);
    const targetId = await workspaceId(target);
    return stack.adminSql
      .begin(async (sql) => {
        await sql`set local role onebrain_app`;
        await sql`select set_config('app.workspace_id', ${scopeId}, true),
                         set_config('app.principal_id', ${who?.id}, true),
                         set_config('app.acts_as', ${who?.id}, true)`;
        await sql`select ${sql(fn)}(${targetId}::uuid)`;
        return 'ok';
      })
      .catch((error: { code?: string }) => error.code);
  };

  it('refuse anyone but an admin of the current workspace', async () => {
    for (const fn of ['revoke_workspace_key', 'delete_workspace', 'request_workspace_delete']) {
      expect(await asApp('editor@test', 'kenso', fn, 'kenso'), fn).toBe('OB403');
      expect(await asApp('admin@test', 'kenso', fn, 'other'), fn).toBe('OB403');
    }
    expect((await call(admin, 'kenso', 'GET', 'files?path=notes/one.md')).status).toBe(200);
  });

  it('give the worker only the delete that reads the mark, and no role the delete itself', async () => {
    const kenso = await workspaceId('kenso');
    const asRole = (role: string, fn: string) =>
      stack.adminSql
        .begin(async (sql) => {
          await sql.unsafe(`set local role ${role}`);
          await sql`select set_config('app.workspace_id', ${kenso}, true)`;
          await sql`select ${sql(fn)}(${kenso}::uuid)`;
          return 'ok';
        })
        .catch((error: { code?: string }) => error.code);
    for (const [role, fn] of [
      ['onebrain_app', 'delete_workspace_rows'],
      ['onebrain_app', 'delete_requested_workspace'],
      ['onebrain_worker', 'delete_workspace_rows'],
      ['onebrain_worker', 'delete_workspace'],
      ['onebrain_worker', 'request_workspace_delete'],
    ]) {
      expect(await asRole(role as string, fn as string), `${role} ${fn}`).toBe('42501');
    }
    expect((await call(admin, 'kenso', 'GET', 'files?path=notes/one.md')).status).toBe(200);
  });
});

describe('PATCH /v1/workspaces/{workspace}', () => {
  const capture = async (text: string) => {
    const form = new FormData();
    form.append('kind', 'session');
    form.append('content', new Blob([text], { type: 'text/plain' }), 'session.jsonl');
    const response = await fetch(`${stack.url}/v1/workspaces/kenso/sources`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${admin}` },
      body: form,
    });
    expect(response.status).toBe(201);
    return (await response.json()) as { folder: string | null; visibility: string };
  };
  const setFolder = (token: string, captureFolder: string | null) =>
    call(token, 'kenso', 'PATCH', '', { captureFolder });

  it('is for a workspace admin only, and takes a shared path only', async () => {
    expect((await setFolder(editor, 'captures')).status).toBe(403);
    expect((await setFolder(admin, 'me/captures')).status).toBe(400);
    expect((await setFolder(admin, '/')).status).toBe(400);
  });

  it('sets the folder a captured session lands in, and null clears it', async () => {
    expect((await call(admin, 'kenso', 'POST', 'folders', { path: 'captures' })).status).toBe(201);
    const set = await setFolder(admin, '/captures/');
    expect(set.status).toBe(200);
    expect(await set.json()).toMatchObject({ slug: 'kenso', captureFolder: 'captures' });
    expect(await capture('A captured session')).toMatchObject({
      folder: 'captures',
      visibility: 'workspace',
    });
    const cleared = await setFolder(admin, null);
    expect(await cleared.json()).toMatchObject({ captureFolder: null });
    expect(await capture('Another captured session')).toMatchObject({
      folder: null,
      visibility: 'private',
    });
    const events = await stack.adminSql`select detail from audit_events
      where action = 'workspace.update' and workspace_id = ${await workspaceId('kenso')} order by seq`;
    expect(events.map((event) => event.detail)).toEqual([
      { captureFolder: true },
      { captureFolder: false },
    ]);
  });
});

describe('DELETE /v1/workspaces/{workspace}', () => {
  const tables = [
    'workspace_members',
    'groups',
    'group_members',
    'agent_keys',
    'nodes',
    'file_versions',
    'skill_versions',
    'grants',
    'source_items',
    'memories',
    'improvements',
    'chunks',
    'chunk_embeddings',
    'workspace_keys',
    'audit_events',
  ];

  it('is for a workspace admin only', async () => {
    expect((await call(editor, 'kenso', 'DELETE', '')).status).toBe(403);
    expect((await call(admin, 'kenso', 'GET', 'files?path=notes/one.md')).status).toBe(200);
  });

  // DEV-17155: the delete ran in the request, minutes for a large workspace, past a proxy's request
  // limit. Now the request answers 202 and the worker's workspace-delete job removes it.
  it('answers 202 at once; the job then removes the workspace, its agents and everything in it, and keeps the people', async () => {
    // An agent that owns a folder: owner_principal_id has no cascade, so delete_workspace must
    // remove the rows that point at the agent before the agent.
    await stack.bootstrap('Gone', 'gone@test', 'gone');
    const gone = await stack.token('gone@test');
    const bye = { path: 'notes/bye.md', body: 'Short-lived', baseVersion: 0 };
    expect((await call(gone, 'gone', 'PUT', 'files', bye)).status).toBe(200);
    await seedChunk('gone');
    const id = await workspaceId('gone');
    await stack.adminSql`update principals set current_workspace_id = ${id} where email = 'gone@test'`;
    const [bot] = await stack.adminSql`
      insert into principals (kind, display_name, workspace_id, owner_kind)
      values ('agent', 'gone-bot', ${id}, 'workspace') returning id`;
    await stack.adminSql`
      insert into nodes (workspace_id, kind, name, path, owner_principal_id, access, write_policy)
      values (${id}, 'folder', 'bot-notes', 'bot-notes', ${bot?.id}, 'open', 'inherit')`;
    // A second member, who does not delete it.
    const [ed] = await stack.adminSql`select id from principals where email = 'editor@test'`;
    await stack.adminSql`
      insert into workspace_members (workspace_id, principal_id, role)
      values (${id}, ${ed?.id}, 'editor')`;
    const pick = (token: string) =>
      fetch(`${stack.url}/v1/me/workspace`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ workspace: 'gone' }),
      });
    const listed = async (token: string) => {
      const me = await fetch(`${stack.url}/v1/me`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      return ((await me.json()) as { workspaces: { slug: string }[] }).workspaces.map(
        (w) => w.slug,
      );
    };
    expect(await listed(editor)).toContain('gone');
    expect((await pick(editor)).status).toBe(200);

    const deleting = await call(gone, 'gone', 'DELETE', '');
    expect(deleting.status).toBe(202);
    expect(await deleting.json()).toEqual({ state: 'deleting' });

    // Before the job runs: the rows are there, but the key is revoked so nothing in them can be
    // read, the workspace is out of /v1/me and is nobody's current workspace any more.
    expect(await count('nodes', 'gone')).toBeGreaterThan(0);
    expect((await call(gone, 'gone', 'GET', 'files?path=notes/bye.md')).status).toBe(423);
    const me = await fetch(`${stack.url}/v1/me`, { headers: { Authorization: `Bearer ${gone}` } });
    const body = (await me.json()) as { workspaces: { slug: string }[]; currentWorkspace: unknown };
    expect(body.workspaces.map((w) => w.slug)).not.toContain('gone');
    expect(body.currentWorkspace).toBeNull();
    // DEV-19275: every list of its members' workspaces leaves it out at once, the other member's
    // too, and nobody can pick it again as their current workspace (the CLI's `workspace use`).
    for (const token of [gone, editor]) {
      expect(await listed(token)).not.toContain('gone');
      expect((await pick(token)).status).toBe(404);
    }
    const [current] = await stack.adminSql`
      select count(*)::int as n from principals where current_workspace_id = ${id}`;
    expect(current?.n).toBe(0);
    // The caller looks for the end at GET workspace: still there until the job has run.
    expect((await call(gone, 'gone', 'GET', '')).status).toBe(200);
    // A retry answers the same; its job finds the workspace gone and does nothing.
    expect((await call(gone, 'gone', 'DELETE', '')).status).toBe(202);

    await stack.runJobs();

    for (const table of tables) {
      const [row] = await stack.adminSql`
        select count(*)::int as n from ${stack.adminSql(table)} where workspace_id = ${id}`;
      expect(row?.n, table).toBe(0);
    }
    const [left] = await stack.adminSql`
      select (select count(*)::int from workspaces where id = ${id}) as workspaces,
             (select count(*)::int from principals where kind = 'agent' and workspace_id = ${id}) as agents,
             (select count(*)::int from principals where id = ${bot?.id}) as bot`;
    expect(left).toMatchObject({ workspaces: 0, agents: 0, bot: 0 });
    const [person] = await stack.adminSql`
      select current_workspace_id from principals where email = 'gone@test'`;
    expect(person).toBeDefined();
    expect(person?.current_workspace_id).toBeNull();
    expect((await call(gone, 'gone', 'GET', '')).status).toBe(404);
    expect((await call(gone, 'gone', 'GET', 'files?path=notes/bye.md')).status).toBe(404);
    expect((await call(admin, 'kenso', 'GET', 'files?path=notes/one.md')).status).toBe(200);
  });

  // DEV-19510: the slug stayed the old workspace's until the job removed its row, minutes, or
  // hours when the delete keeps failing, so creating a workspace with it answered 409.
  it('frees the slug at the request: a new workspace takes it before the job runs, and the job removes only the old one', async () => {
    const { organizationId } = await stack.bootstrap('Reuse', 'reuse@test', 'reuse');
    const reuse = await stack.token('reuse@test');
    const old = { path: 'notes/old.md', body: 'Old', baseVersion: 0 };
    expect((await call(reuse, 'reuse', 'PUT', 'files', old)).status).toBe(200);
    const oldId = await workspaceId('reuse');
    // A member of the old workspace only.
    const [ed] = await stack.adminSql`select id from principals where email = 'editor@test'`;
    await stack.adminSql`
      insert into workspace_members (workspace_id, principal_id, role)
      values (${oldId}, ${ed?.id}, 'editor')`;
    expect((await call(reuse, 'reuse', 'DELETE', '')).status).toBe(202);

    const create = (name: string) =>
      stack.api(reuse).POST('/v1/organizations/{organization}/workspaces', {
        params: { path: { organization: organizationId } },
        body: { name, slug: 'reuse' },
      });
    const created = await create('Reuse again');
    expect(created.response.status).toBe(201);
    const newId = created.data?.id;
    expect(newId).toBeDefined();
    expect(newId).not.toBe(oldId);
    // Unique among the live workspaces still.
    expect((await create('Reuse thrice')).response.status).toBe(409);
    const slugged = async () =>
      (
        await stack.adminSql`select id from workspaces where slug = 'reuse' order by created_at`
      ).map((row) => row.id);
    expect(await slugged()).toEqual([oldId, newId]);

    const idAt = async (token: string) => {
      const response = await call(token, 'reuse', 'GET', '');
      return response.status === 200 ? ((await response.json()) as { id: string }).id : null;
    };
    // For a member of both the slug names the live one; the old one's own member still reaches
    // it there until it is gone (DEV-19275).
    expect(await idAt(reuse)).toBe(newId);
    expect(await idAt(editor)).toBe(oldId);
    const me = await fetch(`${stack.url}/v1/me`, { headers: { Authorization: `Bearer ${reuse}` } });
    const body = (await me.json()) as { workspaces: { id: string; slug: string }[] };
    expect(body.workspaces.filter((w) => w.slug === 'reuse').map((w) => w.id)).toEqual([newId]);
    expect((await call(reuse, 'reuse', 'GET', 'files?path=notes/old.md')).status).toBe(404);

    await stack.runJobs();

    expect(await slugged()).toEqual([newId]);
    const [key] = await stack.adminSql`
      select state from workspace_keys where workspace_id = ${newId ?? null}`;
    expect(key?.state).toBe('active');
    expect(await idAt(reuse)).toBe(newId);
    expect(await idAt(editor)).toBeNull();
  });

  it('the job deletes nothing in a workspace no admin asked to delete', async () => {
    // A job names a workspace, and anyone who can send one can name any workspace.
    const db = createDb(stack.workerUrl, { max: 1 });
    try {
      expect(await runWorkspaceDelete(db, await workspaceId('kenso'))).toBe(false);
    } finally {
      await closeDb(db);
    }
    expect(await count('nodes', 'kenso')).toBeGreaterThan(0);
    expect((await call(admin, 'kenso', 'GET', 'files?path=notes/one.md')).status).toBe(200);
  });
});
