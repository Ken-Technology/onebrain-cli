// scripts/check-packs.mjs on small workspaces of its own: what must never reach npm again. 0.3.0 nearly
// shipped a command that asked for a .ts file: the script read each tarball and ran nothing (DEV-32571).
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const script = fileURLToPath(new URL('../../../scripts/check-packs.mjs', import.meta.url));

/** An import() in a file of the made-up package, put together so that it does not read as one of this file. */
const lazy = (path: '../alone.js' | '../alone.ts' | '../lazy.js') => `${'import'}('${path}')`;

/** The entry of a command that loads the file its first word names, as the real one does. */
const ENTRY = `#!/usr/bin/env node
const { run } = await import(import.meta.dirname + '/commands/' + process.argv[2] + '.js');
await run(process.argv.slice(3));
`;

/** Runs the script in a workspace with one command, whose dist/ holds these files. */
function check(dist: Record<string, string>, env: Record<string, string> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'onebrain-check-packs-'));
  const put = (path: string, text: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  mkdirSync(join(root, 'scripts'));
  cpSync(script, join(root, 'scripts/check-packs.mjs'));
  put('package.json', '{"name":"root","private":true}');
  put('pnpm-workspace.yaml', 'packages:\n  - apps/*\n');
  const cli = {
    name: '@useonebrain/cli',
    version: '1.0.0',
    type: 'module',
    bin: { onebrain: './dist/index.js' },
    files: ['dist'],
  };
  put('apps/cli/package.json', JSON.stringify(cli));
  for (const name of ['README.md', 'LICENSE']) put(`apps/cli/${name}`, 'x\n');
  for (const [name, text] of Object.entries({ 'index.js': ENTRY, ...dist })) {
    put(`apps/cli/dist/${name}`, text);
  }
  const { status, stdout, stderr } = spawnSync(process.execPath, ['scripts/check-packs.mjs'], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
  return { status, said: stdout + stderr };
}

// npm and pnpm are .cmd files on Windows, which the script does not start.
describe.skipIf(process.platform === 'win32')('check-packs', () => {
  it('starts every command of the installed package, with nothing of the caller but PATH', () => {
    const { status, said } = check(
      {
        'commands/search.js': `import { homedir } from 'node:os';
export const run = () => {
  const { ONEBRAIN_WORKSPACE, ONEBRAIN_URL } = process.env;
  if (ONEBRAIN_WORKSPACE || ONEBRAIN_URL !== 'http://127.0.0.1:9') throw new Error('the settings');
  if (homedir() === ${JSON.stringify(process.env.HOME)}) throw new Error('the home');
};\n`,
        'commands/capture.js': `export const run = async ([word]) => word === 'status' && ${lazy('../alone.js')};\n`,
        'alone.js': 'export {};\n',
      },
      { ONEBRAIN_WORKSPACE: 'mine', ONEBRAIN_URL: 'https://mine.test' },
    );
    expect(said).toContain('check-packs: 1 packages ready');
    expect(status).toBe(0);
  });

  it.each([
    [
      'an import() of a .ts file',
      { 'commands/search.js': `export const run = () => ${lazy('../alone.ts')};\n` },
      'dist/commands/search.js loads dist/alone.ts, which is TypeScript',
    ],
    [
      'an import of a file that is not in the tarball',
      { 'commands/search.js': "export { run } from '../gone.js';\n" },
      'dist/commands/search.js loads dist/gone.js, which is not in it',
    ],
    [
      'a command that does not start once installed',
      { 'commands/search.js': "import 'left-pad';\nexport const run = () => {};\n" },
      'onebrain search --help ended with 1\n',
    ],
    [
      'an import() that no start gets to',
      {
        'commands/search.js': `export const run = ([word]) => word === 'x' && ${lazy('../lazy.js')};\n`,
        'lazy.js': 'export {};\n',
      },
      'no start of onebrain gets dist/commands/search.js to load dist/lazy.js',
    ],
    [
      'a disconnect that leaves the hooks of capture on',
      { 'commands/disconnect.js': 'export const run = () => {};\n' },
      'onebrain disconnect leaves the hook of capture on in the settings',
    ],
  ])('refuses %s', (_, dist, why) => {
    const { status, said } = check(dist as Record<string, string>);
    expect(said).toContain(why);
    expect(said).not.toContain('packages ready');
    expect(status).toBe(1);
  });
});
