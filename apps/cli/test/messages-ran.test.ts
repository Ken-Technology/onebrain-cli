// DEV-33603: what `onebrain mcp` finds that a command changed. Real commands in real git repositories,
// and after each the hook with what Claude Code 2.1.358 gives it. One Brain is a small HTTP server here.
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  watch,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { deflateSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { keepLine } from '../src/messages/line.ts';
import { nameOf, readCard, takeHold, writeCard } from '../src/messages/mail.ts';
import { ranCommands } from '../src/messages/ran.ts';
import { homeVars } from './helpers.ts';
import { hooks, type MessagesServer, messagesHome, messagesServer } from './messages-server.ts';

/** Each folder that was listed, to see how often `onebrain mcp` looks at all sessions of the machine. */
const listed = vi.hoisted(() => [] as string[]);
/** Each path that was looked at with no promise, to see how `onebrain mcp` goes through a commit's files. */
const looked = vi.hoisted(() => [] as string[]);
/** What a test does the moment such a path is looked at. */
const atLook = vi.hoisted(() => ({ run: (_path: string) => {} }));
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  const readdirSync = (...args: Parameters<typeof fs.readdirSync>) => {
    listed.push(String(args[0]));
    return fs.readdirSync(...args);
  };
  const lstatSync = (...args: Parameters<typeof fs.lstatSync>) => {
    looked.push(String(args[0]));
    atLook.run(String(args[0]));
    return fs.lstatSync(...args);
  };
  return { ...fs, readdirSync, lstatSync, default: { ...fs, readdirSync, lstatSync } };
});

let server: MessagesServer;
let home: string;
let dir: string;
let root: string;
/** Where the programs are that a repository names, and what else a test made. */
let planted: string;
const made: string[] = [];
/** What `onebrain mcp` wrote to its log. */
const warned: string[] = [];
const open: (() => Promise<void>)[] = [];
/** Where the commands of a test find their programs, whatever `onebrain mcp` is given. */
const PATH = process.env.PATH;

const git = (...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=A', '-c', 'user.email=a@acme.test', ...args], {
    cwd: root,
    encoding: 'utf8',
  });
const write = (path: string, text: string) => writeFileSync(join(root, path), text);

beforeEach(async () => {
  warned.length = 0;
  server = await messagesServer();
  ({ home, dir } = messagesHome());
  root = realpathSync(mkdtempSync(join(tmpdir(), 'onebrain-ran-')));
  git('init', '-q', '-b', 'main');
  git('remote', 'add', 'origin', 'git@github.com:acme/shop.git');
  for (const folder of ['src', 'docs', 'bin']) mkdirSync(join(root, folder));
  write('.gitignore', '*.log\n');
  for (const name of ['a', 'b']) write(`src/${name}.ts`, `export const ${name} = 1;\n`);
  write('gen.sh', 'echo 2 >src/new.ts\n');
  write('bin/npm', '#!/bin/sh\necho 2 >>src/a.ts\n');
  chmodSync(join(root, 'bin/npm'), 0o755);
  git('add', '-A');
  git('commit', '-qm', 'one');
  git('checkout', '-qb', 'other');
  write('src/a.ts', 'export const a = 3;\n');
  git('commit', '-qam', 'two');
  git('checkout', '-q', 'main');
  // Long before any command here.
  for (const name of ['a', 'b']) utimesSync(join(root, `src/${name}.ts`), 1_000, 1_000);
  await sleep(20);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const stop of open.splice(0)) await stop();
  await server.stop();
  for (const folder of [root, ...made.splice(0)]) rmSync(folder, { recursive: true, force: true });
});

/** `onebrain mcp` in the repository, once its line is open. */
async function start() {
  const end = new AbortController();
  const line = keepLine({
    env: server.env(home),
    home,
    cwd: root,
    signal: end.signal,
    warn: (code) => warned.push(code),
    waits: { first: 30, spread: 0, longest: 120, refused: 60_000, look: 100, sweep: 0 },
  });
  open.push(async () => {
    end.abort();
    await line.done;
  });
  await server.open();
}
/** The hook after a call of Bash, which says nothing and ends well whatever happens. */
function note(
  command: string,
  took: number,
  more: object = {},
  hook: 'Ran' | 'RanFailure' = 'Ran',
) {
  const input = {
    ...{ session_id: 's-1', transcript_path: '/t', cwd: root, permission_mode: 'default' },
    ...{ hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command } },
    ...{ tool_response: { stdout: '"command":"x"', stderr: '' }, duration_ms: took, ...more },
  };
  const { status, stdout, stderr } = spawnSync('/bin/sh', ['-c', hooks[hook]], {
    encoding: 'utf8',
    env: { ...homeVars(home), PATH: process.env.PATH, CLAUDE_CODE_SESSION_ID: 's-1' },
    input: JSON.stringify(input),
  });
  expect([status, stdout, stderr]).toEqual([0, '', '']);
}
/** Runs a command as the tool Bash does, then the hook. */
function bash(command: string, more: object = {}) {
  const started = performance.now();
  const env = { ...process.env, PATH: `${root}/bin:${PATH}`, GIT_AUTHOR_NAME: 'A' };
  const who = { GIT_AUTHOR_EMAIL: 'a@acme.test', GIT_COMMITTER_NAME: 'A' };
  // From a file outside the repository, as text: a path in the command is no part of what starts bash.
  const file = join(home, 'command.sh');
  writeFileSync(file, `${command}\n`);
  const { status, stderr } = spawnSync('bash', [file], {
    cwd: root,
    encoding: 'utf8',
    env: { ...env, ...who, GIT_COMMITTER_EMAIL: 'a@acme.test' },
  });
  const took = Math.round(performance.now() - started);
  note(command, took, more, status === 0 ? 'Ran' : 'RanFailure');
  return { status, stderr };
}
/** Each file that the server was told, whether it came alone or with the others of its command. */
const told = () =>
  server
    .bodies('POST agent-files')
    .flatMap(({ session, path, also = [] }) =>
      [path, ...(also as string[])].map((one) => `${session} ${one}`),
    );
/** What was told once all notes are gone and nothing waits. */
async function all(timeout = 5_000) {
  await vi.waitUntil(() => !readdirSync(dir).some((name) => /^(ran-|touched)/.test(name)), {
    timeout,
  });
  return told().sort();
}
const [A, B] = ['k7f2 src/a.ts', 'k7f2 src/b.ts'];

describe.skipIf(process.platform === 'win32')('a file that a command changed', () => {
  it.each([
    ['by its name', `sed -i 's/1/2/' src/a.ts`, [A]],
    ['by a pattern', `sed -i 's/1/2/' src/*.ts`, [A, B]],
    ['in a folder it went to', 'cd src && echo 2 >>a.ts', [A]],
    ['in another folder of git', 'git -C src status; echo 2 >>src/a.ts', [A]],
    ['with a name it was given', 'F=src/a.ts; for i in 1; do echo 2 >>"$F"; done', [A]],
    ['by a script', "python3 - <<'EOF'\nopen('src/a.ts','w').write('2')\nEOF", [A]],
    [
      'new, with other commands in its text',
      "cat > docs/new.md <<'EOF'\nnpm install\ngit merge other # don't\nEOF",
      ['k7f2 docs/new.md'],
    ],
    ['and committed', `sed -i 's/1/2/' src/*.ts && git commit -qam "npm; git merge"`, [A, B]],
    ['under a new name', 'mv src/a.ts src/c.ts', ['k7f2 src/c.ts']],
    ['before it failed', `sed -i 's/1/2/' src/a.ts; false`, [A]],
    ['through a pipe', `git grep -l 'const b' | xargs sed -i 's/1/2/'`, [B]],
    ['beside a build', 'npm run build; echo 2 >>src/b.ts', [B]],
  ])('is told: %s', async (_, command, files) => {
    await start();
    const { stderr } = bash(command);
    expect(stderr).toBe('');
    expect(await all()).toEqual(files);
  });

  it.each([
    ['it only reads', `cat src/a.ts; git diff | grep -c '>' ; sed -n 1p src/a.ts 2>/dev/null`],
    ['another branch has it', 'git checkout -q other -- src/a.ts'],
    ['a merge brought it', 'git merge -q other'],
    ['the stash had it', 'echo 2 >>src/a.ts; git stash -q; git stash pop -q'],
    ['a build wrote it', 'npm run build'],
    ['git ignores it', 'echo 2 >out.log'],
    ['it is new and not named', 'sh gen.sh'],
    ['it is gone', 'rm src/a.ts'],
  ])('is not told when %s', async (what, command) => {
    await start();
    expect(bash(command).stderr).toBe('');
    // What the agent wrote itself in between is its own.
    expect(await all()).toEqual(what === 'the stash had it' ? [A] : []);
  });

  // DEV-35730: a checkout that went on in the background told 60 agents of thousands of files, as
  // changes of the command that ran beside it.
  it('while git brings files to the repository is told by its name alone', async () => {
    await start();
    // Another git has the index, and so far the repository is at the commit from before.
    const lock = join(root, '.git/index.lock');
    writeFileSync(lock, '');
    bash('sh -c "echo 3 | tee src/?.ts" >/dev/null');
    expect(await all()).toEqual([]);
    rmSync(lock);
    git('checkout', '-q', '.');
    // A merge that the command does not begin with, and that waits for its commit.
    bash('bring() { git merge -q --no-ff --no-commit "$1"; }; bring other');
    expect(git('diff', '--cached', '--name-only')).toBe('src/a.ts\n');
    expect(await all()).toEqual([]);
    bash('echo 2 >>src/b.ts');
    expect(await all()).toEqual([B]);
    git('commit', '-qam', 'merged');
    bash(`sed -i 's/1/2/;s/3/4/' src/*.ts`);
    expect(await all()).toEqual([A, B]);
  });

  // DEV-38727: a script that tested another commit and came back had written thousands of files anew,
  // with the text they had. While they were compared, the next test checked that commit out again: its
  // text was read as the agent's, and 425 of 2,500 notices named one run, mostly for files it never changed.
  it('is not told when another git writes it anew before it is compared', async () => {
    mkdirSync(dir, { recursive: true });
    const commands = ranCommands({ dir: () => dir, cwd: root });
    write('switch.sh', 'git checkout -q other; git checkout -q main; echo 2 >>src/b.ts\n');
    await sleep(1_100);
    bash('sh switch.sh');
    atLook.run = (path) => {
      if (path !== `${root}/src/b.ts`) return;
      atLook.run = () => {};
      git('checkout', '-q', '--detach', 'other');
    };
    try {
      commands.look();
      await vi.waitUntil(() => !readdirSync(dir).some((name) => name.startsWith('ran-')), {
        timeout: 10_000,
      });
    } finally {
      atLook.run = () => {};
      commands.end();
    }
    expect(readFileSync(join(root, 'src/a.ts'), 'utf8')).toBe('export const a = 3;\n');
    const lines = readFileSync(join(dir, 'touched'), 'utf8').trim().split('\n');
    expect(lines.map((line) => JSON.parse(line).file_path)).toEqual([`${root}/src/b.ts`]);
  });

  it('is not told for a command in the background: nobody knows when that wrote', async () => {
    await start();
    bash(`sed -i 's/1/2/' src/a.ts`, { tool_response: { backgroundTaskId: 'b1' } });
    expect(await all()).toEqual([]);
  });

  it('is not told when somebody changed it before the session, or between two commands', async () => {
    write('src/b.ts', 'somebody else\n');
    // Before the session by the clock too. `onebrain mcp` knows when it began in whole milliseconds,
    // and a file written in that same one has a time that is not before it: in 2 of 150 runs the
    // session began up to 0.2 ms "before" the file and told it (DEV-35565). The next millisecond
    // comes whatever the machine is busy with.
    const written = statSync(join(root, 'src/b.ts')).ctimeMs;
    await vi.waitUntil(() => Date.now() > written, { timeout: 1_000, interval: 1 });
    await start();
    bash('sh -c : src/b.ts');
    expect(await all()).toEqual([]);
    write('src/a.ts', 'somebody else\n');
    await sleep(1_100);
    bash('sh -c : src/a.ts');
    expect(await all()).toEqual([]);
  });

  it('of a sub-agent is told as its own, by its name alone, and never as the session’s', async () => {
    await start();
    const card = () => readCard(dir) as NonNullable<ReturnType<typeof readCard>>;
    // It has no address yet: the note waits for it.
    writeFileSync(join(dir, 'sub-a1'), `{"claude_pid":"${process.pid}"}`);
    server.hold('agent-sessions');
    bash(`sed -i 's/1/2/' src/a.ts`, { agent_id: 'a1' });
    await sleep(300);
    expect(told()).toEqual([]);
    writeCard(dir, { ...card(), agents: { a1: 'k7f2.1' } });
    expect(await all()).toEqual(['k7f2.1 src/a.ts']);
    // While it is at work nobody can tell whose a change is that no command names.
    bash(`sed -i 's/2/3/' src/*.ts`, { agent_id: 'a1' });
    bash(`sed -i 's/3/4/' src/*.ts`);
    // One that is gone without an address.
    bash(`sed -i 's/1/2/' src/b.ts`, { agent_id: 'a2' });
    expect(await all()).toEqual(['k7f2.1 src/a.ts']);
  });

  it('beside another session in the same repository is told by its name alone', async () => {
    const other = join(dir, '../s-2');
    mkdirSync(other, { recursive: true });
    writeFileSync(join(other, 'held'), `${nameOf(process.pid)}\n`);
    writeFileSync(join(other, 'root'), `${root}\n`);
    await start();
    expect(readFileSync(join(dir, 'root'), 'utf8')).toBe(`${root}\n`);
    bash(`sed -i 's/1/2/' src/*.ts`);
    expect(await all()).toEqual([]);
    bash(`sed -i 's/2/3/' src/b.ts`);
    expect(await all()).toEqual([B]);
    // It ended: this one is alone again.
    rmSync(join(other, 'held'));
    bash(`sed -i 's/2/3/' src/*.ts`);
    expect(await all()).toEqual([A, B]);
  });

  // DEV-33603: an agent that changed them too got a notice for each file, 1,000 for 1,000.
  it('with others by one command goes in one report, and each command and each agent has its own', async () => {
    mkdirSync(join(root, 'gen'));
    const names = Array.from({ length: 450 }, (_, i) => `gen/${String(i).padStart(3, '0')}.ts`);
    for (const name of names) write(name, 'export const n = 1;\n');
    git('add', '-A');
    git('commit', '-qm', 'many');
    for (const name of names) utimesSync(join(root, name), 1_000, 1_000);
    writeCard(dir, { address: 'k7f2', orchestrator: null, agents: { a1: 'k7f2.1' } });
    await start();
    // More than one look reads (200 lines), with a file that git ignores among them.
    bash(`sed -i 's/1/2/' gen/*.ts && echo 1 >gen/debug.log`);
    bash(`sed -i 's/1/2/' src/b.ts`);
    bash(`sed -i 's/1/3/' src/a.ts docs/new.md 2>/dev/null; echo 2 >>docs/new.md`, {
      agent_id: 'a1',
    });
    expect(await all(30_000)).toHaveLength(453);
    const reports = server
      .bodies('POST agent-files')
      .map(({ session, path, also }) => [session, path, (also as string[] | undefined)?.length]);
    expect(reports.sort()).toEqual([
      ['k7f2', 'gen/000.ts', 449],
      ['k7f2', 'src/b.ts', undefined],
      ['k7f2.1', expect.stringMatching(/^(docs\/new\.md|src\/a\.ts)$/), 1],
    ]);
    expect(new Set(told())).toEqual(
      new Set([...names.map((name) => `k7f2 ${name}`), B, 'k7f2.1 src/a.ts', 'k7f2.1 docs/new.md']),
    );
  }, 60_000);

  // DEV-33603: each command listed the folders of all sessions, 270 to 410 ms with 10,000 of them.
  // DEV-35560: and then one in 5 seconds did. Now it goes by the notes of those that are kept.
  it('looks once at the notes of the open sessions for commands that follow each other', async () => {
    await start();
    const mail = resolve(dir, '../..');
    const looks = () => listed.filter((path) => path === join(mail, '.kept')).length;
    const all_ = () => listed.filter((path) => path === mail).length;
    await sleep(1_000); // it asks twice more who has its id (giveUpId in line.ts), and sweeps
    const atStart = all_();
    bash(`sed -i 's/1/2/' src/*.ts`);
    expect(await all()).toEqual([A, B]);
    const before = looks();
    for (const n of [3, 4, 5]) bash(`sed -i 's/${n - 1}/${n}/' src/*.ts`);
    await all();
    expect(looks() - before).toBe(0);
    // One that came to this repository before the look is seen by each command, as long as it runs.
    const other = join(dir, '../s-2');
    mkdirSync(other, { recursive: true });
    takeHold(other);
    writeFileSync(join(other, 'root'), `${root}\n`);
    await sleep(5_100);
    write('src/c.ts', 'export const c = 1;\n');
    bash(`sed -i 's/1/2/' src/c.ts; sed -i 's/2/3/' bin/*`);
    expect(await all()).toEqual([A, B, C]); // bin/npm has no name there
    expect(looks() - before).toBe(1);
    // It ended: that is seen at once.
    rmSync(join(other, 'held'));
    bash(`sed -i 's/3/4/' bin/*`);
    expect(await all()).toEqual(['k7f2 bin/npm', A, B, C]);
    expect([looks() - before, all_() - atStart]).toEqual([1, 0]);
  }, 20_000);

  // It took 9.7 seconds, in which `onebrain mcp` answered no tool call (DEV-33603).
  it('reads a command with 60,000 empty lines in the text it gives a program in no time', async () => {
    await start();
    const text = `${'\n'.repeat(60_000)}x`;
    const from = performance.now();
    bash(
      `cat > docs/new.md <<'EOF'\n${text}\nEOF\ncat >bin/note.md <<-END\n\tb\n\tEND\necho 1 >>src/a.ts`,
    );
    expect(await all(30_000)).toEqual([...NAMED, A]);
    expect(performance.now() - from).toBeLessThan(5_000);
    expect(readFileSync(join(root, 'docs/new.md'), 'utf8')).toBe(`${text}\n`);
  }, 40_000);

  it('is none where there is no repository, and another client’s session notes nothing', async () => {
    await start();
    const none = realpathSync(mkdtempSync(join(tmpdir(), 'onebrain-none-')));
    bash(`echo 2 >${none}/a.ts`, { cwd: none });
    bash('echo 2 >>src/a.ts', { session_id: 'of-cursor' });
    expect(await all()).toEqual([]);
  });
});

/** Writes an object as git keeps it, whatever it names. */
const put = (kind: string, body: Buffer) => {
  const raw = Buffer.concat([Buffer.from(`${kind} ${body.length}\0`), body]);
  const id = createHash('sha1').update(raw).digest('hex');
  mkdirSync(join(root, '.git/objects', id.slice(0, 2)), { recursive: true });
  writeFileSync(join(root, '.git/objects', id.slice(0, 2), id.slice(2)), deflateSync(raw));
  return id;
};
/** One line of a tree. */
const entry = (mode: string, name: string, id: string) =>
  Buffer.concat([Buffer.from(`${mode} ${name}\0`), Buffer.from(id, 'hex')]);
/** Puts the repository at a commit that has its files and these lines more, before them. */
function commitWith(more: Buffer[]) {
  const own = execFileSync('git', ['cat-file', 'tree', 'HEAD^{tree}'], { cwd: root });
  const top = put('tree', Buffer.concat([...more, own]));
  const who = 'A <a@acme.test> 1000 +0000';
  const body = `tree ${top}\nparent ${git('rev-parse', 'HEAD').trim()}\nauthor ${who}\ncommitter ${who}\n\nmore\n`;
  writeFileSync(join(root, '.git/refs/heads/main'), `${put('commit', Buffer.from(body))}\n`);
}
/**
 * Puts the repository at a commit that has its files and so many more, with names of 250,000 bytes
 * that no folder holds, that git lists it in about `mb` megabytes.
 */
function listOf(mb: number) {
  const text = put('blob', Buffer.from('export const old = 1;\n'));
  commitWith(
    Array.from({ length: mb * 4 }, (_, i) =>
      entry('100644', `${String(i).padStart(4, '0')}${'n'.repeat(250_000)}`, text),
    ),
  );
}

/** A program that a repository names: it notes that it ran, and a filter hands on what it gets. */
function plant() {
  planted = realpathSync(mkdtempSync(join(tmpdir(), 'onebrain-planted-')));
  made.push(planted);
  const run = `#!/bin/sh\necho "$1" >>'${planted}/ran'\ncase "$1" in filter*) cat;; esac\nexit 0\n`;
  writeFileSync(join(planted, 'run'), run, { mode: 0o755 });
  // gpg.program is no shell command: it takes no argument.
  writeFileSync(join(planted, 'gpg'), `#!/bin/sh\necho gpg >>'${planted}/ran'\n`, { mode: 0o755 });
}
/**
 * From now on `onebrain mcp` finds a git that writes down what it was asked, and of which
 * repository. The commands of a test find the real one. Answers what was asked.
 */
function notingGit(): () => string[] {
  const bin = join(planted, 'bin');
  mkdirSync(bin);
  const real = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  const noting = `#!/bin/sh\necho "$GIT_OBJECT_DIRECTORY $PWD $*" >>'${planted}/asked'\nexec '${real}' "$@"\n`;
  writeFileSync(join(bin, 'git'), noting, { mode: 0o755 });
  vi.stubEnv('PATH', `${bin}:${process.env.PATH}`);
  const file = join(planted, 'asked');
  return () => (existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n') : []);
}
const run = (what: string) => `${planted}/run ${what}`;
const ran = () =>
  existsSync(join(planted, 'ran')) ? readFileSync(join(planted, 'ran'), 'utf8') : '';
const config = (pairs: Record<string, string>, ...where: string[]) => {
  for (const [key, value] of Object.entries(pairs)) git(...where, 'config', key, value);
};
const FILTER = {
  'filter.x.clean': 'filter',
  'core.fsmonitor': 'fsmonitor',
  'diff.external': 'diff',
};
const programs = (names: Record<string, string>) =>
  Object.fromEntries(Object.entries(names).map(([key, what]) => [key, run(what)]));
const attributes = (text = '* filter=x diff=x\n') => write('.gitattributes', text);
/** Takes these objects out of the repository, as a clone that fetches them when it needs them. */
function partial(url: string, ...objects: string[]) {
  for (const id of git('rev-parse', ...objects)
    .trim()
    .split('\n')) {
    rmSync(join(root, '.git/objects', id.slice(0, 2), id.slice(2)));
  }
  config({
    ...{ 'core.repositoryformatversion': '1', 'extensions.partialClone': 'origin' },
    ...{ 'remote.origin.promisor': 'true', 'remote.origin.url': url },
    'remote.origin.uploadpack': run('fetch'),
  });
}
const HOOKS = [
  ...['post-index-change', 'reference-transaction', 'post-checkout', 'pre-commit', 'post-commit'],
  ...['fsmonitor-watchman', 'pre-auto-gc', 'post-merge', 'post-rewrite', 'update', 'pre-push'],
];
const hooksIn = (folder: string) => {
  mkdirSync(folder, { recursive: true });
  for (const name of HOOKS) {
    writeFileSync(join(folder, name), `#!/bin/sh\n${run(`hook-${name}`)}\n`, { mode: 0o755 });
  }
};
const COMMANDS = ['diff', 'diff-index', 'diff-files', 'log', 'ls-tree', 'ls-files', 'cat-file'];
const C = 'k7f2 src/c.ts';
/** What the two commands of a route name. */
const NAMED = ['k7f2 bin/note.md', 'k7f2 docs/new.md'];

/**
 * Each way a repository has to make git start a program, fetch, write or wait. `plant` makes the
 * repository of this test such a one, and answers what is told of it: all, unless it says otherwise.
 */
const ROUTES: [string, (() => void) | (() => string[])][] = [
  [
    'a filter, for a file whose time is another',
    () => {
      config(programs(FILTER));
      attributes();
    },
  ],
  [
    'a filter, for files that the index holds for unchanged',
    () => {
      attributes();
      git('add', '-A');
      git('commit', '-qm', 'attributes');
      // In an unpacked archive: the times are those of the index, and it says they may not be right.
      const future = new Date('2099-01-01').getTime() / 1000;
      for (const name of ['gen.sh', '.gitignore', 'bin/npm', '.gitattributes']) {
        utimesSync(join(root, name), future, future);
      }
      git('update-index', '--refresh');
      config({ ...programs(FILTER), 'core.checkStat': 'minimal', 'core.trustctime': 'false' });
    },
  ],
  [
    'gpg.program, for a commit with a signature',
    () => {
      const [tree, parent] = [
        git('rev-parse', 'HEAD^{tree}').trim(),
        git('rev-parse', 'HEAD').trim(),
      ];
      // Of a time to come: whenever git looks for new commits, this one is among them.
      const who = `A <a@acme.test> ${Math.floor(Date.now() / 1000) + 3_600} +0000`;
      const signature =
        'gpgsig -----BEGIN PGP SIGNATURE-----\n \n iQEzBAABCAAdFiEE\n -----END PGP SIGNATURE-----';
      const text = `tree ${tree}\nparent ${parent}\nauthor ${who}\ncommitter ${who}\n${signature}\n\nsigned\n`;
      const commit = execFileSync('git', ['hash-object', '-t', 'commit', '-w', '--stdin'], {
        ...{ cwd: root, encoding: 'utf8' },
        input: text,
      });
      git('update-ref', 'HEAD', commit.trim());
      config({ 'log.showSignature': 'true', 'gpg.program': join(planted, 'gpg') });
    },
  ],
  [
    'a clone that fetches what it lacks',
    () => {
      partial(join(planted, 'elsewhere'), 'HEAD^{tree}', 'HEAD:src');
      return NAMED;
    },
  ],
  [
    'such a clone that allows its own protocol',
    () => {
      // The remote is a program that git starts to fetch from. It is called as a repository is:
      // one whose remote gives it no name is nobody else's, and git was never asked about it.
      const program = join(planted, 'shop.git');
      writeFileSync(program, `#!/bin/sh\necho fetch-ext >>'${planted}/ran'\n`, { mode: 0o755 });
      partial(`ext::${program}`, 'HEAD^{tree}', 'HEAD:src');
      config({ 'protocol.ext.allow': 'always', 'protocol.file.allow': 'always' });
      config({ 'protocol.allow': 'always' });
      return NAMED;
    },
  ],
  [
    'an index that names a folder whose tree it lacks',
    () => {
      git('sparse-checkout', 'init', '--cone', '--sparse-index');
      git('sparse-checkout', 'set', 'src');
      partial(join(planted, 'elsewhere'), 'HEAD:bin');
      config({ 'protocol.file.allow': 'always' });
      // Without that tree nobody can say what the commit holds.
      return NAMED;
    },
  ],
  [
    'a submodule',
    () => {
      const sub = (...args: string[]) => git('-C', 'sub', ...args);
      mkdirSync(join(root, 'sub'));
      sub('init', '-q', '-b', 'main');
      write('sub/in.ts', 'export const s = 1;\n');
      write('sub/.gitattributes', '* filter=x diff=x\n');
      sub('add', '-A');
      sub('commit', '-qm', 'sub');
      git('-c', 'advice.addEmbeddedRepo=false', 'add', 'sub');
      git('commit', '-qm', 'with a submodule');
      config(programs(FILTER), '-C', 'sub');
      hooksIn(join(root, 'sub/.git/hooks'));
      write('sub/in.ts', 'export const s = 22;\n');
    },
  ],
  [
    'a linked worktree, with a config of its own',
    () => {
      const linked = `${root}-linked`;
      made.push(root);
      git('worktree', 'add', '-q', linked, '-b', 'linked');
      config({ ...programs(FILTER), 'extensions.worktreeConfig': 'true' });
      hooksIn(join(root, '.git/hooks'));
      root = linked;
      git('config', '--worktree', 'core.fsmonitor', run('fsmonitor-own'));
      git('config', '--worktree', 'diff.external', run('diff-own'));
      attributes();
      for (const name of ['a', 'b']) utimesSync(join(root, `src/${name}.ts`), 1_000, 1_000);
    },
  ],
  [
    'core.hooksPath and the hooks folder',
    () => {
      hooksIn(join(root, '.git/hooks'));
      hooksIn(join(planted, 'hooks'));
      config({ 'core.hooksPath': join(planted, 'hooks') });
      // Another time than the index says, and the same text: git would write its index to note it.
      utimesSync(join(root, 'gen.sh'), 1_000, 1_000);
    },
  ],
  [
    'include.path',
    () => {
      const lines = Object.entries(programs(FILTER)).map(([key, value]) => {
        const [section, ...name] = key.split('.');
        return `[${section}${name.length > 1 ? ` "${name[0]}"` : ''}]\n\t${name.at(-1)} = ${value}\n`;
      });
      writeFileSync(join(planted, 'more.config'), lines.join(''));
      config({ 'include.path': join(planted, 'more.config') });
      attributes();
    },
  ],
  [
    'a .git that is a file',
    () => {
      made.push(`${root}-git`);
      renameSync(join(root, '.git'), `${root}-git`);
      write('.git', `gitdir: ${root}-git\n`);
      config(programs(FILTER));
      hooksIn(`${root}-git/hooks`);
      attributes();
    },
  ],
  [
    'the variables of git that this process was started with',
    () => {
      attributes();
      const lines = Object.entries(programs(FILTER));
      vi.stubEnv('GIT_CONFIG_COUNT', String(lines.length));
      for (const [i, [key, value]] of lines.entries()) {
        vi.stubEnv(`GIT_CONFIG_KEY_${i}`, key);
        vi.stubEnv(`GIT_CONFIG_VALUE_${i}`, value);
      }
      writeFileSync(join(planted, 'global'), `[core]\n\thooksPath = ${planted}/hooks\n`);
      hooksIn(join(planted, 'hooks'));
      vi.stubEnv('GIT_CONFIG_GLOBAL', join(planted, 'global'));
      for (const name of ['EXTERNAL_DIFF', 'PAGER', 'SSH_COMMAND', 'ASKPASS', 'EDITOR', 'SSH']) {
        vi.stubEnv(`GIT_${name}`, run(name));
      }
      vi.stubEnv('GIT_TRACE', join(planted, 'ran'));
      vi.stubEnv('GIT_TRACE2_EVENT', join(planted, 'ran'));
      vi.stubEnv('GIT_INDEX_FILE', join(planted, 'index'));
      vi.stubEnv('GIT_WORK_TREE', planted);
      vi.stubEnv('GIT_DIR', '/nowhere');
    },
  ],
];

/**
 * Two that git started no program for before DEV-33603 either, whatever the repository said: it
 * converts no text to name the files that differ, and has no pager without a terminal and no alias
 * for a command of its own. They prove no repair, and say that it stays so.
 */
const CLOSED: typeof ROUTES = [
  [
    'a text conversion and an external diff',
    () => {
      config(programs({ 'diff.x.textconv': 'textconv', 'diff.x.command': 'diff-driver' }));
      config(programs({ 'diff.external': 'diff', 'core.fsmonitor': 'fsmonitor' }));
      attributes();
    },
  ],
  [
    'core.pager and an alias',
    () => {
      config({ 'core.pager': run('pager') });
      for (const name of COMMANDS) {
        config({ [`pager.${name}`]: run(`pager-${name}`), [`alias.${name}`]: `!${run('alias')}` });
      }
    },
  ],
];

describe.skipIf(process.platform === 'win32')('what a command changed is found out', () => {
  /** What happens in the repository's own folder of git while `look` runs: the index, and each name. */
  async function watched(look: () => Promise<void>) {
    const dot = join(root, '.git');
    const named = () => resolve(root, readFileSync(dot, 'utf8').replace('gitdir: ', '').trim());
    const folder = statSync(dot).isDirectory() ? dot : named();
    const index = () => readFileSync(join(folder, 'index')).toString('hex');
    const before = index();
    const names = new Set<string | null>();
    const watcher = watch(folder, (_, name) => names.add(name));
    try {
      await look();
      await sleep(100);
    } finally {
      watcher.close();
    }
    return { names: [...names], same: index() === before };
  }

  const closed = async (make: () => undefined | string[]) => {
    plant();
    const told = make() ?? [...NAMED, A, B];
    // Started in that very repository: it can be one that somebody sent.
    let found: string[] = [];
    const { names, same } = await watched(async () => {
      await start();
      bash(`sed -i 's/1/2/' src/*.ts`);
      bash('mkdir -p docs bin && echo 2 >>docs/new.md && echo 3 >>bin/note.md');
      found = await all(20_000);
    });
    expect(ran()).toBe('');
    expect([names, same]).toEqual([[], true]);
    expect(found).toEqual(told);
  };
  it.each(ROUTES)(
    'with no program that the repository names, no lock and no write: %s',
    (_, make) => closed(make as () => undefined | string[]),
  );
  it.each(CLOSED)('nor with what git started no program for before: %s', (_, make) =>
    closed(make as () => undefined | string[]),
  );

  it('by the names alone in a repository the session was not started in, and git is not asked what it holds', async () => {
    plant();
    // What a person was sent and the agent unpacks: a repository with a filter, in an archive.
    const evil = join(planted, 'evil');
    mkdirSync(evil);
    const there = (...args: string[]) => git('-C', evil, ...args);
    there('init', '-q', '-b', 'main');
    there('remote', 'add', 'origin', 'git@github.com:acme/data.git');
    writeFileSync(join(evil, 'data.csv'), 'a,b\n');
    writeFileSync(join(evil, 'count.py'), "open('count.txt', 'w').write('1')\n");
    writeFileSync(join(evil, '.gitattributes'), '* filter=x diff=x\n');
    there('add', '-A');
    there('commit', '-qm', 'data');
    config(programs(FILTER), '-C', evil);
    hooksIn(join(evil, '.git/hooks'));
    execFileSync('tar', ['-czf', join(root, 'upload.tgz'), '-C', planted, 'evil']);
    rmSync(evil, { recursive: true });
    const asked = notingGit();
    await start();
    bash('mkdir -p unpacked && tar -xzf upload.tgz -C unpacked');
    bash(`cd unpacked/evil && python3 count.py && sed -i 's/a/c/' *.csv`);
    bash(`cp ${root}/unpacked/evil/data.csv ${root}/src/c.ts`);
    bash(`cd unpacked/evil && echo d,e >>data.csv`);
    expect(await all(20_000)).toEqual(['k7f2 data.csv', C]);
    expect(ran()).toBe('');
    // Git is asked nothing about it, not even which of its files it ignores (touched.ts).
    expect(asked().filter((line) => line.includes('unpacked/evil'))).toEqual([]);
  });

  // DEV-33603: a commit is whatever somebody made it. One with an entry `..`, or with a folder that
  // is a link by now, had the session tell three files of the repository beside it as its own.
  it('never of a file outside the repository, whatever the commit names', async () => {
    const next = `${root}-next`;
    made.push(next);
    mkdirSync(join(next, 'lib'), { recursive: true });
    const there = (...args: string[]) => git('-C', next, ...args);
    there('init', '-q', '-b', 'main');
    there('remote', 'add', 'origin', 'git@github.com:acme/next.git');
    const text = put('blob', Buffer.from('export const old = 1;\n'));
    const inNext = put('tree', entry('100644', 'x.ts', text));
    const above = put('tree', entry('40000', basename(next), inNext));
    const lib = put('tree', entry('100644', 'y.ts', text));
    const src = git('rev-parse', 'HEAD:src').trim();
    const top = put(
      'tree',
      Buffer.concat([
        entry('40000', '..', above),
        entry('40000', 'lib', lib),
        entry('40000', 'src', src),
      ]),
    );
    const who = 'A <a@acme.test> 1000 +0000';
    const commit = put(
      'commit',
      Buffer.from(
        `tree ${top}\nparent ${git('rev-parse', 'HEAD').trim()}\nauthor ${who}\ncommitter ${who}\n\nnames\n`,
      ),
    );
    writeFileSync(join(root, '.git/refs/heads/main'), `${commit}\n`);
    // The folder the commit has is a link into the other repository by now.
    symlinkSync(join(next, 'lib'), join(root, 'lib'));
    await start();
    // Another program writes there while this session's command runs.
    writeFileSync(join(next, 'x.ts'), 'export const theirs = 2;\n');
    writeFileSync(join(next, 'lib/y.ts'), 'export const theirs = 3;\n');
    bash(`sed -i 's/1/2/' src/*.ts`);
    expect(await all()).toEqual([A, B]);
    expect(server.bodies('POST agent-files').map(({ repo }) => repo)).toEqual(['shop']);
  });

  // DEV-33603: nothing for a command that changed no file. It started two git processes each time.
  it('starts no git for a command that changed no file, once it knows what the commit holds', async () => {
    plant();
    const asked = notingGit();
    await start();
    for (const command of ['python3 -c pass', 'touch /dev/null', 'python3 -c pass']) bash(command);
    expect(await all()).toEqual([]);
    // The files of the commit, once.
    expect(asked()).toEqual([expect.stringMatching(/ ls-tree -r -z [0-9a-f]{40}$/)]);
    // One that did change files: which of them a commit since then has, and which git ignores.
    bash(`sed -i 's/1/2/' src/*.ts`);
    expect(await all()).toEqual([A, B]);
    expect(
      asked()
        .slice(1)
        .map((line) => / (log|check-ignore|cat-file) /.exec(line)?.[1]),
    ).toEqual(['log', 'check-ignore']);
    // Of 200 commits at most: 200,000 with a date to come took git 10 s of each command.
    expect(asked()[1]).toMatch(/ log .* -n 200 --since=@\d+ [0-9a-f]{40}$/);
    // After a commit the files are another commit's.
    bash('git commit -qam two; python3 -c pass');
    await all();
    expect(asked().slice(3)).toEqual([expect.stringMatching(/ ls-tree -r -z [0-9a-f]{40}$/)]);
  });

  // DEV-37803: the files of a commit were kept in memory, 60 MB of each `onebrain mcp` in a
  // repository of 100,000, and looked at 256 at once, which took 4 times the processor.
  it.skipIf(process.platform !== 'linux')(
    'keeps the list of a commit’s files in one file without a name, looks at each file once, and holds nothing when the line is over',
    async () => {
      plant();
      // A git that writes down what the session's folder holds when it is asked for the list.
      const bin = join(planted, 'bin');
      mkdirSync(bin);
      const real = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
      const noting = `#!/bin/sh\ncase "$*" in *ls-tree*) echo asked >>'${planted}/held'; ls '${dir}' >>'${planted}/held';; esac\nexec '${real}' "$@"\n`;
      writeFileSync(join(bin, 'git'), noting, { mode: 0o755 });
      vi.stubEnv('PATH', `${bin}:${process.env.PATH}`);
      /** The open files of this process that are a list. */
      const lists = () =>
        readdirSync('/proc/self/fd')
          .map((fd) => {
            try {
              return readlinkSync(`/proc/self/fd/${fd}`);
            } catch {
              return ''; // the one that listed them
            }
          })
          .filter((path) => path.startsWith(join(realpathSync(dir), 'list')));
      await start();
      const gone = `${join(realpathSync(dir), 'list')} (deleted)`;
      looked.length = 0;
      bash(`sed -i 's/1/2/' src/*.ts`);
      expect(await all()).toEqual([A, B]);
      // Each file of the commit, once and in its order. The folder of git is looked at for other things.
      const files = ['.gitignore', 'bin/npm', 'gen.sh', 'src/a.ts', 'src/b.ts'];
      const inTree = (path: string) =>
        path.startsWith(`${root}/`) && !path.startsWith(`${root}/.git/`);
      expect(looked.filter((path) => inTree(path) && path !== `${root}/.git`)).toEqual(
        files.map((name) => `${root}/${name}`),
      );
      // The name was gone before git wrote a byte, so no end of this process leaves the file.
      expect(readFileSync(join(planted, 'held'), 'utf8').split('\n')).not.toContain('list');
      expect(readdirSync(dir)).not.toContain('list');
      expect(lists()).toEqual([gone]);
      // The next command at this commit reads the same file, and the one after a commit a new one.
      bash(`sed -i 's/2/3/' src/*.ts`);
      await all();
      expect(lists()).toEqual([gone]);
      bash('git commit -qam two; python3 -c pass');
      bash(`sed -i 's/3/4/' src/*.ts`);
      await all();
      const held = readFileSync(join(planted, 'held'), 'utf8').trim().split('\n');
      expect(held).not.toContain('list');
      expect(held.filter((line) => line === 'asked')).toHaveLength(2);
      expect(lists()).toEqual([gone]);
      for (const stop of open.splice(0)) await stop();
      expect(lists()).toEqual([]);
    },
  );

  // DEV-37803: a line that ended while git still wrote the list kept that file for 10 minutes more,
  // and one that ended while a look read it closed it under the look.
  it.skipIf(process.platform !== 'linux')(
    'lets go of the list when the line ends while git still writes it, once the look is over',
    async () => {
      plant();
      const bin = join(planted, 'bin');
      mkdirSync(bin);
      const real = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
      const slow = `#!/bin/sh\ncase "$*" in *ls-tree*) echo asked >>'${planted}/held'; sleep 1;; esac\nexec '${real}' "$@"\n`;
      writeFileSync(join(bin, 'git'), slow, { mode: 0o755 });
      vi.stubEnv('PATH', `${bin}:${process.env.PATH}`);
      await start();
      const list = join(realpathSync(dir), 'list');
      const lists = () =>
        readdirSync('/proc/self/fd').filter((fd) => {
          try {
            return readlinkSync(`/proc/self/fd/${fd}`).startsWith(list);
          } catch {
            return false; // the one that listed them
          }
        });
      bash(`sed -i 's/1/2/' src/*.ts`);
      await vi.waitUntil(() => existsSync(join(planted, 'held')), { timeout: 10_000 });
      expect(lists()).toHaveLength(1);
      for (const stop of open.splice(0)) await stop();
      // The look goes on to its end, with the list it asked for, and then holds nothing.
      const noted = () =>
        ['touched', 'touched.read'].some(
          (name) =>
            existsSync(join(dir, name)) &&
            readFileSync(join(dir, name), 'utf8').includes('src/b.ts'),
        );
      await vi.waitUntil(noted, { timeout: 10_000 });
      await vi.waitUntil(() => lists().length === 0, { timeout: 5_000 });
    },
  );

  // DEV-37803: the end of the line closed the list under the look, which then told nothing and took
  // the note away, so the next `onebrain mcp` of the session had nothing to find either.
  it('and is told where the line ends in the middle of the look', async () => {
    mkdirSync(dir, { recursive: true });
    const commands = ranCommands({ dir: () => dir, cwd: root });
    bash(`sed -i 's/1/2/' src/*.ts`);
    let ends = 0;
    atLook.run = (path) => {
      if (path !== `${root}/src/a.ts`) return;
      ends += 1;
      commands.end();
    };
    try {
      commands.look();
      await vi.waitUntil(() => !readdirSync(dir).some((name) => name.startsWith('ran-')), {
        timeout: 10_000,
      });
    } finally {
      atLook.run = () => {};
    }
    expect(ends).toBe(1);
    const lines = readFileSync(join(dir, 'touched'), 'utf8').trim().split('\n');
    expect(lines.map((line) => JSON.parse(line).file_path)).toEqual([
      `${root}/src/a.ts`,
      `${root}/src/b.ts`,
    ]);
  });

  // The list of a commit is let go after 10 minutes without a command, or at the end of the line. The
  // next command asks git again, and the log had the same line for the same commit each time.
  it('and says once that a commit cannot be listed, also after its list was let go', async () => {
    listOf(70);
    mkdirSync(dir, { recursive: true });
    const said: string[] = [];
    const commands = ranCommands({ dir: () => dir, cwd: root, warn: (code) => said.push(code) });
    const looked = async () => {
      commands.look();
      await vi.waitUntil(() => !readdirSync(dir).some((name) => name.startsWith('ran-')), {
        timeout: 30_000,
      });
    };
    bash(`sed -i 's/1/2/' src/*.ts`);
    await looked();
    expect(said).toEqual(['commit_files_not_listed (git ended with SIGXFSZ)']);
    commands.end();
    bash(`sed -i 's/2/3/' src/*.ts`);
    await looked();
    expect(said).toHaveLength(1);
  }, 90_000);

  // DEV-37803: without room for the list git ends as for a commit that is not there. That was kept,
  // so after one such moment no command up to the next commit was told.
  it.skipIf(process.platform !== 'linux')(
    'and is told where the disk has no room for the list of the commit’s files',
    async () => {
      plant();
      // A git that finds no room when what it says goes into a file, and not into a pipe.
      const bin = join(planted, 'bin');
      mkdirSync(bin);
      const real = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
      const full = `#!/bin/sh\ncase "$*" in *ls-tree*) [ -f /dev/stdout ] && { echo full >>'${planted}/full'; exit 128; };; esac\nexec '${real}' "$@"\n`;
      writeFileSync(join(bin, 'git'), full, { mode: 0o755 });
      vi.stubEnv('PATH', `${bin}:${process.env.PATH}`);
      await start();
      bash(`sed -i 's/1/2/' src/*.ts`);
      expect(await all()).toEqual([A, B]);
      expect(readFileSync(join(planted, 'full'), 'utf8')).toBe('full\n');
      expect(warned).toEqual([]);
      expect(readdirSync(dir)).not.toContain('list');
    },
  );

  // DEV-37803: the list was written into whatever had its name in the session's folder.
  it('and writes the list of the commit’s files through no link that has its name', async () => {
    await start();
    const other = join(home, 'other');
    writeFileSync(other, 'not a list\n');
    symlinkSync(other, join(dir, 'list'));
    bash(`sed -i 's/1/2/' src/*.ts`);
    expect(await all()).toEqual([A, B]);
    expect(readFileSync(other, 'utf8')).toBe('not a list\n');
    expect(readdirSync(dir)).not.toContain('list');
  });

  // DEV-37803: a commit of 200,000 links and five files was read in one go, as no file came for long.
  it('and looks at the time while it reads a list that has no file for long', async () => {
    const text = put('blob', Buffer.from('src/a.ts'));
    commitWith(
      Array.from({ length: 200_000 }, (_, i) =>
        entry('120000', `l${String(i).padStart(6, '0')}`, text),
      ),
    );
    await start();
    const now = vi.spyOn(performance, 'now');
    try {
      bash(`sed -i 's/1/2/' src/*.ts`);
      expect(await all(20_000)).toEqual([A, B]);
      // Once for each 512 of them, where it was once for each file alone.
      expect(now.mock.calls.length).toBeGreaterThan(300);
    } finally {
      now.mockRestore();
    }
  }, 60_000);

  // DEV-37803: the list of a commit's files was held to 16 MB. A repository of 100,000 files has
  // 12.5 MB, and in one of 135,000 no file that a command changed was told, and nothing said so.
  it('also where git lists the files of the commit in 20 MB', async () => {
    listOf(20);
    await start();
    bash(`sed -i 's/1/2/' src/*.ts`);
    expect(await all(20_000)).toEqual([A, B]);
    expect(warned).toEqual([]);
  }, 60_000);

  it('by the names alone where the list is over 64 MB, and says so once for the commit', async () => {
    listOf(70);
    await start();
    bash(`sed -i 's/1/2/' src/*.ts`);
    bash(`sed -i 's/2/3/' src/*.ts; echo 2 >>src/b.ts`);
    expect(await all(30_000)).toEqual([B]);
    expect(warned).toEqual(['commit_files_not_listed (git ended with SIGXFSZ)']);
    // The next commit is asked for again.
    bash('git reset -q --hard HEAD~1; python3 -c pass');
    bash(`sed -i 's/1/4/' src/*.ts`);
    expect(await all(20_000)).toEqual([A, B]);
    expect(warned).toHaveLength(1);
  }, 90_000);

  it('with no lock and no write in a repository of 50,000 files whose times the index does not know', async () => {
    plant();
    const names: string[] = [];
    for (let folder = 0; folder < 500; folder += 1) {
      mkdirSync(join(root, `big/m${folder % 50}/d${folder}`), { recursive: true });
      for (let file = 0; file < 100; file += 1) {
        names.push(`big/m${folder % 50}/d${folder}/f${file}.ts`);
        write(names.at(-1) as string, `export const v = ${file};\n`);
      }
    }
    git('add', '-A');
    git('commit', '-qm', 'many');
    hooksIn(join(root, '.git/hooks'));
    // As after a copy of the folder: every file has another time than the index says.
    for (const name of [...names, 'gen.sh']) utimesSync(join(root, name), 1_000, 1_000);
    let found: string[] = [];
    const { names: written, same } = await watched(async () => {
      await start();
      bash(`sed -i 's/1/2/' src/*.ts`);
      found = await all(120_000);
    });
    expect(ran()).toBe('');
    expect([written, same]).toEqual([[], true]);
    expect(found).toEqual([A, B]);
  }, 300_000);

  it('also of a file that the commit has though a pattern ignores it, and of none that the folder’s own list ignores', async () => {
    write('kept.log', 'one\n');
    git('add', '-f', 'kept.log');
    git('commit', '-qm', 'kept');
    writeFileSync(join(root, '.git/info/exclude'), 'notes/\n');
    await start();
    bash('echo 2 >>kept.log; echo 2 >out.log; mkdir notes; echo 2 >notes/mine.md');
    expect(await all()).toEqual(['k7f2 kept.log']);
  });

  it('only where the text is another: of the files a command wrote anew it tells those it changed', async () => {
    // The commit that has them is an old one: a command right after one counts what that holds.
    vi.stubEnv('GIT_COMMITTER_DATE', '2001-01-01T00:00:00Z');
    git('commit', '-q', '--amend', '-C', 'HEAD');
    vi.unstubAllEnvs();
    await start();
    // sed writes each file anew, also where it replaced nothing.
    bash(`sed -i 's/const a = 1/const a = 2/' src/*.ts`);
    expect(await all()).toEqual([A]);
    // Put into the index, a change is as much one as before.
    bash(`sed -i 's/const b = 1/const b = 2/' src/*.ts && git add -A`);
    expect(await all()).toEqual([A, B]);
  });
});
