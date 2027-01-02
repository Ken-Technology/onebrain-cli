import { randomBytes } from 'node:crypto';
// The default export, so a test can replace one call (vi.spyOn(fs, 'rename')).
import fs from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { Env } from './env.ts';
import type { FileStore } from './interfaces/file-store.ts';
import { log } from './log.ts';

const ID = '[0-9a-f-]{36}';
const KEY = new RegExp(`^(${ID})/(${ID})$`);
const PREFIX = new RegExp(`^(${ID})/$`);
const NAME = new RegExp(`^${ID}$`);
const SHARD = /^[0-9a-f-]{2}$/;
const TMP = /\.[0-9a-f]{12}\.tmp$/;
/** A temp file this old belongs to a write that was killed: no write takes a day. */
const STALE_TMP_MS = 24 * 60 * 60_000;

/** put refused: the write would leave the disk under the store's free-space floor. */
export class FileStoreFullError extends Error {
  constructor() {
    super('The file store is under its free-space floor');
    this.name = 'FileStoreFullError';
  }
}

const gone = (error: unknown): boolean =>
  ['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '');
/** The names in a directory; none when it is not there. */
const names = async (path: string): Promise<string[]> => {
  try {
    return await fs.readdir(path);
  } catch (error) {
    if (gone(error)) return [];
    throw error;
  }
};

/**
 * A FileStore on a local directory. Key '<workspace id>/<blob id>' is the file
 * <dir>/<workspace id>/<first two characters of the blob id>/<blob id>, mode 0600 in directories
 * of mode 0700. A key is checked against the pattern before any path is built from it, so no key
 * leaves `dir`. With `minFreeBytes`, put refuses a write that would leave less than that free
 * (FileStoreFullError); with free space unknown it writes. `free` replaces the statfs call, for a
 * test. A plain object of functions: it may be spread.
 */
export function createLocalFileStore(
  dir: string,
  options: { minFreeBytes?: number; free?: () => Promise<number | null> } = {},
): FileStore {
  const minFreeBytes = options.minFreeBytes ?? 0;
  const pathOf = (key: string): string => {
    const match = KEY.exec(key);
    if (!match?.[1] || !match[2]) throw new Error('Not a file store key');
    return join(dir, match[1], match[2].slice(0, 2), match[2]);
  };
  const free =
    options.free ??
    (async (): Promise<number | null> => {
      try {
        const stats = await fs.statfs(dir);
        return stats.bavail * stats.bsize;
      } catch {
        return null;
      }
    });

  const put = async (key: string, bytes: Uint8Array): Promise<void> => {
    const file = pathOf(key);
    if (minFreeBytes > 0) {
      const room = await free();
      if (room !== null && room - bytes.length < minFreeBytes) throw new FileStoreFullError();
    }
    await fs.mkdir(dirname(file), { recursive: true, mode: 0o700 });
    // Written whole beside the final name, then renamed onto it: a reader sees all of it or none.
    const tmp = `${file}.${randomBytes(6).toString('hex')}.tmp`;
    try {
      const handle = await fs.open(tmp, 'wx', 0o600);
      try {
        await handle.writeFile(bytes);
        await handle.sync();
      } finally {
        await handle.close();
      }
      await fs.rename(tmp, file);
      // The rename lives in the directory: synced too, or a power loss after the upload's
      // commit can leave its row pointing at a name the disk never kept.
      const parent = await fs.open(dirname(file), 'r');
      try {
        await parent.sync();
      } finally {
        await parent.close();
      }
    } catch (error) {
      await fs.rm(tmp, { force: true });
      throw error;
    }
  };

  const get = async (key: string): Promise<Uint8Array | null> => {
    const file = pathOf(key);
    try {
      return await fs.readFile(file);
    } catch (error) {
      if (gone(error)) return null;
      throw error;
    }
  };

  const remove = async (key: string): Promise<void> => {
    await fs.rm(pathOf(key), { force: true });
  };

  async function* list(
    prefix: string,
  ): AsyncGenerator<{ key: string; size: number; modifiedAt: Date }> {
    const only = prefix === '' ? null : PREFIX.exec(prefix)?.[1];
    if (only === undefined) throw new Error('Not a file store prefix');
    const workspaces = only ? [only] : (await names(dir)).filter((name) => NAME.test(name));
    for (const workspace of workspaces) {
      for (const shard of await names(join(dir, workspace))) {
        if (!SHARD.test(shard)) continue;
        for (const name of await names(join(dir, workspace, shard))) {
          const file = join(dir, workspace, shard, name);
          const temp = TMP.test(name);
          if (!temp && !(NAME.test(name) && name.startsWith(shard))) continue;
          let stats: Awaited<ReturnType<typeof fs.stat>>;
          try {
            stats = await fs.stat(file);
          } catch (error) {
            if (gone(error)) continue; // deleted since the directory was read
            throw error;
          }
          if (!stats.isFile()) continue;
          if (temp) {
            // What a killed write left. A write in progress is younger than this.
            if (Date.now() - stats.mtimeMs > STALE_TMP_MS) await fs.rm(file, { force: true });
            continue;
          }
          yield { key: `${workspace}/${name}`, size: stats.size, modifiedAt: stats.mtime };
        }
      }
    }
  }

  return { put, get, delete: remove, list, free };
}

/**
 * The originals' store of this process, or nothing: ORIGINALS_DIR is unset, or the directory is
 * missing or cannot be written. Says which in one warning and never throws, so a server without
 * the directory still starts and its originals routes answer 404. Never makes the directory: the
 * deploy does, on the encrypted volume. The warning holds an error code, never the path.
 */
export async function openOriginals(
  env: Pick<Env, 'ORIGINALS_DIR' | 'ORIGINALS_MIN_FREE_BYTES'>,
): Promise<FileStore | undefined> {
  const dir = env.ORIGINALS_DIR;
  if (!dir) {
    log.warn('ORIGINALS_DIR is not set; originals are off');
    return undefined;
  }
  const probe = join(dir, `.probe-${randomBytes(6).toString('hex')}`);
  try {
    await fs.writeFile(probe, '', { flag: 'wx', mode: 0o600 });
    await fs.rm(probe, { force: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? 'unknown';
    log.warn('ORIGINALS_DIR cannot be written; originals are off', { code });
    return undefined;
  }
  return createLocalFileStore(dir, { minFreeBytes: env.ORIGINALS_MIN_FREE_BYTES });
}
