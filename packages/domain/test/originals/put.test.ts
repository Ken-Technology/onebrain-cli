import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLocalFileStore, type FileStore, FileStoreFullError } from '@onebrain/core';
import type { Caller } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { decryptBytes } from '../../src/crypto/bytes.ts';
import { getFile } from '../../src/files/get.ts';
import { putFile } from '../../src/files/put.ts';
import { restoreFile, TEXT_ONLY_NOT_RESTORED } from '../../src/files/restore.ts';
import { blobIdOf, storeKey } from '../../src/originals/blobs.ts';
import { putOriginal } from '../../src/originals/put.ts';
import { BOARD_MAX_BYTES, ORIGINAL_MEDIA_TYPES } from '../../src/originals/sniff.ts';
import type { Ctx } from '../../src/types.ts';
import { type Fixture, setup } from '../chunks/fixture.ts';
import { BOARD, DOCM, DOCX, PDF, PNG, XLSX } from './bytes.ts';

// The quota read is a stub that answers 0 until the lifecycle task: one test raises it.
const quota = vi.hoisted(() => ({ used: 0 }));
vi.mock('../../src/originals/blobs.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/originals/blobs.ts')>()),
  workspaceOriginalBytes: async () => quota.used,
}));

let fx: Fixture;
let files: FileStore;
let ctx: Ctx;
let viewer: Caller;
beforeAll(async () => {
  fx = await setup();
  files = createLocalFileStore(mkdtempSync(join(tmpdir(), 'onebrain-originals-')));
  // The floor is 5 GB by default and free() reads the real disk: 0 keeps the tests off the runner's disk.
  ctx = { ...fx.ctx, files, env: { ...fx.ctx.env, ORIGINALS_MIN_FREE_BYTES: 0 } };

  const member = async (email: string, role: 'admin' | 'viewer') => {
    const [row] = await fx.admin.execute<{ id: string }>(sql`
      with p as (insert into principals (kind, display_name, email) values ('user', ${email}, ${email}) returning id)
      insert into workspace_members (workspace_id, principal_id, role)
      select ${fx.kenso}, p.id, ${role} from p returning principal_id as id`);
    return (row as { id: string }).id;
  };
  const v = await member('v@test', 'viewer');
  viewer = { ...fx.asA, principalId: v, actsAs: v, role: 'viewer', email: 'v@test' };
  // A restricted folder with no grant to a@test: hidden from them, so a write there is 404.
  const boss = await member('boss@test', 'admin');
  await fx.admin.execute(sql`
    insert into nodes (workspace_id, kind, name, path, owner_principal_id, access, write_policy)
    values (${fx.kenso}, 'folder', 'vault', 'vault', ${boss}, 'restricted', 'inherit')`);
});
afterAll(() => fx?.close());

const upload = (caller: Caller, path: string, file: Uint8Array, baseVersion = 0, on: Ctx = ctx) =>
  putOriginal(on, caller, { path, baseVersion, body: `Text of ${path}`, file });
const failure = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (error) {
    return error as { code: string; message: string; extra: Record<string, unknown> };
  }
  throw new Error('Expected the call to fail');
};
const blobs = (path: string) =>
  fx.admin.execute<{
    id: string;
    version: number;
    media_type: string;
    size_bytes: number;
    store_key: string;
    created_by: string;
  }>(sql`
    select b.id, b.version, b.media_type, b.size_bytes, b.store_key, b.created_by
      from file_blobs b join nodes n on n.id = b.node_id
     where n.path = ${path} and n.workspace_id = ${fx.kenso} order by b.version`);
const count = async (table: 'file_blobs' | 'file_versions' | 'nodes') =>
  Number(
    (
      await fx.admin.execute<{ n: number }>(
        sql`select count(*)::int as n from ${sql.identifier(table)}`,
      )
    )[0]?.n,
  );
const nodesAt = async (path: string) =>
  Number(
    (
      await fx.admin.execute<{ n: number }>(
        sql`select count(*)::int as n from nodes where path = ${path} and workspace_id = ${fx.kenso}`,
      )
    )[0]?.n,
  );
/** How many values the store holds: what a refused upload must not change. */
const stored = async (store: FileStore = files) => {
  let n = 0;
  for await (const _entry of store.list('')) n += 1;
  return n;
};
/** What a refused upload must leave as it was: rows, versions and stored values. */
const state = async () => ({
  blobs: await count('file_blobs'),
  versions: await count('file_versions'),
  stored: await stored(),
});
/** The store with one method replaced. It is a plain object of functions, so the rest still works. */
const storeWith = (over: Partial<FileStore>): Ctx => ({ ...ctx, files: { ...files, ...over } });
const failingPut: FileStore['put'] = async (key, bytes) => {
  await files.put(key, bytes);
  throw new Error('disk');
};

const PLAN = 'handbook/plan.pdf';
// A second, different PDF: the first one with a tail, so its size tells the two originals apart.
const SECOND_PDF = Buffer.concat([PDF, Buffer.from('% a second edition\n', 'latin1')]);

describe('an upload', () => {
  it('stores one sealed value and one row, and writes the text as a file version', async () => {
    const file = await upload(fx.asA, PLAN, PDF);
    expect(file).toMatchObject({
      path: PLAN,
      version: 1,
      body: `Text of ${PLAN}`,
      changeKind: 'create',
      original: { version: 1, mediaType: 'application/pdf', sizeBytes: PDF.length },
    });
    const rows = await blobs(PLAN);
    expect(rows).toHaveLength(1);
    const row = rows[0] as (typeof rows)[number];
    expect(row).toMatchObject({
      version: 1,
      media_type: 'application/pdf',
      size_bytes: PDF.length,
      store_key: `${fx.kenso}/${row.id}`,
      created_by: fx.a,
    });
    expect(row.store_key).toBe(storeKey(fx.kenso, row.id));
    expect(blobIdOf(row.store_key)).toBe(row.id);
    const sealed = await files.get(row.store_key);
    expect(sealed).not.toBeNull();
    expect(sealed?.length).toBe(PDF.length + 31);
    expect(Buffer.from(sealed as Uint8Array).includes(PDF)).toBe(false);
  });

  it('seals the bytes for their workspace and blob only', async () => {
    const [row] = await blobs(PLAN);
    const key = (row as { store_key: string }).store_key;
    const sealed = (await files.get(key)) as Uint8Array;
    const open = (workspaceId: string, blobId: string) =>
      fx.admin.transaction((tx) => decryptBytes(tx, ctx, workspaceId, blobId, sealed));
    expect(Buffer.from(await open(fx.kenso, blobIdOf(key))).equals(PDF)).toBe(true);
    // The log line of a failed integrity check holds ids only; kept out of the test's output.
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await expect(open(fx.other, blobIdOf(key))).rejects.toThrow();
      await expect(open(fx.kenso, randomUUID())).rejects.toThrow();
    } finally {
      quiet.mockRestore();
    }
  });

  it('stores a keyed hash of the bytes, never a plain one', async () => {
    const [row] = await fx.admin.execute<{ bytes_hash: string }>(
      sql`select bytes_hash from file_blobs where workspace_id = ${fx.kenso} limit 1`,
    );
    expect(row?.bytes_hash).toMatch(/^[0-9a-f]{64}$/);
    const plain = Buffer.from(await crypto.subtle.digest('SHA-256', PDF)).toString('hex');
    expect(row?.bytes_hash).not.toBe(plain);
  });

  it('takes each of the four types and stores its media type', async () => {
    const cases: [string, Uint8Array, keyof typeof ORIGINAL_MEDIA_TYPES][] = [
      ['a/b.docx', DOCX, 'docx'],
      ['a/b.xlsx', XLSX, 'xlsx'],
      ['a/b.board', BOARD, 'board'],
      ['a/Upper.PDF', PDF, 'pdf'],
    ];
    for (const [path, bytes, kind] of cases) {
      const file = await upload(fx.asA, path, bytes);
      expect(file.original).toEqual({
        version: 1,
        mediaType: ORIGINAL_MEDIA_TYPES[kind],
        sizeBytes: bytes.length,
      });
      expect((await blobs(path))[0]?.media_type).toBe(ORIGINAL_MEDIA_TYPES[kind]);
    }
  });

  it('records file.write and then file.original.write, with ids and sizes only', async () => {
    const file = await upload(fx.asA, 'audit/plan.pdf', PDF);
    const events = await fx.admin.execute<{
      action: string;
      detail: unknown;
      resource_id: string;
      via: string;
    }>(sql`
      select action, detail, resource_id, via from audit_events
       where workspace_id = ${fx.kenso} order by seq desc limit 2`);
    expect(events[0]).toMatchObject({
      action: 'file.original.write',
      resource_id: file.id,
      via: 'rest',
    });
    expect(events[0]?.detail).toEqual({
      version: 1,
      mediaType: 'application/pdf',
      sizeBytes: PDF.length,
    });
    expect(events[1]).toMatchObject({ action: 'file.write', resource_id: file.id });
  });

  it('stores an original under me/ as it does anywhere else', async () => {
    const file = await upload(fx.asA, 'me/notes/plan.pdf', PDF);
    expect(file).toMatchObject({ visibility: 'private', version: 1 });
    expect(file.original?.version).toBe(1);
    const [row] = await fx.admin.execute<{ n: number }>(
      sql`select count(*)::int as n from file_blobs where node_id = ${file.id}`,
    );
    expect(row?.n).toBe(1);
  });

  it('lets a person through the CLI upload: nothing here blocks one', async () => {
    const file = await upload({ ...fx.asA, via: 'cli' }, 'a/from-cli.pdf', PDF);
    expect(file.original?.version).toBe(1);
  });
});

// A multipart form sends every line break of a text field as \r\n.
describe('the line breaks of the text', () => {
  const withText = (path: string, body: string) =>
    putOriginal(ctx, fx.asA, { path, baseVersion: 0, body, file: PDF });

  it('stores and answers \\r\\n as \\n', async () => {
    const file = await withText('breaks/crlf.pdf', 'a\r\nb\r\n');
    expect(file.body).toBe('a\nb\n');
    expect((await getFile(ctx, fx.asA, { path: 'breaks/crlf.pdf' })).body).toBe('a\nb\n');
  });

  it('leaves a text of \\n breaks as it is, and a lone \\r', async () => {
    expect((await withText('breaks/lf.pdf', 'a\nb\n')).body).toBe('a\nb\n');
    expect((await withText('breaks/cr.pdf', 'a\rb\r\nc')).body).toBe('a\rb\nc');
    expect((await getFile(ctx, fx.asA, { path: 'breaks/cr.pdf' })).body).toBe('a\rb\nc');
  });

  it('measures the text against the largest file once its breaks are \\n', async () => {
    // 1,200,000 bytes as sent, 800,000 as stored: under the 1,000,000 limit.
    const file = await withText('breaks/long.pdf', 'x\r\n'.repeat(400_000));
    expect(file.sizeBytes).toBe(800_000);
  });
});

describe('what is refused before the database or the disk is touched', () => {
  it('refuses a path with no supported extension, bytes of another type and a macro', async () => {
    const before = await state();
    const cases: [string, Uint8Array, string, string][] = [
      [
        'a/b.png',
        PNG,
        'unsupported_type',
        'One Brain stores originals of pdf, docx, xlsx and board files',
      ],
      ['a/b.md', PDF, 'unsupported_type', ''],
      ['a/not-a.pdf', PNG, 'type_mismatch', 'The bytes are not a pdf file'],
      ['a/not-a.docx', XLSX, 'type_mismatch', 'The bytes are not a docx file'],
      ['a/not-a.board', PDF, 'type_mismatch', 'The bytes are not a board file'],
      ['a/macro.docx', DOCM, 'macro', 'Files with macros are not stored'],
    ];
    for (const [path, bytes, reason, message] of cases) {
      const error = await failure(upload(fx.asA, path, bytes));
      expect([path, error.code, error.extra.reason]).toEqual([path, 'invalid_request', reason]);
      if (message) expect(error.message).toBe(message);
      expect(await nodesAt(path)).toBe(0);
    }
    const empty = await failure(upload(fx.asA, ' / ', PDF));
    expect(empty).toMatchObject({ code: 'invalid_request', message: 'A file needs a path' });
    expect(await state()).toEqual(before);
  });

  it('refuses bytes over the largest original, and a board over its own limit', async () => {
    const before = await state();
    const small: Ctx = { ...ctx, env: { ...ctx.env, ORIGINAL_MAX_BYTES: 100 } };
    const big = Buffer.concat([PDF, Buffer.alloc(200)]);
    const error = await failure(upload(fx.asA, 'a/big.pdf', big, 0, small));
    expect(error.code).toBe('file_too_large');
    expect(error.extra).toEqual({
      reason: 'original',
      sizeBytes: PDF.length + 200,
      maxBytes: 100,
      limit: 100,
    });
    expect(error.message).toBe(
      `The file is ${PDF.length + 200} bytes. The largest original this server stores is 100 bytes.`,
    );
    // Exactly at the limit passes the size check.
    const exact: Ctx = { ...ctx, env: { ...ctx.env, ORIGINAL_MAX_BYTES: PDF.length } };
    expect((await upload(fx.asA, 'a/exact.pdf', PDF, 0, exact)).version).toBe(1);

    const board = await failure(
      upload(fx.asA, 'a/huge.board', Buffer.alloc(BOARD_MAX_BYTES + 1, 0x20)),
    );
    expect(board.code).toBe('file_too_large');
    expect(board.extra).toEqual({
      reason: 'original',
      sizeBytes: BOARD_MAX_BYTES + 1,
      maxBytes: BOARD_MAX_BYTES,
      limit: BOARD_MAX_BYTES,
    });
    // A server with a lower limit than a board's own applies the lower one.
    const lower = await failure(upload(fx.asA, 'a/small.board', Buffer.alloc(101, 0x20), 0, small));
    expect(lower.extra).toMatchObject({ reason: 'original', maxBytes: 100, limit: 100 });
    expect(await state()).toEqual({
      ...before,
      blobs: before.blobs + 1,
      versions: before.versions + 1,
      stored: before.stored + 1,
    });
  });

  it('refuses a text over the largest file as a text write does, with no reason', async () => {
    const before = await state();
    const error = await failure(
      putOriginal(ctx, fx.asA, {
        path: 'a/long.pdf',
        baseVersion: 0,
        body: 'x'.repeat(1_000_001),
        file: PDF,
      }),
    );
    expect(error.code).toBe('file_too_large');
    expect(error.extra).toEqual({ sizeBytes: 1_000_001, maxBytes: 1_000_000 });
    expect(await state()).toEqual(before);
  });

  it('refuses an agent, an MCP client and a key without the write scope', async () => {
    const before = await state();
    const refused: [Partial<Caller>, string][] = [
      [{ kind: 'agent' }, 'forbidden'],
      [{ via: 'mcp' }, 'forbidden'],
      [{ kind: 'agent', via: 'cli' }, 'forbidden'],
      [{ scopes: ['read'] }, 'insufficient_scope'],
    ];
    for (const [over, code] of refused) {
      const error = await failure(upload({ ...fx.asA, ...over }, 'a/refused.pdf', PDF));
      expect([over, error.code]).toEqual([over, code]);
      if (code === 'forbidden') {
        expect(error.message).toBe('Only a person can upload a file, in the app');
      }
    }
    expect(await nodesAt('a/refused.pdf')).toBe(0);
    expect(await state()).toEqual(before);
  });

  it('answers not_found on a server that stores no originals', async () => {
    const error = await failure(upload(fx.asA, 'a/off.pdf', PDF, 0, fx.ctx));
    expect(error).toMatchObject({
      code: 'not_found',
      message: 'This server does not store originals',
    });
    expect(await nodesAt('a/off.pdf')).toBe(0);
  });
});

describe('what the write path refuses, before anything is written to disk', () => {
  it('answers a viewer forbidden and a caller who cannot see the folder not_found', async () => {
    const before = await state();
    const cannotWrite = await failure(upload(viewer, 'handbook/v.pdf', PDF));
    expect(cannotWrite.code).toBe('forbidden');
    const cannotSee = await failure(upload(fx.asA, 'vault/plan.pdf', PDF));
    expect(cannotSee.code).toBe('not_found');
    // Exactly what a text write there answers.
    const text = await failure(
      putFile(ctx, fx.asA, { path: 'vault/plan.pdf', body: 'x', baseVersion: 0 }),
    );
    expect([cannotSee.code, cannotSee.message]).toEqual([text.code, text.message]);
    expect(await nodesAt('handbook/v.pdf')).toBe(0);
    expect(await nodesAt('vault/plan.pdf')).toBe(0);
    expect(await state()).toEqual(before);
  });

  it('answers conflict with currentVersion on a stale baseVersion', async () => {
    const before = await state();
    const error = await failure(upload(fx.asA, PLAN, PDF, 0));
    expect(error.code).toBe('conflict');
    expect(error.extra.currentVersion).toBe(1);
    const missing = await failure(upload(fx.asA, 'a/never.pdf', PDF, 3));
    expect(missing).toMatchObject({ code: 'conflict', extra: { currentVersion: 0 } });
    expect(await state()).toEqual(before);
  });

  it('refuses a path that is a folder', async () => {
    await putFile(ctx, fx.asA, { path: 'folder.pdf/inside.md', body: 'x', baseVersion: 0 });
    const before = await state();
    const error = await failure(upload(fx.asA, 'folder.pdf', PDF));
    expect(error).toMatchObject({ code: 'invalid_request', message: 'folder.pdf is a folder' });
    expect(await state()).toEqual(before);
  });

  it('refuses a file inside a skill folder', async () => {
    await putFile(fx.ctx, fx.asA, {
      path: 'skills/onboarding/SKILL.md',
      body: '---\nname: onboarding\ndescription: Use when someone starts.\n---\n# onboarding\n',
      baseVersion: 0,
    });
    const before = await state();
    for (const path of ['skills/onboarding/plan.pdf', 'skills/onboarding/assets/deep/plan.pdf']) {
      const error = await failure(upload(fx.asA, path, PDF));
      expect(error.code).toBe('invalid_request');
      expect(error.extra).toEqual({ reason: 'in_skill' });
      expect(error.message).toBe('A skill holds text files only');
      expect(await nodesAt(path)).toBe(0);
    }
    expect(await nodesAt('skills/onboarding/assets')).toBe(0);
    expect(await state()).toEqual(before);
  });

  it("refuses when the workspace's originals are full", async () => {
    const before = await state();
    const limit = ctx.env.ORIGINALS_WORKSPACE_MAX_BYTES;
    try {
      quota.used = limit;
      const error = await failure(upload(fx.asA, 'a/quota.pdf', PDF));
      expect(error.code).toBe('file_too_large');
      expect(error.extra).toEqual({ reason: 'quota', sizeBytes: PDF.length, limit });
      expect(error.message).toBe('This workspace has no room left for originals');
      // One byte of room short is refused; exactly enough room passes.
      quota.used = limit - PDF.length + 1;
      expect((await failure(upload(fx.asA, 'a/quota.pdf', PDF))).extra.reason).toBe('quota');
      expect(await state()).toEqual(before);
      quota.used = limit - PDF.length;
      expect((await upload(fx.asA, 'a/quota.pdf', PDF)).version).toBe(1);
    } finally {
      quota.used = 0;
    }
  });

  it("refuses under the disk's free-space floor, and writes when free space is unknown", async () => {
    const before = await state();
    const floor = { ...ctx.env, ORIGINALS_MIN_FREE_BYTES: 5_000_000_000 };
    const low: Ctx = { ...storeWith({ free: async () => 1_000 }), env: floor };
    const error = await failure(upload(fx.asA, 'a/floor.pdf', PDF, 0, low));
    expect(error.code).toBe('file_too_large');
    expect(error.extra).toEqual({ reason: 'storage_full', sizeBytes: PDF.length });
    expect(error.message).toBe('This server has no room left for originals');
    expect(await nodesAt('a/floor.pdf')).toBe(0);

    // The store the API runs with refuses under the floor by itself: the same answer.
    const refusing: Ctx = {
      ...storeWith({
        free: async () => 1_000_000_000_000,
        put: async () => {
          throw new FileStoreFullError();
        },
      }),
      env: floor,
    };
    const fromStore = await failure(upload(fx.asA, 'a/floor.pdf', PDF, 0, refusing));
    expect(fromStore.code).toBe('file_too_large');
    expect(fromStore.extra).toEqual({ reason: 'storage_full', sizeBytes: PDF.length });
    expect(await nodesAt('a/floor.pdf')).toBe(0);
    expect(await state()).toEqual(before);

    const unknown: Ctx = { ...storeWith({ free: async () => null }), env: floor };
    expect((await upload(fx.asA, 'a/floor.pdf', PDF, 0, unknown)).version).toBe(1);
  });

  it('leaves no row, no node and no version when the transaction fails after the put', async () => {
    const before = await state();
    const error = await upload(fx.asA, 'a/failed.pdf', PDF, 0, storeWith({ put: failingPut })).then(
      () => null,
      (thrown: Error) => thrown,
    );
    expect(error?.message).toBe('disk');
    expect(await blobs('a/failed.pdf')).toHaveLength(0);
    expect(await nodesAt('a/failed.pdf')).toBe(0);
    // The value stays on disk with no row: the daily sweep of a later task removes it.
    expect(await state()).toEqual({ ...before, stored: before.stored + 1 });
  });
});

describe('uploads at once', () => {
  it('runs two, answers the third busy, and gives each slot back when its upload ends', async () => {
    let entered = 0;
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const waiting = storeWith({
      put: async (key, bytes) => {
        entered += 1;
        await held;
        await files.put(key, bytes);
      },
    });
    // At the root: two new files in one new folder would wait on each other's folder row.
    const first = upload(fx.asA, 'busy-one.pdf', PDF, 0, waiting);
    const second = upload(fx.asA, 'busy-two.pdf', PDF, 0, waiting);
    try {
      await vi.waitFor(() => expect(entered).toBe(2), { timeout: 20_000, interval: 20 });
      const third = await failure(upload(fx.asA, 'busy-three.pdf', PDF, 0, waiting));
      expect(third.code).toBe('busy');
      expect(third.extra).toEqual({ retryAfterSeconds: 1 });
      expect(third.message).toBe(
        'Two uploads are already running. Send the request again in a second.',
      );
      expect(entered).toBe(2);
      // A request that is refused before it takes a slot is still refused for its own reason.
      expect((await failure(upload(fx.asA, 'busy.png', PNG, 0, waiting))).extra.reason).toBe(
        'unsupported_type',
      );
    } finally {
      release();
    }
    expect((await first).version).toBe(1);
    expect((await second).version).toBe(1);
    expect((await upload(fx.asA, 'busy-three.pdf', PDF)).version).toBe(1);

    // A failed upload gives its slot back too: two failures would otherwise fill both.
    for (const path of ['busy-fail-1.pdf', 'busy-fail-2.pdf']) {
      await expect(upload(fx.asA, path, PDF, 0, storeWith({ put: failingPut }))).rejects.toThrow(
        'disk',
      );
    }
    // And one refused inside the transaction, before the put.
    for (let i = 0; i < 2; i += 1) {
      expect((await failure(upload(fx.asA, PLAN, PDF, 0))).code).toBe('conflict');
    }
    expect((await upload(fx.asA, 'busy-four.pdf', PDF)).version).toBe(1);
  }, 60_000);
});

describe('File.original on the file routes', () => {
  it('reports the older original after a text write, with originals off too', async () => {
    const edited = (await putFile(ctx, fx.asA, {
      path: PLAN,
      body: 'edited',
      baseVersion: 1,
    })) as { version: number; original?: unknown };
    expect(edited.version).toBe(2);
    const original = { version: 1, mediaType: 'application/pdf', sizeBytes: PDF.length };
    expect(edited.original).toEqual(original);
    expect((await getFile(ctx, fx.asA, { path: PLAN })).original).toEqual(original);
    expect((await getFile(ctx, fx.asA, { path: PLAN, version: 1 })).original).toEqual(original);
    // Read from the database: a server without ORIGINALS_DIR reports it as well.
    expect((await getFile(fx.ctx, fx.asA, { path: PLAN })).original).toEqual(original);
    expect(await blobs(PLAN)).toHaveLength(1);
  });

  it('keeps the original of the restored version: a second row for the same stored bytes', async () => {
    const before = await stored();
    const restored = await restoreFile(ctx, fx.asA, { path: PLAN, version: 1 });
    expect(restored.version).toBe(3);
    expect(restored.original).toEqual({
      version: 3,
      mediaType: 'application/pdf',
      sizeBytes: PDF.length,
    });
    const rows = await blobs(PLAN);
    expect(rows.map((row) => row.version)).toEqual([1, 3]);
    expect(rows[1]?.id).not.toBe(rows[0]?.id);
    expect(rows[1]?.store_key).toBe(rows[0]?.store_key);
    expect(rows[1]).toMatchObject({ media_type: 'application/pdf', size_bytes: PDF.length });
    expect(blobIdOf((rows[1] as { store_key: string }).store_key)).toBe(rows[0]?.id);
    expect(await stored()).toBe(before); // nothing on disk is copied
    expect((await getFile(ctx, fx.asA, { path: PLAN })).original?.version).toBe(3);
    // The restore's own event is still the last one, with the detail it always had.
    const [event] = await fx.admin.execute<{ action: string; detail: unknown }>(sql`
      select action, detail from audit_events
       where workspace_id = ${fx.kenso} and action like 'file.%' and action <> 'file.read'
       order by seq desc limit 1`);
    expect(event).toEqual({ action: 'file.restore', detail: { version: 3, restoredFrom: 1 } });
  });

  it('a new upload replaces the original, and a restore of the older version brings its bytes back', async () => {
    const second = await upload(fx.asA, PLAN, SECOND_PDF, 3);
    expect(second.original).toEqual({
      version: 4,
      mediaType: 'application/pdf',
      sizeBytes: SECOND_PDF.length,
    });
    const restored = await restoreFile(ctx, fx.asA, { path: PLAN, version: 2 });
    expect(restored.version).toBe(5);
    // Version 2 was a text write on top of the first upload: its original is the first one.
    expect(restored.original).toEqual({
      version: 5,
      mediaType: 'application/pdf',
      sizeBytes: PDF.length,
    });
    const rows = await blobs(PLAN);
    expect(rows.map((row) => row.version)).toEqual([1, 3, 4, 5]);
    expect(rows[3]?.store_key).toBe(rows[0]?.store_key);
    expect(rows[2]?.store_key).not.toBe(rows[0]?.store_key);
  });

  it('restores a file that never had an original with none, and adds no row', async () => {
    await putFile(ctx, fx.asA, { path: 'notes/plain.md', body: 'one', baseVersion: 0 });
    await putFile(ctx, fx.asA, { path: 'notes/plain.md', body: 'two', baseVersion: 1 });
    const before = await count('file_blobs');
    const restored = await restoreFile(ctx, fx.asA, { path: 'notes/plain.md', version: 1 });
    expect(restored).toMatchObject({ version: 3, body: 'one', original: null });
    expect((await getFile(ctx, fx.asA, { path: 'notes/plain.md' })).original).toBeNull();
    expect(await count('file_blobs')).toBe(before);
  });

  it('refuses a restore of a version from before the first upload, and writes nothing: it would show the newest original beside the old text', async () => {
    await putFile(ctx, fx.asA, { path: 'notes/late.pdf', body: 'typed', baseVersion: 0 });
    await upload(fx.asA, 'notes/late.pdf', PDF, 1);
    const versions = await count('file_versions');
    await expect(
      restoreFile(ctx, fx.asA, { path: 'notes/late.pdf', version: 1 }),
    ).rejects.toMatchObject({ code: 'conflict', message: TEXT_ONLY_NOT_RESTORED });
    expect(await count('file_versions')).toBe(versions);
    const file = await getFile(ctx, fx.asA, { path: 'notes/late.pdf' });
    expect(file).toMatchObject({ version: 2, original: { version: 2 } });
    expect((await blobs('notes/late.pdf')).map((row) => row.version)).toEqual([2]);
    // A version written after the upload keeps that original, so it still restores.
    await putFile(ctx, fx.asA, { path: 'notes/late.pdf', body: 'edited', baseVersion: 2 });
    const restored = await restoreFile(ctx, fx.asA, { path: 'notes/late.pdf', version: 2 });
    expect(restored).toMatchObject({ version: 4, original: { version: 4 } });
  });
});

describe('what is logged', () => {
  it('holds no path, file name or text of the file', async () => {
    const logged: unknown[] = [];
    const spies = [vi.spyOn(console, 'log'), vi.spyOn(console, 'error'), vi.spyOn(console, 'warn')];
    for (const spy of spies) spy.mockImplementation((...args) => void logged.push(...args));
    try {
      await putOriginal(ctx, fx.asA, {
        path: 'hr/secret-plan.pdf',
        baseVersion: 0,
        body: 'Twenty days a year',
        file: PDF,
      });
      const refused = putOriginal(ctx, fx.asA, {
        path: 'hr/secret-plan.pdf',
        baseVersion: 0,
        body: 'Twenty days a year',
        file: PNG,
      });
      await expect(refused).rejects.toMatchObject({ code: 'invalid_request' });
      const failed = putOriginal(storeWith({ put: failingPut }), fx.asA, {
        path: 'hr/secret-plan-2.pdf',
        baseVersion: 0,
        body: 'Twenty days a year',
        file: PDF,
      });
      await expect(failed).rejects.toThrow('disk');
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    const text = logged.map((entry) => String(entry)).join('\n');
    expect(text).not.toContain('secret-plan');
    expect(text).not.toContain('Twenty days');
    expect(text).not.toContain('%PDF');
  });
});
