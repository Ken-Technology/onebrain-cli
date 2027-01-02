// Web wiring, Stage 3 (web 67): GET files/original. Anyone who can read a file downloads the
// bytes that were uploaded for it, byte for byte, and always as an attachment of type
// application/octet-stream: the API serves the web app from the same origin, so a member's upload
// is never rendered there. HTTP and SQL only, so it runs in process and against the built image.
// The image's originals directory outlives this file's database, so nothing here counts stored
// files.
import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DOCX, PDF } from '../../../../packages/domain/test/originals/bytes.ts';
import { type Reply, rest, runCli, type Stack, setupKenso, startStack } from './helpers.ts';

const PLAN = 'notes/plan.pdf';
// A second, different PDF: the first one with a tail.
const SECOND_PDF = Buffer.concat([PDF, Buffer.from('\n%more')]);
const q = encodeURIComponent;
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

describe("90. A reader downloads a file's original, always as an attachment (web 67)", () => {
  let stack: Stack;
  let admin = '';
  let a = '';
  let b = '';
  let viewer = '';
  let agentKey = '';
  let notesKey = '';

  beforeAll(async () => {
    stack = await startStack();
    ({ admin, a, b } = await setupKenso(stack));
    const added = await runCli(stack, ['admin', 'members', 'add', 'v@test', '--role', 'viewer'], {
      token: admin,
    });
    if (added.code !== 0) throw new Error(`members add: ${added.stderr}`);
    viewer = await stack.token('v@test');
    const agent = await rest(stack, a).post('agents', { name: 'a-claude', owner: 'a@test' });
    if (agent.status !== 201) throw new Error(`agent: ${JSON.stringify(agent.body)}`);
    const key = async (input: Record<string, unknown>) => {
      const reply = await rest(stack, a).post(`agents/${agent.body.id}/keys`, input);
      if (reply.status !== 201) throw new Error(`key: ${JSON.stringify(reply.body)}`);
      return reply.body.key as string;
    };
    agentKey = await key({});
    notesKey = await key({ pathPrefix: 'notes' });
  });
  afterAll(() => stack?.stop());

  const upload = async (
    token: string | null,
    input: { path: string; baseVersion?: number; bytes: Uint8Array },
  ): Promise<Reply> => {
    const form = new FormData();
    form.append('path', input.path);
    form.append('baseVersion', String(input.baseVersion ?? 0));
    form.append('body', 'Quarterly plan');
    form.append('file', new File([input.bytes], 'upload', { type: 'application/octet-stream' }));
    const response = await fetch(`${stack.url}/v1/workspaces/kenso/files/original`, {
      method: 'PUT',
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      body: form,
    });
    return { status: response.status, body: await response.json(), headers: response.headers };
  };
  const uploaded = async (path: string, bytes: Uint8Array, baseVersion = 0) => {
    const put = await upload(a, { path, bytes, baseVersion });
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    return put.body;
  };
  /** The download, read as bytes: rest() in helpers.ts reads text. */
  const download = async (token: string | null, query: string) => {
    const response = await fetch(`${stack.url}/v1/workspaces/kenso/files/original?${query}`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    return {
      status: response.status,
      headers: response.headers,
      bytes: new Uint8Array(await response.arrayBuffer()),
    };
  };
  const json = (reply: { bytes: Uint8Array }) =>
    JSON.parse(Buffer.from(reply.bytes).toString('utf8'));
  const refusal = (reply: { status: number; bytes: Uint8Array }) => [
    reply.status,
    json(reply).error?.code,
  ];
  /** Each header of a download, as the reply carries it. */
  const headersOf = (reply: { headers: Headers }) => ({
    type: reply.headers.get('content-type'),
    disposition: reply.headers.get('content-disposition'),
    sniff: reply.headers.get('x-content-type-options'),
    cache: reply.headers.get('cache-control'),
    length: reply.headers.get('content-length'),
  });

  it('GET files/original: the uploaded bytes come back whole, as an attachment that no browser renders', async () => {
    await uploaded(PLAN, PDF);
    const reply = await download(a, `path=${q(PLAN)}`);
    expect(reply.status).toBe(200);
    expect(sha(reply.bytes)).toBe(sha(PDF));
    expect(reply.bytes.byteLength).toBe(PDF.length);
    expect(headersOf(reply)).toEqual({
      type: 'application/octet-stream',
      disposition: "attachment; filename*=UTF-8''plan.pdf",
      sniff: 'nosniff',
      cache: 'no-store',
      length: String(PDF.length),
    });
  });

  it('serves a Word file as application/octet-stream too, never the stored media type', async () => {
    const put = await uploaded('notes/plan.docx', DOCX);
    expect(put.original.mediaType).toBe(
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    );
    const reply = await download(a, `path=${q('notes/plan.docx')}`);
    expect(reply.status).toBe(200);
    expect(sha(reply.bytes)).toBe(sha(DOCX));
    expect(headersOf(reply)).toEqual({
      type: 'application/octet-stream',
      disposition: "attachment; filename*=UTF-8''plan.docx",
      sniff: 'nosniff',
      cache: 'no-store',
      length: String(DOCX.length),
    });
  });

  it('names the download after the file alone, with every character a path allows', async () => {
    await uploaded('notes/Q3_plan-v2.final.pdf', PDF);
    const reply = await download(a, `path=${q('notes/Q3_plan-v2.final.pdf')}`);
    expect(reply.status).toBe(200);
    // The name alone, without notes/: a path would put folder names in a header.
    expect(reply.headers.get('content-disposition')).toBe(
      "attachment; filename*=UTF-8''Q3_plan-v2.final.pdf",
    );
  });

  it('version picks the original that version had: the newest at or before it', async () => {
    const edited = await rest(stack, a).put('files', {
      path: PLAN,
      body: 'Quarterly plan, edited by hand',
      baseVersion: 1,
    });
    expect(edited.status, JSON.stringify(edited.body)).toBe(200);
    expect(edited.body.version).toBe(2);
    expect((await uploaded(PLAN, SECOND_PDF, 2)).version).toBe(3);

    const at = async (version?: number) => {
      const reply = await download(
        a,
        `path=${q(PLAN)}${version === undefined ? '' : `&version=${version}`}`,
      );
      expect([version, reply.status]).toEqual([version, 200]);
      expect(reply.headers.get('content-length')).toBe(String(reply.bytes.byteLength));
      return sha(reply.bytes);
    };
    expect(await at(1)).toBe(sha(PDF));
    expect(await at(2)).toBe(sha(PDF));
    expect(await at(3)).toBe(sha(SECOND_PDF));
    expect(await at()).toBe(sha(SECOND_PDF));
    expect(refusal(await download(a, `path=${q(PLAN)}&version=9`))).toEqual([404, 'not_found']);
  });

  it('a restored version downloads the bytes of the version it restored', async () => {
    const restored = await rest(stack, a).post('files/restore', { path: PLAN, version: 1 });
    expect(restored.status, JSON.stringify(restored.body)).toBe(200);
    expect(restored.body.version).toBe(4);
    const reply = await download(a, `path=${q(PLAN)}`);
    expect(reply.status).toBe(200);
    expect(sha(reply.bytes)).toBe(sha(PDF));
  });

  it('a viewer and an agent key download what they can read', async () => {
    for (const token of [viewer, agentKey, notesKey]) {
      const reply = await download(token, `path=${q(PLAN)}`);
      expect(reply.status).toBe(200);
      expect(sha(reply.bytes)).toBe(sha(PDF));
      expect(reply.headers.get('content-type')).toBe('application/octet-stream');
    }
  });

  it('a caller without access gets what a missing file gets, and a request with no token 401', async () => {
    await uploaded('clients/acme/plan.pdf', PDF);
    expect((await download(a, `path=${q('clients/acme/plan.pdf')}`)).status).toBe(200);

    const shown = (reply: { bytes: Uint8Array }, typed: string) =>
      JSON.stringify(json(reply)).replaceAll(typed, '<path>');
    const hidden = await download(b, `path=${q('clients/acme/plan.pdf')}`);
    const missing = await download(b, `path=${q('clients/acme/nope.pdf')}`);
    expect(refusal(hidden)).toEqual([404, 'not_found']);
    expect([hidden.status, shown(hidden, 'clients/acme/plan.pdf')]).toEqual([
      missing.status,
      shown(missing, 'clients/acme/nope.pdf'),
    ]);
    // A refusal is JSON, never a download.
    expect(hidden.headers.get('content-type')).toContain('application/json');
    expect(hidden.headers.get('content-disposition')).toBeNull();

    // A key limited to notes/ is refused outside it as on every read.
    expect(refusal(await download(notesKey, `path=${q('clients/acme/plan.pdf')}`))).toEqual([
      403,
      'insufficient_scope',
    ]);
    expect((await download(null, `path=${q(PLAN)}`)).status).toBe(401);
  });

  it('answers 404 for a file with no original and 400 for a query the schema refuses', async () => {
    const put = await rest(stack, a).put('files', {
      path: 'notes/a.md',
      body: 'typed',
      baseVersion: 0,
    });
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    const none = await download(a, `path=${q('notes/a.md')}`);
    expect(refusal(none)).toEqual([404, 'not_found']);
    expect(json(none).error.message).toBe('This file has no original');

    expect((await download(a, '')).status).toBe(400);
    expect((await download(a, `path=${q(PLAN)}&version=0`)).status).toBe(400);
  });

  it('records file.original.read with the version opened and its size, and nothing else', async () => {
    const events = await rest(stack, admin).get('audit?action=file.original.read&limit=100');
    expect(events.status).toBe(200);
    const details: unknown[] = events.body.data.map((event: { detail: unknown }) => event.detail);
    expect(details.length).toBeGreaterThan(0);
    const first = { version: 1, sizeBytes: PDF.length };
    for (const detail of details) {
      expect(Object.keys(detail as object).sort()).toEqual(['sizeBytes', 'version']);
    }
    // version=2 opened the original of version 1, and the restore's row is version 4.
    expect(details).toContainEqual(first);
    expect(details).toContainEqual({ version: 3, sizeBytes: SECOND_PDF.length });
    expect(details).toContainEqual({ version: 4, sizeBytes: PDF.length });
    // No refused download left an event.
    const text = JSON.stringify(events.body.data);
    expect(text).not.toContain('plan.pdf');
    expect(text).not.toContain('notes/');
  });

  // Last: it ends the workspace for every step after it.
  it('a revoked workspace key locks the download as it locks the file', async () => {
    const revoked = await rest(stack, admin).post('key/revoke');
    expect(revoked.status).toBe(200);
    const read = await rest(stack, a).get(`files?path=${q(PLAN)}`);
    expect([read.status, read.body.error.code]).toEqual([423, 'key_revoked']);
    expect(refusal(await download(a, `path=${q(PLAN)}`))).toEqual([423, 'key_revoked']);
    expect(refusal(await download(a, `path=${q('notes/a.md')}`))).toEqual([423, 'key_revoked']);
  });
});
