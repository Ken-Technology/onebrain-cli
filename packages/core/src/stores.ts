import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import { join } from 'node:path';
import { type Env, requireSetting } from './env.ts';
import type { FileStore } from './interfaces/file-store.ts';
import type { ObjectClient } from './interfaces/object-client.ts';
import { createLocalFileStore, openOriginals } from './local-file-store.ts';
import { log } from './log.ts';

/** An area of a file store: its own FileStore, under its own prefix of one bucket or container. */
export type FileArea = 'originals' | 'transcripts';
export type FileStoreName = Env['FILE_STORE'];
export type Stores = { originals?: FileStore; transcripts?: FileStore; anchors?: ObjectClient };

const ID = '[0-9a-f-]{36}';
const KEY = new RegExp(`^${ID}/${ID}$`);
const PREFIX = new RegExp(`^(${ID}/)?$`);
// The setting that names an anchors bucket of its own, per cloud store.
const ANCHORS_BUCKET = {
  azure: 'AZURE_STORAGE_ANCHORS_CONTAINER',
  s3: 'S3_ANCHORS_BUCKET',
  gcs: 'GCS_ANCHORS_BUCKET',
} as const;

/**
 * A FileStore over one area of an object client: key '<workspace id>/<blob id>' is the object
 * '<area>/<key>'. Keys and prefixes are checked as the local store checks them, and list yields
 * only names that are store keys, so the originals sweep never sees a transcript or anything
 * else in the bucket. free() answers null: a cloud store has no disk to fill, so the free-space
 * floor does not apply. A plain object of functions: it may be spread.
 */
export function createObjectFileStore(client: ObjectClient, area: FileArea): FileStore {
  const start = `${area}/`;
  const nameOf = (key: string): string => {
    if (!KEY.test(key)) throw new Error('Not a file store key');
    return start + key;
  };
  async function* list(
    prefix: string,
  ): AsyncGenerator<{ key: string; size: number; modifiedAt: Date }> {
    if (!PREFIX.test(prefix)) throw new Error('Not a file store prefix');
    for await (const item of client.list(start + prefix)) {
      const key = item.name.slice(start.length);
      if (KEY.test(key)) yield { key, size: item.size, modifiedAt: item.modifiedAt };
    }
  }
  return {
    put: async (key, bytes) => {
      await client.put(nameOf(key), bytes);
    },
    get: async (key) => client.get(nameOf(key)),
    delete: async (key) => client.delete(nameOf(key)),
    list,
    free: async () => null,
  };
}

/** The same client with every name under `prefix` ('anchors/'): list answers names without it. */
export function prefixed(client: ObjectClient, prefix: string): ObjectClient {
  return {
    put: (name, bytes, options) => client.put(prefix + name, bytes, options),
    get: (name) => client.get(prefix + name),
    delete: (name) => client.delete(prefix + name),
    async *list(start) {
      for await (const item of client.list(prefix + start)) {
        yield { ...item, name: item.name.slice(prefix.length) };
      }
    },
  };
}

/** An ObjectClient in memory, for tests. It keeps copies: what it was given or gave back may change. */
export function createMemoryObjectClient(): ObjectClient {
  const objects = new Map<string, { bytes: Uint8Array; modifiedAt: Date }>();
  return {
    put: async (name, bytes, options) => {
      if (options?.ifAbsent && objects.has(name)) return false;
      objects.set(name, { bytes: Uint8Array.from(bytes), modifiedAt: new Date() });
      return true;
    },
    get: async (name) => {
      const found = objects.get(name);
      return found ? Uint8Array.from(found.bytes) : null;
    },
    delete: async (name) => {
      objects.delete(name);
    },
    async *list(prefix) {
      for (const [name, { bytes, modifiedAt }] of [...objects]) {
        if (name.startsWith(prefix)) yield { name, size: bytes.byteLength, modifiedAt };
      }
    },
  };
}

/**
 * The cloud store's client for `bucket` (default: the store's main bucket or container). Checks
 * the store's settings first, then loads its adapter with a dynamic import, so a process that
 * never chooses a cloud store never loads a cloud SDK.
 */
export async function openObjectClient(
  env: Env,
  store: Exclude<FileStoreName, 'local'>,
  bucket?: string,
): Promise<ObjectClient> {
  switch (store) {
    case 'azure': {
      requireSetting(env, 'AZURE_STORAGE_ACCOUNT');
      const { openAzureBlob } = await import('./cloud/azure-blob.ts');
      return openAzureBlob(env, bucket ?? env.AZURE_STORAGE_CONTAINER);
    }
    case 's3': {
      const name = bucket ?? requireSetting(env, 'S3_BUCKET');
      requireSetting(env, 'S3_REGION');
      const { openS3 } = await import('./cloud/s3.ts');
      return openS3(env, name);
    }
    case 'gcs': {
      const name = bucket ?? requireSetting(env, 'GCS_BUCKET');
      const { openGcs } = await import('./cloud/gcs.ts');
      return openGcs(env, name);
    }
  }
}

/** Whether two existing folders are one: same device and inode. False when either cannot be read. */
async function sameFolder(a: string, b: string): Promise<boolean> {
  try {
    const [one, two] = await Promise.all([
      fs.stat(a, { bigint: true }),
      fs.stat(b, { bigint: true }),
    ]);
    return one.dev === two.dev && one.ino === two.ino;
  } catch {
    return false; // ORIGINALS_DIR missing: openOriginals turns originals off
  }
}

/**
 * TRANSCRIPTS_DIR as a local store, or nothing: unset (the default: bodies stay in Postgres),
 * missing or not writable (one warning with the error code, never the path), or the originals
 * folder by another path (a symlink, or one host folder mounted twice), which loadEnv's path
 * check cannot see: both stores use one key layout, so the originals sweep would delete every
 * session body as an orphan. Never throws and never makes the directory, as openOriginals.
 */
async function openLocalTranscripts(env: Env): Promise<FileStore | undefined> {
  const dir = env.TRANSCRIPTS_DIR;
  if (!dir) return undefined;
  const probe = join(dir, `.probe-${randomBytes(6).toString('hex')}`);
  try {
    await fs.writeFile(probe, '', { flag: 'wx', mode: 0o600 });
    await fs.rm(probe, { force: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? 'unknown';
    log.warn('TRANSCRIPTS_DIR cannot be written; session bodies stay in Postgres', { code });
    return undefined;
  }
  if (env.ORIGINALS_DIR && (await sameFolder(dir, env.ORIGINALS_DIR))) {
    log.warn('TRANSCRIPTS_DIR is the originals folder; session bodies stay in Postgres');
    return undefined;
  }
  return createLocalFileStore(dir, { minFreeBytes: env.ORIGINALS_MIN_FREE_BYTES });
}

/** One area's store, or undefined where it is off (local: ORIGINALS_DIR or TRANSCRIPTS_DIR unset or unusable). */
export async function openFileStore(
  env: Env,
  area: FileArea,
  store: FileStoreName = env.FILE_STORE,
): Promise<FileStore | undefined> {
  if (store !== 'local') return createObjectFileStore(await openObjectClient(env, store), area);
  return area === 'originals' ? openOriginals(env) : openLocalTranscripts(env);
}

/**
 * What the API and the worker start with. On local: ORIGINALS_DIR and TRANSCRIPTS_DIR, each
 * when it is set and writable, and no anchors (AUDIT_ANCHOR_FILE stays as it is). On a cloud
 * store: one client for the main bucket holding both areas, and anchors unless AUDIT_ANCHOR_FILE
 * is set, in the anchors bucket when one is named, else under anchors/ of the main one.
 */
export async function openStores(env: Env): Promise<Stores> {
  const store = env.FILE_STORE;
  if (store === 'local') {
    const originals = await openFileStore(env, 'originals', 'local');
    const transcripts = await openFileStore(env, 'transcripts', 'local');
    return { ...(originals ? { originals } : {}), ...(transcripts ? { transcripts } : {}) };
  }
  const client = await openObjectClient(env, store);
  const own = env[ANCHORS_BUCKET[store]];
  const anchors = env.AUDIT_ANCHOR_FILE
    ? undefined
    : own
      ? await openObjectClient(env, store, own)
      : prefixed(client, 'anchors/');
  log.info('Files are kept in a cloud store', { store }); // the name only: never an account or a key
  return {
    originals: createObjectFileStore(client, 'originals'),
    transcripts: createObjectFileStore(client, 'transcripts'),
    ...(anchors ? { anchors } : {}),
  };
}
