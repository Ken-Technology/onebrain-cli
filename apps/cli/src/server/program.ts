import { execFile } from 'node:child_process';
import type { Io } from '../client.ts';
import type { Run } from './docker.ts';

/**
 * Another program of this machine, without a shell; no secrets in arguments. Not found: 127. No
 * answer within `limit` ms (it may wait for a person): ended, 124.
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
