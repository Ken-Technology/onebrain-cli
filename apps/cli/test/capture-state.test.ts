import { spawnSync } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  addSession,
  captureStatus,
  readSessions,
  registerSession,
  type SeenFiles,
  type SessionState,
  saveSession,
  saveStopped,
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

describe('readSessions with what it saw before', () => {
  const file = () => join(folder(), readdirSync(folder())[0] as string);
  /** Writes the state file in place, so that it looks as old as `at` says. */
  const put = (state: SessionState, at: number) => {
    writeFileSync(file(), JSON.stringify(state));
    utimesSync(file(), at / 1000, at / 1000);
  };

  it('reads a file again only when its size or its time changed', () => {
    const seen: SeenFiles = new Map();
    const at = Date.now() - 60_000;
    registerSession(home, session('a'));
    const state = { ...only(), offset: 1 };
    const offsets = () => readSessions(home, seen).map((one) => one.offset);
    put(state, at);
    expect(offsets()).toEqual([1]);
    put({ ...state, offset: 2 }, at);
    expect(offsets()).toEqual([1]); // it was not opened
    put({ ...state, offset: 3 }, at + 10_000);
    expect(offsets()).toEqual([3]);
    put({ ...state, offset: 40 }, at + 10_000);
    expect(offsets()).toEqual([40]);
    rmSync(file());
    expect(offsets()).toEqual([]);
  });

  it('reads one written just now again: it may change within the same tick', () => {
    const seen: SeenFiles = new Map();
    const at = Date.now();
    registerSession(home, session('a'));
    const state = { ...only(), offset: 1 };
    put(state, at);
    expect(readSessions(home, seen)).toEqual([state]);
    put({ ...state, offset: 2 }, at);
    expect(readSessions(home, seen)).toEqual([{ ...state, offset: 2 }]);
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
