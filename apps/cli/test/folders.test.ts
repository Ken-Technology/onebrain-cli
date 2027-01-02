// DEV-32589: every harness folder on a machine, for `onebrain connect`.
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { findFolders } from '../src/agents/folders.ts';
import { clients } from '../src/agents/index.ts';

const windows = process.platform === 'win32';
const scratch = (name: string) => mkdtempSync(join(tmpdir(), `onebrain-${name}-`));

/** Makes files under `root`: a path ending in `/` is a folder, any other a file holding `{}`. */
function make(root: string, ...paths: string[]): string {
  for (const path of paths) {
    const full = join(root, path);
    mkdirSync(path.endsWith('/') ? full : dirname(full), { recursive: true });
    if (!path.endsWith('/')) writeFileSync(full, '{}');
  }
  return root;
}
const names = (home: string, env = {}) => findFolders(home, env).map(({ dir }) => basename(dir));
const owners = (home: string, env = {}) =>
  findFolders(home, env)
    .filter(({ ownsHooks }) => ownsHooks)
    .map(({ dir }) => basename(dir));

describe('findFolders', () => {
  it.skipIf(windows)('lists a home with shared settings and a CODEX_HOME elsewhere', () => {
    const shared = make(scratch('shared'), 'settings.json');
    const codexHome = join(make(scratch('codex'), 'work/'), 'work');
    const home = make(
      scratch('home'),
      '.claude/settings.json',
      '.claude-c/settings.json',
      '.claude-a/projects/',
      '.claude-b/projects/',
    );
    symlinkSync(join(shared, 'settings.json'), join(home, '.claude-a/settings.json'));
    symlinkSync(join(shared, 'settings.json'), join(home, '.claude-b/settings.json'));
    const claude = (name: string, ownsHooks: boolean) => {
      const dir = join(home, name);
      return { client: 'claude-code', dir, env: { CLAUDE_CONFIG_DIR: dir }, ownsHooks };
    };
    expect(findFolders(home, { CODEX_HOME: codexHome })).toEqual([
      { client: 'claude-code', dir: join(home, '.claude'), env: {}, ownsHooks: true },
      claude('.claude-a', true),
      claude('.claude-b', false),
      claude('.claude-c', true),
      { client: 'codex', dir: codexHome, env: { CODEX_HOME: codexHome }, ownsHooks: true },
    ]);
  });

  it('finds every folder of every client that holds one of its files or folders', () => {
    const home = make(
      scratch('home'),
      '.claude/',
      '.claude-json/.claude.json',
      '.claude-none/notes.txt',
      '.claude-projects/projects/',
      '.claude-settings/settings.json',
      '.claude-x/projects',
      '.claude.dot/settings.json',
      '.claude.json',
      '.claudette/settings.json',
      '.codex/',
      '.codex-auth/auth.json',
      '.codex-config/config.toml',
      '.codex-none/settings.json',
      '.codex-sessions/sessions/',
      '.codex-x/sessions',
      '.cursor/',
      '.cursor-b/hooks.json',
      '.gemini/',
      '.gemini-b/settings.json',
    );
    const elsewhere = make(scratch('elsewhere'), 'claude-x/', 'codex-x/');
    const env = {
      CLAUDE_CONFIG_DIR: join(elsewhere, 'claude-x'),
      CODEX_HOME: join(elsewhere, 'codex-x'),
    };
    expect(findFolders(home, env).map(({ client, dir }) => `${client} ${basename(dir)}`)).toEqual([
      'claude-code .claude',
      'claude-code .claude-json',
      'claude-code .claude-projects',
      'claude-code .claude-settings',
      'claude-code .claude.dot',
      'claude-code claude-x',
      'codex .codex',
      'codex .codex-auth',
      'codex .codex-config',
      'codex .codex-sessions',
      'codex codex-x',
      'cursor .cursor',
      'gemini .gemini',
    ]);
  });

  it('gives each adapter the environment that makes it write into that folder', () => {
    const home = make(
      scratch('home'),
      '.claude/',
      '.claude-b/settings.json',
      '.codex/',
      '.codex-b/config.toml',
      '.cursor/',
      '.gemini/',
    );
    const mcp = { name: 'onebrain' as const, command: '/usr/bin/node', args: ['mcp'] };
    const written = findFolders(home, {}).map(({ client, env }) => [
      clients[client].registerStdioMcp(home, mcp, env),
      clients[client].installCaptureHooks(home, `x init hook ${client}`, env),
    ]);
    expect(written.map((files) => files.map((file) => relative(home, file ?? '')))).toEqual(
      [
        ['.claude.json', '.claude/settings.json'],
        ['.claude-b/.claude.json', '.claude-b/settings.json'],
        ['.codex/config.toml', '.codex/hooks.json'],
        ['.codex-b/config.toml', '.codex-b/hooks.json'],
        ['.cursor/mcp.json', '.cursor/hooks.json'],
        ['.gemini/settings.json', '.gemini/settings.json'],
      ].map((files) => files.map((file) => join(file))),
    );
  });

  it.skipIf(windows)('gives a hooks file that folders share to the first one', () => {
    // The files the adapters really write: a hooks file renamed there and not here fails this.
    for (const [client, first, second, marker] of [
      ['claude-code', '.claude', '.claude-b', 'projects/'],
      ['codex', '.codex', '.codex-b', 'sessions/'],
    ] as const) {
      const home = make(scratch('home'), `${first}/`, `${second}/${marker}`);
      const file = clients[client].installCaptureHooks(home, `x init hook ${client}`, {}) ?? '';
      expect(owners(home)).toEqual([first, second]);
      symlinkSync(file, join(home, second, basename(file)));
      expect(names(home)).toEqual([first, second]);
      expect(owners(home)).toEqual([first]);
    }
    // Across clients too: with both hooks in one file, each session would be captured twice.
    const home = make(scratch('home'), '.claude/settings.json', '.gemini/');
    symlinkSync('../.claude/settings.json', join(home, '.gemini/settings.json'));
    expect(names(home)).toEqual(['.claude', '.gemini']);
    expect(owners(home)).toEqual(['.claude']);
  });

  it.skipIf(windows)('sees one hooks file through a linked folder', () => {
    const home = make(scratch('home'), '.claude-main/projects/');
    symlinkSync('.claude-main', join(home, '.claude'));
    // Neither has a settings.json yet: the first write makes the one both read.
    expect(names(home)).toEqual(['.claude', '.claude-main']);
    expect(owners(home)).toEqual(['.claude']);
  });

  it('keeps the default folder first, then goes by name, and makes nothing', () => {
    const paths = ['.claude.z', '.claude-b', '.claude-B', '.claude-a10', '.claude-a9'];
    const home = make(scratch('home'), ...paths.map((path) => `${path}/settings.json`), '.claude/');
    const before = readdirSync(home, { recursive: true, encoding: 'utf8' });
    const sorted = ['.claude', '.claude-B', '.claude-a10', '.claude-a9', '.claude-b', '.claude.z'];
    // A disk that ignores case (macOS, Windows) holds -b and -B as one folder.
    const expected = sorted.filter((name) => before.includes(name));
    expect(names(home)).toEqual(expected);
    // The folder CLAUDE_CONFIG_DIR names does not jump the queue, and one that is not there stays so.
    expect(names(home, { CLAUDE_CONFIG_DIR: join(home, '.claude-a9') })).toEqual(expected);
    const gone = { CLAUDE_CONFIG_DIR: join(home, 'gone'), CODEX_HOME: join(home, 'gone-too') };
    expect(names(home, gone)).toEqual(expected);
    expect(readdirSync(home, { recursive: true, encoding: 'utf8' })).toEqual(before);
  });

  it('leaves out backups', () => {
    const home = make(
      scratch('home'),
      '.claude-a.bak/settings.json',
      '.claude-a-backup/settings.json',
      '.claude-a.old/settings.json',
      '.claude.bak/settings.json',
      '.claude-bakery/settings.json',
      '.codex-a.bak/config.toml',
      '.codex-backup/config.toml',
    );
    expect(names(home)).toEqual(['.claude-bakery']);
    // Named by the variable, it is the folder in use, whatever it is called.
    const env = { CLAUDE_CONFIG_DIR: join(home, '.claude-a.old') };
    expect(names(home, env)).toEqual(['.claude-a.old', '.claude-bakery']);
  });

  it.skipIf(windows || process.getuid?.() === 0)('skips a folder it cannot read', () => {
    const home = make(scratch('home'), '.claude/', '.claude-a/settings.json', '.codex/');
    const locked = ['.claude', '.claude-a'].map((name) => join(home, name));
    for (const dir of locked) chmodSync(dir, 0o000);
    try {
      expect(names(home)).toEqual(['.codex']);
    } finally {
      for (const dir of locked) chmodSync(dir, 0o700);
    }
  });

  it.skipIf(windows)('takes a dangling link for what a write through it would make', () => {
    const store = make(scratch('store'), 'real/');
    symlinkSync(join(store, 'real'), join(store, 'link'));
    const home = make(scratch('home'), '.claude-a/projects/', '.claude-b/projects/', '.claude-c/');
    // A folder that leads nowhere, and one with nothing but a settings.json that does.
    symlinkSync(join(store, 'gone'), join(home, '.claude-gone'));
    symlinkSync(join(store, 'gone.json'), join(home, '.claude-c/settings.json'));
    // Two links that will be the same file, by different ways.
    symlinkSync(join(store, 'real/s.json'), join(home, '.claude-a/settings.json'));
    symlinkSync(join(store, 'link/s.json'), join(home, '.claude-b/settings.json'));
    expect(names(home)).toEqual(['.claude-a', '.claude-b']);
    expect(owners(home)).toEqual(['.claude-a']);
    // A link to itself is no reason to fail.
    make(home, '.claude-loop/projects/');
    symlinkSync('settings.json', join(home, '.claude-loop/settings.json'));
    expect(owners(home)).toEqual(['.claude-a', '.claude-loop']);
  });

  it('lists a folder CLAUDE_CONFIG_DIR names once', () => {
    const home = make(scratch('home'), '.claude/', '.claude-a/settings.json');
    const plain = findFolders(home, {});
    expect(plain).toHaveLength(2);
    for (const name of ['.claude-a', '.claude-a/']) {
      expect(findFolders(home, { CLAUDE_CONFIG_DIR: `${home}/${name}` })).toEqual(plain);
    }
    for (const name of ['.claude', '.claude/']) {
      expect(names(home, { CLAUDE_CONFIG_DIR: `${home}/${name}` })).toEqual([
        '.claude',
        '.claude-a',
      ]);
    }
    expect(findFolders(home, { CLAUDE_CONFIG_DIR: '' })).toEqual(plain);
  });

  it('writes the MCP server where Claude Code reads it when CLAUDE_CONFIG_DIR is ~/.claude', () => {
    const home = make(scratch('home'), '.claude/');
    const mcp = { name: 'onebrain' as const, command: '/usr/bin/node', args: ['mcp'] };
    const file = (env: Record<string, string>) =>
      findFolders(home, env).map((found) =>
        relative(home, clients[found.client].registerStdioMcp(home, mcp, found.env)),
      );
    expect(file({})).toEqual(['.claude.json']);
    expect(file({ CLAUDE_CONFIG_DIR: join(home, '.claude') })).toEqual([
      join('.claude', '.claude.json'),
    ]);
  });

  it.skipIf(windows)(
    'keeps ~/.claude.json written when ~/.claude links to the named folder',
    () => {
      const home = make(scratch('home'), '.claude-main/settings.json');
      symlinkSync('.claude-main', join(home, '.claude'));
      // The list has the named folder itself, so the default one still serves a session without it.
      const env = { CLAUDE_CONFIG_DIR: join(home, '.claude-main') };
      expect(findFolders(home, env)).toEqual(findFolders(home, {}));
      expect(findFolders(home, env)[0]?.env).toEqual({});
    },
  );

  it.skipIf(windows)('knows a folder CLAUDE_CONFIG_DIR names by another way in', () => {
    const home = make(scratch('home'), '.claude/', '.claude-a/settings.json');
    const alias = join(scratch('alias'), 'home');
    symlinkSync(realpathSync(home), alias);
    const env = { CLAUDE_CONFIG_DIR: join(alias, '.claude-a') };
    expect(findFolders(home, env)).toEqual(findFolders(home, {}));
  });

  it('passes over a file called ~/.claude-notes', () => {
    const home = make(scratch('home'), '.claude-notes', '.claude-a/settings.json');
    expect(names(home)).toEqual(['.claude-a']);
    expect(names(home, { CLAUDE_CONFIG_DIR: join(home, '.claude-notes') })).toEqual(['.claude-a']);
  });

  it('gives nothing for an empty home, or none', () => {
    const home = scratch('home');
    expect(findFolders(home, {})).toEqual([]);
    expect(findFolders(join(home, 'gone'), {})).toEqual([]);
  });
});
