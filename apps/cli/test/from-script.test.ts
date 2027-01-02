import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs, {
  appendFileSync,
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  adoptScriptState,
  ScriptStateUnreadable,
  scriptExcludedDirs,
  scriptRuns,
} from '../src/capture/from-script.ts';
import { DEFAULTS } from '../src/capture/settings.ts';
import { readSession, readSessions, registerSession } from '../src/capture/state.ts';
import { type SendPart, syncSessions } from '../src/capture/sync.ts';
import { homeVars } from './helpers.ts';

// The script's own schema, without its comments.
const SCHEMA = `
create table if not exists files (
  path text primary key,
  dev integer, ino integer,
  head text,
  tool text, ref text,
  person integer, started text,
  sent integer not null default 0,
  tail text,
  size integer,
  seen_size integer, seen_at real,
  sources integer not null default 0,
  fails integer not null default 0, retry_at real not null default 0,
  updated real
);
create index if not exists files_ref on files (ref);
create table if not exists meta (key text primary key, value text);
`;
const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
const DAY = 24 * 60 * 60 * 1000;

let home = '';
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'onebrain-script-'));
  vi.stubEnv('XDG_STATE_HOME', '');
});
afterEach(() => vi.unstubAllEnvs());

const stateDb = () => join(home, '.local/state/onebrain-capture/state.db');
const pathOf = (id: string, folder = '.claude') =>
  join(home, folder, 'projects/-work', `${id}.jsonl`);
const put = (file: string, text: string) => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
};
const lines = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, i) => `{"n":${from + i}}\n`).join('');

const settings = (...lines: string[]) =>
  put(
    join(home, '.config/onebrain-capture/capture.env'),
    lines.map((line) => `ONEBRAIN_CAPTURE_${line}\n`).join(''),
  );
const found = (adopted: number, skipped: number, excludedDirs: string[] = []) =>
  expect.objectContaining({ adopted, skipped, excludedDirs });
const asRoot = process.platform === 'win32' || process.getuid?.() === 0;

type Row = {
  path: string;
  ref: string;
  tool?: string;
  sent?: number;
  sources?: number;
  updated?: number;
};

/** The state as the script leaves it after it sent `sent` bytes of each file, by default all. */
function scriptKnows(...rows: Row[]) {
  mkdirSync(dirname(stateDb()), { recursive: true });
  const db = new DatabaseSync(stateDb());
  db.exec(SCHEMA);
  for (const { path, ref, tool = 'claude', sent, sources = 1, updated = Date.now() } of rows) {
    const text = existsSync(path) ? readFileSync(path) : Buffer.from('{"n":1}\n');
    const first = text.subarray(0, text.indexOf('\n') + 1).subarray(0, 4096);
    const head = createHash('sha1').update(first).digest('hex');
    db.prepare(
      'insert into files (path, tool, ref, head, sent, size, sources, updated) values (?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(path, tool, ref, head, sent ?? text.length, text.length, sources, updated / 1000);
  }
  db.close();
}

/** Runs the sender to its end, by default with this machine's own key, and answers what it sent. */
async function sync(device = true) {
  const sent: string[][] = [];
  let clock = Date.now() + 60_000;
  const send: SendPart = async ({ ref, content }) => {
    sent.push([ref, Buffer.from(content).toString()]);
    return { status: 201, retryAfter: null };
  };
  await syncSessions({
    home,
    target: () => ({ id: 'mine', device }),
    send,
    slim: (_client, bytes) => bytes,
    mask: (text) => text,
    settings: () => DEFAULTS,
    connection: () => ({ files: {} }),
    others: () => () => false,
    anew: () => {},
    refusedBy: async () => null,
    answeredAt: () => 0,
    beside: () => ({ end: () => {}, holds: () => false }),
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
  });
  return sent;
}

describe('adoptScriptState', () => {
  it('goes on at line 61 of a session of which the script sent 60', async () => {
    put(pathOf('a'), lines(1, 60));
    scriptKnows({ path: pathOf('a'), ref: 'claude-code:a', sources: 2 });
    appendFileSync(pathOf('a'), lines(61, 100));

    expect(adoptScriptState(home)).toEqual(found(1, 0));
    expect(readSessions(home)).toMatchObject([
      {
        client: 'claude-code',
        sessionId: 'a',
        path: pathOf('a'),
        offset: lines(1, 60).length,
        parts: 2,
        private: false,
      },
    ]);
    // The script does not say whose it was: no key or login of a shell takes it, until its own hook.
    expect(await sync(false)).toEqual([]);
    expect(await sync()).toEqual([['claude-code:a#part-3', lines(61, 100)]]);
  });

  it('runs once, and goes on as private as a session was that the CLI knows', () => {
    for (const id of ['a', 'b']) put(pathOf(id), lines(1, 3));
    scriptKnows(...['a', 'b'].map((id) => ({ path: pathOf(id), ref: `claude-code:${id}` })));
    const b = { client: 'claude-code', sessionId: 'b', path: pathOf('b'), cwd: '/work' };
    registerSession(home, { ...b, private: true });

    expect(adoptScriptState(home)).toEqual(found(2, 0));
    // What the script sent of it does not go again, and it stays its person's.
    const sent = { offset: lines(1, 3).length, parts: 1 };
    expect(readSession(home, pathOf('b'))).toMatchObject({ ...b, ...sent, private: true });
    expect(adoptScriptState(home)).toBeNull();
  });

  it('counts the parts a session went up in under all its paths', () => {
    // Resumed under another account: the script goes on in the copy, whose own count starts at 0.
    put(pathOf('a'), lines(1, 3));
    put(pathOf('a', '.claude-two'), lines(1, 3));
    scriptKnows(
      { path: pathOf('a'), ref: 'claude-code:a', sources: 4 },
      { path: pathOf('a', '.claude-two'), ref: 'claude-code:a', sources: 0 },
    );
    expect(adoptScriptState(home)).toEqual(found(2, 0));
    expect(readSessions(home).map((state) => state.parts)).toEqual([4, 4]);
  });

  it('takes only what the CLI captures, and what is recent or not sent to its end', () => {
    const codex = join(home, '.codex/sessions/rollout-c.jsonl');
    const agent = pathOf('s/subagents/agent-1');
    const ids = ['old', 'waits', 'recent', 'unsent', 'g'];
    for (const path of [codex, agent, ...ids.map((id) => pathOf(id))]) put(path, lines(1, 3));
    const age = (id: string, days: number) =>
      utimesSync(pathOf(id), new Date(), new Date(Date.now() - days * DAY));
    scriptKnows(
      { path: codex, ref: 'codex:c', tool: 'codex' },
      { path: pathOf('recent'), ref: 'claude-code:recent', tool: 'claude-code' },
      { path: pathOf('old'), ref: 'claude-code:old' },
      { path: pathOf('waits'), ref: 'claude-code:waits', sent: lines(1, 2).length },
      { path: pathOf('unsent'), ref: 'claude-code:unsent', sent: 0, sources: 0 },
      { path: pathOf('gone'), ref: 'claude-code:gone' },
      { path: pathOf('g'), ref: 'grok:g', tool: 'grok' },
      { path: agent, ref: 'claude-code:s/agent-1' },
    );
    age('recent', 44);
    age('old', 46);
    age('waits', 80);
    expect(adoptScriptState(home)).toEqual(found(4, 4));
    const known = readSessions(home).map((state) => [state.sessionId, state.offset]);
    expect(Object.fromEntries(known)).toEqual({
      recent: lines(1, 3).length,
      waits: lines(1, 2).length,
      c: lines(1, 3).length,
      unsent: 0, // the script knew it, and had sent nothing of it yet
    });
  });

  it.skipIf(process.platform === 'win32')('goes on where the later of two rows ends', async () => {
    // The account's folder was moved and linked back: the script went on under the new real path.
    const [before, after] = [pathOf('a', '.claude-two'), join(home, 'trees/two/-work/a.jsonl')];
    put(after, lines(1, 100));
    mkdirSync(join(home, '.claude-two'));
    symlinkSync(join(home, 'trees/two'), join(home, '.claude-two/projects'));
    const row = { ref: 'claude-code:a', updated: Date.now() };
    scriptKnows(
      { ...row, path: before, sent: lines(1, 60).length, updated: row.updated - DAY },
      { ...row, path: after, sent: lines(1, 80).length },
    );
    expect(adoptScriptState(home)).toEqual(found(1, 1));
    expect(await sync()).toEqual([['claude-code:a#part-3', lines(81, 100)]]);
  });

  it('keeps what a hook registers at the same moment, but for how far it was sent', () => {
    put(pathOf('a'), lines(1, 3));
    scriptKnows({ path: pathOf('a'), ref: 'claude-code:a' });
    const a = { client: 'claude-code', sessionId: 'a', path: pathOf('a'), cwd: '/work' };
    const write = fs.writeFileSync;
    let hooks = 0;
    // The hook comes after the takeover looked and before the first thing it writes.
    const spy = vi.spyOn(fs, 'writeFileSync').mockImplementation((...args) => {
      if (hooks++ === 0) registerSession(home, { ...a, private: true, ended: true });
      write(...args);
    });
    syncBuiltinESMExports();
    try {
      expect(adoptScriptState(home)).toEqual(found(1, 0));
    } finally {
      spy.mockRestore();
      syncBuiltinESMExports();
    }
    const offset = lines(1, 3).length;
    expect(readSessions(home)).toMatchObject([
      { private: true, ended: true, cwd: '/work', offset },
    ]);
  });

  it.skipIf(process.platform === 'win32')('names a transcript as Claude Code does', async () => {
    // The script notes real paths; a hook gets the one through the account's folder.
    const real = join(home, 'trees/two');
    put(join(real, '-work/a.jsonl'), lines(1, 60));
    mkdirSync(join(home, '.claude-two'));
    symlinkSync(real, join(home, '.claude-two/projects'));
    scriptKnows({ path: join(real, '-work/a.jsonl'), ref: 'claude-code:a' });
    adoptScriptState(home);
    appendFileSync(join(real, '-work/a.jsonl'), lines(61, 61));
    const path = pathOf('a', '.claude-two');
    registerSession(home, {
      client: 'claude-code',
      sessionId: 'a',
      path,
      cwd: null,
      private: false,
    });
    expect(await sync()).toEqual([['claude-code:a#part-2', lines(61, 61)]]);
  });

  it('sends a transcript that is another text by now from its start, under a new ref', async () => {
    put(pathOf('a'), lines(1, 60));
    scriptKnows({ path: pathOf('a'), ref: 'claude-code:a' });
    put(pathOf('a'), lines(5, 90));
    adoptScriptState(home);
    expect(await sync()).toEqual([['claude-code:a#v2', lines(5, 90)]]);
  });

  it('knows another text by its first line alone, however long that is', async () => {
    const first = (text: string) => `{"n":"${text.repeat(5_000)}"}\n`;
    for (const id of ['a', 'b']) put(pathOf(id), first('x') + lines(2, 3));
    scriptKnows(...['a', 'b'].map((id) => ({ path: pathOf(id), ref: `claude-code:${id}` })));
    appendFileSync(pathOf('a'), lines(4, 4));
    put(pathOf('b'), first('y') + lines(2, 4));
    adoptScriptState(home);
    expect((await sync()).sort()).toEqual([
      ['claude-code:a#part-2', lines(4, 4)],
      ['claude-code:b#v2', first('y') + lines(2, 4)],
    ]);
  });

  it.each([
    ['PRIVATE="1"', true],
    ['FOLDER=pentest', true],
    ['FOLDER=sessions', false],
  ])('shows no session to more people than the script did: %s', (setting, isPrivate) => {
    put(pathOf('a'), lines(1, 3));
    scriptKnows({ path: pathOf('a'), ref: 'claude-code:a' });
    settings(setting);
    adoptScriptState(home);
    expect(readSessions(home)).toMatchObject([{ sessionId: 'a', private: isPrivate }]);
  });

  it('counts a session from an excluded directory as sent up to its last whole line', async () => {
    const start = (dir: string) => `{"type":"user","cwd":"/work/${dir}/sub"}\n`;
    const dirs = { held: 'held', never: 'held', other: 'held', near: 'held-2' };
    for (const [id, dir] of Object.entries(dirs)) put(pathOf(id), start(dir));
    scriptKnows(
      { path: pathOf('held'), ref: 'claude-code:held' },
      { path: pathOf('never'), ref: 'claude-code:never', sent: 0, sources: 0 },
      { path: pathOf('other'), ref: 'claude-code:other' },
      { path: pathOf('near'), ref: 'claude-code:near' },
    );
    for (const id of ['held', 'near']) appendFileSync(pathOf(id), lines(1, 1));
    appendFileSync(pathOf('held'), '{"n":'); // its client is just writing this one
    put(pathOf('other'), `${lines(7, 7)}${start('held')}`); // another text since
    settings('EXCLUDE_DIRS=/x: /work/held');
    expect(adoptScriptState(home)).toEqual(found(4, 0, ['/x', '/work/held']));
    const isPrivate = Object.fromEntries(readSessions(home).map((s) => [s.sessionId, s.private]));
    expect(isPrivate).toEqual({ held: true, never: true, other: true, near: false });
    expect(await sync()).toEqual([['claude-code:near#part-2', lines(1, 1)]]);
    // What comes later is for `onebrain private --never` to hold back. Nothing before it goes.
    appendFileSync(pathOf('held'), '2}\n');
    expect(await sync()).toEqual([['claude-code:held#part-2', lines(2, 2)]]);
  });

  it.skipIf(process.platform === 'win32')('names the excluded directories, by both names', () => {
    expect(scriptExcludedDirs(home)).toEqual([]);
    mkdirSync(join(home, 'real'));
    symlinkSync(join(home, 'real'), join(home, 'link'));
    settings(`EXCLUDE_DIRS="/x/: ${home}/link :relative:"`);
    const real = fs.realpathSync(join(home, 'real'));
    expect(scriptExcludedDirs(home)).toEqual(['/x', join(home, 'link'), real]);
  });

  it('follows XDG_STATE_HOME, and finds the usual place when the script ran without it', () => {
    for (const id of ['a', 'b']) put(pathOf(id), lines(1, 3));
    scriptKnows({ path: pathOf('a'), ref: 'claude-code:a' });
    const usual = readFileSync(stateDb());
    vi.stubEnv('XDG_STATE_HOME', join(home, 'xdg'));
    fs.rmSync(stateDb());
    scriptKnows({ path: pathOf('b'), ref: 'claude-code:b' });
    mkdirSync(join(home, 'xdg/onebrain-capture'), { recursive: true });
    copyFileSync(stateDb(), join(home, 'xdg/onebrain-capture/state.db'));
    writeFileSync(stateDb(), usual);
    expect(adoptScriptState(home)).toEqual(found(1, 0));
    expect(readSessions(home)).toMatchObject([{ sessionId: 'b' }]);

    fs.rmSync(join(home, 'xdg'), { recursive: true });
    fs.rmSync(join(home, '.config/onebrain'), { recursive: true });
    expect(adoptScriptState(home)).toEqual(found(1, 0));
    expect(readSessions(home)).toMatchObject([{ sessionId: 'a' }]);
  });

  it('answers null without a state file, or with one of another shape, until there is one', () => {
    expect(adoptScriptState(home)).toBeNull();
    put(stateDb(), 'no database');
    expect(adoptScriptState(home)).toBeNull();
    put(stateDb(), '');
    const db = new DatabaseSync(stateDb());
    db.exec('create table files (path text, uploaded integer)');
    expect(adoptScriptState(home)).toBeNull();
    db.exec('drop table files');
    db.close();
    scriptKnows();
    expect(adoptScriptState(home)).toEqual(found(0, 0));
  });

  it('reads beside a script that is writing, and changes nothing in its folder', () => {
    put(pathOf('a'), lines(1, 3));
    scriptKnows({ path: pathOf('a'), ref: 'claude-code:a' });
    const before = [readFileSync(stateDb()), statSync(stateDb()).mtimeMs];
    const script = new DatabaseSync(stateDb());
    script.exec("begin immediate; update files set sent = 1, ref = 'x'");
    expect(adoptScriptState(home)).toEqual(found(1, 0));
    script.exec('rollback');
    script.close();
    expect(readSessions(home)).toMatchObject([{ sessionId: 'a', offset: lines(1, 3).length }]);
    expect([readFileSync(stateDb()), statSync(stateDb()).mtimeMs]).toEqual(before);
  });

  it('throws for a state file a killed run left half written, and writes nothing', () => {
    put(pathOf('a'), lines(1, 3));
    scriptKnows({ path: pathOf('a'), ref: 'claude-code:a' });
    const [file, journal] = [stateDb(), `${stateDb()}-journal`];
    const script = new DatabaseSync(file);
    // More than it holds in memory: a part of the commit is in the file already.
    script.exec(`pragma cache_size = 5;
      with recursive n(i) as (select 1 union all select i + 1 from n where i < 2000)
      insert into files (path, ref, tool) select '/gone/' || i, 'grok:' || i, 'grok' from n;
      begin; update files set ref = ref || 'x'`);
    for (const from of [file, journal]) copyFileSync(from, `${from}.killed`);
    script.close();
    for (const to of [file, journal]) fs.renameSync(`${to}.killed`, to);
    const before = [file, journal].map((path) => readFileSync(path));

    expect(() => adoptScriptState(home)).toThrow(ScriptStateUnreadable);
    expect(() => adoptScriptState(home)).toThrow(
      expect.objectContaining({ code: 'script_state_unreadable' }),
    );
    expect([file, journal].map((path) => readFileSync(path))).toEqual(before);
    expect(readSessions(home)).toEqual([]);

    const next = new DatabaseSync(file); // the script's next run
    next.prepare('select count(*) from files').get();
    next.close();
    expect(adoptScriptState(home)).toEqual(found(1, 2000));
  });

  it('waits for a commit of the script to end', async () => {
    put(pathOf('a'), lines(1, 3));
    scriptKnows({ path: pathOf('a'), ref: 'claude-code:a' });
    const code = `const { DatabaseSync } = require('node:sqlite');
      const db = new DatabaseSync(${JSON.stringify(stateDb())});
      db.exec('begin exclusive');
      console.log('held');
      setTimeout(() => db.exec('commit'), 700);`;
    const script = spawn(process.execPath, ['-e', code], { stdio: ['ignore', 'pipe', 'ignore'] });
    await new Promise((held) => script.stdout.once('data', held));
    expect(adoptScriptState(home)).toEqual(found(1, 0));
  });

  it.skipIf(asRoot)('throws for a state file or settings that may not be read', () => {
    put(pathOf('a'), lines(1, 3));
    scriptKnows({ path: pathOf('a'), ref: 'claude-code:a' });
    chmodSync(dirname(stateDb()), 0);
    expect(() => adoptScriptState(home)).toThrow(ScriptStateUnreadable);
    chmodSync(dirname(stateDb()), 0o700);
    settings('EXCLUDE_DIRS=/work/held');
    const file = join(home, '.config/onebrain-capture/capture.env');
    chmodSync(file, 0);
    expect(() => adoptScriptState(home)).toThrow(ScriptStateUnreadable);
    expect(() => scriptExcludedDirs(home)).toThrow(ScriptStateUnreadable);
    chmodSync(file, 0o600);
    expect(adoptScriptState(home)).toEqual(found(1, 0, ['/work/held']));
  });

  it('prints nothing, not even that SQLite is experimental in Node 22', () => {
    scriptKnows();
    const module = fileURLToPath(new URL('../src/capture/from-script.ts', import.meta.url));
    const code = `import { adoptScriptState } from ${JSON.stringify(module)};
      if (!adoptScriptState(${JSON.stringify(home)})) process.exit(1);`;
    const run = spawnSync(process.execPath, ['--input-type=module', '-e', code], {
      encoding: 'utf8',
      env: { ...process.env, ...homeVars(home), NODE_OPTIONS: '' },
    });
    expect(run).toMatchObject({ status: 0, stdout: '', stderr: '' });
  });
});

describe.skipIf(process.platform === 'win32')('scriptRuns', () => {
  /** Puts a command in front of the real one. */
  const fake = (name: string, script: string) => {
    writeFileSync(join(home, name), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
    vi.stubEnv('PATH', `${home}${delimiter}${process.env.PATH}`);
  };

  it.each([
    ['its timer waits', 'echo active; echo inactive; echo inactive; exit 0', true],
    ['its service is at work', 'echo inactive; echo activating; echo inactive; exit 3', true],
    ['it was stopped', 'echo inactive; echo failed; echo inactive; exit 3', false],
    ['the user has no systemd', 'echo "Failed to connect to bus" >&2; exit 1', false],
  ])('on Linux: %s', (_what, script, runs) => {
    fake('systemctl', `[ "$1 $2" = "--user is-active" ] || exit 9\n${script}`);
    expect(scriptRuns('linux')).toBe(runs);
  });

  it('on Linux: yes when systemd does not answer in time', () => {
    fake('systemctl', 'exec sleep 20');
    expect(scriptRuns('linux', 300)).toBe(true);
  });

  it("on Linux: finds the user's systemd without XDG_RUNTIME_DIR, as under cron", () => {
    fake('systemctl', `[ "$XDG_RUNTIME_DIR" = "/run/user/${process.getuid?.()}" ] && echo active`);
    vi.stubEnv('XDG_RUNTIME_DIR', undefined);
    expect(scriptRuns('linux')).toBe(true);
  });

  it('on a Mac: whether launchd holds one of its two jobs', () => {
    const job = `gui/${process.getuid?.()}/so.ken.onebrain-capture`;
    fake('launchctl', `[ "$1 $2" = "print ${job}-backfill" ]`);
    expect(scriptRuns('darwin')).toBe(true);
    fake('launchctl', 'exit 113');
    expect(scriptRuns('darwin')).toBe(false);
  });

  it('elsewhere, or without the command: no', () => {
    expect(scriptRuns('win32')).toBe(false);
    vi.stubEnv('PATH', home);
    expect(scriptRuns('linux')).toBe(false);
  });
});
