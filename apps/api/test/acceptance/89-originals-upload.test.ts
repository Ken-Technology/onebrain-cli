// Web wiring, Stage 3 (web 66): PUT files/original. A person uploads the bytes of a pdf, docx,
// xlsx or board file with the text read from them: the text becomes a file version, the bytes an
// original the file routes report in File.original. HTTP and SQL only, so it runs in process and
// against the built image. The image's originals directory outlives this file's database, so
// nothing here counts stored files: it counts its own file_blobs rows.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DOCM, DOCX, PDF, PNG } from '../../../../packages/domain/test/originals/bytes.ts';
import { holdNode } from '../../../../packages/domain/test/tree-invariant.ts';
import { type Reply, rest, runCli, type Stack, setupKenso, startStack } from './helpers.ts';

const PLAN = 'notes/plan.pdf';
const PDF_TYPE = 'application/pdf';
const q = encodeURIComponent;
const skillMd =
  '---\nname: reply-pricing\ndescription: Use when a client asks about pricing.\n---\n# reply-pricing\n';

describe('89. A person uploads a file and its bytes are kept beside the text (web 66)', () => {
  let stack: Stack;
  let admin = '';
  let a = '';
  let b = '';
  let viewer = '';
  let agentKey = '';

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
    const key = await rest(stack, a).post(`agents/${agent.body.id}/keys`, {});
    if (key.status !== 201) throw new Error(`key: ${JSON.stringify(key.body)}`);
    agentKey = key.body.key;
  });
  afterAll(() => stack?.stop());

  const upload = async (
    token: string | null,
    input: {
      path: string;
      baseVersion?: number;
      body?: string;
      bytes: Uint8Array;
      type?: string;
      via?: string;
    },
  ): Promise<Reply> => {
    const form = new FormData();
    form.append('path', input.path);
    form.append('baseVersion', String(input.baseVersion ?? 0));
    form.append('body', input.body ?? 'Quarterly plan');
    form.append(
      'file',
      new File([input.bytes], 'upload', { type: input.type ?? 'application/octet-stream' }),
    );
    const response = await fetch(`${stack.url}/v1/workspaces/kenso/files/original`, {
      method: 'PUT',
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(input.via ? { 'X-OneBrain-Via': input.via } : {}),
      },
      body: form,
    });
    return { status: response.status, body: await response.json(), headers: response.headers };
  };
  const blobCount = async () => {
    const [row] = await stack.adminSql<{ n: number }[]>`select count(*)::int as n from file_blobs`;
    return row?.n;
  };
  /**
   * Resolves once exactly `n` of the API's backends (onebrain_app) wait for a lock: an upload takes
   * its slot before its transaction, so each of them holds one. untilWaiting counts every backend of
   * the database, and on the built image the worker indexes the file's first version meanwhile:
   * its insert of the chunks checks their key against the held row (chunks_node_fk) and waits too.
   */
  const untilUploadsWait = async (n: number) => {
    for (let tries = 0; tries < 800; tries++) {
      const [row] = await stack.adminSql<{ n: number }[]>`
        select count(distinct l.pid)::int as n
          from pg_locks l join pg_stat_activity a on a.pid = l.pid
         where a.datname = current_database() and a.usename = 'onebrain_app' and not l.granted`;
      if (row?.n === n) return;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error(`Not exactly ${n} uploads waited for a lock`);
  };
  const refusal = (reply: Reply) => [
    reply.status,
    reply.body?.error?.code,
    reply.body?.error?.reason,
  ];

  it('PUT files/original: the text is a file version, searchable, and the file reports its original', async () => {
    const put = await upload(a, { path: PLAN, bytes: PDF, type: PDF_TYPE });
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    const original = { version: 1, mediaType: PDF_TYPE, sizeBytes: PDF.length };
    expect(put.body).toMatchObject({
      path: PLAN,
      version: 1,
      body: 'Quarterly plan',
      changeKind: 'create',
      original,
    });

    const read = await rest(stack, a).get(`files?path=${q(PLAN)}`);
    expect(read.status).toBe(200);
    expect(read.body).toMatchObject({ version: 1, body: 'Quarterly plan', original });

    const rows = await stack.adminSql<
      { media_type: string; size_bytes: number; version: number; store_key: string; id: string }[]
    >`select id, media_type, size_bytes, version, store_key from file_blobs`;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ media_type: PDF_TYPE, size_bytes: PDF.length, version: 1 });
    expect(rows[0]?.store_key.endsWith(`/${rows[0]?.id}`)).toBe(true);

    const events = await rest(stack, admin).get('audit?action=file.original.write');
    expect(events.status).toBe(200);
    expect(events.body.data).toHaveLength(1);
    expect(events.body.data[0].detail).toEqual(original);

    await stack.runJobs();
    const found = await rest(stack, a).post('search', { query: 'Quarterly plan', mode: 'words' });
    expect(found.status).toBe(200);
    expect(found.body.data.map((result: { path: string }) => result.path)).toContain(PLAN);
  });

  it('takes the type from the bytes, whatever the part says it is', async () => {
    // A docx sent as text/plain is a docx; a png sent as application/pdf is not a pdf.
    const docx = await upload(a, { path: 'notes/brief.docx', bytes: DOCX, type: 'text/plain' });
    expect(docx.status, JSON.stringify(docx.body)).toBe(200);
    expect(docx.body.original.mediaType).toBe(
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    );
    const png = await upload(a, { path: 'notes/not-a.pdf', bytes: PNG, type: PDF_TYPE });
    expect(refusal(png)).toEqual([400, 'invalid_request', 'type_mismatch']);
  });

  it('refuses what it does not store, each with its reason, and writes nothing', async () => {
    const before = await blobCount();
    const skill = await rest(stack, a).put('files', {
      path: 'skills/reply-pricing/SKILL.md',
      body: skillMd,
      baseVersion: 0,
    });
    expect(skill.status, JSON.stringify(skill.body)).toBe(200);

    expect(refusal(await upload(a, { path: 'notes/a.png', bytes: PNG }))).toEqual([
      400,
      'invalid_request',
      'unsupported_type',
    ]);
    expect(refusal(await upload(a, { path: 'notes/m.docx', bytes: DOCM }))).toEqual([
      400,
      'invalid_request',
      'macro',
    ]);
    expect(refusal(await upload(a, { path: 'skills/reply-pricing/plan.pdf', bytes: PDF }))).toEqual(
      [400, 'invalid_request', 'in_skill'],
    );

    const big = await upload(a, {
      path: 'notes/big.pdf',
      bytes: Buffer.concat([PDF, Buffer.alloc(15_000_001)]),
    });
    expect(refusal(big)).toEqual([413, 'file_too_large', 'original']);
    expect(big.body.error).toMatchObject({
      sizeBytes: PDF.length + 15_000_001,
      maxBytes: 15_000_000,
      limit: 15_000_000,
    });

    const stale = await upload(a, { path: PLAN, bytes: PDF, baseVersion: 0 });
    expect(stale.status).toBe(409);
    expect(stale.body.error).toMatchObject({ code: 'conflict', currentVersion: 1 });

    expect(await blobCount()).toBe(before);
    for (const path of [
      'notes/a.png',
      'notes/m.docx',
      'skills/reply-pricing/plan.pdf',
      'notes/big.pdf',
    ]) {
      expect((await rest(stack, a).get(`files?path=${q(path)}`)).status).toBe(404);
    }
  });

  it('turns away an agent key under any X-OneBrain-Via, a viewer, a caller who cannot see the folder and a request with no token', async () => {
    const before = await blobCount();
    for (const via of [undefined, 'cli', 'rest', 'mcp']) {
      const reply = await upload(agentKey, {
        path: 'notes/agent.pdf',
        bytes: PDF,
        ...(via ? { via } : {}),
      });
      expect([via, reply.status, reply.body.error.code]).toEqual([via, 403, 'forbidden']);
      expect(reply.body.error.message).toBe('Only a person can upload a file, in the app');
    }
    const asViewer = await upload(viewer, { path: 'notes/v.pdf', bytes: PDF });
    expect([asViewer.status, asViewer.body.error.code]).toEqual([403, 'forbidden']);

    // b@test cannot see clients/acme: an upload there answers what their text write answers.
    const hidden = await upload(b, { path: 'clients/acme/plan.pdf', bytes: PDF });
    const text = await rest(stack, b).put('files', {
      path: 'clients/acme/plan.pdf',
      body: 'x',
      baseVersion: 0,
    });
    expect(hidden.status).toBe(404);
    expect([hidden.status, hidden.body.error.code, hidden.body.error.message]).toEqual([
      text.status,
      text.body.error.code,
      text.body.error.message,
    ]);

    const anonymous = await upload(null, { path: 'notes/anonymous.pdf', bytes: PDF });
    expect(anonymous.status).toBe(401);

    expect(await blobCount()).toBe(before);
    for (const path of ['notes/agent.pdf', 'notes/v.pdf', 'notes/anonymous.pdf']) {
      expect((await rest(stack, a).get(`files?path=${q(path)}`)).status).toBe(404);
    }
  });

  it('answers a third upload at once 503 busy with Retry-After: 1 while two hold their slots', async () => {
    const path = 'notes/held.pdf';
    expect((await upload(a, { path, bytes: PDF })).status).toBe(200);
    const [node] = await stack.adminSql<{ id: string }[]>`
      select id from nodes where path = ${path} and deleted_at is null`;
    // Both uploads take their slot, then wait for the file's row, which this test holds.
    const held = await holdNode(stack.adminSql, node?.id as string);
    let two: Promise<Reply[]> | undefined;
    let settled: Reply[] = [];
    try {
      two = Promise.all([
        upload(a, { path, bytes: PDF, baseVersion: 1 }),
        upload(a, { path, bytes: PDF, baseVersion: 1 }),
      ]);
      await untilUploadsWait(2);
      const third = await upload(a, { path: 'notes/third.pdf', bytes: PDF });
      expect(third.status, JSON.stringify(third.body)).toBe(503);
      expect(third.body.error).toMatchObject({
        code: 'busy',
        message: 'Two uploads are already running. Send the request again in a second.',
      });
      expect(third.headers.get('retry-after')).toBe('1');
    } finally {
      await held.release();
      settled = (await two) ?? []; // their slots are free again before the next case
    }
    // One of the two wins; the other was on the same baseVersion.
    expect(settled.map((reply) => reply.status).sort()).toEqual([200, 409]);
    expect((await rest(stack, a).get(`files?path=${q('notes/third.pdf')}`)).status).toBe(404);
  });

  it('a person through the CLI header is still a person', async () => {
    const reply = await upload(a, { path: 'notes/from-cli.pdf', bytes: PDF, via: 'cli' });
    expect(reply.status, JSON.stringify(reply.body)).toBe(200);
    expect(reply.body.original.version).toBe(1);
  });

  it('keeps the line breaks of the text as \\n: the form sends them as \\r\\n', async () => {
    const path = 'notes/lines.pdf';
    const body = 'Quarterly plan\nSecond line\n';
    const put = await upload(a, { path, bytes: PDF, body });
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    expect(put.body.body).toBe(body);
    expect((await rest(stack, a).get(`files?path=${q(path)}`)).body.body).toBe(body);
  });

  it('a text write keeps the older original, and a text restore brings the original along', async () => {
    const edited = await rest(stack, a).put('files', {
      path: PLAN,
      body: 'Quarterly plan, edited by hand',
      baseVersion: 1,
    });
    expect(edited.status, JSON.stringify(edited.body)).toBe(200);
    expect(edited.body.version).toBe(2);
    expect(edited.body.original).toEqual({
      version: 1,
      mediaType: PDF_TYPE,
      sizeBytes: PDF.length,
    });

    const restored = await rest(stack, a).post('files/restore', { path: PLAN, version: 1 });
    expect(restored.status, JSON.stringify(restored.body)).toBe(200);
    expect(restored.body.version).toBe(3);
    expect(restored.body.original).toEqual({
      version: 3,
      mediaType: PDF_TYPE,
      sizeBytes: PDF.length,
    });
    const read = await rest(stack, a).get(`files?path=${q(PLAN)}`);
    expect(read.body.original.version).toBe(3);

    const rows = await stack.adminSql<{ id: string; version: number; store_key: string }[]>`
      select b.id, b.version, b.store_key from file_blobs b join nodes n on n.id = b.node_id
       where n.path = ${PLAN} order by b.version`;
    expect(rows.map((row) => row.version)).toEqual([1, 3]);
    expect(rows[1]?.store_key).toBe(rows[0]?.store_key);
    expect(rows[1]?.id).not.toBe(rows[0]?.id);
  });

  it('a caller without access learns nothing of an original: the file answers what a missing one does', async () => {
    const put = await upload(a, { path: 'clients/acme/plan.pdf', bytes: PDF });
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    expect(
      (await rest(stack, a).get(`files?path=${q('clients/acme/plan.pdf')}`)).body.original,
    ).toEqual({ version: 1, mediaType: PDF_TYPE, sizeBytes: PDF.length });

    const shown = (reply: Reply, typed: string) =>
      JSON.stringify(reply.body).replaceAll(typed, '<path>');
    const hidden = await rest(stack, b).get(`files?path=${q('clients/acme/plan.pdf')}`);
    const missing = await rest(stack, b).get(`files?path=${q('clients/acme/nope.pdf')}`);
    expect(hidden.status).toBe(404);
    expect([hidden.status, shown(hidden, 'clients/acme/plan.pdf')]).toEqual([
      missing.status,
      shown(missing, 'clients/acme/nope.pdf'),
    ]);
    expect(JSON.stringify(hidden.body)).not.toContain('original');
    // An upload over it answers what an upload at a path that is not there does.
    const over = await upload(b, { path: 'clients/acme/plan.pdf', bytes: PDF, baseVersion: 1 });
    const beside = await upload(b, { path: 'clients/acme/nope.pdf', bytes: PDF, baseVersion: 1 });
    expect(over.status).toBe(404);
    expect([over.status, shown(over, 'clients/acme/plan.pdf')]).toEqual([
      beside.status,
      shown(beside, 'clients/acme/nope.pdf'),
    ]);
  });
});
