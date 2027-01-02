import { createHash } from 'node:crypto';
import { log } from '@onebrain/core';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { redactionThreads } from '../../../packages/domain/src/redaction/async.ts';
import { type Stack, startStack } from './acceptance/helpers.ts';

// The real redaction rules are another task's work. This stand-in proves the text is
// redacted before it is hashed, encrypted and audited.
const redactSpy = vi.hoisted(() =>
  vi.fn((text: string) =>
    text.includes('sk_live_TESTKEY')
      ? { text: text.replaceAll('sk_live_TESTKEY', '[redacted:secret]'), found: { secret: 1 } }
      : { text, found: {} },
  ),
);
vi.mock('../../../packages/domain/src/redaction/index.ts', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  redact: redactSpy,
}));

type SourceBody = {
  id: string;
  kind: string;
  folder: string | null;
  visibility: string;
  contentHash: string;
  duplicate: boolean;
  error?: { code: string };
};

let stack: Stack;
let admin: string;

beforeAll(async () => {
  stack = await startStack();
  await stack.bootstrap('Kenso', 'admin@test', 'kenso');
  admin = await stack.token('admin@test');
  // PUT files creates missing parent folders: `calls` and `captures` shared, `me` private to admin@test.
  for (const file of [
    { path: 'calls/readme.md' },
    { path: 'captures/readme.md' },
    { path: 'me/readme.md', visibility: 'private' },
  ]) {
    const response = await fetch(`${stack.url}/v1/workspaces/kenso/files`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${admin}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...file, body: 'Folder marker', baseVersion: 0 }),
    });
    expect(response.status).toBe(200);
  }
});

afterAll(() => stack?.stop());

async function upload(fields: Record<string, string>, content: string, token = admin) {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) {
    form.append(key, value);
  }
  form.append('content', new Blob([content], { type: 'text/plain' }), 'session.jsonl');
  const response = await fetch(`${stack.url}/v1/workspaces/kenso/sources`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    body: form,
  });
  return { status: response.status, body: (await response.json()) as SourceBody };
}

const row = async (id: string) =>
  (await stack.adminSql`select * from source_items where id = ${id}`)[0];

describe('storing a source', () => {
  it('stores a session in the named folder, encrypted, and answers 201', async () => {
    const text = 'Call with Acme about the renewal';
    const { status, body } = await upload({ kind: 'session', folder: 'calls' }, text);
    expect(status).toBe(201);
    expect(body).toMatchObject({
      kind: 'session',
      folder: 'calls',
      visibility: 'workspace',
      duplicate: false,
    });
    expect(body.contentHash).toMatch(/^[0-9a-f]{64}$/);
    // Keyed (hashField): not the plain SHA-256 of what was hashed.
    const [folder] = await stack.adminSql`select id from nodes where path = 'calls'`;
    expect(body.contentHash).not.toBe(
      createHash('sha256').update(`folder:${folder?.id}\n${text}`).digest('hex'),
    );
    const stored = await row(body.id);
    expect(Buffer.from(stored?.content_enc).toString('utf8')).not.toContain('Acme');
    expect(stored?.owner_principal_id).toBeNull();
  });

  it('answers 200 with duplicate: true and the same id when the same content comes again', async () => {
    const first = await upload({ kind: 'session', folder: 'calls' }, 'Retried upload body');
    const again = await upload({ kind: 'session', folder: 'calls' }, 'Retried upload body');
    expect([first.status, again.status]).toEqual([201, 200]);
    expect(again.body).toMatchObject({ id: first.body.id, duplicate: true });
    const [count] = await stack.adminSql`
      select count(*)::int as n from source_items where content_hash = ${first.body.contentHash}`;
    expect(count?.n).toBe(1);
    // The hash covers the destination: the same text in another folder is another row.
    const elsewhere = await upload({ kind: 'session', folder: 'captures' }, 'Retried upload body');
    expect(elsewhere.status).toBe(201);
    expect(elsewhere.body.id).not.toBe(first.body.id);
  });

  it("stores a session in the caller's own me folder as private", async () => {
    const { status, body } = await upload({ kind: 'session', folder: 'me' }, 'Notes to self');
    expect(status).toBe(201);
    expect(body).toMatchObject({ folder: 'me', visibility: 'private' });
  });
});

describe('where a source lands', () => {
  const setCaptureFolder = (path: string | null) =>
    stack.adminSql`update workspaces set capture_folder = ${path} where slug = 'kenso'`;

  it('puts a session without a folder in the workspace capture folder', async () => {
    await setCaptureFolder('captures');
    const { status, body } = await upload({ kind: 'session' }, 'Session for the capture folder');
    expect(status).toBe(201);
    expect(body).toMatchObject({ folder: 'captures', visibility: 'workspace' });
  });

  it('keeps a session private to the caller when there is no capture folder', async () => {
    await setCaptureFolder(null);
    const { body } = await upload({ kind: 'session' }, 'Session with nowhere to go');
    expect(body).toMatchObject({ folder: null, visibility: 'private' });
    const [me] = await stack.adminSql`select id from principals where email = 'admin@test'`;
    const stored = await row(body.id);
    expect(stored?.owner_principal_id).toBe(me?.id);
    expect(stored?.folder_node_id).toBeNull();
  });

  it('keeps a session private when the capture folder does not exist', async () => {
    await setCaptureFolder('no-such-folder');
    const { body } = await upload({ kind: 'session' }, 'Session for a missing capture folder');
    expect(body).toMatchObject({ folder: null, visibility: 'private' });
  });

  it('ignores the capture folder for an upload', async () => {
    await setCaptureFolder('captures');
    const { body } = await upload({ kind: 'upload' }, 'An uploaded document');
    expect(body).toMatchObject({ kind: 'upload', folder: null, visibility: 'private' });
  });

  it('answers 404 for a named folder that does not exist', async () => {
    const { status, body } = await upload({ kind: 'session', folder: 'nowhere' }, 'Lost session');
    expect(status).toBe(404);
    expect(body.error?.code).toBe('not_found');
  });
});

// The session-end hook sends visibility private unless the person chose to share captures.
describe('a capture the person keeps private', () => {
  const setCaptureFolder = (path: string | null) =>
    stack.adminSql`update workspaces set capture_folder = ${path} where slug = 'kenso'`;
  const idOf = async (email: string) =>
    (await stack.adminSql`select id from principals where email = ${email}`)[0]?.id;

  it('stays private with a capture folder set, and lands in the folder without visibility', async () => {
    await setCaptureFolder('captures');
    const kept = await upload(
      { kind: 'session', visibility: 'private', externalRef: 'claude-code:s1' },
      'Hook capture that stays mine',
    );
    expect(kept.status).toBe(201);
    expect(kept.body).toMatchObject({ folder: null, visibility: 'private' });
    const stored = await row(kept.body.id);
    expect(stored?.folder_node_id).toBeNull();
    expect(stored?.owner_principal_id).toBe(await idOf('admin@test'));
    const shared = await upload({ kind: 'session' }, 'Hook capture shared on purpose');
    expect(shared.body).toMatchObject({ folder: 'captures', visibility: 'workspace' });
  });

  it('answers 400 for a folder together with visibility private', async () => {
    const { status, body } = await upload(
      { kind: 'session', folder: 'calls', visibility: 'private' },
      'Both at once',
    );
    expect(status).toBe(400);
    expect(body.error?.code).toBe('invalid_request');
  });

  it('falls back to private when the caller can read the capture folder but not write it', async () => {
    const [ws] = await stack.adminSql`select id from workspaces where slug = 'kenso'`;
    const [viewer] = await stack.adminSql`
      insert into principals (kind, email, display_name) values ('user', 'v@test', 'v@test') returning id`;
    await stack.adminSql`
      insert into workspace_members (workspace_id, principal_id, role) values (${ws?.id}, ${viewer?.id}, 'viewer')`;
    await setCaptureFolder('captures');
    const { status, body } = await upload(
      { kind: 'session' },
      'A viewer session',
      await stack.token('v@test'),
    );
    expect(status).toBe(201);
    expect(body).toMatchObject({ folder: null, visibility: 'private' });
    expect((await row(body.id))?.owner_principal_id).toBe(viewer?.id);
  });

  it('answers 400 to a workspace agent asking for private, as before', async () => {
    const api = stack.api(admin);
    const kenso = { params: { path: { workspace: 'kenso' } } };
    const agent = await api.POST('/v1/workspaces/{workspace}/agents', {
      ...kenso,
      body: { name: 'w-bot' },
    });
    const key = await api.POST('/v1/workspaces/{workspace}/agents/{id}/keys', {
      params: { path: { workspace: 'kenso', id: agent.data?.id ?? '' } },
      body: {},
    });
    expect(key.response.status).toBe(201);
    const { status, body } = await upload(
      { kind: 'session', visibility: 'private' },
      'A workspace agent session',
      key.data?.key ?? '',
    );
    expect(status).toBe(400);
    expect(body.error?.code).toBe('invalid_request');
  });
});

describe('validation, redaction and audit', () => {
  it('refuses kinds that other operations create, and empty content', async () => {
    for (const kind of ['agent_save', 'import', 'chat']) {
      const { status, body } = await upload({ kind, folder: 'calls' }, 'Some text');
      expect(status).toBe(400);
      expect(body.error?.code).toBe('invalid_request');
    }
    expect((await upload({ kind: 'session', folder: 'calls' }, '   ')).status).toBe(400);
  });

  it('redacts before hashing and storing, and audits kinds and counts only', async () => {
    const raw = 'Deploy key is sk_live_TESTKEY';
    const { status, body } = await upload({ kind: 'session', folder: 'calls' }, raw);
    expect(status).toBe(201);
    // With the tool-output rules a source takes (DEV-14127).
    expect(redactSpy).toHaveBeenCalledWith(raw, { toolOutput: true });
    // The hash was taken of the redacted text, so sending that text finds the same row.
    const again = await upload(
      { kind: 'session', folder: 'calls' },
      'Deploy key is [redacted:secret]',
    );
    expect(again.body).toMatchObject({ id: body.id, duplicate: true });
    const [event] = await stack.adminSql`
      select detail from audit_events
      where action = 'source.create' and resource_id = ${body.id} order by seq limit 1`;
    expect(event?.detail).toMatchObject({
      kind: 'session',
      duplicate: false,
      redacted: { secret: 1 },
    });
    expect(JSON.stringify(event?.detail)).not.toContain('Deploy');
  });
});

// DEV-13721. A session uploader times out after 120 seconds and sends again. The request it gave
// up on kept its redaction thread, or its place in the line for one, so the line only grew.
describe('an upload whose client leaves', () => {
  /** Waits until `check` holds, or fails after 20 seconds. */
  async function until(check: () => boolean): Promise<void> {
    const deadline = Date.now() + 20_000;
    while (!check()) {
      if (Date.now() > deadline) throw new Error('Timed out waiting');
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }

  it('stops its redaction thread, stores nothing and logs no error', async () => {
    const info = vi.spyOn(log, 'info');
    const error = vi.spyOn(log, 'error');
    const count = async () =>
      (await stack.adminSql`select count(*)::int as n from source_items`)[0]?.n as number;
    const stored = await count();
    const started = redactionThreads().started;
    // Long enough to go to a thread, and to take it seconds: lines of a session with an address each.
    const content = Array.from(
      { length: 40_000 },
      (_, i) => `{"type":"user","message":{"content":"step ${i}: mail dev${i}@example.com"}}\n`,
    ).join('');
    const form = new FormData();
    form.append('kind', 'session');
    form.append('content', new Blob([content], { type: 'text/plain' }), 'session.jsonl');
    const client = new AbortController();
    const sent = fetch(`${stack.url}/v1/workspaces/kenso/sources`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${admin}` },
      body: form,
      signal: client.signal,
    });
    // The API read the whole body and started redacting it on a thread.
    await until(() => redactionThreads().started === started + 1);

    client.abort();
    await expect(sent).rejects.toMatchObject({ name: 'AbortError' });
    await until(() => redactionThreads().running === 0);
    await until(() =>
      info.mock.calls.some(([message]) => message === 'The client closed the request'),
    );
    expect(error).not.toHaveBeenCalled();
    expect(await count()).toBe(stored);
    info.mockRestore();
    error.mockRestore();
  }, 60_000);
});
