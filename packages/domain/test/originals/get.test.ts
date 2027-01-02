import { createHash } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLocalFileStore, type FileStore } from '@onebrain/core';
import type { Caller } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { getFile } from '../../src/files/get.ts';
import { putFile } from '../../src/files/put.ts';
import { restoreFile } from '../../src/files/restore.ts';
import { getOriginal } from '../../src/originals/get.ts';
import { putOriginal } from '../../src/originals/put.ts';
import { deleteNode } from '../../src/tree/delete.ts';
import type { Ctx } from '../../src/types.ts';
import { type Fixture, setup } from '../chunks/fixture.ts';
import { DOCX, PDF } from './bytes.ts';

let fx: Fixture;
let files: FileStore;
let ctx: Ctx;
let boss: Caller;
beforeAll(async () => {
  fx = await setup();
  files = createLocalFileStore(mkdtempSync(join(tmpdir(), 'onebrain-originals-')));
  // As the upload's tests do: no free-space floor, so an upload never depends on the runner's disk.
  ctx = { ...fx.ctx, files, env: { ...fx.ctx.env, ORIGINALS_MIN_FREE_BYTES: 0 } };

  // A restricted folder of an admin, with no grant to a@test: hidden from them.
  const [row] = await fx.admin.execute<{ id: string }>(sql`
    with p as (insert into principals (kind, display_name, email) values ('user', 'boss@test', 'boss@test') returning id)
    insert into workspace_members (workspace_id, principal_id, role)
    select ${fx.kenso}, p.id, 'admin' from p returning principal_id as id`);
  const id = (row as { id: string }).id;
  boss = { ...fx.asA, principalId: id, actsAs: id, role: 'admin', email: 'boss@test' };
  await fx.admin.execute(sql`
    insert into nodes (workspace_id, kind, name, path, owner_principal_id, access, write_policy)
    values (${fx.kenso}, 'folder', 'vault', 'vault', ${id}, 'restricted', 'inherit')`);
});
afterAll(() => fx?.close());

const PLAN = 'handbook/plan.pdf';
// A second, different PDF: the first one with a tail.
const SECOND_PDF = Buffer.concat([PDF, Buffer.from('\n%more')]);

const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const upload = (caller: Caller, path: string, file: Uint8Array, baseVersion = 0) =>
  putOriginal(ctx, caller, { path, baseVersion, body: `Text of ${path}`, file });
const failure = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (error) {
    return error as {
      code?: string;
      message: string;
      name: string;
      extra?: Record<string, unknown>;
    };
  }
  throw new Error('Expected the call to fail');
};
/** The audit events of the workspace, newest first: all of them, or those of one action. */
const events = (limit: number, action?: string) =>
  fx.admin.execute<{ action: string; detail: Record<string, unknown>; resource_id: string }>(sql`
    select action, detail, resource_id from audit_events
     where workspace_id = ${fx.kenso} and (${action ?? null}::text is null or action = ${action ?? null})
     order by seq desc limit ${limit}`);
const lastRead = async () => (await events(1, 'file.original.read'))[0];
const reads = async () =>
  Number(
    (
      await fx.admin.execute<{ n: number }>(sql`
        select count(*)::int as n from audit_events
         where workspace_id = ${fx.kenso} and action = 'file.original.read'`)
    )[0]?.n,
  );
const blobs = (path: string) =>
  fx.admin.execute<{ id: string; version: number; store_key: string }>(sql`
    select b.id, b.version, b.store_key from file_blobs b join nodes n on n.id = b.node_id
     where n.path = ${path} and n.workspace_id = ${fx.kenso} order by b.version`);

describe('getOriginal', () => {
  it('returns the uploaded bytes and the file name, and nothing else', async () => {
    await putOriginal(ctx, fx.asA, { path: PLAN, baseVersion: 0, body: 'text', file: PDF });
    const got = await getOriginal(ctx, fx.asA, { path: PLAN });
    expect(sha(got.bytes)).toBe(sha(PDF));
    expect(got.bytes.byteLength).toBe(PDF.length);
    expect(got.name).toBe('plan.pdf');
    expect(Object.keys(got).sort()).toEqual(['bytes', 'name']);
  });

  it('records file.original.read last, with the version opened and its size only', async () => {
    const before = await reads();
    await getOriginal(ctx, fx.asA, { path: PLAN });
    const [event] = await events(1);
    expect(event?.action).toBe('file.original.read');
    expect(event?.detail).toEqual({ version: 1, sizeBytes: PDF.length });
    expect(event?.resource_id).toBe(await fx.nodeId(PLAN));
    expect(await reads()).toBe(before + 1); // one event for one download
  });

  it('opens the original the asked version had: the newest at or before it', async () => {
    await putFile(ctx, fx.asA, { path: PLAN, body: 'edited by hand', baseVersion: 1 });
    await upload(fx.asA, PLAN, SECOND_PDF, 2);
    const bytesAt = async (version?: number) =>
      sha((await getOriginal(ctx, fx.asA, { path: PLAN, version })).bytes);

    expect(await bytesAt(1)).toBe(sha(PDF));
    // Version 2 was a text write: its original is the first upload, and the event says which
    // row was opened, not which version was asked for.
    expect(await bytesAt(2)).toBe(sha(PDF));
    expect((await lastRead())?.detail).toEqual({ version: 1, sizeBytes: PDF.length });
    expect(await bytesAt(3)).toBe(sha(SECOND_PDF));
    expect((await lastRead())?.detail).toEqual({ version: 3, sizeBytes: SECOND_PDF.length });
    expect(await bytesAt()).toBe(sha(SECOND_PDF));

    const none = await failure(getOriginal(ctx, fx.asA, { path: PLAN, version: 9 }));
    expect(none).toMatchObject({ code: 'not_found', message: 'No such file' });
  });

  it('opens a restored version: its row has its own id and the bytes of the first upload', async () => {
    const restored = await restoreFile(ctx, fx.asA, { path: PLAN, version: 1 });
    expect(restored.version).toBe(4);
    const rows = await blobs(PLAN);
    expect(rows.map((row) => row.version)).toEqual([1, 3, 4]);
    expect(rows[2]?.id).not.toBe(rows[0]?.id);
    expect(rows[2]?.store_key).toBe(rows[0]?.store_key);

    // Sealed for the first row's id: this fails when the blob id is taken from the row.
    const got = await getOriginal(ctx, fx.asA, { path: PLAN });
    expect(sha(got.bytes)).toBe(sha(PDF));
    expect((await lastRead())?.detail).toEqual({ version: 4, sizeBytes: PDF.length });
    // The version between them still has the second upload.
    const third = await getOriginal(ctx, fx.asA, { path: PLAN, version: 3 });
    expect(sha(third.bytes)).toBe(sha(SECOND_PDF));
  });

  it('returns the name alone for a file deep in folders, and for another type', async () => {
    await upload(fx.asA, 'clients/acme/2026/Q3_plan-v2.final.docx', DOCX);
    const got = await getOriginal(ctx, fx.asA, {
      path: '/clients/acme/2026/Q3_plan-v2.final.docx',
    });
    expect(got.name).toBe('Q3_plan-v2.final.docx');
    expect(sha(got.bytes)).toBe(sha(DOCX));
  });

  it("opens an original under me/ for its owner, and for nobody else's me/", async () => {
    await upload(fx.asA, 'me/notes/plan.pdf', PDF);
    const got = await getOriginal(ctx, fx.asA, { path: 'me/notes/plan.pdf' });
    expect(sha(got.bytes)).toBe(sha(PDF));
    const other = await failure(getOriginal(ctx, boss, { path: 'me/notes/plan.pdf' }));
    expect(other.code).toBe('not_found');
  });
});

describe('what has no original to give', () => {
  it('answers not_found for a file that never had one', async () => {
    await putFile(ctx, fx.asA, { path: 'handbook/notes.md', body: 'typed', baseVersion: 0 });
    const error = await failure(getOriginal(ctx, fx.asA, { path: 'handbook/notes.md' }));
    expect(error).toMatchObject({ code: 'not_found', message: 'This file has no original' });
  });

  it('answers not_found for a version from before the first upload', async () => {
    await putFile(ctx, fx.asA, { path: 'handbook/late.pdf', body: 'typed', baseVersion: 0 });
    await upload(fx.asA, 'handbook/late.pdf', PDF, 1);
    const early = await failure(
      getOriginal(ctx, fx.asA, { path: 'handbook/late.pdf', version: 1 }),
    );
    expect(early).toMatchObject({ code: 'not_found', message: 'This file has no original' });
    const now = await getOriginal(ctx, fx.asA, { path: 'handbook/late.pdf' });
    expect(sha(now.bytes)).toBe(sha(PDF));
  });

  it('answers what a missing file gets for a folder and for a path that is not there', async () => {
    for (const path of ['handbook', 'handbook/nope.pdf']) {
      const error = await failure(getOriginal(ctx, fx.asA, { path }));
      expect([path, error.code, error.message]).toEqual([path, 'not_found', 'No such file']);
    }
  });

  it('answers not_found for a deleted file', async () => {
    await upload(fx.asA, 'handbook/gone.pdf', PDF);
    expect((await getOriginal(ctx, fx.asA, { path: 'handbook/gone.pdf' })).name).toBe('gone.pdf');
    await deleteNode(ctx, fx.asA, { path: 'handbook/gone.pdf' });
    const error = await failure(getOriginal(ctx, fx.asA, { path: 'handbook/gone.pdf' }));
    expect(error).toMatchObject({ code: 'not_found', message: 'No such file' });
  });

  it('answers not_found on a server that stores no originals', async () => {
    const error = await failure(getOriginal(fx.ctx, fx.asA, { path: PLAN }));
    expect(error).toMatchObject({ code: 'not_found', message: 'No such file' });
  });
});

describe('who may download', () => {
  it('gives a caller without access exactly what a missing file gets', async () => {
    await upload(boss, 'vault/plan.pdf', PDF);
    expect(sha((await getOriginal(ctx, boss, { path: 'vault/plan.pdf' })).bytes)).toBe(sha(PDF));

    const before = await reads();
    const shown = (error: Awaited<ReturnType<typeof failure>>, path: string) =>
      JSON.stringify([error.code, error.message, error.extra]).replaceAll(path, '<path>');
    const hidden = await failure(getOriginal(ctx, fx.asA, { path: 'vault/plan.pdf' }));
    const missing = await failure(getOriginal(ctx, fx.asA, { path: 'vault/nope.pdf' }));
    expect(hidden.code).toBe('not_found');
    expect(hidden.message).toBe('No such file');
    expect(shown(hidden, 'vault/plan.pdf')).toBe(shown(missing, 'vault/nope.pdf'));
    // And what the text read of the same path answers.
    const text = await failure(getFile(ctx, fx.asA, { path: 'vault/plan.pdf' }));
    expect(shown(hidden, 'vault/plan.pdf')).toBe(shown(text, 'vault/plan.pdf'));
    expect(await reads()).toBe(before); // a refused download records no read
  });

  it('needs the read scope, and takes an agent, a paused key and an MCP client that have it', async () => {
    const noRead = await failure(
      getOriginal(ctx, { ...fx.asA, scopes: ['write'] }, { path: PLAN }),
    );
    expect(noRead.code).toBe('insufficient_scope');

    const agent: Caller = {
      ...fx.asA,
      kind: 'agent',
      ownerPrincipalId: fx.a,
      scopes: ['read'],
    };
    const allowed: Caller[] = [
      agent,
      // A paused key keeps the read scope: it still reads files, so it still downloads.
      { ...agent, keyPausedAt: new Date().toISOString() },
      { ...agent, pathPrefix: 'handbook' },
      { ...fx.asA, via: 'mcp' },
      { ...fx.asA, via: 'cli' },
    ];
    for (const caller of allowed) {
      const got = await getOriginal(ctx, caller, { path: PLAN });
      expect(sha(got.bytes)).toBe(sha(PDF));
    }

    const outside = await failure(
      getOriginal(ctx, { ...agent, pathPrefix: 'elsewhere' }, { path: PLAN }),
    );
    expect(outside.code).toBe('insufficient_scope');
    expect(outside.extra).toEqual({
      access: { need: { kind: 'path_prefix', prefix: 'elsewhere' } },
    });
  });

  it('answers not_found for the same person in another workspace', async () => {
    const error = await failure(getOriginal(ctx, fx.asAInOther, { path: PLAN }));
    expect(error).toMatchObject({ code: 'not_found', message: 'No such file' });
  });
});

describe('what is on disk', () => {
  it('answers not_found when the bytes are missing from the store, and logs ids only', async () => {
    const path = 'hr/secret-plan.pdf';
    await upload(fx.asA, path, PDF);
    const [row] = await blobs(path);
    const { id, store_key: key } = row as { id: string; store_key: string };
    await files.delete(key);
    const before = await reads();

    const logged: string[] = [];
    const spy = vi
      .spyOn(console, 'error')
      .mockImplementation((...args) => void logged.push(args.map(String).join(' ')));
    let error: Awaited<ReturnType<typeof failure>>;
    try {
      error = await failure(getOriginal(ctx, fx.asA, { path }));
    } finally {
      spy.mockRestore();
    }
    expect(error).toMatchObject({ code: 'not_found', message: 'This file has no original' });
    expect(logged).toHaveLength(1);
    const line = JSON.parse(logged[0] as string);
    expect(Object.keys(line).sort()).toEqual(['blobId', 'level', 'message', 'time', 'workspaceId']);
    expect(line).toMatchObject({
      level: 'error',
      message: 'An original is missing from the store',
      workspaceId: fx.kenso,
      blobId: id,
    });
    expect(logged[0]).not.toContain(path);
    expect(logged[0]).not.toContain('secret-plan');
    expect(await reads()).toBe(before);
  });

  it('rejects a value with a changed byte, with an error the API shows nothing of', async () => {
    const path = 'hr/changed.pdf';
    await upload(fx.asA, path, PDF);
    const [row] = await blobs(path);
    const key = (row as { store_key: string }).store_key;
    const sealed = Buffer.from((await files.get(key)) as Uint8Array);
    sealed[sealed.length - 1] = (sealed[sealed.length - 1] as number) ^ 0xff;
    await files.put(key, sealed);
    const before = await reads();

    // The failed integrity check logs ids only; kept out of the test's output.
    const logged: string[] = [];
    const spy = vi
      .spyOn(console, 'error')
      .mockImplementation((...args) => void logged.push(args.map(String).join(' ')));
    let error: Awaited<ReturnType<typeof failure>>;
    try {
      error = await failure(getOriginal(ctx, fx.asA, { path }));
    } finally {
      spy.mockRestore();
    }
    expect(error.code).toBeUndefined(); // not a DomainError: a 500
    expect(error.name).toBe('IntegrityError');
    expect(logged.join('\n')).not.toContain('changed.pdf');
    expect(await reads()).toBe(before);
  });

  it('rejects bytes sealed for another file, put under this one', async () => {
    await upload(fx.asA, 'hr/one.pdf', PDF);
    await upload(fx.asA, 'hr/two.pdf', SECOND_PDF);
    const keyOf = async (path: string) =>
      ((await blobs(path))[0] as { store_key: string }).store_key;
    await files.put(
      await keyOf('hr/one.pdf'),
      (await files.get(await keyOf('hr/two.pdf'))) as Uint8Array,
    );
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const error = await failure(getOriginal(ctx, fx.asA, { path: 'hr/one.pdf' }));
      expect(error.code).toBeUndefined();
    } finally {
      quiet.mockRestore();
    }
    // The other file is untouched.
    expect(sha((await getOriginal(ctx, fx.asA, { path: 'hr/two.pdf' })).bytes)).toBe(
      sha(SECOND_PDF),
    );
  });
});

describe('what is logged', () => {
  it('holds no path, file name or bytes for a download', async () => {
    await upload(fx.asA, 'hr/quiet-plan.pdf', PDF);
    const logged: unknown[] = [];
    const spies = [vi.spyOn(console, 'log'), vi.spyOn(console, 'error'), vi.spyOn(console, 'warn')];
    for (const spy of spies) spy.mockImplementation((...args) => void logged.push(...args));
    try {
      await getOriginal(ctx, fx.asA, { path: 'hr/quiet-plan.pdf' });
      await failure(getOriginal(ctx, fx.asA, { path: 'hr/quiet-nope.pdf' }));
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    const text = logged.map((entry) => String(entry)).join('\n');
    expect(text).not.toContain('quiet-');
    expect(text).not.toContain('%PDF');
  });
});

// Last: it ends the workspace for every test after it.
describe('a workspace whose key is revoked', () => {
  it('answers key_revoked for a file with an original and for one without, as getFile does', async () => {
    await fx.admin.execute(
      sql`update workspace_keys set state = 'revoked' where workspace_id = ${fx.kenso}`,
    );
    for (const path of [PLAN, 'handbook/notes.md']) {
      const download = await failure(getOriginal(ctx, fx.asA, { path }));
      const read = await failure(getFile(ctx, fx.asA, { path }));
      expect([path, download.code]).toEqual([path, 'key_revoked']);
      expect([download.code, download.message]).toEqual([read.code, read.message]);
    }
    // A path that is not there still answers what a missing file gets.
    const missing = await failure(getOriginal(ctx, fx.asA, { path: 'handbook/nope.pdf' }));
    expect(missing.code).toBe('not_found');
  });
});
