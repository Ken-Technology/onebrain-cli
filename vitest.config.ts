import { existsSync, readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { configDefaults, defineConfig } from 'vitest/config';
import { FailedFiles, LIST_VARIABLE } from './scripts/ci/failed-files.ts';

// Set by scripts/ci/second-run.ts alone.
const list = process.env[LIST_VARIABLE];

// The Postgres of `pnpm dev` and `pnpm db:up`, when the shell names none. Only these two: a test decides
// every other setting itself, whatever this checkout's .env says.
if (existsSync('.env')) {
  const settings = parseEnv(readFileSync('.env', 'utf8'));
  for (const name of ['ONEBRAIN_LOCAL_DB_PASSWORD', 'ONEBRAIN_LOCAL_DB_PORT']) {
    if (settings[name]) process.env[name] ??= settings[name];
  }
}

export default defineConfig({
  test: {
    include: ['apps/*/test/**/*.test.{ts,tsx}', 'packages/*/test/**/*.test.ts'],
    setupFiles: [
      // The public copy has no apps/web.
      ...['apps/web/test/support/setup.ts'].filter((file) => existsSync(file)),
      'apps/cli/test/support/home.ts',
      'apps/cli/test/support/temp.ts',
      'packages/domain/test/support/save-parity.ts',
    ],
    globalSetup: ['apps/cli/test/support/temp-run.ts', 'packages/db/test/support/template-run.ts'],
    testTimeout: 30_000,
    hookTimeout: 60_000,
    ...(list && { reporters: [...configDefaults.reporters, new FailedFiles(list)] }),
  },
});
