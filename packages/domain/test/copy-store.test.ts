// Task 20 (cloud, DEV-20381): copy one file area from one store to another, as a move from
// a directory to an object store does.
import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createLocalFileStore,
  createMemoryObjectClient,
  createObjectFileStore,
  type FileStore,
  log,
} from '@onebrain/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { azuriteContainer, azuriteUrl } from '../../core/test/azurite.ts';
import { copyStore, openStoreFor } from '../src/copy-store.ts';

afterEach(() => {
  vi.restoreAllMocks();
});

const newDir = () => mkdtempSync(join(tmpdir(), 'onebrain-copy-'));
const local = () => createLocalFileStore(newDir());
const objects = () => createObjectFileStore(createMemoryObjectClient(), 'originals');
/** `count` keys with 100 to 1,099 random bytes each: their keys. */
const putSome = async (store: FileStore, count: number) => {
  const keys = Array.from({ length: count }, () => `${randomUUID()}/${randomUUID()}`);
  for (const key of keys) await store.put(key, randomBytes(100 + Math.floor(Math.random() * 1000)));
  return keys;
};
const hex = async (store: FileStore, key: string) =>
  Buffer.from((await store.get(key)) ?? new Uint8Array()).toString('hex');
/** `store` with some calls replaced, every other passed through. */
const wrap = (store: FileStore, over: Partial<FileStore>): FileStore => ({
  put: (key, bytes) => store.put(key, bytes),
  get: (key) => store.get(key),
  delete: (key) => store.delete(key),
  list: (prefix) => store.list(prefix),
  free: () => store.free(),
  ...over,
});
const none = { vanished: 0, failed: 0, missing: 0 };

describe('copyStore', () => {
  it('copies every key the target lacks, skips what it holds at the same size, and deletes nothing', async () => {
    const from = local();
    const keys = await putSome(from, 5);
    const to = objects();
    expect(await copyStore(from, to)).toEqual({ seen: 5, copied: 5, skipped: 0, ...none });
    for (const key of keys) expect(await hex(to, key)).toBe(await hex(from, key));

    // Again: nothing to copy.
    expect(await copyStore(from, to)).toEqual({ seen: 5, copied: 0, skipped: 5, ...none });

    // A key the target holds at another size is written again; a key only the target holds stays.
    const first = keys[0] as string;
    await to.put(first, new Uint8Array([1]));
    const extra = `${randomUUID()}/${randomUUID()}`;
    await to.put(extra, new Uint8Array([9]));
    expect(await copyStore(from, to)).toEqual({ seen: 5, copied: 1, skipped: 4, ...none });
    expect(await hex(to, first)).toBe(await hex(from, first));
    expect(await hex(to, extra)).toBe('09');
    expect(await hex(from, extra)).toBe('');
  });

  it('counts what vanished, what failed and what is missing, and goes on past each', async () => {
    const from = local();
    const [gone, broken, lost, fine] = (await putSome(from, 4)) as [string, string, string, string];
    const source = wrap(from, { get: async (key) => (key === gone ? null : from.get(key)) });
    const into = objects();
    const target = wrap(into, {
      put: async (key, bytes) => {
        if (key === broken) throw Object.assign(new Error('Server busy'), { code: 'ServerBusy' });
        if (key === lost) return; // answers as if written, and keeps nothing
        await into.put(key, bytes);
      },
    });
    const errors = vi.spyOn(log, 'error').mockImplementation(() => {});
    expect(await copyStore(source, target)).toEqual({
      seen: 4,
      copied: 2,
      skipped: 0,
      vanished: 1,
      failed: 1,
      missing: 2, // broken and lost: neither is in the target
    });
    expect(errors).toHaveBeenCalledTimes(1);
    expect(errors).toHaveBeenCalledWith('An object was not copied', {
      key: broken,
      error: 'Error',
      code: 'ServerBusy',
    });
    expect(await hex(into, fine)).toBe(await hex(from, fine));
  });

  it('copies at most atOnce keys at a time', async () => {
    const from = local();
    await putSome(from, 20);
    const into = objects();
    let running = 0;
    let most = 0;
    const to = wrap(into, {
      put: async (key, bytes) => {
        running += 1;
        most = Math.max(most, running);
        await new Promise((resolve) => setTimeout(resolve, 5));
        await into.put(key, bytes);
        running -= 1;
      },
    });
    expect(await copyStore(from, to, { atOnce: 3 })).toMatchObject({ copied: 20, missing: 0 });
    expect(most).toBe(3);
  });
});

describe('openStoreFor', () => {
  it('opens a store with the settings FILE_STORE would need, and names what is missing', async () => {
    vi.spyOn(log, 'warn').mockImplementation(() => {});
    await expect(openStoreFor({}, 'originals', 'local')).rejects.toThrow(
      'The local originals store is off: set ORIGINALS_DIR to a directory this user can write',
    );
    await expect(openStoreFor({}, 'transcripts', 'local')).rejects.toThrow(
      'The local transcripts store is off: set TRANSCRIPTS_DIR to a directory this user can write',
    );
    await expect(openStoreFor({}, 'originals', 'azure')).rejects.toThrow(
      'AZURE_STORAGE_ACCOUNT must be set when FILE_STORE is azure',
    );
    const store = await openStoreFor({ ORIGINALS_DIR: newDir() }, 'originals', 'local');
    const key = `${randomUUID()}/${randomUUID()}`;
    await store.put(key, new Uint8Array([7]));
    expect(await hex(store, key)).toBe('07');
  });
});

const script = fileURLToPath(new URL('../src/copy-store.ts', import.meta.url));
/** The command in a new Node process. Every store setting starts unset; `env` sets what a test needs. */
const run = (args: string[], env: Record<string, string> = {}) =>
  new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
    execFile(
      process.execPath,
      [script, ...args],
      {
        env: {
          ...process.env,
          FILE_STORE: '',
          ORIGINALS_DIR: '',
          TRANSCRIPTS_DIR: '',
          AZURE_STORAGE_ACCOUNT: '',
          ...env,
        },
        timeout: 60_000,
      },
      (error, stdout, stderr) =>
        resolve({
          code: error ? (typeof error.code === 'number' ? error.code : 1) : 0,
          stdout,
          stderr,
        }),
    );
  });
const report = (stdout: string) => JSON.parse(stdout.trim().split('\n').at(-1) as string);

describe('the command', () => {
  it('answers its usage, exit 2, to arguments it cannot take', async () => {
    for (const args of [
      [],
      ['--area', 'originals', '--from', 'local'],
      ['--area', 'anchors', '--from', 'local', '--to', 'azure'],
      ['--area', 'originals', '--from', 'local', '--to', 'local'],
      ['--area', 'originals', '--from', 'local', '--to', 'blob'],
      ['--area', 'originals', '--from', 'local', '--to', 'azure', '--force'],
    ]) {
      const result = await run(args);
      expect(result.code, args.join(' ')).toBe(2);
      expect(result.stderr).toContain('Usage: node packages/domain/src/copy-store.ts --area');
    }
  });

  it('stops, exit 1, naming what a store lacks, before it copies anything', async () => {
    const off = await run(['--area', 'originals', '--from', 'local', '--to', 'azure']);
    expect(off.code).toBe(1);
    expect(off.stderr).toContain('The local originals store is off: set ORIGINALS_DIR');
    const dir = newDir();
    await putSome(createLocalFileStore(dir), 1);
    const unset = await run(['--area', 'originals', '--from', 'local', '--to', 'azure'], {
      ORIGINALS_DIR: dir,
    });
    expect(unset.code).toBe(1);
    expect(unset.stderr).toContain('AZURE_STORAGE_ACCOUNT must be set when FILE_STORE is azure');
  });
});

// The same copy on the emulator (scripts/emulators.sh). Skipped without AZURITE_URL; in CI
// (CI=true) azuriteUrl() throws without it, so a missing emulator fails the run.
const url = azuriteUrl();

describe.skipIf(!url)('the command on Azurite', () => {
  it('copies the originals from a directory into a container, byte for byte, and back', async () => {
    // The account and key scripts/emulators.sh made up at `up`: no key is written in the repository.
    const azure = {
      AZURE_STORAGE_ACCOUNT: process.env.AZURITE_ACCOUNT as string,
      AZURE_STORAGE_KEY: process.env.AZURITE_KEY as string,
      AZURE_STORAGE_ENDPOINT: url as string,
      AZURE_STORAGE_CONTAINER: await azuriteContainer(url as string),
    };
    const dir = newDir();
    const from = createLocalFileStore(dir);
    const keys = await putSome(from, 3);
    const args = ['--area', 'originals', '--from', 'local', '--to', 'azure'];

    const there = await run(args, { ...azure, ORIGINALS_DIR: dir });
    expect(there.code, there.stderr).toBe(0);
    expect(report(there.stdout)).toEqual({
      area: 'originals',
      from: 'local',
      to: 'azure',
      seen: 3,
      copied: 3,
      skipped: 0,
      ...none,
    });
    const again = await run(args, { ...azure, ORIGINALS_DIR: dir });
    expect(report(again.stdout)).toMatchObject({ seen: 3, copied: 0, skipped: 3, missing: 0 });
    const container = await openStoreFor(azure, 'originals', 'azure');
    for (const key of keys) expect(await hex(container, key)).toBe(await hex(from, key));

    // Back into an empty directory, as a way back from the cloud would go.
    const back = newDir();
    const home = await run(['--area', 'originals', '--from', 'azure', '--to', 'local'], {
      ...azure,
      ORIGINALS_DIR: back,
      ORIGINALS_MIN_FREE_BYTES: '0',
    });
    expect(home.code, home.stderr).toBe(0);
    expect(report(home.stdout)).toMatchObject({ seen: 3, copied: 3, missing: 0 });
    const returned = createLocalFileStore(back);
    for (const key of keys) expect(await hex(returned, key)).toBe(await hex(from, key));

    // A source that lists nothing (an empty folder, or one a level too high) is not a success.
    const empty = await run(args, { ...azure, ORIGINALS_DIR: newDir() });
    expect(empty.code).toBe(1);
    expect(report(empty.stdout)).toMatchObject({ seen: 0, copied: 0, missing: 0 });
    expect(empty.stderr).toContain('The local originals store holds no objects');

    // A target that takes nothing: each key failed and is missing, and the command says so.
    const full = await run(['--area', 'originals', '--from', 'azure', '--to', 'local'], {
      ...azure,
      ORIGINALS_DIR: newDir(),
      ORIGINALS_MIN_FREE_BYTES: '1000000000000000',
    });
    expect(full.code).toBe(1);
    expect(report(full.stdout)).toMatchObject({ seen: 3, copied: 0, failed: 3, missing: 3 });
    expect(full.stderr).toContain('"message":"An object was not copied"');
    expect(full.stderr).toContain('"error":"FileStoreFullError"');
  });
});
