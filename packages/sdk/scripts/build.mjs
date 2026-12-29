#!/usr/bin/env node
// Builds the package for npm: ESM JavaScript and .d.ts in dist/, from src/ (tsconfig.build.json,
// and tsconfig.redaction.json for src/redaction, the one part that needs Node and its types).
// Inside the monorepo nothing needs it: Node runs src/ directly. pnpm pack and pnpm publish run it
// (prepack), and publishConfig points the packed package.json at dist/.
//
// Several can run at once: the package tests of the CLI and of the SDK both pack it. Each builds in
// a folder of its own and swaps it in whole, so a pack or a build that reads dist/ never sees it half
// written. The folder is under node_modules, which git and npm leave out, and on the same disk as
// dist/, so the swap is a rename.
import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const dist = join(root, 'dist');
const work = join(root, 'node_modules/.build', String(process.pid));
const next = join(work, 'dist');
const old = join(work, 'old');
rmSync(work, { recursive: true, force: true });
mkdirSync(work, { recursive: true });
const tsc = fileURLToPath(import.meta.resolve('typescript/bin/tsc'));
for (const project of ['tsconfig.build.json', 'tsconfig.redaction.json']) {
  const result = spawnSync(process.execPath, [tsc, '-p', project, '--outDir', next], {
    cwd: root,
    stdio: 'inherit',
  });
  if (result.status !== 0) {
    rmSync(work, { recursive: true, force: true });
    process.exit(result.status ?? 1);
  }
}
// tsc copies no JSON, and detector.js reads the rules from beside it.
copyFileSync(join(root, 'src/redaction/rules.json'), join(next, 'redaction/rules.json'));
// The package holds no sources of the redactor, so the fingerprint of its rules is worked out from
// them here: the one a server reads from its own sources, which a client must name to mask a long
// session before it cuts it (rulesFingerprint, DEV-37367). It is written into index.js, and what
// index.js imports goes in a folder named by it, so that an index.js can load no rules but the ones
// it names, also when an install is replaced while a process loads it or runs from it.
const { rulesFingerprintOf } = await import('../src/redaction/index.ts');
const fingerprint = await rulesFingerprintOf(new URL('../src/redaction/', import.meta.url));
const redaction = join(next, 'redaction');
const folder = fingerprint.slice(0, 16);
const files = readdirSync(redaction);
mkdirSync(join(redaction, folder));
for (const name of files) {
  if (!name.startsWith('index.')) renameSync(join(redaction, name), join(redaction, folder, name));
}
for (const name of ['index.js', 'index.d.ts']) {
  const path = join(redaction, name);
  const text = readFileSync(path, 'utf8').replace(/(\bfrom\s+['"]\.\/)/g, `$1${folder}/`);
  const built = text.replace(/^const BUILT = null;$/m, `const BUILT = '${fingerprint}';`);
  if (name === 'index.js' && built === text) throw new Error('index.js has no BUILT to write');
  writeFileSync(path, built);
}

// rewriteRelativeImportExtensions rewrites ./x.ts to ./x.js in the JavaScript only. The
// declarations get the same specifiers, which every TypeScript version resolves to ./x.d.ts.
for (const name of readdirSync(next, { recursive: true })) {
  if (!name.endsWith('.d.ts')) continue;
  const path = join(next, name);
  const text = readFileSync(path, 'utf8');
  writeFileSync(path, text.replace(/(from\s+['"]\.{1,2}\/[^'"]*?)\.ts(['"])/g, '$1.js$2'));
}

// Move the current dist/ aside and this build in. Another build may put its dist/ back in between:
// then move that one aside too and try again.
for (;;) {
  rmSync(old, { recursive: true, force: true });
  try {
    renameSync(dist, old);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  try {
    renameSync(next, dist);
    break;
  } catch (error) {
    if (error.code !== 'ENOTEMPTY' && error.code !== 'EEXIST') throw error;
  }
}
rmSync(work, { recursive: true, force: true });
