// Task 18 (cloud, DEV-20381): the transcripts move copies the sealed body of each stored session
// from source_items.content_enc to the transcripts store, byte for byte, reads it back, and only
// then empties the column. Off until an operator starts it (transcripts_move_start). Everything
// runs as onebrain_worker, as the job does.
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createMemoryObjectClient,
  createObjectFileStore,
  type FileStore,
  loadEnv,
} from '@onebrain/core';
import type { Db } from '@onebrain/db';
import { createTestDatabase, type TestDatabase } from '@onebrain/db/testing';
import { sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type MoveOptions, moveTranscripts } from '../../src/backfill/transcripts-move.ts';
import {
  createWorkspaceKey,
  decryptField,
  encryptField,
  LocalKeyStore,
} from '../../src/crypto/index.ts';
import { transcriptKey } from '../../src/transcripts/shared.ts';
import type { WorkerDeps } from '../../src/types.ts';

const COLUMN = 'source_items.content_enc';

let database: TestDatabase;
let admin: Db;
let deps: WorkerDeps;
let store: FileStore;
let kenso: string;
let other: string;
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
  const workspace = async (slug: string) => {
    const [row] = await admin.execute<{ id: string }>(
      sql`insert into workspaces (organization_id, name, slug) values (${org?.id}, ${slug}, ${slug}) returning id`,
    );
    const id = row?.id as string;
    await admin.transaction((tx) => createWorkspaceKey(tx, deps, id));
    return id;
  };
  kenso = await workspace('kenso');
  other = await workspace('other');
  const [principal] = await admin.execute<{ id: string }>(
    sql`insert into principals (kind, display_name, email, current_workspace_id) values ('user', 'a@test', 'a@test', ${kenso}) returning id`,
  );
  person = principal?.id as string;
}, 120_000);
afterAll(() => database?.drop());

beforeEach(async () => {
  await admin.execute(sql`delete from source_items`);
  await admin.execute(sql`update workspace_keys set state = 'active'`);
  // As deployed: no row until the first start (353-transcripts-move.sql).
  await admin.execute(sql`delete from transcripts_move_state`);
  store = createObjectFileStore(createMemoryObjectClient(), 'transcripts');
});
afterEach(() => vi.restoreAllMocks());

/** The test's store with some of its methods replaced. */
const wrap = (over: Partial<FileStore> = {}): FileStore => ({
  put: (key, bytes) => store.put(key, bytes),
  get: (key) => store.get(key),
  delete: (key) => store.delete(key),
  list: (prefix) => store.list(prefix),
  free: () => store.free(),
  ...over,
});
const move = (options: MoveOptions = {}, over: Partial<FileStore> = {}) =>
  moveTranscripts({ ...deps, transcripts: wrap(over) }, options);
const start = () => admin.execute(sql`select transcripts_move_start()`);
const stop = () => admin.execute(sql`select transcripts_move_stop()`);

/** A source as capture stored it before this change: its text sealed into content_enc. */
const addSource = async (options: { workspaceId?: string; kind?: string } = {}) => {
  const workspaceId = options.workspaceId ?? kenso;
  const id = randomUUID();
  const text = `The renewal email for Acme went out twice (${id}).\n`.repeat(40);
  const sealed = await admin.transaction(async (tx) =>
    Buffer.from(await encryptField(tx, deps, workspaceId, COLUMN, id, text)),
  );
  await admin.execute(sql`
    insert into source_items (id, workspace_id, kind, owner_principal_id, content_enc, content_hash)
    values (${id}, ${workspaceId}, ${options.kind ?? 'session'}, ${person}, ${sealed}, ${`hash-${id}`})`);
  return { id, workspaceId, text, sealed };
};
const rowOf = async (id: string) => {
  const [row] = await admin.execute<{
    enc: Buffer | null;
    blob: string | null;
    bytes: number | null;
  }>(
    sql`select content_enc as enc, content_blob as blob, content_bytes as bytes from source_items where id = ${id}`,
  );
  return row;
};
const objects = async () => {
  const keys: string[] = [];
  for await (const entry of store.list('')) keys.push(entry.key);
  return keys.sort();
};
const state = async () =>
  (
    await admin.execute<{
      enabled: boolean;
      moved: number;
      skipped: number;
      finished: boolean;
    }>(sql`
      select enabled, rows_moved::int as moved, rows_skipped::int as skipped,
             finished_at is not null as finished
        from transcripts_move_state`)
  )[0];

describe('moveTranscripts', () => {
  it('does nothing until an operator starts it', async () => {
    const s = await addSource();
    expect(await move()).toMatchObject({ outcome: 'idle', moved: 0 });
    expect((await rowOf(s.id))?.enc).toEqual(s.sealed);
    expect(await objects()).toEqual([]);
  });

  it('does nothing on a worker with no transcripts store, and runs no query', async () => {
    await start();
    const s = await addSource();
    expect(await moveTranscripts({ ...deps, db: {} as Db })).toMatchObject({
      outcome: 'no_store',
      moved: 0,
    });
    expect((await rowOf(s.id))?.enc).toEqual(s.sealed);
  });

  it('moves every stored session to the store byte for byte, and empties the column', async () => {
    const sources = [await addSource(), await addSource(), await addSource({ workspaceId: other })];
    await start();
    expect(await move({ batchRows: 2 })).toMatchObject({ outcome: 'done', moved: 3, skipped: 0 });
    for (const s of sources) {
      const row = await rowOf(s.id);
      expect(row?.enc).toBeNull();
      expect(row?.blob).toMatch(/^[0-9a-f-]{36}$/);
      expect(row?.bytes).toBe(s.sealed.length);
      const object = await store.get(transcriptKey(s.workspaceId, row?.blob as string));
      expect(Buffer.from(object as Uint8Array).equals(s.sealed)).toBe(true);
      // The same bytes open with the column's name and the row's id, as readSourceBody opens them.
      const text = await admin.transaction((tx) =>
        decryptField(tx, deps, s.workspaceId, COLUMN, s.id, object as Uint8Array),
      );
      expect(text).toBe(s.text);
    }
    expect(await objects()).toHaveLength(3);
    expect(await state()).toMatchObject({ enabled: true, moved: 3, skipped: 0 });
    const [status] = await admin.execute<{ rows: number }>(
      sql`select rows_left::int as rows from transcripts_move_status()`,
    );
    expect(status?.rows).toBe(0);
  });

  it('leaves uploads, agent saves and imports in Postgres', async () => {
    const kept = [
      await addSource({ kind: 'upload' }),
      await addSource({ kind: 'agent_save' }),
      await addSource({ kind: 'import' }),
    ];
    await start();
    expect(await move()).toMatchObject({ outcome: 'done', moved: 0 });
    for (const s of kept) expect((await rowOf(s.id))?.enc).toEqual(s.sealed);
    expect(await objects()).toEqual([]);
  });

  it('passes over a workspace whose key is revoked', async () => {
    const s = await addSource({ workspaceId: other });
    await admin.execute(
      sql`update workspace_keys set state = 'revoked' where workspace_id = ${other}`,
    );
    await start();
    expect(await move()).toMatchObject({ moved: 0 });
    expect((await rowOf(s.id))?.enc).toEqual(s.sealed);
  });

  it('leaves a row whose object does not read back as written, and deletes that object', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const s = await addSource();
    await start();
    const run = await move({}, { get: async () => Buffer.from('something else') });
    expect(run).toMatchObject({ moved: 0, skipped: 1 });
    expect((await rowOf(s.id))?.enc).toEqual(s.sealed);
    expect(await objects()).toEqual([]);
    expect(JSON.stringify(errors.mock.calls)).toContain('did not read back');
    expect(JSON.stringify(errors.mock.calls)).not.toContain('Acme');
  });

  it('lets a write that lands between its read and its set win, and deletes its own object', async () => {
    const s = await addSource();
    const masked = Buffer.from('masked by an erasure');
    await start();
    const run = await move(
      {},
      {
        put: async (key, bytes) => {
          await store.put(key, bytes);
          await admin.execute(
            sql`update source_items set content_enc = ${masked} where id = ${s.id}`,
          );
        },
      },
    );
    expect(run).toMatchObject({ moved: 0, skipped: 1 });
    expect((await rowOf(s.id))?.enc).toEqual(masked);
    expect(await objects()).toEqual([]);
  });

  it('stops after the batch it is on', async () => {
    await addSource();
    await addSource();
    await addSource();
    await start();
    let stopping: Promise<unknown> | undefined;
    const run = await move(
      { batchRows: 1 },
      {
        put: async (key, bytes) => {
          await store.put(key, bytes);
          // Sent now (a Drizzle query runs only once then() is called) and not awaited: the stop
          // waits for this batch to commit, as an operator's would. The batch goes on once the stop
          // waits, or a busy machine lets the next batch start before the stop has arrived.
          stopping ??= stop().then(() => undefined);
          await vi.waitFor(
            async () => {
              const waiting = await admin.execute(sql`
                select 1 from pg_stat_activity
                 where datname = current_database() and wait_event_type = 'Lock'`);
              expect(waiting).toHaveLength(1);
            },
            { timeout: 20_000, interval: 20 },
          );
        },
      },
    );
    await stopping;
    expect(run).toMatchObject({ outcome: 'idle', moved: 1 });
    expect(await state()).toMatchObject({ enabled: false, moved: 1 });
  });

  it('ends a run whose time is up, and the next run goes on', async () => {
    const s = await addSource();
    await start();
    expect(await move({ budgetMs: 0 })).toMatchObject({ outcome: 'budget', moved: 0 });
    expect(await move()).toMatchObject({ outcome: 'done', moved: 1 });
    expect((await rowOf(s.id))?.enc).toBeNull();
  });

  it('finishes the pass when a walk moves nothing, and a start after it runs a new pass', async () => {
    await addSource();
    await start();
    expect(await move()).toMatchObject({ outcome: 'done', moved: 1 });
    expect(await move()).toMatchObject({ outcome: 'done', moved: 0 });
    expect(await state()).toMatchObject({ finished: true, moved: 1 });
    expect(await move()).toMatchObject({ outcome: 'idle' });
    await addSource();
    await start();
    expect(await state()).toMatchObject({ finished: false, moved: 0 });
    expect(await move()).toMatchObject({ outcome: 'done', moved: 1 });
  });

  it('moves each body once when two runs overlap', async () => {
    const sources = await Promise.all(Array.from({ length: 6 }, () => addSource()));
    await start();
    const runs = await Promise.all([move({ batchRows: 1 }), move({ batchRows: 1 })]);
    expect(runs.reduce((sum, run) => sum + run.moved, 0)).toBe(6);
    // The claim lock keeps two batches from moving at once, so no row is lost to a race.
    expect(runs.reduce((sum, run) => sum + run.skipped, 0)).toBe(0);
    expect(await objects()).toHaveLength(6);
    for (const s of sources) expect((await rowOf(s.id))?.enc).toBeNull();
  });

  it('skips a row whose upload fails, with one line, and moves the rows after it (task 33)', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const sources = (await Promise.all([1, 2, 3].map(() => addSource()))).sort((x, y) =>
      x.id < y.id ? -1 : 1,
    );
    await start();
    let puts = 0;
    const put = async (key: string, bytes: Uint8Array) => {
      puts += 1;
      if (puts === 2) throw new Error('store down');
      await store.put(key, bytes);
    };
    expect(await move({}, { put })).toMatchObject({ outcome: 'done', moved: 2, skipped: 1 });
    const [first, failed, last] = sources;
    expect((await rowOf(failed?.id as string))?.enc).toEqual(failed?.sealed);
    for (const s of [first, last]) expect((await rowOf(s?.id as string))?.enc).toBeNull();
    expect(await objects()).toHaveLength(2);
    expect(await state()).toMatchObject({ moved: 2, skipped: 1 });
    const lines = errors.mock.calls.map(([line]) => JSON.parse(String(line)));
    expect(lines).toEqual([
      expect.objectContaining({
        message: 'Could not write a transcript to the store; it stays in Postgres',
        workspaceId: kenso,
        rowId: failed?.id,
      }),
    ]);
    expect(JSON.stringify(errors.mock.calls)).not.toContain('Acme');
  });

  it('fails the run after 5 store errors in a row with no row moved between them, and keeps every body', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const sources = await Promise.all([1, 2, 3, 4, 5, 6, 7].map(() => addSource()));
    await start();
    let puts = 0;
    const put = async () => {
      puts += 1;
      throw new Error('store down');
    };
    await expect(move({}, { put })).rejects.toThrow('store down');
    expect(puts).toBe(5);
    for (const s of sources) expect((await rowOf(s.id))?.enc).toEqual(s.sealed);
    expect(await objects()).toEqual([]);
    // The batch rolls back, its counts too.
    expect(await state()).toMatchObject({ moved: 0, skipped: 0 });
  });

  it('counts the errors again from zero after a row moves', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await Promise.all(Array.from({ length: 9 }, () => addSource()));
    await start();
    // Four fail, the fifth moves, four more fail: never five in a row.
    let puts = 0;
    const put = async (key: string, bytes: Uint8Array) => {
      puts += 1;
      if (puts === 5) return store.put(key, bytes);
      throw new Error('store down');
    };
    expect(await move({}, { put })).toMatchObject({ outcome: 'done', moved: 1, skipped: 8 });
  });
});
