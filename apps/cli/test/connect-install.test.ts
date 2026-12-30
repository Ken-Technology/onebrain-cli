// DEV-32629: the copy of the CLI that the hooks run, and how another version takes its place.
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { installDir } from '../src/config.ts';
import {
  isNewer,
  isTemporary,
  lastingNode,
  newFolder,
  putInPlace,
  versionIn,
} from '../src/connect/install.ts';

const windows = process.platform === 'win32';
let home = '';
beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'onebrain-install-')));
});

const put = (path: string, text: string) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};
const packageOf = (folder: string) => join(folder, 'node_modules/@useonebrain/cli');
/** A version of the CLI as npm lays it out. */
function build(folder: string, version: string, code = 'process.exit(0)') {
  put(join(packageOf(folder), 'package.json'), JSON.stringify({ version }));
  put(join(packageOf(folder), 'dist/index.js'), code);
  return folder;
}
const beside = () => readdirSync(dirname(installDir(home)));

describe('the copy of the CLI', () => {
  it('knows which version is newer, and takes nothing else for one', () => {
    const newer: [string, string][] = [
      ['0.2.0', '0.1.9'],
      ['0.10.0', '0.9.0'],
      ['1.0.0', '1.0.0-rc.1'],
      ['1.0.0-rc.2', '1.0.0-rc.1'],
    ];
    for (const [a, b] of newer) expect([isNewer(a, b), isNewer(b, a)], a).toEqual([true, false]);
    expect(isNewer('1.0.0', '1.0.0')).toBe(false);
    for (const text of ['latest', '9.0.0 && x', '9.0.0\n', '', '../9.0.0', 'npm:other@9.0.0']) {
      expect(isNewer(text, '1.0.0'), text).toBe(false);
    }
  });

  it('is put in place by a rename, and leaves nothing beside it', () => {
    build(installDir(home), '0.1.0');
    putInPlace(home, process.execPath, build(newFolder(home), '0.2.0'));
    expect(versionIn(installDir(home))).toBe('0.2.0');
    expect(beside()).toEqual(['cli']);
  });

  it('keeps the one in use when the new one does not start', () => {
    build(installDir(home), '0.1.0');
    const fresh = build(newFolder(home), '0.2.0', 'process.exit(1)');
    expect(() => putInPlace(home, process.execPath, fresh)).toThrow('fails');
    expect(versionIn(installDir(home))).toBe('0.1.0');
  });

  it.skipIf(windows)('runs on a Node whose path stays', () => {
    // A version manager's folder for one shell leads to the real one.
    symlinkSync(process.execPath, join(home, 'node'));
    expect(lastingNode(join(home, 'node'))).toBe(realpathSync(process.execPath));
    // Homebrew takes the real one away with each upgrade, and keeps a link to the newest.
    const cellar = join(home, 'Cellar/node@24/24.1.0/bin/node');
    put(cellar, '');
    mkdirSync(join(home, 'opt'));
    symlinkSync(join(home, 'Cellar/node@24/24.1.0'), join(home, 'opt/node@24'));
    expect(lastingNode(cellar)).toBe(join(home, 'opt/node@24/bin/node'));
    expect(isTemporary(join(tmpdir(), 'x/node'))).toBe(true);
    expect(isTemporary('/usr/bin/node')).toBe(false);
  });
});
