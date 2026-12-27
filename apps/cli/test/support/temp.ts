// Loaded before every test file (root vitest.config.ts, setupFiles). Only the CLI's tests are
// touched. Their scratch folders went to the temp folder and stayed there: 1,667 `onebrain-*`
// folders in a day in the Windows laptop owner's own %TEMP% (DEV-19611). So each CLI test file
// gets a temp folder of its own inside the run's (temp-run.ts), as TMPDIR, TEMP and TMP: os.tmpdir()
// reads them (TMPDIR on Unix, TEMP on Windows), and so does every process a test starts with this
// environment. When the file's tests are over, passed or failed, the folder goes with everything in
// it, and the file fails if anything is left: a process a test started that still holds a file
// there, on Windows. A file whose tests are all skipped runs no afterAll: the run's folder takes
// its folder away at the end, and the next file in this worker puts the variables back first.
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, expect, inject } from 'vitest';

declare module 'vitest' {
  export interface ProvidedContext {
    /** The run's temp folder for the CLI's test files (temp-run.ts). */
    onebrainCliTestTemp: string;
  }
}

const NAMES = ['TMPDIR', 'TEMP', 'TMP'] as const;
/** What the variables held before a CLI test file changed them, while it runs. */
const SAVED = 'ONEBRAIN_CLI_TEST_SAVED_TEMP';

function putBack() {
  const saved = process.env[SAVED];
  if (saved === undefined) return;
  const values = JSON.parse(saved) as (string | null)[];
  NAMES.forEach((name, i) => {
    const value = values[i];
    if (value == null) delete process.env[name];
    else process.env[name] = value;
  });
  delete process.env[SAVED];
}

putBack();
if (/[\\/]apps[\\/]cli[\\/]test[\\/]/.test(expect.getState().testPath ?? '')) {
  const folder = mkdtempSync(join(inject('onebrainCliTestTemp'), 'file-'));
  process.env[SAVED] = JSON.stringify(NAMES.map((name) => process.env[name] ?? null));
  for (const name of NAMES) process.env[name] = folder;
  afterAll(() => {
    putBack();
    try {
      rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch {}
    const left = existsSync(folder) ? readdirSync(folder) : [];
    expect(left, `left in ${folder}, which could not be removed`).toEqual([]);
    expect(existsSync(folder), `${folder} could not be removed`).toBe(false);
  });
}
