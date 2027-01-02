import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Stack, startStack } from './helpers.ts';

const BODY = '# Acme\nRenewal is in March. Pricing tier: Growth.';
const PATH = 'clients/acme/overview.md';
const files = '/v1/workspaces/{workspace}/files' as const;
const kenso = { path: { workspace: 'kenso' } };

let stack: Stack;
let ADMIN: string;
let A: string;
let B: string;

beforeAll(async () => {
  stack = await startStack();
  ADMIN = await stack.token('admin@test');
  A = await stack.token('a@test');
  B = await stack.token('b@test');
});
afterAll(() => stack?.stop());

const put = (
  token: string,
  body: { path: string; body: string; baseVersion: number; visibility?: 'workspace' | 'private' },
) => stack.api(token).PUT(files, { params: kenso, body });
const get = (token: string, path: string, version?: number) =>
  stack
    .api(token)
    .GET(files, { params: { ...kenso, query: { path, ...(version ? { version } : {}) } } });

describe('step 1: bootstrap', () => {
  it('creates the organization and prints its id, and a first workspace', async () => {
    const { organizationId } = await stack.bootstrap('Kenso', 'admin@test', 'kenso');
    expect(organizationId).toMatch(/^[0-9a-f-]{36}$/);
    // Until the members route exists (task 05), a@test is added the way an admin would: by email.
    await stack.adminSql`
      with a as (insert into principals (kind, display_name, email) values ('user', 'A', 'a@test') returning id)
      insert into workspace_members (workspace_id, principal_id, role)
      select w.id, a.id, 'editor' from workspaces w, a where w.slug = 'kenso'`;
  });
});

describe('sign-in', () => {
  it('answers 401 without a token and with a token the issuer did not sign', async () => {
    const none = await fetch(`${stack.url}/v1/workspaces/kenso/files?path=${PATH}`);
    const forged = await get(`${A.slice(0, -8)}AAAAAAAA`, PATH);
    expect([none.status, forged.response.status]).toEqual([401, 401]);
    expect(forged.error).toMatchObject({ error: { code: 'unauthorized' } });
  });

  it('answers 403 not_invited for a person no admin has added', async () => {
    const { response, error } = await get(B, PATH);
    expect(response.status).toBe(403);
    expect(error).toMatchObject({ error: { code: 'not_invited' } });
  });

  it('answers 404 for a workspace the person does not belong to', async () => {
    const { response } = await stack
      .api(A)
      .GET(files, { params: { path: { workspace: 'other' }, query: { path: PATH } } });
    expect(response.status).toBe(404);
  });

  it('claims the invited principal on first sign-in and keeps the subject', async () => {
    await get(A, PATH);
    const [row] = await stack.adminSql`select subject from principals where email = 'a@test'`;
    expect(row?.subject).toBe('test|a@test');
  });

  it('answers 403 not_invited to a deleted person, claimed before or not', async () => {
    await stack.adminSql`
      with gone as (
        insert into principals (kind, display_name, email, deleted_at)
        values ('user', 'Gone', 'gone@test', now()) returning id)
      insert into workspace_members (workspace_id, principal_id, role)
      select w.id, gone.id, 'editor' from workspaces w, gone where w.slug = 'kenso'`;
    const unclaimed = await get(await stack.token('gone@test'), PATH);
    await stack.adminSql`update principals set deleted_at = now() where email = 'a@test'`;
    try {
      const claimed = await get(A, PATH);
      expect([unclaimed.response.status, claimed.response.status]).toEqual([403, 403]);
      expect(claimed.error).toMatchObject({ error: { code: 'not_invited' } });
    } finally {
      await stack.adminSql`update principals set deleted_at = null where email = 'a@test'`;
    }
  });
});

describe('step 3: write as a person', () => {
  it('PUT files returns 200 with version 1', async () => {
    const { response, data } = await put(A, { path: PATH, body: BODY, baseVersion: 0 });
    expect(response.status).toBe(200);
    expect(data).toMatchObject({
      path: PATH,
      version: 1,
      body: BODY,
      visibility: 'workspace',
      changeKind: 'create',
      author: { displayName: 'A' },
      onBehalfOf: null,
    });
  });

  it('GET files returns the body, to the admin too', async () => {
    const mine = await get(A, PATH);
    const admins = await get(ADMIN, PATH);
    expect(mine.data).toMatchObject({ path: PATH, version: 1, body: BODY });
    expect(admins.data?.body).toBe(BODY);
  });

  it('answers 404 for a path with no file and 400 for a path that is not one', async () => {
    const missing = await get(A, 'clients/acme/none.md');
    const folder = await get(A, 'clients/acme');
    const bad = await put(A, { path: '../etc/passwd', body: 'x', baseVersion: 0 });
    expect([missing.response.status, folder.response.status, bad.response.status]).toEqual([
      404, 404, 400,
    ]);
  });
});

describe('step 5: stale write', () => {
  it('PUT files with baseVersion 0 on the same path returns 409 with currentVersion 1', async () => {
    const { response, error } = await put(A, { path: PATH, body: 'overwrite', baseVersion: 0 });
    expect(response.status).toBe(409);
    expect(error).toMatchObject({ error: { code: 'conflict', currentVersion: 1 } });
  });

  it('a write on the current version makes version 2, and version 1 stays readable', async () => {
    const next = await put(A, { path: PATH, body: BODY.replace('March', 'May'), baseVersion: 1 });
    expect(next.data).toMatchObject({ version: 2, changeKind: 'edit' });
    expect((await get(A, PATH)).data?.body).toContain('May');
    expect((await get(A, PATH, 1)).data?.body).toBe(BODY);
  });
});

describe('what is stored', () => {
  it('holds no plaintext in file_versions', async () => {
    const rows = await stack.adminSql`select body_enc, body_hash from file_versions`;
    expect(rows.length).toBe(2);
    for (const row of rows) {
      expect((row.body_enc as Buffer).includes('Renewal')).toBe(false);
      expect((row.body_enc as Buffer).includes('Pricing')).toBe(false);
    }
  });

  it('records one audit event per call, chained, with ids and counts only', async () => {
    const rows = await stack.adminSql`
      select seq, action, resource_kind, outcome, detail, prev_hash, hash, actor_principal_id, request_id
      from audit_events order by seq`;
    expect(rows.filter((row) => row.action === 'file.write').length).toBe(2);
    expect(rows.filter((row) => row.action === 'file.read').length).toBeGreaterThanOrEqual(4);
    expect(rows.map((row) => Number(row.seq))).toEqual(rows.map((_, index) => index + 1));
    rows.forEach((row, index) => {
      expect(row.prev_hash).toBe(index === 0 ? '' : rows[index - 1]?.hash);
    });
    expect(JSON.stringify(rows)).not.toMatch(/Renewal|Pricing|Acme/);
    expect(rows.find((row) => row.action === 'file.write')?.detail).toEqual({
      version: 1,
      changeKind: 'create',
    });
  });

  it('created the folders as open workspace folders and queued a chunk job per version', async () => {
    const folders = await stack.adminSql`
      select path, kind, access, write_policy, visibility from nodes where kind = 'folder' order by path`;
    expect(folders.map((row) => ({ ...row }))).toEqual([
      {
        path: 'clients',
        kind: 'folder',
        access: 'open',
        write_policy: 'inherit',
        visibility: 'workspace',
      },
      {
        path: 'clients/acme',
        kind: 'folder',
        access: 'open',
        write_policy: 'inherit',
        visibility: 'workspace',
      },
      // Every new workspace has it, for the sessions people share.
      {
        path: 'sessions',
        kind: 'folder',
        access: 'open',
        write_policy: 'inherit',
        visibility: 'workspace',
      },
    ]);
    await expect(stack.runJobs()).resolves.toBeUndefined();
  });
});

describe('a revoked key', () => {
  it('makes reads answer 423 key_revoked at once', async () => {
    await stack.adminSql`update workspace_keys set state = 'revoked'`;
    const { response, error } = await get(A, PATH);
    expect(response.status).toBe(423);
    expect(error).toMatchObject({ error: { code: 'key_revoked' } });
  });
});
