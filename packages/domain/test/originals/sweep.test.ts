// Web wiring, Stage 3 (web 68): the daily originals sweep and the workspace quota. sweepOriginals
// deletes from the store every value no file_blobs row points at any more and that is older than
// 24 hours, and deletes nothing on an empty or wrong database. workspaceOriginalBytes counts what
// a workspace holds (packages/db/sql/105-originals-sweep.sql). No test waits a day: a sweep is
// given a clock a day ahead.
import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLocalFileStore, type FileStore } from '@onebrain/core';
import { type Caller, type Db, withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { pgErrorCode } from '../../src/errors.ts';
import { putFile } from '../../src/files/put.ts';
import { BOARD_NOT_KEPT, restoreFile } from '../../src/files/restore.ts';
import { purgeDeleted } from '../../src/lifecycle/purge.ts';
import { storeKey, workspaceOriginalBytes } from '../../src/originals/blobs.ts';
import { getOriginal } from '../../src/originals/get.ts';
import { putOriginal } from '../../src/originals/put.ts';
import {
  ORPHAN_MIN_AGE_MS,
  SWEEP_BATCH,
  SWEEP_GUARD_FILES,
  sweepOriginals,
} from '../../src/originals/sweep.ts';
import { deleteNode } from '../../src/tree/delete.ts';
import type { Ctx } from '../../src/types.ts';
import { type Fixture, setup } from '../chunks/fixture.ts';
import { PDF } from './bytes.ts';

/** A board whose bytes differ for each `n`. */
const boardBytes = (n: number) => Buffer.from(JSON.stringify({ v: 1, els: [{ id: `e${n}` }] }));

let fx: Fixture;
let files: FileStore;
let ctx: Ctx;
beforeAll(async () => {
  fx = await setup();
  files = createLocalFileStore(mkdtempSync(join(tmpdir(), 'onebrain-originals-')));
  // The upload refuses under ORIGINALS_MIN_FREE_BYTES of free disk (5 GB by default): no floor here.
  ctx = { ...fx.ctx, files, env: { ...fx.ctx.env, ORIGINALS_MIN_FREE_BYTES: 0 } };
});
afterAll(() => fx?.close());
afterEach(() => vi.restoreAllMocks());

const LATER = () => new Date(Date.now() + ORPHAN_MIN_AGE_MS + 60_000); // a day and a minute from now
const sweep = (now: Date = LATER(), store: FileStore = files) =>
  sweepOriginals({ db: fx.deps.db, files: store }, now);
const upload = (path: string, caller = fx.asA, on: Ctx = ctx) =>
  putOriginal(on, caller, { path, baseVersion: 0, body: `Text of ${path}`, file: PDF });
const keyOf = async (path: string, workspaceId = fx.kenso) =>
  (
    await fx.admin.execute<{ store_key: string }>(sql`
      select b.store_key from file_blobs b join nodes n on n.id = b.node_id
       where n.path = ${path} and n.workspace_id = ${workspaceId} order by b.version limit 1`)
  )[0]?.store_key as string;
const listedIn = async (store: FileStore, prefix = '') => {
  const keys: string[] = [];
  for await (const entry of store.list(prefix)) keys.push(entry.key);
  return keys;
};
const listed = (prefix = '') => listedIn(files, prefix);
const used = (caller: Caller = fx.asA) =>
  withPrincipal(fx.ctx.db, caller, (tx) => workspaceOriginalBytes(tx));
const newStore = () => createLocalFileStore(mkdtempSync(join(tmpdir(), 'onebrain-originals-')));
/** `count` stored values with no row, one byte each, in workspace kenso: their keys. */
const putOrphans = async (count: number, store: FileStore = files) => {
  const keys = Array.from({ length: count }, () => storeKey(fx.kenso, randomUUID()));
  for (let at = 0; at < keys.length; at += 25) {
    await Promise.all(keys.slice(at, at + 25).map((key) => store.put(key, Buffer.from('x'))));
  }
  return keys;
};
/** `store`, whose list also yields `count` made-up files written a day ahead: young for any sweep here. */
const withYoung = (store: FileStore, count: number): FileStore => ({
  ...store,
  list: async function* (prefix: string) {
    yield* store.list(prefix);
    for (let i = 0; i < count; i += 1) {
      yield { key: storeKey(fx.kenso, randomUUID()), size: 1, modifiedAt: LATER() };
    }
  },
});
const nodeOf = async (path: string, workspaceId = fx.kenso) =>
  (
    await fx.admin.execute<{ id: string }>(
      sql`select id from nodes where path = ${path} and workspace_id = ${workspaceId}`,
    )
  )[0]?.id as string;
/** Deletes the file as its writer does, ages the delete past the 30 days and runs the purge. */
const purge = async (path: string) => {
  const id = await nodeOf(path);
  await fx.admin.execute(
    sql`update nodes set deleted_at = now() - make_interval(days => 31) where id = ${id}`,
  );
  await purgeDeleted({ db: fx.deps.db });
  return id;
};
const blobRows = async (nodeId: string) =>
  Number(
    (
      await fx.admin.execute<{ n: number }>(
        sql`select count(*)::int as n from file_blobs where node_id = ${nodeId}`,
      )
    )[0]?.n,
  );
/** What one console call wrote, as text. */
const written = (spy: { mock: { calls: unknown[][] } }) =>
  spy.mock.calls.map((call) => call.map(String).join(' '));
const quiet = (method: 'log' | 'error') => vi.spyOn(console, method).mockImplementation(() => {});

describe('sweepOriginals', () => {
  it('leaves a file younger than 24 hours, row or no row', async () => {
    await upload('sweep/live.pdf');
    const orphan = storeKey(fx.kenso, randomUUID());
    await files.put(orphan, PDF);
    const report = await sweepOriginals({ db: fx.deps.db, files }, new Date());
    expect(report).toMatchObject({ deleted: 0, kept: 0, refused: null });
    expect(report?.young).toBeGreaterThanOrEqual(2);
    expect(await files.get(orphan)).not.toBeNull();
  });

  it('deletes an orphan older than 24 hours and keeps every key a row points at', async () => {
    const live = await keyOf('sweep/live.pdf');
    const orphans = await listed().then((keys) => keys.filter((key) => key !== live));
    expect(orphans.length).toBeGreaterThanOrEqual(1);
    const report = await sweep();
    expect(report?.deleted).toBe(orphans.length);
    expect(report?.kept).toBeGreaterThanOrEqual(1);
    expect(report).toMatchObject({ young: 0, skipped: 0, failed: 0, refused: null });
    expect(await files.get(live)).not.toBeNull();
    for (const key of orphans) expect(await files.get(key)).toBeNull();
  });

  it('answers null and reads nothing when the worker has no store', async () => {
    const db = {
      execute: () => {
        throw new Error('The sweep read the database');
      },
    } as unknown as Db;
    expect(await sweepOriginals({ db }, LATER())).toBeNull();
    expect(await sweepOriginals({ db: fx.deps.db }, LATER())).toBeNull();
  });

  it('keeps a key a row of another workspace points at', async () => {
    await upload('sweep/there.pdf', fx.asAInOther);
    const there = await keyOf('sweep/there.pdf', fx.other);
    expect(there.startsWith(`${fx.other}/`)).toBe(true);
    const report = await sweep();
    expect(report).toMatchObject({ deleted: 0, refused: null });
    expect(await files.get(there)).not.toBeNull();
    expect(await files.get(await keyOf('sweep/live.pdf'))).not.toBeNull();
  });

  it("keeps the bytes a text restore's row shares while either row lives", async () => {
    const path = 'sweep/shared.pdf';
    await upload(path);
    await putFile(ctx, fx.asA, { path, body: 'Typed by hand', baseVersion: 1 });
    await restoreFile(ctx, fx.asA, { path, version: 1 });
    const node = await nodeOf(path);
    const rows = await fx.admin.execute<{ version: number; store_key: string }>(
      sql`select version, store_key from file_blobs where node_id = ${node} order by version`,
    );
    expect(rows.map((row) => row.version)).toEqual([1, 3]);
    const key = rows[0]?.store_key as string;
    expect(rows[1]?.store_key).toBe(key);

    await fx.admin.execute(sql`delete from file_blobs where node_id = ${node} and version = 1`);
    expect(await sweep()).toMatchObject({ deleted: 0, refused: null });
    expect(await files.get(key)).not.toBeNull();
    const read = await getOriginal(ctx, fx.asA, { path });
    expect(Buffer.from(read.bytes).equals(PDF)).toBe(true);

    await fx.admin.execute(sql`delete from file_blobs where node_id = ${node} and version = 3`);
    expect(await sweep()).toMatchObject({ deleted: 1, refused: null });
    expect(await files.get(key)).toBeNull();
  });

  it("deletes a purged file's bytes, and not before the purge took its row", async () => {
    const path = 'sweep/old.pdf';
    await upload(path);
    const key = await keyOf(path);
    await deleteNode(ctx, fx.asA, { path });
    // The row waits 30 days with its deleted node: the bytes wait with it.
    expect(await sweep()).toMatchObject({ deleted: 0, refused: null });
    expect(await files.get(key)).not.toBeNull();

    const node = await purge(path);
    expect(await blobRows(node)).toBe(0);
    expect(await sweep()).toMatchObject({ deleted: 1, refused: null });
    expect(await files.get(key)).toBeNull();
  });

  it('deletes what an upload left when its transaction failed, once it is a day old', async () => {
    const leftover = storeKey(fx.kenso, randomUUID());
    await files.put(leftover, PDF);
    expect(await sweep(new Date())).toMatchObject({ deleted: 0, refused: null });
    expect(await files.get(leftover)).not.toBeNull();
    expect(await sweep()).toMatchObject({ deleted: 1, refused: null });
    expect(await files.get(leftover)).toBeNull();
  });

  it('never asks about or deletes a listed key that is not a store key', async () => {
    const [orphan] = await putOrphans(1);
    const deletes: string[] = [];
    const wrapped: FileStore = {
      ...files,
      list: async function* (prefix: string) {
        yield { key: 'not-a-key.tmp', size: 1, modifiedAt: new Date(0) };
        yield* files.list(prefix);
      },
      delete: async (key: string) => {
        deletes.push(key);
        await files.delete(key);
      },
    };
    const report = await sweep(LATER(), wrapped);
    expect(report).toMatchObject({ skipped: 1, deleted: 1, refused: null });
    expect(deletes).toEqual([orphan]);
  });

  it('goes on after a delete that fails, and the next run takes that file again', async () => {
    const orphans = await putOrphans(3);
    const stuck = orphans[1] as string;
    const log = quiet('log');
    const wrapped: FileStore = {
      ...files,
      delete: async (key: string) => {
        if (key === stuck) throw new Error(`EACCES: ${key}`);
        await files.delete(key);
      },
    };
    const report = await sweep(LATER(), wrapped);
    expect(report).toMatchObject({ failed: 1, deleted: 2, refused: null });
    expect((await listed()).filter((key) => orphans.includes(key))).toEqual([stuck]);
    // One warning, with the error's name and nothing of its message.
    const warnings = written(log).map((line) => JSON.parse(line));
    expect(warnings).toEqual([
      {
        level: 'warn',
        time: expect.any(String),
        message: 'Could not delete an orphaned original',
        name: 'Error',
      },
    ]);
    expect(await sweep()).toMatchObject({ failed: 0, deleted: 1, refused: null });
    expect(await files.get(stuck)).toBeNull();
  });

  it('asks about more than one batch of keys and deletes them all after the last answer', async () => {
    const orphans = await putOrphans(SWEEP_BATCH + 20);
    const kept = (await listed()).length - orphans.length;
    // So many orphans alone are more than half of the store: as many young files and one more.
    const wrapped = withYoung(files, SWEEP_BATCH + 21);
    const statements: number[] = []; // files still stored when each statement ran
    const db = {
      execute: async (query: unknown) => {
        statements.push((await listed()).length);
        return fx.deps.db.execute(query as Parameters<Db['execute']>[0]);
      },
    } as unknown as Db;
    const report = await sweepOriginals({ db, files: wrapped }, LATER());
    expect(report).toEqual({
      seen: orphans.length + kept + SWEEP_BATCH + 21,
      young: SWEEP_BATCH + 21,
      kept,
      deleted: SWEEP_BATCH + 20,
      skipped: 0,
      failed: 0,
      pruned: 0,
      refused: null,
    });
    // The board prune, two batches and the guard's one question, all before the first delete.
    expect(statements).toEqual([
      orphans.length + kept,
      orphans.length + kept,
      orphans.length + kept,
      orphans.length + kept,
    ]);
    const left = new Set(await listed());
    expect(orphans.filter((key) => left.has(key))).toEqual([]);
    expect(left.size).toBe(kept);
  }, 120_000);

  it('deletes nothing when the database does not answer', async () => {
    const [orphan] = await putOrphans(1);
    // The app's connection may not call originals_known.
    const error = await sweepOriginals({ db: fx.ctx.db, files }, LATER()).then(
      () => null,
      (thrown: unknown) => thrown,
    );
    expect(pgErrorCode(error)).toBe('42501');
    expect(await files.get(orphan as string)).not.toBeNull();
    expect(await sweep()).toMatchObject({ deleted: 1, refused: null });
  });

  it('stops when its signal aborts: before the first question, and between two deletes', async () => {
    const orphans = await putOrphans(3);
    const before = await sweepOriginals({ db: fx.deps.db, files }, LATER(), AbortSignal.abort());
    expect(before).toMatchObject({ deleted: 0, kept: 0, refused: null });
    expect((await listed()).filter((key) => orphans.includes(key))).toHaveLength(3);

    const controller = new AbortController();
    const wrapped: FileStore = {
      ...files,
      delete: async (key: string) => {
        await files.delete(key);
        controller.abort();
      },
    };
    const during = await sweepOriginals(
      { db: fx.deps.db, files: wrapped },
      LATER(),
      controller.signal,
    );
    expect(during).toMatchObject({ deleted: 1, failed: 0, refused: null });
    expect((await listed()).filter((key) => orphans.includes(key))).toHaveLength(2);
    expect(await sweep()).toMatchObject({ deleted: 2, refused: null });
  });

  it('logs no key, blob id or workspace id', async () => {
    const orphans = await putOrphans(2);
    const stuck = orphans[0] as string;
    const log = quiet('log');
    const error = quiet('error');
    const wrapped: FileStore = {
      ...files,
      delete: async (key: string) => {
        if (key === stuck) throw new Error(`EACCES: ${key}`);
        await files.delete(key);
      },
    };
    expect(await sweep(LATER(), wrapped)).toMatchObject({ deleted: 1, failed: 1 });
    expect(await sweep()).toMatchObject({ deleted: 1, failed: 0 });
    const text = [...written(log), ...written(error)].join('\n');
    expect(text).toContain('Could not delete an orphaned original');
    for (const key of orphans) {
      expect(text).not.toContain(key);
      expect(text).not.toContain(key.slice(key.indexOf('/') + 1));
    }
    expect(text).not.toContain(fx.kenso);
  });
});

describe("sweepOriginals: a board's old versions", () => {
  const uploadBoard = (path: string, n: number, baseVersion: number) =>
    putOriginal(ctx, fx.asA, { path, baseVersion, body: `Board ${n}`, file: boardBytes(n) });
  const keysOf = async (path: string) =>
    (
      await fx.admin.execute<{ version: number; store_key: string }>(sql`
        select b.version, b.store_key from file_blobs b join nodes n on n.id = b.node_id
         where n.path = ${path} and n.workspace_id = ${fx.kenso} order by b.version`)
    ).map((row) => ({ version: row.version, key: row.store_key }));
  /** Moves the rows of the file at `path` `days` into the past, as if written then. */
  const ageRows = async (path: string, days: number) =>
    fx.admin.execute(sql`
      update file_blobs set created_at = created_at - make_interval(days => ${days})
       where node_id = ${await nodeOf(path)}`);
  const originalOf = async (path: string, version?: number) =>
    getOriginal(ctx, fx.asA, { path, ...(version ? { version } : {}) }).then(
      (read) => Buffer.from(read.bytes),
      (error: { code?: string; message?: string }) => `${error.code}: ${error.message}`,
    );
  /**
   * The start of the current UTC minute or clock hour, read once. A case that puts several saves in
   * one minute or hour places each from this one value: Postgres's now(), read again in each
   * statement, can pass into the next minute between two of them, and the saves then land in two
   * minutes.
   */
  const clockStart = async (unit: 'minute' | 'hour') =>
    (
      await fx.admin.execute<{ at: string }>(
        sql`select date_trunc(${unit}, now(), 'UTC')::text as at`,
      )
    )[0]?.at as string;
  /**
   * Saves versions 1 to `count` of a board. A save lets go of the older saves of its minute (and,
   * past an hour, of its clock hour), so each save but the last is moved, right after it is
   * written, into a clock hour of its own before this one: all `count` rows stay for the case to
   * move where it needs them. Each move reads now() again, which is safe here: a later clock hour
   * only moves the later saves later, each still in a clock hour of its own.
   */
  const saveBoards = async (path: string, count: number) => {
    for (let n = 1; n <= count; n += 1) {
      await uploadBoard(path, n, n - 1);
      if (n < count) {
        await fx.admin.execute(sql`
          update file_blobs
             set created_at = date_trunc('hour', now(), 'UTC') - make_interval(hours => ${count - n})
           where node_id = ${await nodeOf(path)} and version = ${n}`);
      }
    }
  };

  it('gives 50 autosaves of a board back to the quota after 7 days, and keeps the newest', async () => {
    await sweep(); // what the cases above left: this case counts its own files only
    const path = 'sweep/plan.board';
    const before = await used();
    await saveBoards(path, 50);
    expect(await used()).toBeGreaterThan(before + 49 * boardBytes(1).length);
    const rows = await keysOf(path);
    expect(rows).toHaveLength(50);

    // A week on, the rows are what a board left behind: still all there until the sweep.
    await ageRows(path, 8);
    const error = quiet('error');
    const report = await sweep();
    expect(report).toMatchObject({ pruned: 49, deleted: 49, failed: 0, refused: null });
    expect(error).not.toHaveBeenCalled();

    expect(await used()).toBe(before + boardBytes(50).length);
    expect(await keysOf(path)).toEqual([rows[49]]);
    for (const row of rows.slice(0, 49)) expect(await files.get(row.key)).toBeNull();
    expect(await originalOf(path)).toEqual(boardBytes(50));
    // The cost: an older version shows its text only.
    expect(await originalOf(path, 1)).toBe('not_found: This file has no original');
    // And it cannot be restored: the newest save at or before it is another save's drawing.
    await expect(restoreFile(ctx, fx.asA, { path, version: 10 })).rejects.toMatchObject({
      code: 'conflict',
      message: BOARD_NOT_KEPT,
    });
    const [node] = await fx.admin.execute<{ current_version: number }>(
      sql`select current_version from nodes where id = ${await nodeOf(path)}`,
    );
    expect(node?.current_version).toBe(50);
    // And a second sweep finds nothing more to let go.
    expect(await sweep()).toMatchObject({ pruned: 0, deleted: 0, refused: null });
  });

  it("keeps a board's newest save of each hour younger than 7 days, and every old version of a pdf", async () => {
    await saveBoards('sweep/fresh.board', 2);
    await upload('sweep/twice.pdf');
    await putOriginal(ctx, fx.asA, {
      path: 'sweep/twice.pdf',
      baseVersion: 1,
      body: 'Second upload',
      file: PDF,
    });
    await ageRows('sweep/twice.pdf', 8);
    // Version 1 six days and at least three hours ago, version 2 six days ago: two clock hours.
    await ageRows('sweep/fresh.board', 6);
    await fx.admin.execute(sql`
      update file_blobs set created_at = created_at - interval '2 hours'
       where node_id = ${await nodeOf('sweep/fresh.board')} and version = 1`);
    expect(await sweep()).toMatchObject({ pruned: 0, deleted: 0, refused: null });
    expect(await keysOf('sweep/fresh.board')).toHaveLength(2);
    expect(await keysOf('sweep/twice.pdf')).toHaveLength(2);
  });

  it('keeps the bytes an old version shares with the newest through a text restore', async () => {
    const path = 'sweep/restored.board';
    await saveBoards(path, 3);
    await restoreFile(ctx, fx.asA, { path, version: 1 }); // version 4 points at version 1's bytes
    const rows = await keysOf(path);
    expect(rows.map((row) => row.version)).toEqual([1, 2, 3, 4]);
    expect(rows[3]?.key).toBe(rows[0]?.key);
    await ageRows(path, 8);

    expect(await sweep()).toMatchObject({ pruned: 3, deleted: 2, refused: null });
    expect(await keysOf(path)).toEqual([rows[3]]);
    expect(await files.get(rows[0]?.key as string)).not.toBeNull();
    expect(await files.get(rows[1]?.key as string)).toBeNull();
    expect(await files.get(rows[2]?.key as string)).toBeNull();
    expect(await originalOf(path)).toEqual(boardBytes(1));
  });

  it("keeps a board's newest save of each clock hour once it is an hour old, and refuses to restore a save it let go", async () => {
    const path = 'sweep/hours.board';
    await saveBoards(path, 6);
    const rows = await keysOf(path);
    // Versions 1 to 3 in one clock hour 3 days ago, 4 and 5 in the next one; 6 is younger than an hour.
    const node = await nodeOf(path);
    const hour = await clockStart('hour');
    for (const [version, mins] of [
      [1, 5],
      [2, 20],
      [3, 50],
      [4, 70],
      [5, 100],
    ] as const) {
      await fx.admin.execute(sql`
        update file_blobs
           set created_at = ${hour}::timestamptz - interval '3 days' + make_interval(mins => ${mins})
         where node_id = ${node} and version = ${version}`);
    }

    expect(await sweep()).toMatchObject({ pruned: 3, deleted: 3, refused: null });
    expect((await keysOf(path)).map((row) => row.version)).toEqual([3, 5, 6]);
    for (const at of [0, 1, 3]) expect(await files.get(rows[at]?.key as string)).toBeNull();

    // A save the sweep let go is refused, and nothing is written.
    await expect(restoreFile(ctx, fx.asA, { path, version: 2 })).rejects.toMatchObject({
      code: 'conflict',
      message: BOARD_NOT_KEPT,
    });
    expect((await keysOf(path)).map((row) => row.version)).toEqual([3, 5, 6]);
    // A kept one brings back its own drawing.
    const restored = await restoreFile(ctx, fx.asA, { path, version: 3 });
    expect(restored.version).toBe(7);
    expect(await originalOf(path)).toEqual(boardBytes(3));
  });

  it('lets go of the older saves of a past clock hour at the next save, before any sweep', async () => {
    const path = 'sweep/thin-hour.board';
    const before = await used();
    const keys: string[] = [];
    const hour = await clockStart('hour');
    for (let n = 1; n <= 6; n += 1) {
      await uploadBoard(path, n, n - 1);
      keys.push((await keysOf(path)).at(-1)?.key as string);
      if (n < 6) {
        // Saves 1 to 5 in one clock hour 3 days ago, as if written then.
        await fx.admin.execute(sql`
          update file_blobs
             set created_at = ${hour}::timestamptz - interval '3 days' + make_interval(mins => ${n * 10})
           where node_id = ${await nodeOf(path)} and version = ${n}`);
      }
    }
    expect((await keysOf(path)).map((row) => row.version)).toEqual([5, 6]);
    for (const key of keys.slice(0, 4)) expect(await files.get(key)).toBeNull();
    expect(await used()).toBe(before + boardBytes(5).length + boardBytes(6).length);
    await expect(restoreFile(ctx, fx.asA, { path, version: 2 })).rejects.toMatchObject({
      code: 'conflict',
      message: BOARD_NOT_KEPT,
    });
  });

  it('keeps the newest save of each minute of the last hour, and every upload of a pdf', async () => {
    const path = 'sweep/thin-minute.board';
    const keys: string[] = [];
    const minute = await clockStart('minute');
    for (let n = 1; n <= 3; n += 1) {
      await uploadBoard(path, n, n - 1);
      keys.push((await keysOf(path)).at(-1)?.key as string);
      if (n < 3) {
        // Saves 1 and 2 in one clock minute ten minutes ago.
        await fx.admin.execute(sql`
          update file_blobs
             set created_at = ${minute}::timestamptz - interval '10 minutes' + make_interval(secs => ${n * 20})
           where node_id = ${await nodeOf(path)} and version = ${n}`);
      }
    }
    expect((await keysOf(path)).map((row) => row.version)).toEqual([2, 3]);
    expect(await files.get(keys[0] as string)).toBeNull();
    await expect(restoreFile(ctx, fx.asA, { path, version: 1 })).rejects.toMatchObject({
      code: 'conflict',
      message: BOARD_NOT_KEPT,
    });
    // Only a board is thinned: a pdf uploaded twice in one minute keeps both originals.
    await upload('sweep/thin-twice.pdf');
    await putOriginal(ctx, fx.asA, {
      path: 'sweep/thin-twice.pdf',
      baseVersion: 1,
      body: 'Second upload',
      file: PDF,
    });
    expect(await keysOf('sweep/thin-twice.pdf')).toHaveLength(2);
  });

  it("answers the save when deleting a let-go save's bytes fails, and leaves those bytes to the sweep", async () => {
    const path = 'sweep/thin-stuck.board';
    await uploadBoard(path, 1, 0);
    const [first] = await keysOf(path);
    // Save 1 in the current minute's place ten minutes ago, and save 2 in the same minute.
    const minuteAgo = sql`${await clockStart('minute')}::timestamptz - interval '10 minutes'`;
    await fx.admin.execute(sql`
      update file_blobs set created_at = ${minuteAgo} + interval '10 seconds'
       where node_id = ${await nodeOf(path)} and version = 1`);
    await uploadBoard(path, 2, 1);
    await fx.admin.execute(sql`
      update file_blobs set created_at = ${minuteAgo} + interval '40 seconds'
       where node_id = ${await nodeOf(path)} and version = 2`);
    // A store whose deletes fail, as "goes on after a delete that fails" builds one.
    const stuck: FileStore = {
      ...files,
      delete: async () => {
        throw new Error('EACCES');
      },
    };
    const third = await putOriginal({ ...ctx, files: stuck }, fx.asA, {
      path,
      baseVersion: 2,
      body: 'Board 3',
      file: boardBytes(3),
    });
    expect(third.version).toBe(3);
    expect((await keysOf(path)).map((row) => row.version)).toEqual([2, 3]);
    expect(await files.get(first?.key as string)).not.toBeNull(); // the sweep's, a day later
  });

  it('serves a reader the save it read as current when the next save lands before its byte read', async () => {
    const path = 'sweep/read-race.board';
    await uploadBoard(path, 1, 0);
    // The next save lands, in the same clock minute, between the reader's row read and its byte
    // read; on the base it lets version 1 go and deletes its bytes after its commit.
    let saved = false;
    const racing: FileStore = {
      ...files,
      get: async (key) => {
        if (!saved) {
          saved = true;
          await uploadBoard(path, 2, 1);
        }
        return files.get(key);
      },
    };
    const error = quiet('error');
    const read = await getOriginal({ ...ctx, files: racing }, fx.asA, { path });
    expect(Buffer.from(read.bytes)).toEqual(boardBytes(1));
    expect(error).not.toHaveBeenCalled();
    expect((await keysOf(path)).map((row) => row.version)).toEqual([1, 2]);
  });

  it('keeps a week-old save a reader opened as current until the next save is a minute old', async () => {
    const path = 'sweep/reopened.board';
    await uploadBoard(path, 1, 0);
    await ageRows(path, 8); // nobody drew on it for a week
    const [first] = await keysOf(path);
    // A reader opened version 1, the current one; a save lands before it asks for the bytes.
    await uploadBoard(path, 2, 1);
    expect((await keysOf(path)).map((row) => row.version)).toEqual([1, 2]);
    expect(await originalOf(path, 1)).toEqual(boardBytes(1));
    // Once the save that replaced it is a minute old, it goes as before.
    await fx.admin.execute(sql`
      update file_blobs set created_at = created_at - interval '2 minutes'
       where node_id = ${await nodeOf(path)} and version = 2`);
    await sweep();
    expect((await keysOf(path)).map((row) => row.version)).toEqual([2]);
    expect(await files.get(first?.key as string)).toBeNull();
  });
});

describe('sweepOriginals: the guard against an empty or wrong database', () => {
  /** The one line the guard wrote to console.error, parsed. */
  const refusal = (spy: { mock: { calls: unknown[][] } }) => {
    expect(spy.mock.calls).toHaveLength(1);
    const { time: _time, ...line } = JSON.parse(String(spy.mock.calls[0]?.[0]));
    return line;
  };

  it('deletes nothing when the orphans are more than half of the stored files and more than 20, and says so once', async () => {
    await sweep(); // what the cases above left: this case counts its own files only
    const second = newStore();
    await second.put(await keyOf('sweep/live.pdf'), PDF); // one listed file has a row
    const orphans = await putOrphans(SWEEP_GUARD_FILES + 1, second);
    const error = quiet('error');
    const report = await sweep(LATER(), second);
    expect(report).toEqual({
      seen: SWEEP_GUARD_FILES + 2,
      young: 0,
      kept: 1,
      deleted: 0,
      skipped: 0,
      failed: 0,
      pruned: 0,
      refused: 'too_many',
    });
    expect((await listedIn(second)).length).toBe(SWEEP_GUARD_FILES + 2);
    expect(refusal(error)).toEqual({
      level: 'error',
      message: 'The originals sweep deleted nothing',
      reason: 'too_many',
      stored: SWEEP_GUARD_FILES + 2,
      orphans: SWEEP_GUARD_FILES + 1,
    });
    for (const key of orphans) expect(String(error.mock.calls[0]?.[0])).not.toContain(key);

    // Refused again the next night: nothing changed.
    expect(await sweep(LATER(), second)).toMatchObject({ refused: 'too_many', deleted: 0 });
    expect(error.mock.calls).toHaveLength(2);

    // 20 orphans are never too many, whatever share of the store they are.
    await second.delete(orphans[0] as string);
    expect(await sweep(LATER(), second)).toMatchObject({
      refused: null,
      deleted: SWEEP_GUARD_FILES,
      kept: 1,
    });
    expect(error.mock.calls).toHaveLength(2);
    expect(await listedIn(second)).toEqual([await keyOf('sweep/live.pdf')]);
  });

  it('deletes when the orphans are exactly half of the stored files', async () => {
    const third = newStore();
    const orphans = await putOrphans(SWEEP_GUARD_FILES + 2, third);
    const error = quiet('error');
    const report = await sweep(LATER(), withYoung(third, orphans.length));
    expect(report).toMatchObject({
      seen: orphans.length * 2,
      young: orphans.length,
      deleted: orphans.length,
      refused: null,
    });
    expect(await listedIn(third)).toEqual([]);
    expect(error).not.toHaveBeenCalled();

    // One young file fewer and they are more than half: nothing goes.
    const fourth = newStore();
    const more = await putOrphans(SWEEP_GUARD_FILES + 2, fourth);
    expect(await sweep(LATER(), withYoung(fourth, more.length - 1))).toMatchObject({
      refused: 'too_many',
      deleted: 0,
    });
    expect((await listedIn(fourth)).length).toBe(more.length);
  });

  it('lets an operator allow one night of more orphans with ORIGINALS_SWEEP_ALLOW, and no more than that', async () => {
    const store = newStore();
    const orphans = await putOrphans(30, store);
    const listing = withYoung(store, 10); // 30 orphans of 40 stored files
    const run = (allow?: number) =>
      sweepOriginals(
        { db: fx.deps.db, files: listing, env: { ORIGINALS_SWEEP_ALLOW: allow } },
        LATER(),
      );
    const error = quiet('error');
    expect(await run()).toMatchObject({ seen: 40, refused: 'too_many', deleted: 0 });
    expect(await run(29)).toMatchObject({ refused: 'too_many', deleted: 0 });
    expect(error.mock.calls).toHaveLength(2);
    expect(refusal({ mock: { calls: error.mock.calls.slice(1) } })).toMatchObject({
      reason: 'too_many',
      stored: 40,
      orphans: 30,
    });
    expect((await listedIn(store)).length).toBe(orphans.length);

    expect(await run(30)).toMatchObject({ seen: 40, refused: null, deleted: 30 });
    expect(await listedIn(store)).toEqual([]);
    expect(error.mock.calls).toHaveLength(2);
  });

  describe('a database with no file_blobs row', () => {
    let empty: Fixture;
    beforeAll(async () => {
      empty = await setup(); // a fresh database: no row exists
    });
    afterAll(() => empty?.close());

    it('deletes nothing while the store holds a file it would delete, says so once a run, and sweeps again after the first upload', async () => {
      const store = newStore();
      const run = (now: Date, on: FileStore = store) =>
        sweepOriginals({ db: empty.deps.db, files: on }, now);
      const orphan = storeKey(empty.kenso, randomUUID());
      await store.put(orphan, PDF);

      // An empty store beside an empty database is a new server: nothing to say.
      let error = quiet('error');
      expect(await run(LATER(), newStore())).toMatchObject({ seen: 0, deleted: 0, refused: null });
      expect(error).not.toHaveBeenCalled();

      expect(await run(LATER())).toMatchObject({ seen: 1, deleted: 0, refused: 'no_rows' });
      expect(await store.get(orphan)).not.toBeNull();
      expect(refusal(error)).toEqual({
        level: 'error',
        message: 'The originals sweep deleted nothing',
        reason: 'no_rows',
        stored: 1,
        orphans: 1,
      });
      expect(String(error.mock.calls[0]?.[0])).not.toContain(orphan);

      // A young file is no orphan: nothing would be deleted, so there is nothing to refuse.
      error.mockRestore();
      error = quiet('error');
      expect(await run(new Date())).toMatchObject({ young: 1, deleted: 0, refused: null });
      expect(error).not.toHaveBeenCalled();

      // The first upload that commits ends it.
      error.mockRestore();
      error = quiet('error');
      const on: Ctx = {
        ...empty.ctx,
        files: store,
        env: { ...empty.ctx.env, ORIGINALS_MIN_FREE_BYTES: 0 },
      };
      await upload('sweep/first.pdf', empty.asA, on);
      expect(await run(LATER())).toMatchObject({ refused: null, deleted: 1, kept: 1 });
      expect(await store.get(orphan)).toBeNull();
      expect(error).not.toHaveBeenCalled();
    });
  });
});

describe('workspaceOriginalBytes', () => {
  let viewer: Caller;
  let boss: Caller;
  beforeAll(async () => {
    const member = async (email: string, role: 'admin' | 'viewer') => {
      const [row] = await fx.admin.execute<{ id: string }>(sql`
        with p as (insert into principals (kind, display_name, email) values ('user', ${email}, ${email}) returning id)
        insert into workspace_members (workspace_id, principal_id, role)
        select ${fx.kenso}, p.id, ${role} from p returning principal_id as id`);
      return (row as { id: string }).id;
    };
    const v = await member('v@test', 'viewer');
    viewer = { ...fx.asA, principalId: v, actsAs: v, role: 'viewer', email: 'v@test' };
    const b = await member('boss@test', 'admin');
    boss = { ...fx.asA, principalId: b, actsAs: b, role: 'admin', email: 'boss@test' };
    // A restricted folder with no grant to a@test: hidden from them.
    await fx.admin.execute(sql`
      insert into nodes (workspace_id, kind, name, path, owner_principal_id, access, write_policy)
      values (${fx.kenso}, 'folder', 'vault', 'vault', ${b}, 'restricted', 'inherit')`);
  });

  it('counts an upload by its size', async () => {
    const before = await used();
    await upload('quota/one.pdf');
    expect(await used()).toBe(before + PDF.length);
  });

  it('counts the bytes a text restore shares once', async () => {
    const before = await used();
    await putFile(ctx, fx.asA, { path: 'quota/one.pdf', body: 'Typed by hand', baseVersion: 1 });
    expect(await used()).toBe(before);
    await restoreFile(ctx, fx.asA, { path: 'quota/one.pdf', version: 1 });
    expect(await blobRows(await nodeOf('quota/one.pdf'))).toBe(2);
    expect(await used()).toBe(before);
  });

  it('counts a deleted file until the purge takes its row', async () => {
    await upload('quota/gone.pdf');
    const before = await used();
    await deleteNode(ctx, fx.asA, { path: 'quota/gone.pdf' });
    expect(await used()).toBe(before);
    await purge('quota/gone.pdf');
    expect(await used()).toBe(before - PDF.length);
  });

  it('counts what the caller cannot read', async () => {
    const before = await used();
    await upload('vault/secret.pdf', boss);
    const hidden = await getOriginal(ctx, fx.asA, { path: 'vault/secret.pdf' }).then(
      () => null,
      (error: { code?: string }) => error.code,
    );
    expect(hidden).toBe('not_found');
    expect(await used()).toBe(before + PDF.length);
    expect(await used(viewer)).toBe(before + PDF.length);
    expect(await used(boss)).toBe(before + PDF.length);
  });

  it('does not count another workspace', async () => {
    const before = await used();
    const there = await used(fx.asAInOther);
    await upload('quota/there.pdf', fx.asAInOther);
    expect(await used(fx.asAInOther)).toBe(there + PDF.length);
    expect(await used()).toBe(before);
  });

  it('refuses the upload that would pass the quota and takes the one that fills it', async () => {
    const limited = (limit: number): Ctx => ({
      ...ctx,
      env: { ...ctx.env, ORIGINALS_WORKSPACE_MAX_BYTES: limit },
    });
    const now = await used();
    const refused = await upload('quota/over.pdf', fx.asA, limited(now + PDF.length - 1)).then(
      () => null,
      (error: { code?: string; extra?: Record<string, unknown> }) => error,
    );
    expect(refused?.code).toBe('file_too_large');
    expect(refused?.extra).toMatchObject({
      reason: 'quota',
      sizeBytes: PDF.length,
      limit: now + PDF.length - 1,
    });
    expect(await used()).toBe(now);
    await upload('quota/over.pdf', fx.asA, limited(now + PDF.length));
    expect(await used()).toBe(now + PDF.length);
  });

  it("lets the API role ask only for its quota and its own board's thinning, and the worker only about keys", async () => {
    const code = (query: Promise<unknown>) =>
      query.then(
        () => null,
        (error: unknown) => pgErrorCode(error),
      );
    expect(await code(fx.ctx.db.execute(sql`select originals_known('{}'::text[])`))).toBe('42501');
    expect(await code(fx.ctx.db.execute(sql`select originals_exist()`))).toBe('42501');
    expect(await code(fx.deps.db.execute(sql`select workspace_original_bytes()`))).toBe('42501');
    expect(await code(fx.ctx.db.execute(sql`select * from originals_prune_boards()`))).toBe(
      '42501',
    );
    expect(
      await code(fx.deps.db.execute(sql`select * from originals_prune_board(gen_random_uuid())`)),
    ).toBe('42501');
    // The API role's own call needs a workspace: app_workspace_id() refuses with none set.
    expect(
      await code(fx.ctx.db.execute(sql`select * from originals_prune_board(gen_random_uuid())`)),
    ).toBe('OB001');
    expect(
      await code(
        fx.ctx.db.execute(sql`select originals_board_save_goes(gen_random_uuid(), 1, now())`),
      ),
    ).toBe('42501');
    // The worker's own two calls answer.
    const [row] = await fx.deps.db.execute<{ present: boolean }>(
      sql`select originals_exist() as present`,
    );
    expect(row?.present).toBe(true);
  });
});

// Last in the file: it ends workspace `other`.
describe('sweepOriginals: a deleted workspace', () => {
  it("deletes every stored value of a deleted workspace and keeps the other workspace's", async () => {
    await upload('sweep/gone-1.pdf', fx.asAInOther);
    await upload('sweep/gone-2.pdf', fx.asAInOther);
    await sweep(); // what the purges above left: this case counts its own files only
    const stored = await listed(`${fx.other}/`);
    expect(stored.length).toBeGreaterThanOrEqual(2);
    expect(stored.length).toBeLessThanOrEqual(SWEEP_GUARD_FILES);
    const live = await keyOf('sweep/live.pdf');

    // What delete_workspace does (packages/db/sql/41-lifecycle.sql), as the owner role.
    for (const table of ['chunk_embeddings', 'chunks', 'memories', 'source_items', 'nodes']) {
      await fx.admin.execute(
        sql`delete from ${sql.identifier(table)} where workspace_id = ${fx.other}`,
      );
    }
    await fx.admin.execute(sql`delete from workspaces where id = ${fx.other}`);

    // The rows are gone with the workspace; the bytes are a day's wait behind them.
    expect(await sweep(new Date())).toMatchObject({ deleted: 0, refused: null });
    expect((await listed(`${fx.other}/`)).length).toBe(stored.length);

    expect(await sweep()).toMatchObject({ deleted: stored.length, refused: null });
    expect(await listed(`${fx.other}/`)).toEqual([]);
    expect(await files.get(live)).not.toBeNull();
  });
});
