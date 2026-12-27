// A global setup of the root vitest.config.ts, with temp.ts beside it. Once a run, before any test
// file: the run's temp folder, `onebrain-cli-test-*` in the real one, which holds the temp folder
// of each CLI test file. A file removes its own when its tests are over, but vitest runs no
// afterAll for a file whose tests are all skipped (on Windows, sync-cli.test.ts and
// export-ken-brain.test.ts), so the run's folder goes when the run ends, and the run fails when it
// cannot be removed.
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestProject } from 'vitest/node';

export default function setup(project: TestProject) {
  const folder = mkdtempSync(join(tmpdir(), 'onebrain-cli-test-'));
  project.provide('onebrainCliTestTemp', folder);
  return () => {
    try {
      rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch {}
    if (existsSync(folder)) {
      throw new Error(`${folder} could not be removed; it holds ${readdirSync(folder).join(', ')}`);
    }
  };
}
