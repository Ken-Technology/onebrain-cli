import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  type FileArea,
  type FileStore,
  type FileStoreName,
  loadEnv,
  log,
  openFileStore,
} from '@onebrain/core';

/** One run of copyStore. Each key the source listed was copied, skipped, vanished or failed. */
export type CopyReport = {
  seen: number; // keys the source listed
  copied: number; // written to the target
  skipped: number; // in the target already, at the same size
  vanished: number; // gone from the source between the list and the read
  failed: number; // not read or not written; each is logged with its key
  missing: number; // not in the target at the source's size when the run ended
};

/**
 * Copies every key `to` lacks at the same size, `atOnce` (8) at a time; deletes nothing. The bytes
 * go as they are: sealed with ids, not a store (crypto/bytes.ts). Logs keys, never bytes.
 */
export async function copyStore(
  from: FileStore,
  to: FileStore,
  options: { atOnce?: number } = {},
): Promise<CopyReport> {
  const source = await sizes(from);
  const before = await sizes(to);
  const keys = [...source.keys()];
  const report = { seen: keys.length, copied: 0, skipped: 0, vanished: 0, failed: 0, missing: 0 };
  const gone = new Set<string>();
  let next = 0;
  const work = async () => {
    while (next < keys.length) {
      const key = keys[next++] as string;
      if (before.get(key) === source.get(key)) {
        report.skipped += 1;
        continue;
      }
      try {
        const bytes = await from.get(key);
        if (bytes === null) {
          gone.add(key);
          report.vanished += 1;
          continue;
        }
        await to.put(key, bytes);
        report.copied += 1;
      } catch (error) {
        report.failed += 1;
        const { name, code } = (error ?? {}) as { name?: unknown; code?: unknown };
        log.error('An object was not copied', { key, error: name, code });
      }
    }
  };
  await Promise.all(Array.from({ length: options.atOnce ?? 8 }, work));
  const after = await sizes(to);
  for (const [key, size] of source) {
    if (!gone.has(key) && after.get(key) !== size) report.missing += 1;
  }
  return report;
}

async function sizes(store: FileStore): Promise<Map<string, number>> {
  const found = new Map<string, number>();
  for await (const entry of store.list('')) found.set(entry.key, entry.size);
  return found;
}

/** One area of `store`, with the settings loadEnv demands for FILE_STORE=<store>. */
export async function openStoreFor(
  source: NodeJS.ProcessEnv,
  area: FileArea,
  store: FileStoreName,
): Promise<FileStore> {
  const opened = await openFileStore(loadEnv({ ...source, FILE_STORE: store }), area, store);
  if (!opened) {
    const dir = area === 'originals' ? 'ORIGINALS_DIR' : 'TRANSCRIPTS_DIR';
    throw new Error(
      `The local ${area} store is off: set ${dir} to a directory this user can write`,
    );
  }
  return opened;
}

const AREAS: readonly FileArea[] = ['originals', 'transcripts'];
const STORES: readonly FileStoreName[] = ['local', 'azure', 's3', 'gcs'];

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  let values: Partial<Record<'area' | 'from' | 'to', string>> = {};
  try {
    ({ values } = parseArgs({
      options: { area: { type: 'string' }, from: { type: 'string' }, to: { type: 'string' } },
    }));
  } catch {
    // An option it does not know: the usage below.
  }
  const area = AREAS.find((name) => name === values.area);
  const from = STORES.find((name) => name === values.from);
  const to = STORES.find((name) => name === values.to);
  if (!area || !from || !to || from === to) {
    console.error(
      'Usage: node packages/domain/src/copy-store.ts --area <originals|transcripts> --from <local|azure|s3|gcs> --to <local|azure|s3|gcs>\n' +
        'The two stores differ; each needs the settings FILE_STORE=<store> needs.',
    );
    process.exit(2);
  }
  try {
    const report = await copyStore(
      await openStoreFor(process.env, area, from),
      await openStoreFor(process.env, area, to),
    );
    // Standard output's last line is the report alone, so a script can read it.
    console.log(JSON.stringify({ area, from, to, ...report }));
    const where = 'point it at the folder or bucket that holds the workspace folders';
    if (report.seen === 0) console.error(`The ${from} ${area} store holds no objects: ${where}`);
    process.exit(report.seen > 0 && report.failed + report.missing === 0 ? 0 : 1);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
