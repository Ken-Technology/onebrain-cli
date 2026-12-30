import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: [
      'apps/*/test/**/*.test.{ts,tsx}',
      'packages/*/test/**/*.test.ts',
    ],
    setupFiles: ['apps/cli/test/support/home.ts', 'apps/cli/test/support/temp.ts'],
    globalSetup: ['apps/cli/test/support/temp-run.ts'],
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
});
