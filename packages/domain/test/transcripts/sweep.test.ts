// Task 19 (cloud, DEV-20381): the nightly transcripts sweep deletes from the transcripts store
// every object older than 24 hours that no source_items row names (content_blob), with the
// originals sweep's guards. No test waits a day: a sweep is given a clock a day ahead.
import { randomUUID } from 'node:crypto';
import {
  createMemoryObjectClient,
  createObjectFileStore,
  type FileStore,
  loadEnv,
  type ObjectClient,
} from '@onebrain/core';
import type { Db } from '@onebrain/db';
import { createTestDatabase, type TestDatabase } from '@onebrain/db/testing';
import { sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ORPHAN_MIN_AGE_MS } from '../../src/originals/sweep.ts';
import { transcriptKey } from '../../src/transcripts/shared.ts';
import { sweepTranscripts } from '../../src/transcripts/sweep.ts';

let database: TestDatabase;
let admin: Db;
let worker: Db;
let client: ObjectClient;
let transcripts: FileStore;
let kenso: string;
let person: string;

beforeAll(async () => {
  database = await createTestDatabase();
  admin = database.connect('admin');
  worker = database.connect('worker');
  // No workspace key: the sweep opens nothing.
  const [org] = await admin.execute<{ id: string }>(
    sql`insert into organizations (name, region) values ('Test', 'eu') returning id`,
  );
  const [ws] = await admin.execute<{ id: string }>(
    sql`insert into workspaces (organization_id, name, slug) values (${org?.id}, 'kenso', 'kenso') returning id`,
  );
  kenso = ws?.id as string;
  const [principal] = await admin.execute<{ id: string }>(
    sql`insert into principals (kind, display_name, email, current_workspace_id) values ('user', 'a@test', 'a@test', ${kenso}) returning id`,
  );
  person = principal?.id as string;
}, 120_000);
afterAll(() => database?.drop());

beforeEach(async () => {
  await admin.execute(sql`delete from source_items`);
  client = createMemoryObjectClient();
  transcripts = createObjectFileStore(client, 'transcripts');
});
afterEach(() => vi.restoreAllMocks());

const dialect = new PgDialect();
const LATER = () => new Date(Date.now() + ORPHAN_MIN_AGE_MS + 60_000); // a day and a minute from now

/** `transcripts` with some of its methods replaced. */
const wrap = (over: Partial<FileStore> = {}): FileStore => ({
  put: (key, bytes) => transcripts.put(key, bytes),
  get: (key) => transcripts.get(key),
  delete: (key) => transcripts.delete(key),
  list: (prefix) => transcripts.list(prefix),
  free: () => transcripts.free(),
  ...over,
});
const sweep = (
  options: { over?: Partial<FileStore>; now?: Date; allow?: string; signal?: AbortSignal } = {},
) =>
  sweepTranscripts(
    {
      db: worker,
      transcripts: wrap(options.over),
      env: loadEnv(options.allow ? { TRANSCRIPTS_SWEEP_ALLOW: options.allow } : {}),
    },
    options.now ?? LATER(),
    options.signal,
  );

/** A session whose body is in the store: its row and its object. */
const addSession = async () => {
  const id = randomUUID();
  const blob = randomUUID();
  await admin.execute(sql`
    insert into source_items (id, workspace_id, kind, owner_principal_id, content_hash, content_blob, content_bytes)
    values (${id}, ${kenso}, 'session', ${person}, ${`hash-${id}`}, ${blob}, 1)`);
  const key = transcriptKey(kenso, blob);
  await transcripts.put(key, Buffer.from('x'));
  return { id, key };
};
/** `count` objects no row names, in `workspaceId` (default kenso): their keys. */
const putOrphans = async (count: number, workspaceId = kenso) => {
  const keys = Array.from({ length: count }, () => transcriptKey(workspaceId, randomUUID()));
  for (const key of keys) await transcripts.put(key, Buffer.from('x'));
  return keys;
};
const listed = async (store: FileStore = transcripts) => {
  const keys: string[] = [];
  for await (const entry of store.list('')) keys.push(entry.key);
  return keys.sort();
};

describe('sweepTranscripts', () => {
  it('answers null and reads nothing on a worker with no transcripts store', async () => {
    expect(await sweepTranscripts({ db: {} as Db })).toBeNull();
  });

  it('leaves an object younger than 24 hours, row or no row', async () => {
    await addSession();
    const [orphan] = await putOrphans(1);
    const report = await sweep({ now: new Date() });
    expect(report).toMatchObject({ seen: 2, young: 2, kept: 0, deleted: 0, refused: null });
    expect(await transcripts.get(orphan as string)).not.toBeNull();
  });

  it("deletes an old object no row names, also a deleted workspace's, and keeps every object a row names", async () => {
    const live = [await addSession(), await addSession()];
    await putOrphans(1);
    await putOrphans(1, randomUUID()); // a deleted workspace: no row is left
    const report = await sweep();
    expect(report).toMatchObject({ seen: 4, kept: 2, deleted: 2, failed: 0, refused: null });
    expect(await listed()).toEqual(live.map((s) => s.key).sort());
  });

  it('collects the object of a body that was removed at its keep time', async () => {
    const kept = await addSession();
    const removed = await addSession();
    await admin.execute(sql`
      update source_items set content_blob = null, content_removed_at = now() where id = ${removed.id}`);
    const report = await sweep();
    expect(report).toMatchObject({ kept: 1, deleted: 1 });
    expect(await listed()).toEqual([kept.key]);
  });

  it('never lists or deletes an original in the same bucket', async () => {
    await addSession();
    const originals = createObjectFileStore(client, 'originals');
    const original = transcriptKey(kenso, randomUUID()); // no file_blobs row names it either
    await originals.put(original, Buffer.from('%PDF'));
    const report = await sweep();
    expect(report).toMatchObject({ seen: 1, kept: 1, deleted: 0 });
    expect(await originals.get(original)).not.toBeNull();
  });

  it('leaves a listed key that is not <uuid>/<uuid>', async () => {
    await addSession();
    const strays = ['readme.txt', `${kenso}/not-a-uuid`, `${'-'.repeat(36)}/${'-'.repeat(36)}`];
    const deleted: string[] = [];
    const report = await sweep({
      over: {
        list: async function* (prefix: string) {
          yield* transcripts.list(prefix);
          for (const key of strays) yield { key, size: 1, modifiedAt: new Date(0) };
        },
        delete: async (key) => {
          deleted.push(key);
          await transcripts.delete(key);
        },
      },
    });
    expect(report).toMatchObject({ seen: 4, skipped: 3, kept: 1, deleted: 0, refused: null });
    expect(deleted).toEqual([]);
  });

  it('deletes nothing when orphans meet a database where no row names an object (no_rows)', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const orphans = await putOrphans(3);
    const report = await sweep();
    expect(report).toMatchObject({ deleted: 0, refused: 'no_rows' });
    expect(await listed()).toEqual(orphans.sort());
    const logged = JSON.stringify(errors.mock.calls);
    expect(logged).toContain('no_rows');
    for (const key of orphans) expect(logged).not.toContain(key);
  });

  it('asks the database when no workspace it read names an object, and deletes when a row elsewhere does', async () => {
    // A row names an object the listing does not hold, so kenso's set is never read.
    await admin.execute(sql`
      insert into source_items (id, workspace_id, kind, owner_principal_id, content_hash, content_blob, content_bytes)
      values (${randomUUID()}, ${kenso}, 'session', ${person}, 'hash-elsewhere', ${randomUUID()}, 1)`);
    await putOrphans(3, randomUUID()); // a deleted workspace's
    expect(await sweep()).toMatchObject({ seen: 3, kept: 0, deleted: 3, refused: null });
    expect(await listed()).toEqual([]);
  });

  it('deletes nothing when orphans are over half the store and over 20, until TRANSCRIPTS_SWEEP_ALLOW lets it', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const live = await addSession();
    await putOrphans(25);
    expect(await sweep()).toMatchObject({ deleted: 0, refused: 'too_many' });
    expect(await listed()).toHaveLength(26);
    expect(await sweep({ allow: '30' })).toMatchObject({ deleted: 25, refused: null });
    expect(await listed()).toEqual([live.key]);
  });

  it('deletes 20 orphans whatever share of the store they are', async () => {
    await addSession();
    await putOrphans(20);
    expect(await sweep()).toMatchObject({ deleted: 20, refused: null });
  });

  it('counts a delete that fails and goes on with the others', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    await addSession();
    await addSession();
    const orphans = await putOrphans(2);
    let first = true;
    const report = await sweep({
      over: {
        delete: async (key) => {
          if (first) {
            first = false;
            throw Object.assign(new Error(`EACCES: ${key}`), { name: 'StoreError' });
          }
          await transcripts.delete(key);
        },
      },
    });
    expect(report).toMatchObject({ deleted: 1, failed: 1 });
    expect((await listed()).filter((key) => orphans.includes(key))).toHaveLength(1);
  });

  it('deletes nothing once its signal has aborted', async () => {
    await addSession();
    await putOrphans(2);
    const controller = new AbortController();
    controller.abort();
    const report = await sweep({ signal: controller.signal });
    expect(report?.deleted).toBe(0);
    expect(await listed()).toHaveLength(3);
  });

  it('stops deleting when its signal aborts between two deletes', async () => {
    await addSession();
    const orphans = await putOrphans(3);
    const controller = new AbortController();
    const report = await sweep({
      signal: controller.signal,
      over: {
        delete: async (key) => {
          controller.abort();
          await transcripts.delete(key);
        },
      },
    });
    expect(report).toMatchObject({ seen: 4, kept: 1, deleted: 1, failed: 0, refused: null });
    expect((await listed()).filter((key) => orphans.includes(key))).toHaveLength(2);
  });

  it("reads a workspace's blobs once, not once per object", async () => {
    await addSession();
    await putOrphans(2); // with the session, three old objects in kenso
    await putOrphans(1, randomUUID()); // and one in a deleted workspace
    const execute = vi.spyOn(worker, 'execute');
    const report = await sweep();
    expect(report).toMatchObject({ seen: 4, kept: 1, deleted: 3, refused: null });
    const reads = execute.mock.calls.filter(([query]) =>
      (typeof query === 'string' ? query : dialect.sqlToQuery(query.getSQL()).sql).includes(
        'transcripts_blobs',
      ),
    );
    expect(reads).toHaveLength(2);
  });
});
