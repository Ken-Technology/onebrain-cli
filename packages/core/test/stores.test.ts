import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import {
  createMemoryObjectClient,
  createObjectFileStore,
  type Env,
  type FileStore,
  loadEnv,
  log,
  type ObjectClient,
  openFileStore,
  openObjectClient,
  openStores,
  prefixed,
} from '../src/index.ts';

// The Azure adapter, replaced by one memory client per container, so openStores' choices are seen
// without an emulator. vi.mock reaches the dynamic import in stores.ts.
const azure = vi.hoisted(() => ({ containers: new Map<string, ObjectClient>() }));
vi.mock('../src/cloud/azure-blob.ts', async () => {
  const { createMemoryObjectClient } = await import('../src/stores.ts');
  return {
    openAzureBlob: async (_env: Env, container: string) => {
      const client = azure.containers.get(container) ?? createMemoryObjectClient();
      azure.containers.set(container, client);
      return client;
    },
  };
});

const made: string[] = [];
const newDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'onebrain-stores-'));
  made.push(dir);
  return dir;
};
const BYTES = new Uint8Array([1, 2, 3]);
const newKey = (workspace = randomUUID()) => `${workspace}/${randomUUID()}`;
const all = async <T>(items: AsyncIterable<T> | Iterable<T>) => {
  const out: T[] = [];
  for await (const item of items) out.push(item);
  return out;
};
const names = async (client: ObjectClient | undefined, prefix = '') =>
  client ? (await all(client.list(prefix))).map((object) => object.name).sort() : [];

afterEach(() => {
  vi.restoreAllMocks();
  azure.containers.clear();
});
afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true, maxRetries: 10 });
});

describe('createMemoryObjectClient', () => {
  it('stores, replaces, lists by prefix and deletes', async () => {
    const client = createMemoryObjectClient();
    expect(await client.put('a/1', BYTES)).toBe(true);
    expect(await client.put('a/1', new Uint8Array([9]))).toBe(true);
    await client.put('b/2', BYTES);
    expect(await client.get('a/1')).toEqual(new Uint8Array([9]));
    expect(await client.get('a/none')).toBeNull();
    const [listed] = await all(client.list('a/'));
    expect(listed).toMatchObject({ name: 'a/1', size: 1 });
    expect(listed?.modifiedAt).toBeInstanceOf(Date);
    await client.delete('a/1');
    await client.delete('a/1'); // twice: no error
    expect(await names(client)).toEqual(['b/2']);
  });

  it('writes nothing and answers false with ifAbsent when the name exists', async () => {
    const client = createMemoryObjectClient();
    expect(await client.put('anchors/1.json', BYTES, { ifAbsent: true })).toBe(true);
    expect(await client.put('anchors/1.json', new Uint8Array([7]), { ifAbsent: true })).toBe(false);
    expect(await client.get('anchors/1.json')).toEqual(BYTES);
  });

  it('keeps its own copy: changing what it was given or gave back changes nothing stored', async () => {
    const client = createMemoryObjectClient();
    const given = new Uint8Array([1, 2]);
    await client.put('x', given);
    given[0] = 9;
    const got = await client.get('x');
    if (got) got[1] = 9;
    expect(await client.get('x')).toEqual(new Uint8Array([1, 2]));
  });
});

describe('prefixed', () => {
  it('puts every name under the prefix and lists names without it', async () => {
    const base = createMemoryObjectClient();
    const anchors = prefixed(base, 'anchors/');
    expect(await anchors.put('2026-12-08.json', BYTES, { ifAbsent: true })).toBe(true);
    expect(await anchors.put('2026-12-08.json', BYTES, { ifAbsent: true })).toBe(false);
    expect(await names(base)).toEqual(['anchors/2026-12-08.json']);
    expect(await names(anchors)).toEqual(['2026-12-08.json']);
    expect(await anchors.get('2026-12-08.json')).toEqual(BYTES);
    await anchors.delete('2026-12-08.json');
    expect(await names(base)).toEqual([]);
  });
});

describe('createObjectFileStore', () => {
  it("keeps an area's keys under '<area>/' and lists only that area", async () => {
    const client = createMemoryObjectClient();
    const originals = createObjectFileStore(client, 'originals');
    const transcripts = createObjectFileStore(client, 'transcripts');
    const a = newKey();
    const b = newKey();
    await originals.put(a, BYTES);
    await transcripts.put(b, new Uint8Array([4, 5]));
    expect(await names(client)).toEqual([`originals/${a}`, `transcripts/${b}`].sort());
    expect((await all(originals.list(''))).map((entry) => entry.key)).toEqual([a]);
    const workspace = b.split('/')[0] as string;
    const [entry] = await all(transcripts.list(`${workspace}/`));
    expect(entry).toMatchObject({ key: b, size: 2 });
    expect(await originals.get(b)).toBeNull();
    expect(await originals.free()).toBeNull();
    await originals.delete(a);
    expect(await originals.get(a)).toBeNull();
  });

  it('lists nothing that is not a store key, and refuses a bad key or prefix', async () => {
    const client = createMemoryObjectClient();
    await client.put('originals/notes.txt', BYTES);
    const store = createObjectFileStore(client, 'originals');
    expect(await all(store.list(''))).toEqual([]);
    await expect(store.put('../etc/passwd', BYTES)).rejects.toThrow('Not a file store key');
    await expect(store.get('a/b')).rejects.toThrow('Not a file store key');
    await expect(all(store.list('nope'))).rejects.toThrow('Not a file store prefix');
  });

  it('is a plain object: a test may spread it and replace one function', async () => {
    const store = createObjectFileStore(createMemoryObjectClient(), 'originals');
    const failing: FileStore = { ...store, put: async () => Promise.reject(new Error('disk')) };
    await expect(failing.put(newKey(), BYTES)).rejects.toThrow('disk');
    expect(await failing.free()).toBeNull();
  });
});

describe('openStores and openFileStore on local', () => {
  it('opens ORIGINALS_DIR and TRANSCRIPTS_DIR as two local stores, and nothing for one unset', async () => {
    const originalsDir = newDir();
    const transcriptsDir = newDir();
    const env = loadEnv({
      ORIGINALS_DIR: originalsDir,
      TRANSCRIPTS_DIR: transcriptsDir,
      ORIGINALS_MIN_FREE_BYTES: '0',
    });
    const stores = await openStores(env);
    expect(Object.keys(stores).sort()).toEqual(['originals', 'transcripts']);
    const key = newKey();
    await stores.transcripts?.put(key, BYTES);
    expect(existsSync(join(transcriptsDir, key.split('/')[0] as string))).toBe(true);
    expect(existsSync(join(originalsDir, key.split('/')[0] as string))).toBe(false);
    expect(await (await openFileStore(env, 'transcripts'))?.get(key)).toEqual(Buffer.from(BYTES));
    expect(await openFileStore(loadEnv({}), 'transcripts')).toBeUndefined();
    expect(await openStores(loadEnv({ AUDIT_ANCHOR_FILE: join(newDir(), 'a.log') }))).toEqual({});
  });

  it('answers no transcripts store, with one warning naming the code, when the directory cannot be written', async () => {
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
    const env = loadEnv({ TRANSCRIPTS_DIR: join(newDir(), 'missing') });
    expect(await openFileStore(env, 'transcripts')).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      'TRANSCRIPTS_DIR cannot be written; session bodies stay in Postgres',
      { code: 'ENOENT' },
    );
  });

  it('opens no transcripts store, and still opens originals, when TRANSCRIPTS_DIR is a symlink to ORIGINALS_DIR', async () => {
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
    const originalsDir = newDir();
    const link = join(newDir(), 'transcripts');
    symlinkSync(originalsDir, link);
    const env = loadEnv({ ORIGINALS_DIR: originalsDir, TRANSCRIPTS_DIR: link }); // paths differ
    const stores = await openStores(env);
    expect(Object.keys(stores)).toEqual(['originals']);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      'TRANSCRIPTS_DIR is the originals folder; session bodies stay in Postgres',
    );
  });
});

describe('openStores on a cloud file store', () => {
  const cloud = (extra: NodeJS.ProcessEnv = {}) =>
    loadEnv({ FILE_STORE: 'azure', AZURE_STORAGE_ACCOUNT: 'onebrain', ...extra });

  it('puts originals, transcripts and anchors in the one container, each under its own prefix', async () => {
    const stores = await openStores(cloud());
    const key = newKey();
    await stores.originals?.put(key, BYTES);
    await stores.transcripts?.put(key, BYTES);
    expect(await stores.anchors?.put('2026-12-08.json', BYTES, { ifAbsent: true })).toBe(true);
    expect([...azure.containers.keys()]).toEqual(['onebrain']);
    expect(await names(azure.containers.get('onebrain'))).toEqual([
      'anchors/2026-12-08.json',
      `originals/${key}`,
      `transcripts/${key}`,
    ]);
    expect((await all(stores.originals?.list('') ?? [])).map((entry) => entry.key)).toEqual([key]);
    expect(await stores.originals?.free()).toBeNull();
  });

  it('puts anchors in a container of their own when AZURE_STORAGE_ANCHORS_CONTAINER is set', async () => {
    const stores = await openStores(
      cloud({ AZURE_STORAGE_CONTAINER: 'main', AZURE_STORAGE_ANCHORS_CONTAINER: 'anchors' }),
    );
    await stores.anchors?.put('2026-12-08.json', BYTES, { ifAbsent: true });
    expect(await names(azure.containers.get('anchors'))).toEqual(['2026-12-08.json']);
    expect(await names(azure.containers.get('main'))).toEqual([]);
  });

  it('opens no anchors when AUDIT_ANCHOR_FILE is set: the file stays where anchors go', async () => {
    const stores = await openStores(cloud({ AUDIT_ANCHOR_FILE: join(newDir(), 'a.log') }));
    expect(Object.keys(stores).sort()).toEqual(['originals', 'transcripts']);
  });

  it("asks for the store's settings before it loads an adapter", async () => {
    await expect(openObjectClient(loadEnv({}), 'azure')).rejects.toThrow(
      'AZURE_STORAGE_ACCOUNT is not set',
    );
    await expect(openObjectClient(loadEnv({}), 's3')).rejects.toThrow('S3_BUCKET is not set');
    await expect(openObjectClient(loadEnv({ S3_BUCKET: 'b' }), 's3')).rejects.toThrow(
      'S3_REGION is not set',
    );
    await expect(openObjectClient(loadEnv({}), 'gcs')).rejects.toThrow('GCS_BUCKET is not set');
  });

  it('opens one area of a cloud store chosen by name, whatever FILE_STORE says', async () => {
    const env = loadEnv({ AZURE_STORAGE_ACCOUNT: 'onebrain' }); // FILE_STORE stays local
    const store = await openFileStore(env, 'originals', 'azure');
    const key = newKey();
    await store?.put(key, BYTES);
    expect(await names(azure.containers.get('onebrain'))).toEqual([`originals/${key}`]);
  });
});
