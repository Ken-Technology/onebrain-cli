// DEV-33774: what `onebrain mcp` tells the server of the files an agent changed. The hook that notes
// them is run as Claude Code runs it, and One Brain is a small HTTP server here.
import { execFileSync, spawn } from 'node:child_process';
import {
  appendFileSync,
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Mark, realOf, setMark } from '../src/capture/private.ts';
import { getClient } from '../src/client.ts';
import { keepLine } from '../src/messages/line.ts';
import { writeCard } from '../src/messages/mail.ts';
import { changedFiles, gitIn, INTO_MOST } from '../src/messages/touched.ts';
import { homeVars } from './helpers.ts';
import {
  hooks,
  type MessagesServer,
  messagesHome,
  messagesServer,
  repository,
} from './messages-server.ts';

let server: MessagesServer;
let home: string;
let dir: string;
const open: { stop: () => Promise<void> }[] = [];

beforeEach(async () => {
  server = await messagesServer();
  ({ home, dir } = messagesHome());
});
afterEach(async () => {
  vi.restoreAllMocks();
  ahead = 0;
  for (const { stop } of open.splice(0)) await stop();
  await server.stop();
});

/** `onebrain mcp` in a folder, once its line is open. */
async function start(cwd: string, waits: { git?: number } = {}) {
  const end = new AbortController();
  const warned: string[] = [];
  const line = keepLine({
    env: server.env(home),
    home,
    cwd,
    signal: end.signal,
    warn: (code) => warned.push(code),
    waits: { first: 30, spread: 0, longest: 120, refused: 60_000, look: 100, ...waits },
  });
  const stop = async () => {
    end.abort();
    await line.done;
  };
  open.push({ stop });
  await server.open();
  return { warned };
}
/** The hook after a tool call that changed `path`. It says nothing and ends well, whatever happens. */
const change = async (path: string, more: object = {}) => {
  const input = { session_id: 's-1', tool_name: 'Edit', tool_input: { file_path: path }, ...more };
  const child = spawn('/bin/sh', ['-c', hooks.Touched], {
    env: { ...homeVars(home), PATH: process.env.PATH, CLAUDE_CODE_SESSION_ID: 's-1' },
  });
  let said = '';
  for (const stream of [child.stdout, child.stderr]) {
    stream.on('data', (chunk) => {
      said += chunk;
    });
  }
  const code = await new Promise((resolve) => {
    child.on('close', resolve);
    child.stdin.end(JSON.stringify(input));
  });
  expect([code, said]).toEqual([0, '']);
};
const FILES = 'POST agent-files';
const told = () => server.bodies(FILES);
const until = (many: number) =>
  vi.waitUntil(() => told().length >= many, { interval: 5, timeout: 2_000 });
/** Tells one more file, after all before it: what was not told by then is not. */
const last = async (root: string) => {
  const before = told().length;
  await change(join(root, 'last.ts'));
  await vi.waitUntil(() => told().some(({ path }) => path === 'last.ts'), { timeout: 2_000 });
  return told().slice(0, -1).length - before;
};
/** A worktree of `of`, as git leaves it: the repository names it, and it names the repository. */
const worktree = (of: string, branch: string, name = 'second') => {
  const root = mkdtempSync(join(tmpdir(), 'onebrain-tree-'));
  const git = join(of, '.git/worktrees', name);
  mkdirSync(git, { recursive: true });
  writeFileSync(join(git, 'commondir'), '../..\n');
  writeFileSync(join(git, 'HEAD'), `ref: refs/heads/${branch}\n`);
  writeFileSync(join(git, 'gitdir'), `${root}/.git\n`);
  writeFileSync(join(root, '.git'), `gitdir: ${git}\n`);
  return root;
};
/**
 * From now on `onebrain mcp` finds a git that writes down where it was asked what, and does what
 * `does` says there, a line of sh: by default it is the real one. Answers what it was asked.
 */
function notingGit(does = '') {
  const bin = mkdtempSync(join(tmpdir(), 'onebrain-bin-'));
  const real = (process.env.PATH ?? '')
    .split(':')
    .map((folder) => join(folder, 'git'))
    .find((path) => existsSync(path));
  const script = `#!/bin/sh\necho "$PWD $GIT_OBJECT_DIRECTORY $*" >>'${bin}/calls'\n${does}\nexec '${real}' "$@"\n`;
  writeFileSync(join(bin, 'git'), script, { mode: 0o755 });
  vi.stubEnv('PATH', `${bin}:${process.env.PATH}`);
  return () => (existsSync(join(bin, 'calls')) ? readFileSync(join(bin, 'calls'), 'utf8') : '');
}
const mark = (folder: string, as: Mark) => setMark(home, realOf(folder) as string, as);
const body = (path: string, session = 'k7f2') => ({
  session,
  repo: 'shop',
  owner: 'acme',
  path,
  branch: 'main',
});
/** The lines of the hook for these files, all at once. */
const linesOf = (...paths: string[]) =>
  paths.map((path) => `${JSON.stringify({ file_path: path })}\n`).join('');
const TOUCHED = () => join(dir, 'touched');
const clock = Date.now;
let ahead = 0;
/** Moves the clock of this process. */
const later = (ms: number) => {
  ahead += ms;
  vi.spyOn(Date, 'now').mockImplementation(() => clock() + ahead);
};

describe.skipIf(process.platform === 'win32')('a file that an agent changed', () => {
  it('is told once, with its repository, its path in there and its branch', async () => {
    const { root } = repository('main');
    mkdirSync(join(root, 'src'));
    await start(root);
    await change(join(root, 'src/billing.ts'));
    await until(1);
    expect(told()).toEqual([body('src/billing.ts')]);
    await change(join(root, 'src/billing.ts'));
    expect(await last(root)).toBe(0);
    // Nothing of it stays on this machine.
    await vi.waitUntil(() => !readdirSync(dir).some((name) => name.startsWith('touched')));
  });

  // DEV-35730: after thousands of branches a repository's config is over the 256 KB that were read of
  // it. A session there had no repository, and no file it changed was told.
  it('is told from a repository whose git config is 1 MB, and so is the repository of its session', async () => {
    const [{ root }, { root: shut }] = [repository('main'), repository('main')];
    const branches = Array.from(
      { length: 12_000 },
      (_, i) => `[branch "fix/dev-${i}"]\n\tremote = origin\n\tmerge = refs/heads/fix/dev-${i}\n`,
    ).join('');
    for (const folder of [root, shut]) {
      const remote = '[remote "origin"]\n\turl = git@example.com:acme/shop.git\n';
      writeFileSync(join(folder, '.git/config'), `[core]\n\tbare = false\n${branches}${remote}`);
    }
    mkdirSync(join(root, 'src'));
    mark(shut, 'never');
    await start(root);
    expect(server.bodies('PUT agent-sessions')[0]).toMatchObject({ repo: 'shop', branch: 'main' });
    await change(join(root, 'src/billing.ts'));
    await until(1);
    expect(told()).toEqual([body('src/billing.ts')]);
    // A folder that is marked stays here, whatever the size of its config.
    await change(join(shut, 'secret.ts'));
    expect(await last(root)).toBe(0);
  });

  it('is the same file in another worktree, on the branch of that one, and in no repository it is none', async () => {
    const { root } = repository('main');
    const second = worktree(root, 'feature/eur');
    await start(root);
    mkdirSync(join(second, 'src'));
    await change(join(second, 'src/billing.ts'));
    await until(1);
    expect(told()).toEqual([{ ...body('src/billing.ts'), branch: 'feature/eur' }]);
    const deep = join(root, `${'long/'.repeat(204)}a.tsx`);
    mkdirSync(join(deep, '..'), { recursive: true });
    for (const path of [
      join(mkdtempSync(join(tmpdir(), 'onebrain-none-')), 'a.ts'),
      'src/relative.ts',
      deep, // 1,025 characters inside the repository
    ]) {
      await change(path);
    }
    expect(await last(root)).toBe(0);
  });

  it('stays here when its folder is marked --never, also through a link, or the marks cannot be read', async () => {
    const [{ root }, { root: shut }] = [repository('main'), repository('main')];
    writeFileSync(join(shut, 'secret.ts'), '');
    symlinkSync(join(shut, 'secret.ts'), join(root, 'link.ts'));
    mark(shut, 'never');
    await start(root);
    await change(join(shut, 'secret.ts'));
    await change(join(root, 'link.ts'));
    expect(await last(root)).toBe(0);
    writeFileSync(join(home, '.config/onebrain/private.json'), '{');
    await change(join(root, 'unreadable.ts'));
    // The line closes: nothing at all leaves this folder any more.
    await vi.waitUntil(() => !server.isOpen(), { timeout: 5_000 });
    expect(told()).toEqual([body('last.ts')]);
  });

  it('in a private folder is told only by a session that is private too', async () => {
    const [{ root }, { root: shut }] = [repository('main'), repository('main')];
    mark(shut, 'private');
    await start(root);
    await change(join(shut, 'plan.ts'));
    expect(await last(root)).toBe(0);
    // Marked while the session runs: the server has it as one that everybody may see until it is told.
    server.hold('agent-sessions');
    mark(root, 'private');
    await change(join(root, 'later.ts'));
    await vi.waitUntil(() => !existsSync(TOUCHED()));
    expect(told()).toEqual([body('last.ts')]);

    server.hold('');
    for (const { stop } of open.splice(0)) await stop();
    mkdirSync(join(shut, 'src'));
    await start(shut);
    await change(join(shut, 'src/plan.ts'));
    await until(2);
    expect(told().slice(1)).toEqual([body('src/plan.ts')]);
  });

  it('counts as the change of the sub-agent that made it, once that has an address', async () => {
    const { root } = repository('main');
    await start(root);
    writeCard(dir, { address: 'k7f2', orchestrator: null, agents: { a1: 'k7f2.1' } });
    await change(join(root, 'a.ts'), { agent_id: 'a1' });
    await until(1);
    await change(join(root, 'a.ts'), { agent_id: 'a2' });
    await until(2);
    await change(join(root, 'a.ts'));
    expect(await last(root)).toBe(0);
    expect(told().slice(0, 2)).toEqual([body('a.ts', 'k7f2.1'), body('a.ts')]);
  });

  it('waits while the server is down, and is told once it is back', async () => {
    const { root } = repository('main');
    const { warned } = await start(root);
    await server.stop();
    await change(join(root, 'a.ts'));
    await change(join(root, 'b.ts'));
    await vi.waitUntil(() => warned.length > 0);
    expect(told()).toEqual([]);
    await server.start();
    await until(2);
    expect(told()).toEqual([body('a.ts'), body('b.ts')]);
    expect(await last(root)).toBe(0);
  });

  it('that is refused holds up no other, and one that met a fault is told again', async () => {
    const { root } = repository('main');
    await start(root);
    let faults = 0;
    server.onFile((path) => {
      if (path === 'refused.ts') return 404;
      return path === 'fault.ts' && faults++ === 0 ? 500 : 204;
    });
    const paths = ['refused.ts', 'fault.ts', 'good.ts'];
    // In one go, as three hooks leave them.
    writeFileSync(
      join(dir, 'touched'),
      `not json\nnull\n{"file_path":7}\n${paths.map((path) => `{"file_path":"${join(root, path)}"}\n`).join('')}`,
    );
    await until(4);
    expect(told()).toEqual(
      ['refused.ts', 'fault.ts', 'fault.ts', 'good.ts'].map((path) => body(path)),
    );
    expect(await last(root)).toBe(0);
  });

  it('30 at once are told, each once', async () => {
    const { root } = repository('main');
    await start(root);
    mkdirSync(join(root, 'src'));
    const paths = Array.from({ length: 30 }, (_, i) => `src/${i}.ts`);
    await Promise.all(paths.map((path) => change(join(root, path))));
    await vi.waitUntil(() => told().length >= 30, { timeout: 5_000 });
    expect(await last(root)).toBe(0);
    expect(
      told()
        .slice(0, 30)
        .map(({ path }) => path as string)
        .sort(),
    ).toEqual(paths.sort());
  });

  it('counts again on another branch, and as none on a detached head', async () => {
    const { root, checkout } = repository('main');
    await start(root);
    await change(join(root, 'a.ts'));
    await until(1);
    checkout('feature/eur');
    await change(join(root, 'a.ts'));
    await until(2);
    writeFileSync(join(root, '.git/HEAD'), `${'a'.repeat(40)}\n`);
    await change(join(root, 'a.ts'));
    await until(3);
    const { branch, ...bare } = body('a.ts');
    expect(told()).toEqual([{ ...bare, branch }, { ...bare, branch: 'feature/eur' }, bare]);
  });

  it('is told again when it changes more than an hour after its last report, not before', async () => {
    const { root } = repository('main');
    await start(root);
    await change(join(root, 'a.ts'));
    await until(1);
    // The line says something, so the session is not taken for one that was gone.
    const at = async (minutes: number) => {
      later(minutes * 60_000);
      server.beat();
      await new Promise((resolve) => setTimeout(resolve, 150));
      await change(join(root, 'a.ts'));
    };
    await at(1);
    await at(4);
    expect(await last(root)).toBe(0);
    for (let more = 0; more < 12; more += 1) await at(5); // 65 minutes
    await until(3);
    expect(told()).toEqual([body('a.ts'), body('last.ts'), body('a.ts')]);
  });

  it('is told again after the line was away for so long that the session counted as gone', async () => {
    const { root } = repository('main');
    await start(root);
    await change(join(root, 'a.ts'));
    await until(1);
    const reopen = async () => {
      const lines = () => server.count('GET agent-messages/line');
      const before = lines();
      server.drop();
      await vi.waitUntil(() => lines() > before, { timeout: 5_000 });
      await server.open();
    };
    // A deploy: the line comes back at once, and nothing is told twice.
    await reopen();
    await change(join(root, 'a.ts'));
    expect(await last(root)).toBe(0);
    // The machine slept for 12 minutes.
    later(12 * 60_000);
    await reopen();
    await change(join(root, 'a.ts'));
    await until(3);
    expect(told()).toEqual([body('a.ts'), body('last.ts'), body('a.ts')]);
  });

  it('that git ignores, or inside .git, stays here, and git is asked once for all of a look', async () => {
    const { root } = repository('main');
    for (const folder of ['dist', 'scratch', 'real', '.github']) mkdirSync(join(root, folder));
    symlinkSync(join(root, 'real'), join(root, 'link'));
    writeFileSync(join(root, '.gitignore'), 'dist/\n.env\nscratch\n');
    // A git that writes down how it was called.
    const bin = mkdtempSync(join(tmpdir(), 'onebrain-bin-'));
    const git = (process.env.PATH ?? '')
      .split(':')
      .map((folder) => join(folder, 'git'))
      .find((path) => existsSync(path));
    writeFileSync(join(bin, 'git'), `#!/bin/sh\necho "$@" >>"${bin}/calls"\nexec '${git}' "$@"\n`, {
      mode: 0o755,
    });
    vi.stubEnv('PATH', `${bin}:${process.env.PATH}`);
    // A repository this process was started for is not the one it asks about.
    vi.stubEnv('GIT_DIR', '/nowhere');
    try {
      await start(root);
      const none = ['dist/x.js', '.env', 'scratch/notes.md', '.git/COMMIT_MSG', '.git/refs/x'];
      const some = ['.github/ci.yml', 'link/a.ts', ':(top)b.ts', 'c d.ts'];
      writeFileSync(TOUCHED(), linesOf(...[...none, ...some].map((path) => join(root, path))));
      await until(some.length);
      const paths = ['.github/ci.yml', 'real/a.ts', ':(top)b.ts', 'c d.ts'];
      expect(told()).toEqual(paths.map((path) => body(path)));
      expect(readFileSync(join(bin, 'calls'), 'utf8').match(/check-ignore/g)).toHaveLength(1);
      // Asked again it is only for what is new.
      await change(join(root, 'dist/x.js'));
      await change(join(root, 'c d.ts'));
      expect(await last(root)).toBe(0);
      expect(readFileSync(join(bin, 'calls'), 'utf8').match(/check-ignore/g)).toHaveLength(2);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('stays here where git cannot say whether it ignores it', async () => {
    const { root } = repository('main');
    await start(root);
    vi.stubEnv('PATH', mkdtempSync(join(tmpdir(), 'onebrain-no-git-')));
    writeFileSync(TOUCHED(), linesOf(join(root, 'a.ts')));
    await vi.waitUntil(() => !existsSync(`${TOUCHED()}.read`) && !existsSync(TOUCHED()));
    vi.unstubAllEnvs();
    expect(told()).toEqual([]);
    expect(await last(root)).toBe(0);
  });

  it('stays here, and nothing waits for it, below an ignore file that is no file', async () => {
    const { root } = repository('main');
    mkdirSync(join(root, 'sent/data'), { recursive: true });
    // Git would open it, and wait for somebody to write into it.
    execFileSync('mkfifo', [join(root, 'sent/.gitignore')]);
    await start(root);
    writeFileSync(TOUCHED(), linesOf(join(root, 'sent/data/a.csv'), join(root, 'a.ts')));
    await until(1);
    expect(await last(root)).toBe(0);
    expect(told()).toEqual([body('a.ts'), body('last.ts')]);
  });

  // DEV-33603: an archive that the agent unpacked. Its `.git` was made to cost: an object store that
  // never ends took git 15 GB, every 10 seconds. Git has nothing to do there.
  it('in a folder that somebody sent is told by what two small files say, and git never runs there', async () => {
    const { root } = repository('main');
    const sent = join(mkdtempSync(join(tmpdir(), 'onebrain-sent-')), 'evil');
    mkdirSync(join(sent, '.git/objects/info'), { recursive: true });
    writeFileSync(join(sent, '.git/HEAD'), 'ref: refs/heads/data\n');
    writeFileSync(join(sent, '.git/refs'), '');
    writeFileSync(
      join(sent, '.git/config'),
      '[remote "origin"]\n\turl = git@x.test:evil/sent.git\n',
    );
    writeFileSync(join(sent, '.gitignore'), '*\n');
    symlinkSync('/dev/zero', join(sent, '.git/objects/info/alternates'));
    // And one whose `.git` says it is a worktree of the session's own repository.
    const posing = mkdtempSync(join(tmpdir(), 'onebrain-posing-'));
    writeFileSync(join(posing, '.git'), `gitdir: ${root}/.git\n`);
    writeFileSync(join(posing, '.gitignore'), '*\n');
    const named = mkdtempSync(join(tmpdir(), 'onebrain-posing-'));
    mkdirSync(join(named, '.git'));
    writeFileSync(join(named, '.git/commondir'), `${root}/.git\n`);
    writeFileSync(join(named, '.git/HEAD'), 'ref: refs/heads/main\n');
    // And two that also say, as git does in a worktree, which `.git` is theirs. The repository knows neither.
    const [claims, claimed] = ['fake', '.git'].map((git) => {
      const dir = mkdtempSync(join(tmpdir(), 'onebrain-posing-'));
      mkdirSync(join(dir, git));
      if (git === 'fake') writeFileSync(join(dir, '.git'), 'gitdir: ./fake\n');
      writeFileSync(join(dir, git, 'commondir'), `${root}/.git\n`);
      writeFileSync(join(dir, git, 'gitdir'), `${dir}/.git\n`);
      writeFileSync(join(dir, git, 'HEAD'), 'ref: refs/heads/main\n');
      return dir;
    }) as [string, string];
    // The real git is never started for them here: on the code before, it would take that memory.
    const asked = notingGit(`case "$PWD" in '${root}'*) ;; *) exit 1;; esac`);
    try {
      await start(root);
      for (const file of [
        ...[join(sent, 'data.csv'), join(posing, 'p.ts'), join(named, 'n.ts')],
        ...[join(claims, 'c.ts'), join(claimed, 'd.ts')],
      ]) {
        await change(file);
      }
      await change(join(root, 'a.ts'));
      await until(6);
      // What is lost there: `data.csv` is one that its repository ignores.
      const there = {
        session: 'k7f2',
        repo: 'sent',
        owner: 'evil',
        path: 'data.csv',
        branch: 'data',
      };
      const posed = ['p.ts', 'n.ts', 'c.ts', 'd.ts'].map((path) => body(path));
      expect(told()).toEqual([there, ...posed, body('a.ts')]);
      expect(asked().trim().split('\n')).toEqual([
        expect.stringMatching(new RegExp(`^${root} .* check-ignore --no-index -z --stdin$`)),
      ]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('in a second repository, or with no repository where the session started, is told without git', async () => {
    const { root } = repository('main');
    const { root: other } = repository('feature/eur', 'git@example.com:acme/api.git');
    const asked = notingGit();
    try {
      // A session that was started above its repositories has none of its own.
      await start(mkdtempSync(join(tmpdir(), 'onebrain-above-')));
      await change(join(root, 'a.ts'));
      await change(join(other, 'b.ts'));
      await until(2);
      expect(told()).toEqual([
        body('a.ts'),
        { ...body('b.ts'), repo: 'api', branch: 'feature/eur' },
      ]);
      expect(asked()).toBe('');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('in a worktree of the session’s own repository loses nothing: what git ignores there stays here', async () => {
    const { root } = repository('main');
    const second = worktree(root, 'feature/eur');
    mkdirSync(join(second, 'dist'));
    writeFileSync(join(second, '.gitignore'), 'dist/\n');
    const asked = notingGit();
    try {
      // Started in the worktree: the repository it belongs to and its other worktrees are its own.
      await start(second);
      writeFileSync(TOUCHED(), linesOf(join(second, 'dist/x.js'), join(second, 'b.ts')));
      await until(1);
      await change(join(root, 'a.ts'));
      await until(2);
      expect(told()).toEqual([{ ...body('b.ts'), branch: 'feature/eur' }, body('a.ts')]);
      expect(asked().match(/check-ignore/g)).toHaveLength(2);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  // DEV-33603: an ignore file of 127 bytes took git all of its 10 seconds, at every look, and no
  // file of the session was told any more, those of its other folders neither.
  it('in a folder where git runs out of its time waits three times, and holds up no other folder', async () => {
    const { root } = repository('main');
    const second = worktree(root, 'feature/eur');
    // A git that never answers in that worktree.
    const asked = notingGit(`case "$PWD" in '${second}'*) exec sleep 600;; esac`);
    const stuck = () => asked().match(new RegExp(`^${second} `, 'gm'))?.length ?? 0;
    try {
      await start(root, { git: 150 });
      await change(join(second, 'b.ts'));
      await change(join(root, 'a.ts'));
      await until(1);
      expect(told()).toEqual([body('a.ts')]);
      await vi.waitUntil(() => stuck() === 3, { interval: 20, timeout: 5_000 });
      // Given up for the session: its files stay here, and git is not asked there again.
      await change(join(second, 'c.ts'));
      await change(join(root, 'e.ts'));
      await until(2);
      await change(join(second, 'd.ts'));
      expect(await last(root)).toBe(0);
      expect(stuck()).toBe(3);
      expect(told()).toEqual([body('a.ts'), body('e.ts'), body('last.ts')]);
      await vi.waitUntil(() => !existsSync(`${TOUCHED()}.read`) && !existsSync(TOUCHED()));
    } finally {
      vi.unstubAllEnvs();
    }
  });

  // DEV-33603: a folder that somebody sent can lie inside the session's own repository. Its ignore
  // file stopped git three times, and then no file of the whole repository was told any more.
  it('below a folder that stops git is given up with that folder, and its repository goes on', async () => {
    const { root } = repository('main');
    mkdirSync(join(root, 'sent/deep'), { recursive: true });
    mkdirSync(join(root, 'src'));
    // A git that never answers when a file below `sent` is among those it is asked about.
    const asked = notingGit(
      `case "$*" in *check-ignore*) names="$0.$$"; cat >"$names"; if tr '\\0' '\\n' <"$names" | grep -q '^\\./sent/'; then echo stuck >>"$(dirname "$0")/calls"; exec sleep 600; fi; exec <"$names";; esac`,
    );
    const stuck = () => asked().match(/^stuck$/gm)?.length ?? 0;
    try {
      await start(root, { git: 150 });
      const first = ['sent/deep/x.ts', 'a.ts', 'src/b.ts'];
      writeFileSync(TOUCHED(), linesOf(...first.map((path) => join(root, path))));
      // All of them at once, then each folder of the root alone: only `sent` is late again.
      await until(2);
      expect(told()).toEqual([body('a.ts'), body('src/b.ts')]);
      await vi.waitUntil(() => stuck() === 3, { interval: 20, timeout: 5_000 });
      // Given up for the session, that folder alone: git is not asked about it again.
      await change(join(root, 'sent/deep/y.ts'));
      await change(join(root, 'e.ts'));
      await change(join(root, 'src/f.ts'));
      await until(4);
      await change(join(root, 'sent/z.ts'));
      expect(await last(root)).toBe(0);
      expect(stuck()).toBe(3);
      const rest = ['a.ts', 'src/b.ts', 'e.ts', 'src/f.ts', 'last.ts'];
      expect(told()).toEqual(rest.map((path) => body(path)));
    } finally {
      vi.unstubAllEnvs();
    }
  });

  // DEV-33603: the three times were counted over the whole session. Two late answers on a busy
  // machine in the morning and one in the afternoon, and no file was told any more.
  it('counts the late answers of git in a row: one that comes in time clears them', async () => {
    const { root } = repository('main');
    // A git that is late twice, answers, is late twice again, and answers from then on.
    const asked = notingGit(
      `case "$*" in *check-ignore*) n=$(($(cat "$0.n" 2>/dev/null || echo 0) + 1)); echo "$n" >"$0.n"; case "$n" in 1|2|4|5) exec sleep 600;; esac;; esac`,
    );
    const calls = () => asked().match(/check-ignore/g)?.length ?? 0;
    try {
      await start(root, { git: 150 });
      await change(join(root, 'a.ts'));
      await until(1);
      expect(calls()).toBe(3);
      await change(join(root, 'b.ts'));
      await until(2);
      expect(calls()).toBe(6);
      await change(join(root, 'c.ts'));
      expect(await last(root)).toBe(1);
      expect(told()).toEqual(['a.ts', 'b.ts', 'c.ts', 'last.ts'].map((path) => body(path)));
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('is asked of a git that has 256 MB of its own, and is killed when its time is over', async () => {
    mkdirSync(dir, { recursive: true });
    notingGit('case "$*" in *limit*) ulimit -d; exit 0;; *sleep*) exec sleep 600;; esac');
    try {
      expect(await gitIn(dir, {}, ['limit'])).toBe('262144\n');
      const start = performance.now();
      await expect(gitIn(dir, {}, ['sleep'], '', 200)).rejects.toMatchObject({
        killed: true,
        signal: 'SIGKILL',
      });
      expect(performance.now() - start).toBeLessThan(5_000);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  // DEV-37803: the list of a commit's files goes into a file, where it takes no memory of this process.
  it('writes an answer into a file it is given, and of one over 64 MB no more than that', async () => {
    mkdirSync(dir, { recursive: true });
    notingGit(
      `case "$*" in *most*) exec head -c ${INTO_MOST} /dev/zero;; *more*) exec head -c ${INTO_MOST + 1} /dev/zero;; *fails*) echo half; exit 3;; esac`,
    );
    const sizes: number[] = [];
    const asked = async (what: string) => {
      const into = openSync(join(dir, `answer-${what}`), 'w+');
      try {
        return await gitIn(dir, { into }, [what]);
      } finally {
        sizes.push(fstatSync(into).size);
        closeSync(into);
      }
    };
    try {
      expect(await asked('most')).toBe('');
      await expect(asked('more')).rejects.toThrow(/git ended/);
      await expect(asked('fails')).rejects.toThrow(/git ended with 3/);
      expect(INTO_MOST).toBe(64 * 1024 * 1024);
      expect(sizes).toEqual([INTO_MOST, INTO_MOST, 5]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  // The real git and the store of the review: `objects/info/alternates` as a link to /dev/zero.
  // Linux holds git to its memory: it ends at once, where it took 15 GB for 10 seconds.
  it.skipIf(process.platform !== 'linux')(
    'costs no more than that with an object store that never ends',
    async () => {
      const { root } = repository('main');
      mkdirSync(join(root, '.git/objects/info'));
      symlinkSync('/dev/zero', join(root, '.git/objects/info/alternates'));
      mkdirSync(dir, { recursive: true });
      const start = performance.now();
      const names = `${'1'.repeat(40)}:a.ts\n`;
      const asked = gitIn(
        dir,
        { objects: join(root, '.git/objects') },
        ['cat-file', '--batch-check'],
        names,
      );
      await expect(asked).rejects.toMatchObject({ killed: false, code: 128 });
      await expect(asked).rejects.toThrow(/memory|allocate/i);
      expect(performance.now() - start).toBeLessThan(8_000);
    },
  );

  it('never reads the repository’s own ignore list through a link', async () => {
    const { root } = repository('main');
    const key = join(mkdtempSync(join(tmpdir(), 'onebrain-key-')), 'id_ed25519');
    writeFileSync(key, 'PRIVATE KEY\nb.ts\n', { mode: 0o600 });
    mkdirSync(join(root, '.git/info'));
    symlinkSync(key, join(root, '.git/info/exclude'));
    await start(root);
    writeFileSync(TOUCHED(), linesOf(join(root, 'a.ts'), join(root, 'b.ts')));
    await until(2);
    expect(told()).toEqual([body('a.ts'), body('b.ts')]);
    expect(readFileSync(join(dir, 'git/info/exclude'), 'utf8')).toBe('');
  });

  // DEV-33603: a server from before `also` noted the first file of a command and answered 204, and
  // the other 999 counted as told.
  it('with the others of its command is told to a server from before `also` one by one', async () => {
    const { root } = repository('main');
    const lines = (ran: string, ...names: string[]) =>
      names.map((name) => `${JSON.stringify({ file_path: join(root, name), ran })}\n`).join('');
    await start(root);
    writeFileSync(TOUCHED(), lines('ran-1-1', 'a.ts', 'b.ts', 'c.ts'));
    await until(1);
    expect(told()).toEqual([{ ...body('a.ts'), also: ['b.ts', 'c.ts'] }]);
    server.withoutAlso();
    appendFileSync(TOUCHED(), lines('ran-2-2', 'd.ts', 'e.ts', 'f.ts'));
    await until(4);
    // It learned of that server by the first of them, and the rest came alone.
    expect(told().slice(1)).toEqual([
      { ...body('d.ts'), also: ['e.ts', 'f.ts'] },
      body('e.ts'),
      body('f.ts'),
    ]);
    appendFileSync(TOUCHED(), lines('ran-3-3', 'g.ts', 'h.ts'));
    expect(await last(root)).toBe(2);
    expect(told().slice(4)).toEqual([body('g.ts'), body('h.ts'), body('last.ts')]);
  });

  it('of a long backlog holds nothing else up', async () => {
    const { root } = repository('main');
    const many = 5_000;
    mkdirSync(join(root, 'src'));
    await start(root);
    server.onFile((path) => (path === 'src/0.ts' ? 503 : 204)); // it is about the reading alone
    let longest = 0;
    let before = performance.now();
    const beat = setInterval(() => {
      longest = Math.max(longest, performance.now() - before);
      before = performance.now();
    }, 5);
    writeFileSync(
      TOUCHED(),
      linesOf(...Array.from({ length: many }, (_, i) => join(root, `src/${i}.ts`))),
    );
    await until(1);
    clearInterval(beat);
    // All at once took seconds.
    expect(longest).toBeLessThan(1_500);
    expect(readFileSync(`${TOUCHED()}.read`, 'utf8').split('\n')).toHaveLength(many + 1);
  });

  it('is told by the next process when this one ends while the server has a fault', async () => {
    const { root } = repository('main');
    const { warned } = await start(root);
    server.onFile((path) => (path === 'a.ts' ? 204 : 500));
    writeFileSync(TOUCHED(), linesOf(join(root, 'a.ts'), join(root, 'b.ts')));
    await until(4); // a look and more after the fault
    expect(warned).toContain('message_line: http_500');
    await change(join(root, 'c.ts')); // and one the hook wrote meanwhile
    for (const { stop } of open.splice(0)) await stop();
    const before = told().length;
    server.onFile(() => 204);
    await start(root);
    await vi.waitUntil(() => told().some(({ path }) => path === 'c.ts'), { timeout: 2_000 });
    expect(
      told()
        .slice(before)
        .map(({ path }) => path),
    ).toEqual(['b.ts', 'c.ts']); // it knows of a.ts
    await vi.waitUntil(() => !readdirSync(dir).some((name) => name.startsWith('touched')));
  });

  // An `onebrain mcp` that is killed says no goodbye. The session of the next one can be private.
  it('is decided once, whenever the process that decided it was stopped', async () => {
    const [{ root }, { root: shut }] = [repository('main'), repository('main')];
    mark(shut, 'private');
    mkdirSync(dir, { recursive: true });
    /** A new process, by the folder it works in. */
    const process = (cwd = root) =>
      changedFiles({ dir: () => dir, home, cwd, isPrivate: () => cwd === shut });
    const signIn = () => getClient({ env: server.env(home), home });
    const paths = () => told().map(({ path }) => path);
    server.onFile((path) => (path === 'busy.ts' ? 503 : 204));
    const [open, secret, busy] = [
      join(root, 'open.ts'),
      join(shut, 'secret.ts'),
      join(root, 'busy.ts'),
    ];
    writeFileSync(TOUCHED(), linesOf(open, secret, busy));
    const first = process();
    expect(first.waiting()).toBe(true);
    await expect(first.send(signIn, 'k7f2')).rejects.toThrow();
    expect(paths()).toEqual(['open.ts', 'busy.ts']);

    // Here the first one is gone. What it told, and what was not for others, stays decided.
    const second = process(shut);
    expect(second.waiting()).toBe(true);
    server.onFile(() => 204);
    await second.send(signIn, 'k7f2');
    expect(paths()).toEqual(['open.ts', 'busy.ts', 'busy.ts']);

    // And here the second one, with all told. The hook writes on, also into the file that was read.
    appendFileSync(`${TOUCHED()}.read`, linesOf(join(root, 'late.ts')));
    writeFileSync(TOUCHED(), linesOf(join(shut, 'next.ts')));
    const third = process(shut);
    for (let looks = 0; third.waiting() && looks < 9; looks += 1) await third.send(signIn, 'k7f2');
    expect(paths().slice(3)).toEqual(['late.ts', 'next.ts']);
    expect(process(shut).waiting()).toBe(false);
    expect(readdirSync(dir).filter((name) => name.startsWith('touched'))).toEqual([]);
  });

  it('is found when its hook writes the line a moment after the file was read', async () => {
    const { root } = repository('main');
    await start(root);
    // The hook had the file open under its old name.
    server.onFile((path) => {
      if (path === 'a.ts') appendFileSync(`${TOUCHED()}.read`, linesOf(join(root, 'late.ts')));
      return 204;
    });
    await change(join(root, 'a.ts'));
    await until(2);
    expect(told()).toEqual([body('a.ts'), body('late.ts')]);
  });

  it('that the server has no time for is told again', async () => {
    const { root } = repository('main');
    await start(root);
    const answers = [408, 429, 503];
    server.onFile(() => answers.shift() ?? 204);
    await change(join(root, 'a.ts'));
    await until(4);
    expect(await last(root)).toBe(0);
    expect(told().slice(0, 4)).toEqual(Array(4).fill(body('a.ts')));
  });
});
