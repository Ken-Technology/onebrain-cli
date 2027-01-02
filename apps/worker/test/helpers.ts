import { execFile } from 'node:child_process';
import { loadEnv } from '@onebrain/core';
import type { Db } from '@onebrain/db';
import { LocalKeyStore } from '@onebrain/domain';
import type { JobDeps } from '../src/work.ts';

export const ID = '00000000-0000-4000-8000-000000000000';

/** Deps for a stub handler that never reaches the database, the key file or the queue. */
export const stubDeps = (): JobDeps => ({
  db: {} as Db,
  keys: new LocalKeyStore('/unused'),
  env: loadEnv({}),
  queue: { send: async () => null, insert: async () => null } as unknown as JobDeps['queue'],
});

/**
 * Runs `code` in a new Node process, as a local script does, and answers its exit code and output:
 * 'open' when it had not ended on its own after 20 s (then it is killed). CommonJS with a dynamic
 * import: `--input-type=module` would reach the worker threads the code starts and fail there.
 */
export const runScript = (code: string) =>
  new Promise<{ code: number | 'open'; stdout: string }>((resolve) => {
    execFile(process.execPath, ['-e', code], { timeout: 20_000 }, (error, stdout) => {
      const exit = !error
        ? 0
        : error.killed
          ? 'open'
          : typeof error.code === 'number'
            ? error.code
            : 1;
      resolve({ code: exit, stdout });
    });
  });
