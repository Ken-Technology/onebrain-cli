#!/usr/bin/env node
// Builds the CLI for npm: ESM JavaScript in dist/, from src/ (tsconfig.build.json), with each
// relative ./x.ts import rewritten to ./x.js. Inside the monorepo nothing needs it: Node runs src/
// directly. Under node_modules Node strips no types, so the npm package runs dist/. pnpm pack and
// pnpm publish run it (prepack), and publishConfig points the packed bin at dist/index.js.
//
// The entry then takes in every file that a prompt's recall loads, as a person waits for each of them
// at every prompt. main.js, the way to every other command, stays a file of its own, and so do the
// files that those commands import. So do recall-keep.js, which no prompt runs, and capture/early.js,
// which few do: with all that it imports the entry was twice as long, and each prompt loaded
// child_process and took 7 ms more (DEV-35179). What masks secrets stays in the SDK, beside its rules: a prompt loads
// it only when no capture sender does that for it.
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const dist = join(root, 'dist');
// From scratch: a command file left over in dist/ would still load as a command.
rmSync(dist, { recursive: true, force: true });
const tsc = fileURLToPath(import.meta.resolve('typescript/bin/tsc'));
const result = spawnSync(process.execPath, [tsc, '-p', 'tsconfig.build.json'], {
  cwd: root,
  stdio: 'inherit',
});
if (result.status !== 0) process.exit(result.status ?? 1);

// tsc 5.9 never looks inside `export default <expression>`, which every command is, so an import()
// written there keeps its .ts (DEV-32571).
for (const name of readdirSync(dist, { recursive: true })) {
  if (!name.endsWith('.js')) continue;
  const path = join(dist, name);
  const text = readFileSync(path, 'utf8');
  writeFileSync(path, text.replace(/(\bimport\(\s*['"]\.{1,2}\/[^'"]*)\.ts(['"])/g, '$1.js$2'));
}

// Vite is the bundler that Vitest brings, so the CLI needs no dependency for it.
const vite = createRequire(import.meta.resolve('vitest')).resolve('vite');
const { build } = await import(pathToFileURL(vite).href);
await build({
  root,
  configFile: false,
  envDir: false,
  publicDir: false,
  logLevel: 'warn',
  build: {
    ssr: join(dist, 'index.js'),
    outDir: dist,
    emptyOutDir: false,
    minify: false,
    target: 'node22',
    rolldownOptions: {
      external: /\/(main|recall-keep|capture\/early)\.js$|^@useonebrain\/sdk\/redaction$/,
      output: { entryFileNames: 'index.js', codeSplitting: false },
    },
  },
});

// An import of one of Node's modules makes everything that it exports, WebCrypto and fs.promises too:
// 5 ms at every prompt. By name, only what is taken is made.
const entry = join(dist, 'index.js');
writeFileSync(
  entry,
  readFileSync(entry, 'utf8').replace(
    /^import \{ (.+) \} from "(node:[\w/]+)";$/gm,
    (_, names, from) =>
      `const { ${names.replaceAll(' as ', ': ')} } = process.getBuiltinModule("${from}");`,
  ),
);
