// recompress_set (packages/db/sql/341-recompress.sql) is the worker's one write to stored values. The job
// that called it is gone (DEV-39568); the function stays until a migration drops it, and so do its guards.
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadEnv } from '@onebrain/core';
import { type Db, withWorkspaceWorker } from '@onebrain/db';
import { createTestDatabase, type TestDatabase } from '@onebrain/db/testing';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createWorkspaceKey, LocalKeyStore } from '../../src/crypto/index.ts';
import { pgErrorCode } from '../../src/errors.ts';
import type { WorkerDeps } from '../../src/types.ts';

const SOURCES = 'source_items.content_enc';

let database: TestDatabase;
let admin: Db;
let deps: WorkerDeps;
let kenso: string;
let person: string;

beforeAll(async () => {
  database = await createTestDatabase();
  admin = database.connect('admin');
  const kekFile = join(mkdtempSync(join(tmpdir(), 'onebrain-kek-')), 'kek.key');
  writeFileSync(kekFile, randomBytes(32).toString('base64'));
  deps = { db: database.connect('worker'), keys: new LocalKeyStore(kekFile), env: loadEnv({}) };
  const [org] = await admin.execute<{ id: string }>(
    sql`insert into organizations (name, region) values ('Test', 'eu') returning id`,
  );
  const [workspace] = await admin.execute<{ id: string }>(
    sql`insert into workspaces (organization_id, name, slug) values (${org?.id}, 'kenso', 'kenso') returning id`,
  );
  kenso = workspace?.id as string;
  await admin.transaction((tx) => createWorkspaceKey(tx, deps, kenso));
  const [principal] = await admin.execute<{ id: string }>(
    sql`insert into principals (kind, display_name, email, current_workspace_id) values ('user', 'a@test', 'a@test', ${kenso}) returning id`,
  );
  person = principal?.id as string;
}, 120_000);
afterAll(() => database?.drop());

const start = () => admin.execute(sql`select recompress_start(30)`);
const stop = () => admin.execute(sql`select recompress_stop()`);
const stored = async (id: string) => {
  const [row] = await admin.execute<{ value: Buffer }>(
    sql`select content_enc as value from source_items where id = ${id}`,
  );
  return row?.value;
};

/**
 * recompress_set is the worker's one write to either table, so it holds the line in SQL: only a
 * v1 value replaced by a v2 value of the same key generation, never a NULL or a value too short to
 * open, and only while an operator has it started.
 */
describe('recompress_set', () => {
  /** A stored value of `length` bytes that starts with `head`, the rest random: the function never opens it. */
  const value = (head: number[], length: number) =>
    Buffer.concat([Buffer.from(head), randomBytes(length - head.length)]);
  const addRaw = async (content: Buffer) => {
    const id = randomUUID();
    await admin.execute(sql`
      insert into source_items (id, workspace_id, kind, owner_principal_id, content_enc, content_hash)
      values (${id}, ${kenso}, 'session', ${person}, ${content}, ${`hash-${id}`})`);
    return id;
  };
  /** recompress_set as the worker calls it: whether it wrote, or the SQLSTATE it raised. */
  const set = (id: string, old: Buffer | null, fresh: Buffer | null, column = SOURCES) =>
    withWorkspaceWorker(deps.db, kenso, (tx) =>
      tx.execute<{ written: boolean }>(
        sql`select recompress_set(${column}, ${id}::uuid, ${old}::bytea, ${fresh}::bytea) as written`,
      ),
    ).then(
      ([row]) => row?.written,
      (error: unknown) => pgErrorCode(error) ?? error,
    );
  const V1 = [0x01, 0x00, 0x01];
  const V2 = [0x02, 0x00, 0x01];

  it('refuses a NULL, an old value that is not v1 and a new value that is not v2', async () => {
    const old = value(V1, 2_000);
    const id = await addRaw(old);
    const v2Stored = value(V2, 2_000);
    const v2Id = await addRaw(v2Stored);
    await start();

    expect(await set(id, null, value(V2, 200))).toBe('22023');
    expect(await set(id, old, null)).toBe('22023');
    expect(await set(v2Id, v2Stored, value(V2, 200))).toBe('22023');
    expect(await set(id, old, value(V1, 200))).toBe('22023');
    expect(await set(id, old, value([0x03, 0x00, 0x01], 200))).toBe('22023');
    expect(await set(id, old.subarray(0, 30), value(V2, 200))).toBe('22023');
    expect(await set(id, old, value(V2, 200), 'source_items.title_enc')).toBe('22023');
    expect(await stored(id)).toEqual(old);
    expect(await stored(v2Id)).toEqual(v2Stored);
  });

  it('refuses a new value shorter than any v2 value that opens: 31 bytes and its brotli stream', async () => {
    const old = value(V1, 2_000);
    const id = await addRaw(old);
    await start();

    expect(await set(id, old, Buffer.from([0x02]))).toBe('22023');
    expect(await set(id, old, value(V2, 3))).toBe('22023');
    expect(await set(id, old, value(V2, 31))).toBe('22023');
    expect(await stored(id)).toEqual(old);
    const fresh = value(V2, 32);
    expect(await set(id, old, fresh)).toBe(true);
    expect(await stored(id)).toEqual(fresh);
  });

  it('keeps the key generation: refuses a new value of another, and works for a rotated one', async () => {
    const old = value(V1, 2_000);
    const id = await addRaw(old);
    await start();

    expect(await set(id, old, value([0x02, 0x00, 0x02], 200))).toBe('22023');
    expect(await set(id, old, value([0x02, 0x01, 0x01], 200))).toBe('22023');
    expect(await stored(id)).toEqual(old);

    // A workspace whose key is on generation 2 (or 258): v1 of it becomes v2 of it.
    for (const generation of [
      [0x00, 0x02],
      [0x01, 0x02],
    ]) {
      const rotatedOld = value([0x01, ...generation], 2_000);
      const rotated = await addRaw(rotatedOld);
      const fresh = value([0x02, ...generation], 200);
      expect(await set(rotated, rotatedOld, fresh)).toBe(true);
      expect(await stored(rotated)).toEqual(fresh);
    }
  });

  it('refuses while it is not started, before the first start and after a stop', async () => {
    await admin.execute(sql`delete from recompress_state`);
    const old = value(V1, 2_000);
    const id = await addRaw(old);

    expect(await set(id, old, value(V2, 200))).toBe('55000');
    await start();
    await stop();
    expect(await set(id, old, value(V2, 200))).toBe('55000');
    expect(await stored(id)).toEqual(old);
    await start();
    expect(await set(id, old, value(V2, 200))).toBe(true);
  });
});
