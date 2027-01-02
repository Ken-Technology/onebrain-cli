import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import {
  createLocalFileStore,
  FileStoreFullError,
  loadEnv,
  log,
  openOriginals,
} from '../src/index.ts';

/** Every folder newDir made, removed when the file's tests are over: none stays in the temp folder. */
const made: string[] = [];
const newDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'onebrain-store-'));
  made.push(dir);
  return dir;
};
const BYTES = new Uint8Array([1, 2, 3, 4, 5]);
const newKey = (workspace = randomUUID()) => `${workspace}/${randomUUID()}`;
const pathOf = (dir: string, key: string) => {
  const [workspace, blob] = key.split('/') as [string, string];
  return join(dir, workspace, blob.slice(0, 2), blob);
};
const all = async <T>(items: AsyncIterable<T>) => {
  const out: T[] = [];
  for await (const item of items) out.push(item);
  return out;
};
const mode = (path: string) => statSync(path).mode & 0o777;

afterEach(() => vi.restoreAllMocks());
afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true, maxRetries: 10 });
});

describe('createLocalFileStore', () => {
  it('stores bytes under <dir>/<workspace>/<two hex>/<blob>, file 0600, directories 0700', async () => {
    const dir = newDir();
    const store = createLocalFileStore(dir);
    const key = newKey();
    await store.put(key, BYTES);
    const file = pathOf(dir, key);
    expect([...((await store.get(key)) ?? [])]).toEqual([...BYTES]);
    expect(mode(file)).toBe(0o600);
    expect(mode(join(file, '..'))).toBe(0o700);
    expect(mode(join(file, '..', '..'))).toBe(0o700);
    expect(readdirSync(join(file, '..'))).toEqual([key.split('/')[1]]); // no temp file left
  });

  it('answers null for a key nothing was stored under, and deletes twice without an error', async () => {
    const store = createLocalFileStore(newDir());
    const key = newKey();
    expect(await store.get(key)).toBeNull();
    await store.put(key, BYTES);
    await store.delete(key);
    await store.delete(key);
    expect(await store.get(key)).toBeNull();
  });

  it('replaces the bytes of a key that is put again', async () => {
    const store = createLocalFileStore(newDir());
    const key = newKey();
    await store.put(key, BYTES);
    await store.put(key, new Uint8Array([9]));
    expect([...((await store.get(key)) ?? [])]).toEqual([9]);
  });

  it.each([
    ['a parent step', `${randomUUID()}/../${randomUUID()}`],
    ['dots in place of an id', `../${randomUUID()}`],
    ['a slash too many', `${randomUUID()}/${randomUUID()}/x`],
    ['a leading slash', `/${randomUUID()}/${randomUUID()}`],
    ['one part', randomUUID()],
    ['upper case', `${randomUUID().toUpperCase()}/${randomUUID()}`],
    ['the empty key', ''],
  ])('refuses a key with %s, before it touches the disk', async (_what, key) => {
    const dir = newDir();
    const store = createLocalFileStore(dir);
    await expect(store.put(key, BYTES)).rejects.toThrow('Not a file store key');
    await expect(store.get(key)).rejects.toThrow('Not a file store key');
    await expect(store.delete(key)).rejects.toThrow('Not a file store key');
    expect(readdirSync(dir)).toEqual([]);
  });

  it('leaves nothing under the final name, and no temp file, when the write dies before its rename', async () => {
    const dir = newDir();
    const store = createLocalFileStore(dir);
    const key = newKey();
    vi.spyOn(fs, 'rename').mockRejectedValueOnce(new Error('killed'));
    await expect(store.put(key, BYTES)).rejects.toThrow('killed');
    expect(existsSync(pathOf(dir, key))).toBe(false);
    expect(await store.get(key)).toBeNull();
    expect(readdirSync(join(pathOf(dir, key), '..'))).toEqual([]);
    expect(await all(store.list(''))).toEqual([]);
  });

  it('writes the whole value to a temp file before the final name exists', async () => {
    const dir = newDir();
    const store = createLocalFileStore(dir);
    const key = newKey();
    const rename = fs.rename.bind(fs);
    let seen: { finalExists: boolean; tmpSize: number } | undefined;
    vi.spyOn(fs, 'rename').mockImplementationOnce(async (from, to) => {
      seen = { finalExists: existsSync(String(to)), tmpSize: statSync(String(from)).size };
      expect(String(from)).toMatch(/\.[0-9a-f]{12}\.tmp$/);
      await rename(from, to);
    });
    await store.put(key, BYTES);
    expect(seen).toEqual({ finalExists: false, tmpSize: BYTES.length });
  });

  it('syncs the file before its rename and its directory after, so a power loss keeps the new name', async () => {
    const dir = newDir();
    const store = createLocalFileStore(dir);
    const key = newKey();
    const file = pathOf(dir, key);
    const open = fs.open.bind(fs);
    const rename = fs.rename.bind(fs);
    const steps: string[] = [];
    const name = (path: string) =>
      path === file ? 'file' : path === join(file, '..') ? 'directory' : 'temp file';
    vi.spyOn(fs, 'open').mockImplementation(async (...args: Parameters<typeof fs.open>) => {
      const handle = await open(...args);
      const sync = handle.sync.bind(handle);
      handle.sync = async () => {
        steps.push(`sync ${name(String(args[0]))}`);
        await sync();
      };
      return handle;
    });
    vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      steps.push(`rename to ${name(String(to))}`);
      await rename(from, to);
    });
    await store.put(key, BYTES);
    expect(steps).toEqual(['sync temp file', 'rename to file', 'sync directory']);
    expect([...((await store.get(key)) ?? [])]).toEqual([...BYTES]);
  });

  it('lists every key, or one workspace, with size and time, and nothing that is not a stored file', async () => {
    const dir = newDir();
    const store = createLocalFileStore(dir);
    const [a, b] = [randomUUID(), randomUUID()];
    const keys = [newKey(a), newKey(a), newKey(b)];
    for (const key of keys) await store.put(key, BYTES);
    writeFileSync(join(dir, 'stray.txt'), 'x'); // not a workspace directory
    writeFileSync(join(dir, a, 'stray'), 'x'); // not a two-character directory
    writeFileSync(join(pathOf(dir, keys[0] as string), '..', 'notes.txt'), 'x'); // not an id
    const everything = await all(store.list(''));
    expect(everything.map((item) => item.key).sort()).toEqual([...keys].sort());
    expect(everything.every((item) => item.size === BYTES.length)).toBe(true);
    expect(everything.every((item) => item.modifiedAt instanceof Date)).toBe(true);
    const ofA = await all(store.list(`${a}/`));
    expect(ofA.map((item) => item.key).sort()).toEqual(keys.slice(0, 2).sort());
    expect(await all(store.list(`${randomUUID()}/`))).toEqual([]);
    expect(await all(createLocalFileStore(join(dir, 'missing')).list(''))).toEqual([]);
  });

  it.each([['../'], [randomUUID()], [`${randomUUID()}/ab`], ['/']])(
    'refuses the list prefix %s',
    async (prefix) => {
      await expect(all(createLocalFileStore(newDir()).list(prefix))).rejects.toThrow(
        'Not a file store prefix',
      );
    },
  );

  it('never lists a temp file, keeps a fresh one and removes one a day old', async () => {
    const dir = newDir();
    const store = createLocalFileStore(dir);
    const key = newKey();
    await store.put(key, BYTES);
    const fresh = `${pathOf(dir, key)}.aaaaaaaaaaaa.tmp`;
    const stale = `${pathOf(dir, key)}.bbbbbbbbbbbb.tmp`;
    writeFileSync(fresh, 'x');
    writeFileSync(stale, 'x');
    const dayAgo = new Date(Date.now() - 25 * 60 * 60_000);
    utimesSync(stale, dayAgo, dayAgo);
    expect((await all(store.list(''))).map((item) => item.key)).toEqual([key]);
    expect(existsSync(fresh)).toBe(true);
    expect(existsSync(stale)).toBe(false);
  });

  it('reports the free space of its directory, and null when it cannot be read', async () => {
    expect(await createLocalFileStore(newDir()).free()).toBeGreaterThan(0);
    expect(await createLocalFileStore(join(newDir(), 'missing')).free()).toBeNull();
  });

  it('refuses a put under the free-space floor, and writes when the free space is unknown', async () => {
    const dir = newDir();
    const key = newKey();
    const tight = createLocalFileStore(dir, { minFreeBytes: 1_000, free: async () => 1_004 });
    await expect(tight.put(key, BYTES)).rejects.toBeInstanceOf(FileStoreFullError); // 1,004 - 5 < 1,000
    expect(readdirSync(dir)).toEqual([]);
    const enough = createLocalFileStore(dir, { minFreeBytes: 1_000, free: async () => 1_005 });
    await enough.put(key, BYTES);
    const unknown = createLocalFileStore(dir, { minFreeBytes: 1_000, free: async () => null });
    await unknown.put(newKey(), BYTES);
    // No options: no floor, whatever the disk says.
    await createLocalFileStore(dir).put(newKey(), BYTES);
  });

  it('still works when it is spread into another object', async () => {
    const store = createLocalFileStore(newDir());
    const wrapped = { ...store, free: async () => 7 };
    const key = newKey();
    await wrapped.put(key, BYTES);
    expect([...((await wrapped.get(key)) ?? [])]).toEqual([...BYTES]);
    expect((await all(wrapped.list(''))).map((item) => item.key)).toEqual([key]);
    expect(await wrapped.free()).toBe(7);
  });
});

describe('openOriginals', () => {
  const env = (dir?: string) =>
    loadEnv({ ...(dir ? { ORIGINALS_DIR: dir } : {}), ORIGINALS_MIN_FREE_BYTES: '0' });

  it('answers a store on a directory it can write, and leaves no probe behind', async () => {
    const dir = newDir();
    const warned = vi.spyOn(log, 'warn').mockImplementation(() => {});
    const store = await openOriginals(env(dir));
    const key = newKey();
    await store?.put(key, BYTES);
    expect([...((await store?.get(key)) ?? [])]).toEqual([...BYTES]);
    expect(readdirSync(dir)).toEqual([key.split('/')[0]]);
    expect(warned).not.toHaveBeenCalled();
  });

  it('answers nothing and warns once when ORIGINALS_DIR is unset or empty', async () => {
    const warned = vi.spyOn(log, 'warn').mockImplementation(() => {});
    expect(await openOriginals(env())).toBeUndefined();
    expect(await openOriginals(loadEnv({ ORIGINALS_DIR: '' }))).toBeUndefined();
    expect(warned.mock.calls).toEqual([
      ['ORIGINALS_DIR is not set; originals are off'],
      ['ORIGINALS_DIR is not set; originals are off'],
    ]);
  });

  it('answers nothing and warns once when the directory is missing, and does not make it', async () => {
    const dir = join(newDir(), 'missing');
    const warned = vi.spyOn(log, 'warn').mockImplementation(() => {});
    expect(await openOriginals(env(dir))).toBeUndefined();
    expect(warned.mock.calls).toEqual([
      ['ORIGINALS_DIR cannot be written; originals are off', { code: 'ENOENT' }],
    ]);
    expect(existsSync(dir)).toBe(false);
  });

  // Root writes anywhere, so a read-only directory proves nothing there.
  it.skipIf(process.getuid?.() === 0)(
    'answers nothing and warns once when the directory is read-only',
    async () => {
      const dir = newDir();
      chmodSync(dir, 0o500);
      const warned = vi.spyOn(log, 'warn').mockImplementation(() => {});
      expect(await openOriginals(env(dir))).toBeUndefined();
      expect(warned.mock.calls).toEqual([
        ['ORIGINALS_DIR cannot be written; originals are off', { code: 'EACCES' }],
      ]);
      chmodSync(dir, 0o700);
    },
  );

  it('gives the store the floor of ORIGINALS_MIN_FREE_BYTES', async () => {
    vi.spyOn(log, 'warn').mockImplementation(() => {});
    // More than any disk has free: every put is under the floor.
    const store = await openOriginals(
      loadEnv({
        ORIGINALS_DIR: newDir(),
        ORIGINALS_MIN_FREE_BYTES: String(Number.MAX_SAFE_INTEGER),
      }),
    );
    await expect(store?.put(newKey(), BYTES)).rejects.toBeInstanceOf(FileStoreFullError);
  });
});
