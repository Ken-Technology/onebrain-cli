import { spawnSync } from 'node:child_process';
import fs, {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { saveStopped } from '../src/capture/refusal.ts';
import {
  addSession,
  captureStatus,
  followSessions,
  readSessions,
  registerSession,
  type SessionState,
  saveSession,
  startOf,
  takeLock,
  updateSession,
} from '../src/capture/state.ts';

/** For how many seconds this machine runs: the tests say it, or one on a new machine would differ. */
const machine = vi.hoisted(() => ({ uptime: 0 }));
vi.mock('node:os', async (original) => ({
  ...(await original<typeof import('node:os')>()),
  uptime: () => machine.uptime,
}));

let home = '';
beforeEach(() => {
  machine.uptime = 86_400;
  home = mkdtempSync(join(tmpdir(), 'onebrain-state-'));
});

const folder = () => join(home, '.config/onebrain/sessions');
const session = (id: string) => ({
  client: 'claude-code',
  sessionId: id,
  path: join(home, `${id}.jsonl`),
  cwd: '/work/app',
  private: false,
});
const only = (): SessionState => {
  const [state, ...others] = readSessions(home);
  expect(others).toEqual([]);
  return state as SessionState;
};
/** The id of a process that has ended. */
const deadPid = () => spawnSync(process.execPath, ['-e', '']).pid;

describe('registerSession', () => {
  it('writes one state file and reads no transcript', () => {
    registerSession(home, session('a')); // its transcript does not exist
    expect(only()).toEqual({
      ...session('a'),
      folders: ['/work/app'],
      ended: false,
      offset: 0,
      parts: 0,
      version: 1,
      firstLine: null,
      registeredAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT.*Z$/),
      sentAt: null,
      failures: 0,
      retryAt: null,
      lastCode: null,
    });
    registerSession(home, session('b'));
    expect(readdirSync(folder())).toHaveLength(2); // no temporary file and no lock stays
  });

  it.skipIf(process.platform === 'win32')('keeps the folder and the file to the person', () => {
    registerSession(home, session('a'));
    expect(statSync(folder()).mode & 0o777).toBe(0o700);
    const [file = ''] = readdirSync(folder());
    expect(statSync(join(folder(), file)).mode & 0o777).toBe(0o600);
  });

  it('keeps the offset when it registers a session again', () => {
    registerSession(home, session('a'));
    const sent = { ...only(), offset: 120, parts: 2, firstLine: 'hash', failures: 1 };
    saveSession(home, sent);
    registerSession(home, { ...session('a'), cwd: '/work/other', ended: true });
    const folders = ['/work/app', '/work/other']; // each one it was ever noted with
    expect(only()).toEqual({ ...sent, cwd: '/work/other', folders, ended: true });
    registerSession(home, session('a')); // the session was opened again
    expect(only()).toEqual({ ...sent, folders, ended: false });
  });

  it('keeps a private session private', () => {
    registerSession(home, session('a'));
    expect(only().private).toBe(false);
    registerSession(home, { ...session('a'), private: true });
    expect(only().private).toBe(true);
    registerSession(home, session('a'));
    expect(only().private).toBe(true);
  });

  it('goes on when a process died while it held the state file', () => {
    registerSession(home, session('a'));
    const [file = ''] = readdirSync(folder());
    writeFileSync(join(folder(), `${file}.lock`), JSON.stringify({ pid: deadPid() }));
    registerSession(home, { ...session('a'), ended: true });
    expect(only().ended).toBe(true);
    expect(readdirSync(folder())).toEqual([file]);
  });
});

describe('readSessions', () => {
  it('is empty before anything was registered', () => {
    expect(readSessions(home)).toEqual([]);
  });

  it('skips a broken state file and reads the others', () => {
    registerSession(home, session('a'));
    writeFileSync(join(folder(), 'broken.json'), '{"client":"cl');
    writeFileSync(join(folder(), 'empty.json'), '');
    writeFileSync(join(folder(), 'other.json'), '{"client":"codex","offset":"12"}');
    mkdirSync(join(folder(), 'folder.json'));
    expect(only().sessionId).toBe('a');
  });

  it('registers a session anew when its own state file is broken', () => {
    registerSession(home, session('a'));
    const [file = ''] = readdirSync(folder());
    writeFileSync(join(folder(), file), '{');
    registerSession(home, session('a'));
    expect(only().offset).toBe(0);
  });
});

describe('followSessions', () => {
  let clock = 0;
  let sessions: ReturnType<typeof followSessions> | undefined;
  const follow = () => {
    sessions?.close();
    sessions = followSessions(home, () => clock);
    return sessions;
  };
  /** What it answers now, as the ids of the sessions with how far each was sent. */
  const read = async (all?: boolean) =>
    ((await sessions?.read(all)) ?? [])
      .map(({ sessionId, offset }) => `${sessionId}${offset}`)
      .sort();
  /** Which state files were asked for their size and time by what `run` does. */
  const asked = async (run: () => Promise<unknown>) => {
    const stat = vi.spyOn(fs, 'statSync');
    syncBuiltinESMExports();
    try {
      await run();
      const names = stat.mock.calls.map(([file]) => String(file));
      return names.filter((file) => file.startsWith(`${folder()}/`)).length;
    } finally {
      stat.mockRestore();
      syncBuiltinESMExports();
    }
  };
  /** The system says of the folder only what the test does. */
  const watchIs = (watch: (tell: (name: string | null) => void) => unknown) => {
    vi.spyOn(fs, 'watch').mockImplementation(((
      _: string,
      on: (e: string, n: string | null) => void,
    ) => {
      watch((name) => on('rename', name));
      const watcher = { on: () => watcher, close: () => {} };
      return watcher;
    }) as never);
    syncBuiltinESMExports();
  };
  const fileOf = (id: string) => {
    const names = readdirSync(folder()).filter((name) => name.endsWith('.json'));
    const its = names.find(
      (name) => JSON.parse(readFileSync(join(folder(), name), 'utf8')).sessionId === id,
    );
    return join(folder(), its as string);
  };

  /** Writes how far a session was sent into its state file in place, so that it looks as old as `at` says. */
  const putter = (id: string) => {
    const file = fileOf(id);
    return (offset: number, at: number) => {
      const text = readFileSync(file, 'utf8').replace(/"offset":\d+/, `"offset":${offset}`);
      writeFileSync(file, text);
      utimesSync(file, at / 1000, at / 1000);
    };
  };
  const unwatched = () =>
    watchIs(() => {
      throw Object.assign(new Error('too many'), { code: 'EMFILE' });
    });

  beforeEach(() => {
    clock = Date.now();
    for (const id of ['a', 'b', 'c']) registerSession(home, session(id));
  });
  afterEach(() => {
    sessions?.close();
    vi.restoreAllMocks();
    syncBuiltinESMExports();
  });

  it.runIf(process.platform === 'linux')('asks only the state files that changed', async () => {
    const { read: list } = follow();
    await list();
    await list(); // those written just now are read twice
    const before = await list();
    expect(await asked(list)).toBe(0);
    expect(await list()).toBe(before); // the same list, as nothing changed
    updateSession(home, session('b').path, { offset: 7 });
    expect(await asked(list)).toBeLessThanOrEqual(2);
    expect(await read()).toEqual(['a0', 'b7', 'c0']);
    // One that did not change is the same object: the sender knows it again by that.
    const after = await list();
    expect(before.filter((state) => after.includes(state))).toHaveLength(2);
  });

  it('gives them in the order of the folder, also one that came, or came back, since', async () => {
    const { read: list } = follow();
    const inOrder = async () => {
      const ids = (await list()).map(({ sessionId }) => sessionId);
      expect(ids).toEqual(readSessions(home).map(({ sessionId }) => sessionId));
      return ids.length;
    };
    expect(await inOrder()).toBe(3);
    for (let n = 0; n < 12; n++) {
      registerSession(home, session(`new-${n}`));
      expect(await inOrder()).toBe(4 + n);
    }
    // Of two files of one session, the order says which counts first: a file that was broken for a while
    // stands where it stood.
    for (const id of ['a', 'new-3', 'new-7']) {
      const file = fileOf(id);
      const whole = readFileSync(file);
      writeFileSync(file, '{');
      expect(await inOrder()).toBe(14);
      writeFileSync(file, whole);
      expect(await inOrder()).toBe(15);
    }
  });

  it('finds what any process writes, replaces, writes in place and removes', async () => {
    follow();
    expect(await read()).toEqual(['a0', 'b0', 'c0']);
    addSession(home, { ...(readSessions(home)[0] as SessionState), ...session('d'), offset: 4 });
    expect(await read()).toEqual(['a0', 'b0', 'c0', 'd4']);
    updateSession(home, session('a').path, { offset: 1 });
    rmSync(fileOf('b'));
    expect(await read()).toEqual(['a1', 'c0', 'd4']);
    const file = fileOf('c');
    const whole = readFileSync(file, 'utf8');
    writeFileSync(file, whole.slice(0, 20)); // half of it, by hand
    expect(await read()).toEqual(['a1', 'd4']);
    writeFileSync(file, whole.replace('"offset":0', '"offset":9'));
    expect(await read()).toEqual(['a1', 'c9', 'd4']);
  });

  it('finds a second change within the same tick, of the same size', async () => {
    follow();
    const put = putter('a');
    const at = Date.now() - 60_000;
    put(1, at);
    expect(await read()).toEqual(['a1', 'b0', 'c0']);
    put(2, at);
    // In place, and with its old time: only the system can tell.
    expect(await read()).toEqual([process.platform === 'linux' ? 'a2' : 'a1', 'b0', 'c0']);
  });

  it('asks each file where the folder cannot be watched', async () => {
    unwatched();
    follow();
    await read();
    updateSession(home, session('a').path, { offset: 1 });
    expect(await read()).toEqual(['a1', 'b0', 'c0']);
  });

  it('reads a file that it asks again only when its size or its time changed', async () => {
    unwatched();
    follow();
    const put = putter('a');
    const at = Date.now() - 60_000;
    put(1, at);
    expect(await read()).toEqual(['a1', 'b0', 'c0']);
    put(2, at);
    expect(await read()).toEqual(['a1', 'b0', 'c0']); // it was not opened
    put(3, at + 10_000);
    expect(await read()).toEqual(['a3', 'b0', 'c0']);
    put(40, at + 10_000);
    expect(await read()).toEqual(['a40', 'b0', 'c0']);
    rmSync(fileOf('a'));
    expect(await read()).toEqual(['b0', 'c0']);
  });

  it('reads one written just now again: it may change within the same tick', async () => {
    unwatched();
    follow();
    const put = putter('a');
    const at = Date.now();
    put(1, at);
    expect(await read()).toEqual(['a1', 'b0', 'c0']);
    put(2, at);
    expect(await read()).toEqual(['a2', 'b0', 'c0']);
  });

  it('asks each file, and goes on, when the watch ends with an error', async () => {
    const watched: fs.FSWatcher[] = [];
    const { watch } = fs;
    vi.spyOn(fs, 'watch').mockImplementation(((dir: string, on: never) => {
      const watcher = watch(dir, on);
      watched.push(watcher);
      return watcher;
    }) as never);
    syncBuiltinESMExports();
    follow();
    for (let n = 0; n < 3; n++) await read();
    updateSession(home, session('a').path, { offset: 1 });
    // With nobody to hear it this would end the sender. Nothing is told after it.
    for (const watcher of watched) watcher.emit('error', new Error('the disk is gone'));
    expect(await read()).toEqual(['a1', 'b0', 'c0']);
    updateSession(home, session('a').path, { offset: 2 });
    expect(await read()).toEqual(['a2', 'b0', 'c0']);
    // Not where the system is not trusted to tell at once: there it never watched.
    expect(watched).toHaveLength(process.platform === 'linux' ? 2 : 0);
  });

  it('asks each file when the folder changed and nothing was said of it', async () => {
    watchIs(() => {}); // as on a drive of the network: another machine writes
    // Its time is all that is left to go by, and that moves in ticks of 1 to 4 ms. This test is so quick that
    // it often wrote the sessions and changed one of them within the same tick: so the folder is older here.
    utimesSync(folder(), clock / 1000 - 60, clock / 1000 - 60);
    follow();
    await read();
    updateSession(home, session('a').path, { offset: 1 });
    expect(await read()).toEqual(['a1', 'b0', 'c0']);
  });

  it('finds a change within the same tick as the last one, which leaves the folder its time', async () => {
    const { statSync: stat } = fs;
    vi.spyOn(fs, 'statSync').mockImplementation(((path: string, options?: object) =>
      path === folder() ? { mtimeMs: clock } : stat(path, options)) as never);
    syncBuiltinESMExports();
    follow();
    await read();
    for (const offset of [1, 2]) {
      updateSession(home, session('a').path, { offset });
      expect(await read()).toEqual([`a${offset}`, 'b0', 'c0']);
    }
  });

  it('asks each file in a folder that other machines write to, whatever it is told of this one', async () => {
    let say = (_: string | null) => {};
    watchIs((tell) => {
      say = tell;
    });
    const type = 0x6969; // NFS
    vi.spyOn(fs, 'statfsSync').mockImplementation((() => ({ type })) as never);
    syncBuiltinESMExports();
    follow();
    await read();
    await read();
    // Another machine notes that a session is private, and this one writes something at the same time.
    updateSession(home, session('a').path, { private: true });
    say('another.json');
    const states = (await sessions?.read()) ?? [];
    expect(states.map((state) => [state.sessionId, state.private]).sort()).toEqual([
      ['a', true],
      ['b', false],
      ['c', false],
    ]);
  });

  it('asks each file after more changes than the system keeps', { timeout: 60_000 }, async () => {
    follow();
    await read();
    await read();
    // Linux keeps 16,384 for who watches, and these are two each.
    for (let n = 0; n < 9_000; n++) writeFileSync(join(folder(), `.more-${n}`), 'x');
    updateSession(home, session('a').path, { offset: 1 });
    expect(await read()).toEqual(['a1', 'b0', 'c0']);
  });

  it('asks again for one written just now that could not be read, as the disk or the system failed', async () => {
    const file = fileOf('a');
    const readFile = fs.readFileSync;
    let failing = 1;
    vi.spyOn(fs, 'readFileSync').mockImplementation(((path: string, how: 'utf8') => {
      if (path === file && failing-- > 0)
        throw Object.assign(new Error('EMFILE'), { code: 'EMFILE' });
      return readFile(path, how);
    }) as never);
    syncBuiltinESMExports();
    follow();
    expect(await read()).toEqual(['b0', 'c0']); // the first time, when it asks each file
    expect(await read()).toEqual(['a0', 'b0', 'c0']);
    updateSession(home, session('a').path, { offset: 1 });
    failing = 1; // and of one that it is told of
    expect(await read()).toEqual(['b0', 'c0']);
    expect(await read()).toEqual(['a1', 'b0', 'c0']);
  });

  it('asks each file again when the folder could not be listed', async () => {
    follow();
    await read();
    const list = vi.spyOn(fs, 'readdirSync').mockImplementation(() => {
      throw Object.assign(new Error('EMFILE'), { code: 'EMFILE' });
    });
    syncBuiltinESMExports();
    expect(await read(true)).toEqual([]);
    list.mockRestore();
    syncBuiltinESMExports();
    expect(await read()).toEqual(['a0', 'b0', 'c0']);
  });

  it('asks each file when it is told that something changed, and not what', async () => {
    let say = (_: string | null) => {};
    watchIs((tell) => {
      say = tell;
    });
    follow();
    await read();
    await read();
    updateSession(home, session('a').path, { offset: 1 });
    say(null);
    expect(await read()).toEqual(['a1', 'b0', 'c0']);
    // Of the folder itself: another one is in its place.
    updateSession(home, session('a').path, { offset: 2 });
    say('sessions');
    expect(await read()).toEqual(['a2', 'b0', 'c0']);
  });

  it.runIf(process.platform === 'linux')(
    'asks each file once a minute, for what it was not told',
    async () => {
      let say = (_: string | null) => {};
      watchIs((tell) => {
        say = tell;
      });
      follow();
      await read();
      await read();
      updateSession(home, session('a').path, { offset: 1 });
      say('another.json'); // something is told, and not all: more at once than the system keeps
      expect(await read()).toEqual(['a0', 'b0', 'c0']);
      clock += 59_000;
      expect(await read()).toEqual(['a0', 'b0', 'c0']);
      clock += 1_000;
      expect(await read()).toEqual(['a1', 'b0', 'c0']);
      // A clock that was set back does not make the next minute a long one.
      updateSession(home, session('a').path, { offset: 2 });
      say('another.json');
      clock -= 3_600_000;
      expect(await read()).toEqual(['a2', 'b0', 'c0']);
    },
  );

  it('goes on with the folder that is there once it was made, or made anew', async () => {
    rmSync(folder(), { recursive: true });
    follow();
    expect(await read()).toEqual([]);
    registerSession(home, session('a'));
    expect(await read()).toEqual(['a0']);
    renameSync(folder(), `${folder()}.old`);
    registerSession(home, session('b'));
    expect(await read()).toEqual(['b0']);
    updateSession(home, session('b').path, { offset: 3 });
    expect(await read()).toEqual(['b3']);
  });

  it('asks each file when it is asked for that', async () => {
    follow();
    await read();
    await read();
    expect(await asked(() => read(true))).toBeGreaterThanOrEqual(3);
  });
});

describe('addSession', () => {
  it('writes a session that is not known, and leaves one that is', () => {
    registerSession(home, session('a'));
    const state = { ...only(), offset: 40, parts: 2 };
    expect(addSession(home, state)).toBe(false);
    expect(only().offset).toBe(0);
    rmSync(folder(), { recursive: true });
    expect(addSession(home, state)).toBe(true);
    expect(only()).toEqual(state);
    expect(readdirSync(folder())).toHaveLength(1);
  });

  it('writes one anew that a process left broken when it died', () => {
    registerSession(home, session('a'));
    const state = { ...only(), offset: 40 };
    const [file = ''] = readdirSync(folder());
    writeFileSync(join(folder(), file), '');
    expect(addSession(home, state)).toBe(true);
    expect(only()).toEqual(state);
  });
});

describe('updateSession', () => {
  it("changes the sender's fields and keeps what a hook wrote meanwhile", () => {
    registerSession(home, session('a'));
    const seen = only();
    registerSession(home, { ...session('a'), private: true, ended: true });
    const next = updateSession(home, seen.path, { offset: 40, parts: 1 });
    expect(next).toMatchObject({ offset: 40, parts: 1, private: true, ended: true });
    expect(only()).toEqual(next);
  });

  it('holds the state file while it changes it, so a hook cannot write in between', () => {
    registerSession(home, session('a'));
    const [file = ''] = readdirSync(folder());
    const lock = () => takeLock(join(folder(), `${file}.lock`));
    let taken: ReturnType<typeof lock> | undefined;
    updateSession(home, session('a').path, {
      // Read after the state was, and before it is written.
      get offset() {
        taken = lock();
        return 40;
      },
    });
    expect(taken).toBeNull();
    expect(only().offset).toBe(40);
    expect(lock()?.mine()).toBe(true); // and it lets go of it
  });

  it('answers null for a session that is not there', () => {
    expect(updateSession(home, '/gone.jsonl', { offset: 1 })).toBeNull();
    expect(readSessions(home)).toEqual([]);
  });
});

describe('captureStatus', () => {
  it('counts what waits, and says when the last part went and what stopped the sender', () => {
    expect(captureStatus(home)).toEqual({
      lastSentAt: null,
      waiting: 0,
      skipped: 0,
      stopped: null,
      automated: 0,
      automatedBySdk: 0,
      leftOut: [],
      unclear: [],
      off: false,
    });
    for (const id of ['a', 'b', 'c', 'd']) registerSession(home, session(id));
    writeFileSync(session('a').path, '{"n":1}\n');
    writeFileSync(session('b').path, '{"n":1}\n');
    writeFileSync(session('c').path, '{"n":'); // no whole line: nothing to send yet
    const sentAt = '2026-12-24T10:00:00.000Z';
    updateSession(home, session('b').path, { offset: 8, sentAt });
    updateSession(home, session('d').path, { sentAt: '2026-12-23T10:00:00.000Z', skipped: 2 });
    updateSession(home, session('a').path, { skipped: 1, target: 'one' });
    saveStopped(home, 'one', '401');
    expect(captureStatus(home)).toEqual({
      lastSentAt: sentAt,
      waiting: 1,
      skipped: 3,
      stopped: '401',
      automated: 0,
      automatedBySdk: 0,
      leftOut: [],
      unclear: [],
      off: false,
    });
    appendFileSync(session('b').path, '{"n":2}\n');
    // What stopped another target's sender stays, and says nothing once none of its sessions waits.
    saveStopped(home, 'two', '404');
    saveStopped(home, 'one', null);
    expect(captureStatus(home)).toMatchObject({ waiting: 2, stopped: null });
    updateSession(home, session('b').path, { target: 'two' });
    expect(captureStatus(home).stopped).toBe('404');
  });
});

describe('takeLock', () => {
  const file = () => join(home, 'capture.lock');
  const hold = (text: string) => writeFileSync(file(), text);

  it('is held by one, and free again after its release', () => {
    const first = takeLock(file());
    expect(first?.mine()).toBe(true);
    expect(takeLock(file())).toBeNull();
    first?.release();
    expect(existsSync(file())).toBe(false);
    expect(takeLock(file())?.mine()).toBe(true);
  });

  it('takes over a lock whose process is gone', () => {
    hold(JSON.stringify({ pid: deadPid(), started: null }));
    expect(takeLock(file())?.mine()).toBe(true);
    expect(readdirSync(home)).toEqual(['capture.lock']);
  });

  it('leaves the lock of a process that took the dead one over a moment before', () => {
    hold(JSON.stringify({ pid: deadPid(), started: null }));
    const quicker: ReturnType<typeof takeLock>[] = [];
    // This process has just read the dead lock and asks for its holder.
    const kill = vi.spyOn(process, 'kill').mockImplementationOnce(() => {
      quicker.push(takeLock(file()));
      throw Object.assign(new Error('no such process'), { code: 'ESRCH' });
    });
    expect(takeLock(file())).toBeNull();
    kill.mockRestore();
    expect(quicker.map((lock) => lock?.mine())).toEqual([true]);
    expect(readdirSync(home)).toEqual(['capture.lock']);
  });

  it('takes a dead lock over though a process died while it did the same', () => {
    hold(JSON.stringify({ pid: deadPid(), started: null }));
    const claim = `${file()}.claim`;
    writeFileSync(claim, '');
    expect(takeLock(file())).toBeNull(); // that process may be at it still
    utimesSync(claim, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
    expect(takeLock(file())?.mine()).toBe(true);
    expect(readdirSync(home)).toEqual(['capture.lock']);
  });

  it.skipIf(startOf(process.pid) === null)(
    'takes over a lock whose process id is another process now',
    () => {
      hold(JSON.stringify({ pid: process.pid, started: startOf(process.pid) }));
      expect(takeLock(file())).toBeNull();
      hold(JSON.stringify({ pid: process.pid, started: 'earlier' }));
      expect(takeLock(file())?.mine()).toBe(true);
    },
  );

  it.skipIf(startOf(process.pid) === null)(
    "takes over a lock whose process id is another user's process now",
    () => {
      const denied = Object.assign(new Error('kill EPERM'), { code: 'EPERM' });
      const kill = vi.spyOn(process, 'kill').mockImplementation(() => {
        throw denied;
      });
      try {
        // It started when the lock says: the holder itself, which runs as another user.
        hold(JSON.stringify({ pid: process.pid, started: startOf(process.pid) }));
        expect(takeLock(file())).toBeNull();
        // Nobody can tell when it started: it may be the holder.
        hold(JSON.stringify({ pid: process.pid, started: null }));
        expect(takeLock(file())).toBeNull();
        hold(JSON.stringify({ pid: process.pid, started: 'earlier' }));
        expect(takeLock(file())?.mine()).toBe(true);
      } finally {
        kill.mockRestore();
      }
    },
  );

  it('waits a moment before it takes over a lock it cannot read', () => {
    hold('');
    expect(takeLock(file())).toBeNull(); // its holder is just writing it
    utimesSync(file(), new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
    expect(takeLock(file())?.mine()).toBe(true);
  });

  /** The lock this process would write, with other things said of its holder. */
  const heldBy = (other: Record<string, unknown>, ageMs = 0) => {
    const own = join(home, 'own.lock');
    const lock = takeLock(own);
    hold(JSON.stringify({ ...JSON.parse(readFileSync(own, 'utf8')), ...other }));
    lock?.release();
    const at = new Date(Date.now() - ageMs);
    utimesSync(file(), at, at);
  };
  const MINUTE = 60_000;

  it.each([
    ['another machine', { host: 'another-machine' }],
    ['another container of this machine', { space: 'pid:[1]' }],
  ])('leaves the lock of a sender on %s, whose process it cannot see', (_, where) => {
    // Two that share a home folder: the id is no process here, or one that has nothing to do with it.
    for (const holder of [{ pid: deadPid() }, { started: 'earlier' }, { started: null }]) {
      heldBy({ ...where, ...holder }, 5 * MINUTE);
      expect(takeLock(file())).toBeNull();
    }
    // One that lives says so each minute, so this one does not.
    heldBy({ ...where, pid: deadPid() }, 11 * MINUTE);
    expect(takeLock(file())?.mine()).toBe(true);
  });

  it('leaves the state lock of another machine only as long as any other', () => {
    heldBy({ host: 'another-machine', pid: deadPid() }, 1_000);
    expect(takeLock(file(), null, 5_000)).toBeNull();
    heldBy({ host: 'another-machine', pid: deadPid() }, 6_000);
    expect(takeLock(file(), null, 5_000)?.mine()).toBe(true);
  });

  it('judges the lock of its own machine, and one that names none, by the process', () => {
    heldBy({ pid: deadPid() });
    expect(takeLock(file())?.mine()).toBe(true);
    heldBy({ pid: deadPid(), host: undefined, space: undefined }); // an older version wrote it
    expect(takeLock(file())?.mine()).toBe(true);
    heldBy({}, 60 * MINUTE);
    expect(takeLock(file())).toBeNull(); // it runs, however old its lock is
  });

  it.skipIf(startOf(process.pid) === null)(
    'leaves the lock of a process that runs, though it looks older than the start of the machine',
    () => {
      machine.uptime = 60;
      heldBy({}, 60 * MINUTE);
      expect(takeLock(file())).toBeNull();
    },
  );

  it('takes over a lock from before the machine started, where only the process id is known', () => {
    heldBy({ started: null }, 60 * MINUTE);
    expect(takeLock(file())).toBeNull();
    machine.uptime = 60;
    expect(takeLock(file())?.mine()).toBe(true);
  });

  it('keeps its lock new as long as it asks for it, and not one that is no longer its own', () => {
    const aged = () => {
      const at = new Date(Date.now() - 5 * MINUTE);
      utimesSync(file(), at, at);
    };
    const age = () => Date.now() - statSync(file()).mtimeMs;
    const lock = takeLock(file());
    aged();
    expect(lock?.mine()).toBe(true);
    expect(age()).toBeLessThan(MINUTE);
    hold(JSON.stringify({ pid: process.pid, started: null }));
    aged();
    expect(lock?.mine()).toBe(false);
    expect(age()).toBeGreaterThan(4 * MINUTE);
  });

  it('leaves the lock of another at its release', () => {
    const lost = takeLock(file());
    hold(JSON.stringify({ pid: process.pid, started: null }));
    expect(lost?.mine()).toBe(false);
    lost?.release();
    expect(JSON.parse(readFileSync(file(), 'utf8')).pid).toBe(process.pid);
  });
});
