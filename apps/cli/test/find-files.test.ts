// DEV-35730: a word of `find` that names a file of this machine is sent with its repository, so the
// server finds the agents that changed it. The repositories are folders as git leaves them.
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { setMark } from '../src/capture/private.ts';
import type { Command } from '../src/client.ts';
import message from '../src/commands/message.ts';
import { main } from '../src/main.ts';
import { withFiles } from '../src/messages/find-files.ts';
import { fakeApi, testIo } from './helpers.ts';
import { repository } from './messages-server.ts';

/** A clone of acme's shop with `src/billing.ts` in it, and a home folder with no marks. */
function clone(url = 'git@github.com:Acme/Shop.git') {
  const root = realpathSync(repository('main', url).root);
  mkdirSync(join(root, 'src/deep'), { recursive: true });
  writeFileSync(join(root, 'src/billing.ts'), '');
  writeFileSync(join(root, 'README.md'), '');
  writeFileSync(join(root, 'Makefile'), '');
  writeFileSync(join(root, 'LICENSE'), '');
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'onebrain-find-')));
  return { root, home };
}

describe('withFiles', () => {
  it('writes the repository in front of a path from its root or from the folder it runs in', () => {
    const { root, home } = clone();
    expect(withFiles('src/billing.ts', root, home)).toBe('acme/shop:src/billing.ts');
    expect(withFiles('./src/billing.ts README.md', root, home)).toBe(
      'acme/shop:src/billing.ts acme/shop:README.md',
    );
    const src = join(root, 'src');
    expect(withFiles('billing.ts', src, home)).toBe('acme/shop:src/billing.ts');
    expect(withFiles('../README.md', src, home)).toBe('acme/shop:README.md');
    // From the root too, as an agent names a file wherever it stands.
    expect(withFiles('src/billing.ts', join(src, 'deep'), home)).toBe('acme/shop:src/billing.ts');
  });

  it('and of a whole path, also of a file that is gone, in whichever repository it lies', () => {
    const { root, home } = clone();
    const other = clone('https://gitlab.example.com/team/tools.git');
    const file = join(root, 'src/billing.ts');
    expect(withFiles(file, other.root, home)).toBe('acme/shop:src/billing.ts');
    expect(withFiles(`due ${file}`, null, home)).toBe(`due ${file}`); // nobody said where it runs
    expect(withFiles(join(other.root, 'README.md'), root, home)).toBe('team/tools:README.md');
    expect(withFiles(join(root, 'src/gone.ts'), root, home)).toBe('acme/shop:src/gone.ts');
    rmSync(join(root, 'src/deep'), { recursive: true });
    const gone = join(root, 'src/deep/gone.ts');
    expect(withFiles(gone, root, home)).toBe(gone);
  });

  it('leaves every other word as it was typed', () => {
    const { root, home } = clone();
    for (const words of [
      'due  field\tDEV-1234',
      'src', // a folder
      'Makefile', // a word like any other: nothing in it reads as a path
      'LICENSE billing',
      join(root, 'src'),
      'src/none.ts', // no file here: the asker says the repository
      'acme/shop:src/billing.ts',
      'other:src/billing.ts',
      '.git/config',
      join(root, '.git/config'),
      '',
    ]) {
      expect(withFiles(words, root, home)).toBe(words);
    }
    // With a folder in front it is a path.
    expect(withFiles('./Makefile', root, home)).toBe('acme/shop:Makefile');
    expect(withFiles(join(root, 'Makefile'), root, home)).toBe('acme/shop:Makefile');
    // Beside a file the others stay, each one word.
    expect(withFiles('due  src/billing.ts\tk7f2.1', root, home)).toBe(
      'due acme/shop:src/billing.ts k7f2.1',
    );
  });

  it('names no owner where the remote names none, and nothing outside a repository with a remote', () => {
    const { home } = clone();
    const plain = clone('/srv/git/shop.git');
    expect(withFiles('README.md', plain.root, home)).toBe('shop:README.md');
    const none = realpathSync(mkdtempSync(join(tmpdir(), 'onebrain-none-')));
    writeFileSync(join(none, 'notes.md'), '');
    expect(withFiles('notes.md', none, home)).toBe('notes.md');
    expect(withFiles(join(none, 'notes.md'), plain.root, home)).toBe(join(none, 'notes.md'));
  });

  it('adds nothing from a folder that is marked, or of a file in one', () => {
    for (const mark of ['private', 'never'] as const) {
      const { root, home } = clone();
      const other = clone();
      setMark(home, root, mark);
      expect(withFiles('src/billing.ts', root, home)).toBe('src/billing.ts');
      const file = join(root, 'src/billing.ts');
      expect(withFiles(file, other.root, home)).toBe(file);
      expect(withFiles('README.md', other.root, home)).toBe('acme/shop:README.md');
    }
    const { root, home } = clone();
    mkdirSync(join(home, '.config/onebrain'), { recursive: true });
    writeFileSync(join(home, '.config/onebrain/private.json'), '{"folders":');
    expect(withFiles('src/billing.ts', root, home)).toBe('src/billing.ts');
  });

  it('takes a word that nobody can look at for a word, and does not fail on it', () => {
    const { root, home } = clone();
    const closed = join(root, 'closed');
    mkdirSync(closed, { mode: 0o000 });
    try {
      for (const word of [
        join(closed, 'x/billing.ts'), // a folder on the way is closed
        `/${'a'.repeat(300)}/billing.ts`, // no name is that long
        `src/${'a'.repeat(300)}.ts`,
        'src/bill\0ing.ts',
        '/src/bill\0ing.ts',
      ]) {
        expect(withFiles(`due ${word}`, root, home)).toBe(`due ${word}`);
      }
    } finally {
      chmodSync(closed, 0o700);
    }
  });

  it('sends what was typed when the words would be longer than the server takes', () => {
    const { root, home } = clone();
    const long = `${'a'.repeat(90)}.ts`;
    writeFileSync(join(root, long), '');
    expect(withFiles(long, root, home)).toBe(`acme/shop:${long}`);
    const words = `${long} ${long}`;
    expect(withFiles(words, root, home)).toBe(words);
  });
});

describe('onebrain message --find', () => {
  const found = {
    address: 'p3xq',
    relation: 'teammate',
    who: 'Bob',
    harness: 'claude-code',
    repo: 'shop',
    branch: 'due-date',
    task: 'Invoices in EUR',
    state: 'working',
    orchestrator: null,
    seenAt: '2026-12-27T14:03:11.000Z',
  };

  it('asks for a file with its repository, and prints the files an agent was found by', async () => {
    const { root, home } = clone();
    const data = [
      { ...found, files: ['src/billing.ts', 'a\x1b[2Jb.ts'] },
      { ...found, address: 'k7f2' },
    ];
    const { api, calls } = fakeApi({
      'GET /v1/workspaces/kenso/agent-sessions': () => ({ body: { data } }),
    });
    const t = testIo({ api, home });
    const io = { ...t.io, cwd: root, workspace: null };
    expect(
      await main(['message', '--find', 'due', 'src/billing.ts'], io, [message as Command]),
    ).toBe(0);
    expect(Object.fromEntries(calls[0]?.query ?? [])).toEqual({
      find: 'due acme/shop:src/billing.ts',
    });
    expect(t.stdout()).toBe(
      [
        "p3xq  working  Bob's agent  shop  due-date  Invoices in EUR  changed src/billing.ts, a[2Jb.ts",
        "k7f2  working  Bob's agent  shop  due-date  Invoices in EUR",
        '',
      ].join('\n'),
    );
  });
});
