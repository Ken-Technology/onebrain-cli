import { execFile } from 'node:child_process';
import type { Io } from '../client.ts';
import type { Run } from './docker.ts';

/**
 * A program of this machine other than Docker, run to its end without a shell in between. One that is
 * not here ends with 127, as in a shell. Everyone on the machine can read its arguments: no secret.
 * One that gives no answer within `limit` ms is ended, with 124 as from `timeout`: it may wait for a
 * person, who sees nothing of it.
 */
export const program =
  (file: string, env: Io['env'], limit = 120_000): Run =>
  (...args) =>
    new Promise((resolve) => {
      const options = { env, maxBuffer: 16 * 1024 * 1024, timeout: limit };
      execFile(file, args, options, (error, stdout, stderr) => {
        if (error?.killed) {
          const late = `${file} gave no answer within ${limit / 1000} seconds.`;
          return resolve({ code: 124, stdout, stderr: `${stderr.trimEnd()}\n${late}`.trimStart() });
        }
        const failed = error?.code === 'ENOENT' ? 127 : Number(error?.code) || 1;
        resolve({ code: error ? failed : 0, stdout, stderr });
      });
    });
