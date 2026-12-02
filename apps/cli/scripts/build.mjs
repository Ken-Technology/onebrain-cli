#!/usr/bin/env node
// Builds the CLI for npm: ESM JavaScript in dist/, from src/ (tsconfig.build.json), with each
// relative ./x.ts import rewritten to ./x.js. Inside the monorepo nothing needs it: Node runs src/
// directly. Under node_modules Node strips no types, so the npm package runs dist/. pnpm pack and
// pnpm publish run it (prepack), and publishConfig points the packed bin at dist/index.js.
import { spawnSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
// From scratch: a command file left over in dist/ would still load as a command.
rmSync(join(root, 'dist'), { recursive: true, force: true });
const tsc = fileURLToPath(import.meta.resolve('typescript/bin/tsc'));
const result = spawnSync(process.execPath, [tsc, '-p', 'tsconfig.build.json'], {
  cwd: root,
  stdio: 'inherit',
});
if (result.status !== 0) process.exit(result.status ?? 1);
