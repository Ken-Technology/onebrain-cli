// DEV-35560: which mail folders are kept, found by the notes in `mail/.kept` and not by a look at every
// folder of a week, and what a start takes away. An older `onebrain mcp`, which writes no notes, is
// stood in for by what it does at its start and where it looks, as both were on 29 December 2026.
import { type ChildProcess, spawn } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { saveDevice } from '../src/device.ts';
import { keepLine } from '../src/messages/line.ts';
import {
  asideRoot,
  dropMail,
  foldersBeside,
  forgetMail,
  heldBeside,
  heldBy,
  KEEP_DAYS,
  letHoldGo,
  mailDir,
  maybeKept,
  nameOf,
  namesIn,
  noteAgain,
  readCard,
  sweepDue,
  takeHold,
} from '../src/messages/mail.ts';
import { moved, SESSION } from '../src/messages/moved.ts';
import { INTRO } from '../src/messages/show.ts';
import { end, messagesHome, messagesServer, standIn } from './messages-server.ts';

/** Each path that was looked at, to see how many folders a start goes through. */
const looked = vi.hoisted(() => [] as string[]);
/** Each note that was written. */
const written = vi.hoisted(() => [] as string[]);
/** The disk is full: no note can be written. `isForeign`: another user made the folder of the notes. */
const disk = vi.hoisted(() => ({ isFull: false, isForeign: false }));
/** Runs once, right before a call with such a path. */
const middle = vi.hoisted(() => ({ before: undefined as [RegExp, () => void] | undefined }));
/**
 * Of the calls that the notes and the sweep make, the one with this number goes wrong. With `toEnd` so
 * do all after it, but for the look at every folder that a start made before the notes too. `seen`
 * counts them.
 */
const fault = vi.hoisted(() => ({ at: -1, toEnd: false, seen: 0 }));
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  const ours = /\bat (?:Module\.)?(?:maybeKept|noteOwn|noteAgain|unnote|sweepDue) /;
  const isFault = (path: string) => {
    if (fault.at < 0) return false;
    Error.stackTraceLimit = 50;
    const { stack = '' } = new Error();
    if (!ours.test(stack)) return false;
    const isAsBefore = !/\/mail(?:\/\.kept.*)?$/.test(path) && !stack.includes('sweepDue');
    if (fault.toEnd && isAsBefore) return false;
    fault.seen += 1;
    return fault.toEnd ? fault.seen > fault.at : fault.seen === fault.at + 1;
  };
  const wrapped = Object.fromEntries(
    (
      [
        'readdirSync',
        'readFileSync',
        'statSync',
        'existsSync',
        'writeFileSync',
        'mkdirSync',
        'utimesSync',
        'renameSync',
        'unlinkSync',
        'rmSync',
      ] as const
    ).map((name) => [
      name,
      (...args: unknown[]) => {
        const path = String(args[0]);
        if (/^(?:read|stat|exists)/.test(name))
          looked.push(`${name === 'readdirSync' ? 'all of ' : ''}${path}`);
        if (middle.before?.[0].test(`${name} ${path}`)) {
          const [, run] = middle.before;
          middle.before = undefined;
          run();
        }
        if (isFault(path)) {
          if (name === 'existsSync') return false; // it never throws
          throw Object.assign(new Error(`EIO: ${name} ${path}`), { code: 'EIO' });
        }
        if (name === 'writeFileSync' && /\.kept.\d+\.[\w-]+\.[\w-]+$/.test(path)) {
          if (disk.isFull) throw new Error('ENOSPC');
          written.push(path);
        }
        const answer = (fs[name] as (...all: unknown[]) => unknown)(...args);
        if (disk.isForeign && name === 'statSync' && path.endsWith('.kept'))
          Object.assign(answer as object, { uid: (answer as { uid: number }).uid + 1 });
        return answer;
      },
    ]),
  );
  const all = { ...fs, ...wrapped };
  return { ...all, default: all };
});

const DAY = 86_400_000;
const MINUTE = 60_000;
let home: string;
const children: ChildProcess[] = [];

const root = () => dirname(mailDir(home, 'claude-code', 'x') as string);
const at = (session: string) => join(root(), session);
const kept = () => join(home, '.config/onebrain/mail/.kept');
/** The notes alone, each as the session it names. */
const notes = () =>
  readdirSync(kept())
    .filter((name) => /^\d/.test(name))
    .map((name) => name.split('.')[2])
    .sort();
const make = (session: string) => {
  mkdirSync(at(session), { recursive: true });
  return at(session);
};
/** Folders of sessions that ended, and how many looks went to them or to the list of all since. */
function ended(count: number) {
  for (let i = 0; i < count; i += 1) writeFileSync(join(make(`ended-${i}`), 'state'), 'ended\n');
}
const looks = () =>
  looked.filter((path) => path === `all of ${root()}` || path.includes('/ended-')).length;
const beside = (session = 's-1') =>
  heldBeside(at(session))
    .map((dir) => basename(dir))
    .sort();
/** A process that runs. */
function running() {
  const child = standIn();
  children.push(child);
  return child;
}
/** Nothing was written to these for so long. */
function age(ms: number, ...paths: string[]) {
  const then = new Date(Date.now() - ms);
  for (const path of paths) utimesSync(path, then, then);
}

/** An `onebrain mcp` from before the notes. */
const older = {
  /** It takes hold of a folder, and then removes what is old: `claim` and `settle` in line.ts. */
  start(session: string, child = running()) {
    writeFileSync(join(make(session), 'held'), `${nameOf(child.pid as number)}\n`);
    older.sweep();
    return child;
  },
  sweep() {
    const before = Date.now() - KEEP_DAYS * DAY;
    const isOlder = (path: string) => (vi.mocked(statOf)(path) ?? 0) < before;
    for (const all of [dirname(root()), asideRoot(home)]) {
      for (const client of namesIn(all)) {
        for (const session of namesIn(join(all, client))) {
          const dir = join(all, client, session);
          const pid = /^\.(\d+)$/.exec(session)?.[1];
          if (pid && process.kill(Number(pid), 0)) continue;
          if (isOlder(dir) && isOlder(join(dir, 'state')) && heldBy(dir) === null) dropMail(dir);
        }
      }
    }
  },
  /** Whose line is kept, as it sees that. */
  beside: (session = 's-1') =>
    foldersBeside(at(session))
      .filter((other) => existsSync(join(other, 'held')) && heldBy(other) !== null)
      .map((dir) => basename(dir)),
};
const { statSync: statReal } = await vi.importActual<typeof import('node:fs')>('node:fs');
const statOf = vi.fn(
  (path: string) => statReal(path, { throwIfNoEntry: false })?.mtimeMs as number | undefined,
);

/** What this process may not read or write. */
const closed: string[] = [];
function close(path: string, mode: number) {
  chmodSync(path, mode);
  closed.push(path);
}
/** Root may read and write everything. */
const isRoot = process.getuid?.() === 0 || process.platform === 'win32';
/** This process sees no other one, as in a container that shares the home. */
function blind() {
  const kill = process.kill.bind(process);
  return vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
    if (signal === 0 && pid !== process.pid)
      throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' });
    return kill(pid, signal);
  });
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'onebrain-kept-'));
  make('s-1');
  looked.length = 0;
  Object.assign(disk, { isFull: false, isForeign: false });
  Object.assign(fault, { at: -1, toEnd: false, seen: 0 });
  middle.before = undefined;
});
afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const path of closed.splice(0)) if (existsSync(path)) chmodSync(path, 0o700);
  for (const child of children.splice(0)) await end(child);
  rmSync(home, { recursive: true, force: true });
});

describe('the folders that are kept', () => {
  it('are found by their notes, with no look at the folders of a week', () => {
    ended(50);
    takeHold(make('s-2'));
    expect(beside()).toEqual(['s-2']); // nobody looked at all of them yet
    expect(looks()).toBeGreaterThan(50);
    sweepDue(home); // nor swept
    takeHold(make('s-3'));
    looked.length = 0;
    expect(beside()).toEqual(['s-2', 's-3']);
    expect(beside('s-2')).toEqual(['s-3']);
    sweepDue(home);
    expect(looks()).toBe(0);
  });

  it('are those of every process, until it lets go or is gone', async () => {
    beside();
    const script = `
      const { takeHold } = await import(${JSON.stringify(new URL('../src/messages/mail.ts', import.meta.url).href)});
      takeHold(process.argv[1]);
      console.log('up');
      setInterval(() => {}, 60_000);`;
    const other = spawn(process.execPath, ['--input-type=module', '-e', script, make('s-2')], {
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    children.push(other);
    await new Promise((resolve) => other.stdout.once('data', resolve));
    takeHold(make('s-3'));
    looked.length = 0;
    expect(beside()).toEqual(['s-2', 's-3']);
    letHoldGo(at('s-3'));
    expect([beside(), notes()]).toEqual([['s-2'], ['s-2']]);
    // Killed, it leaves both files, which count for nobody.
    await end(other);
    expect(heldBy(at('s-2'))).toBeNull();
    expect(takeHold(at('s-2'))).toBe(true);
    expect([beside(), looks()]).toEqual([['s-2'], 0]);
    expect(notes()).toEqual(['s-2']);
  });

  it('of another client are among them, for whoever asks who works in a repository', () => {
    const codex = mailDir(home, 'codex', 'c-1') as string;
    mkdirSync(codex, { recursive: true });
    beside();
    takeHold(codex);
    expect(maybeKept(at('s-1'))).toEqual([codex]);
    expect(beside()).toEqual([]);
  });

  it('of an older onebrain mcp count from its start on, and wherever its folder goes', async () => {
    ended(5);
    beside();
    const child = older.start('s-2');
    expect(beside()).toEqual(['s-2']);
    // Once: from then on by its note, as the others.
    looked.length = 0;
    expect([beside(), looks(), notes()]).toEqual([['s-2'], 0, ['s-2']]);
    // A /clear there: the folder gets another name, and nobody notes it.
    renameSync(at('s-2'), at('s-3'));
    expect(beside()).toEqual(['s-3']);
    looked.length = 0;
    expect([beside(), looks(), notes()]).toEqual([['s-3'], 0, ['s-3']]);
    await end(child);
    make('s-4');
    renameSync(at('s-3'), at('s-5'));
    expect(beside().filter((name) => heldBy(at(name)) !== null)).toEqual([]);
  });

  it('of an older one that took hold again and swept nothing count from the next hour on', () => {
    const child = running();
    beside();
    sweepDue(home);
    // All of `mail` was removed under it, so it makes its folder again, as it does in the middle of a line.
    writeFileSync(join(make('s-2'), 'held'), `${nameOf(child.pid as number)}\n`);
    expect(beside()).toEqual([]);
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 61 * MINUTE });
    sweepDue(home);
    expect([beside(), notes()]).toEqual([['s-2'], ['s-2']]);
  });

  it('are seen by an older one too, whose sweep leaves them alone', () => {
    takeHold(at('s-1'));
    older.start('s-2');
    expect(older.beside('s-2')).toEqual(['s-1']);
    expect([heldBy(at('s-1')), notes()]).toEqual([process.pid, ['s-1']]);
  });

  it('are looked for everywhere while a process that runs does not keep what its note says', async () => {
    ended(5);
    const child = older.start('s-2');
    beside();
    rmSync(at('s-2'), { recursive: true });
    for (let i = 0; i < 3; i += 1) {
      looked.length = 0;
      expect(beside()).toEqual([]);
      expect(looks()).toBeGreaterThan(5);
    }
    // It takes another one, at any time and with no word about it.
    writeFileSync(join(make('s-3'), 'held'), `${nameOf(child.pid as number)}\n`);
    expect(beside()).toEqual(['s-3']);
    looked.length = 0;
    expect([beside(), looks()]).toEqual([['s-3'], 0]);
  });

  it('are looked for once a start and no more is swept, while that lasts', () => {
    ended(20);
    older.start('s-2');
    beside();
    sweepDue(home);
    rmSync(at('s-2'), { recursive: true });
    looked.length = 0;
    beside();
    const once = looks();
    looked.length = 0;
    sweepDue(home);
    // The list, and one look at each: as each start had before, and nothing for the sweep.
    expect([once, looks()]).toEqual([21, 0]);
  });

  it('do not count by a note alone: its process was killed before it took hold', async () => {
    beside();
    const child = running();
    const note = join(kept(), `${child.pid}.claude-code.s-2`);
    writeFileSync(note, `${nameOf(child.pid as number)}\n`);
    ended(5);
    expect(beside()).toEqual([]);
    await end(child);
    looked.length = 0;
    expect([beside(), looks()]).toEqual([[], 0]);
    // It goes when a folder that nobody keeps does.
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 6 * DAY });
    expect([beside(), existsSync(note)]).toEqual([[], true]);
    vi.setSystemTime(Date.now() + 2 * DAY);
    expect([beside(), existsSync(note)]).toEqual([[], false]);
  });

  it('keep their notes whatever a start says that sees no other process', () => {
    ended(5);
    const [first, second] = [older.start('s-2'), running()];
    beside();
    writeFileSync(join(make('s-3'), 'held'), `${nameOf(second.pid as number)}\n`);
    older.sweep(); // now a look at every folder is due, and that start makes it
    const seesNobody = blind();
    expect(beside().filter((name) => heldBy(at(name)) !== null)).toEqual([]);
    expect(notes()).toEqual(['s-2', 's-3']);
    looked.length = 0;
    expect([beside(), looks()]).toEqual([[], 0]);
    seesNobody.mockRestore();
    expect([beside(), looks()]).toEqual([['s-2', 's-3'], 0]);
    // Nor the note of one whose folder an older one gave another name just now.
    renameSync(at('s-2'), at('s-4'));
    const again = blind();
    beside();
    again.mockRestore();
    expect(beside()).toEqual(['s-3', 's-4']);
    expect(heldBy(at('s-4'))).toBe(first.pid);
  });

  it('are noted when one that looks takes the note away before there is a hold', () => {
    beside();
    const note = join(kept(), `${process.pid}.claude-code.s-2`);
    middle.before = [/^writeFileSync .*held$/, () => rmSync(note)];
    takeHold(make('s-2'));
    expect([beside(), notes()]).toEqual([['s-2'], ['s-2']]);
    // The other way round: it takes hold right before its note goes.
    writeFileSync(note.replace('s-2', 's-3'), readFileSync(note));
    rmSync(join(kept(), 'all'));
    const hold = () => writeFileSync(join(make('s-3'), 'held'), readFileSync(note));
    middle.before = [/^rmSync .*s-3$/, hold];
    beside();
    looked.length = 0;
    expect([beside(), notes(), looks()]).toEqual([['s-2', 's-3'], ['s-2', 's-3'], 0]);
  });

  it('are looked for once an hour by a start that has its folder, and by whoever asks after two', () => {
    ended(5);
    const looksOf = (what: () => unknown) => {
      looked.length = 0;
      what();
      return looks();
    };
    beside();
    sweepDue(home);
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 59 * MINUTE });
    expect([looksOf(beside), looksOf(() => sweepDue(home))]).toEqual([0, 0]);
    vi.setSystemTime(Date.now() + 2 * MINUTE);
    const marks = () => readdirSync(kept()).filter((name) => name.startsWith('.'));
    const [mark] = marks();
    expect(looksOf(beside)).toBe(0);
    // The list and one look at each, for what is kept and for what is old.
    expect(looksOf(() => sweepDue(home))).toBe(12);
    expect([marks().length, marks()[0] === mark]).toEqual([1, false]);
    expect([looksOf(beside), looksOf(() => sweepDue(home))]).toEqual([0, 0]);
    vi.setSystemTime(Date.now() + 119 * MINUTE);
    expect(looksOf(beside)).toBe(0);
    vi.setSystemTime(Date.now() + 2 * MINUTE);
    expect(looksOf(beside)).toBeGreaterThan(5);
    expect(looksOf(beside)).toBe(0);
  });

  it('are looked for by one where many look at once, and each is noted once', () => {
    ended(5);
    for (const name of ['s-2', 's-3'])
      writeFileSync(join(make(name), 'held'), `${nameOf(running().pid as number)}\n`);
    // Both have made their mark. The second is done while the first is in the middle of it.
    middle.before = [/^readdirSync .*claude-code$/, () => expect(beside()).toEqual(['s-2', 's-3'])];
    written.length = 0;
    expect(beside()).toEqual(['s-2', 's-3']);
    looked.length = 0;
    expect([beside(), looks()]).toEqual([['s-2', 's-3'], 0]);
    expect(readdirSync(kept()).filter((name) => name.startsWith('.'))).toHaveLength(1);
    rmSync(join(kept(), 'all'));
    beside();
    expect(written.length).toBeLessThanOrEqual(4); // and not again by a later look
    beside();
    expect(written.length).toBeLessThanOrEqual(4);
  });

  it.skipIf(isRoot)('are found where a note can be read and none can be written', () => {
    ended(5);
    beside();
    close(kept(), 0o500);
    for (const name of ['s-2', 's-3']) {
      expect(takeHold(make(name))).toBe(true);
      expect(beside()).toContain(name);
    }
    // Once it can, each notes itself at its next look, 10 seconds later at most.
    chmodSync(kept(), 0o700);
    for (const name of ['s-2', 's-3']) noteAgain(at(name));
    expect([beside(), notes()]).toEqual([
      ['s-2', 's-3'],
      ['s-2', 's-3'],
    ]);
  });

  it.skipIf(isRoot)('are found by another user, who writes nothing here', () => {
    ended(5);
    beside();
    const there = readdirSync(kept());
    // Its own sessions cannot write a note, so it does not go by those that are there.
    const user = vi.spyOn(process, 'getuid').mockReturnValue(1 + (process.getuid?.() ?? 0));
    takeHold(make('s-2'));
    looked.length = 0;
    expect([beside(), looks() > 5, readdirSync(kept())]).toEqual([['s-2'], true, there]);
    user.mockRestore();
    // Nor do we where that one made the folder of the notes, as ours cannot write there then.
    disk.isForeign = true;
    looked.length = 0;
    expect([beside(), looks() > 5]).toEqual([['s-2'], true]);
  });

  it('do not count by a note that says nothing yet, which stays: its process runs', async () => {
    beside();
    const child = running();
    writeFileSync(join(kept(), `${child.pid}.claude-code.s-2`), '');
    for (const _ of [1, 2]) expect([beside(), notes()]).toEqual([[], ['s-2']]);
    writeFileSync(join(make('s-2'), 'held'), `${nameOf(child.pid as number)}\n`);
    expect(beside()).toEqual(['s-2']);
  });

  it('are found where nothing can be noted', () => {
    writeFileSync(kept(), 'a file in its place');
    expect(takeHold(make('s-2'))).toBe(true);
    for (const _ of [1, 2]) expect(beside()).toEqual(['s-2']);
    expect(readFileSync(kept(), 'utf8')).toBe('a file in its place');
  });

  it('are found on a full disk, before and after a look at every folder', () => {
    beside();
    disk.isFull = true;
    takeHold(make('s-2'));
    for (const _ of [1, 2]) expect([beside(), notes()]).toEqual([['s-2'], []]);
    disk.isFull = false;
    expect([beside(), notes()]).toEqual([['s-2'], ['s-2']]);
  });

  it.skipIf(isRoot)('are found where the notes are there and their list cannot be read', () => {
    takeHold(make('s-2'));
    beside();
    close(kept(), 0o300);
    for (const _ of [1, 2]) expect(beside()).toEqual(['s-2']);
  });

  it('are found by the next one where who keeps one could not be read', () => {
    writeFileSync(join(make('s-2'), 'held'), `${nameOf(running().pid as number)}\n`);
    const fails = () => {
      throw Object.assign(new Error('EIO'), { code: 'EIO' });
    };
    middle.before = [/^readFileSync .*s-2.held$/, fails];
    beside();
    expect(middle.before).toBeUndefined();
    for (const _ of [1, 2]) expect([beside(), notes()]).toEqual([['s-2'], ['s-2']]);
  });

  it.skipIf(isRoot)('go by their notes beside a folder that this user may not read', () => {
    ended(5);
    close(make('z-of-root'), 0);
    takeHold(make('s-2'));
    beside();
    looked.length = 0;
    expect([beside(), looks()]).toEqual([['s-2'], 0]);
  });

  it('are noted no more once somebody removed the folder', async () => {
    const child = running();
    writeFileSync(join(make('s-2'), 'held'), `${nameOf(child.pid as number)}\n`);
    beside();
    await end(child);
    dropMail(at('s-2'));
    expect(notes()).toEqual([]);
  });

  it('are not noted where nobody could take hold', () => {
    beside();
    expect(() => takeHold(at('gone'))).toThrow('ENOENT');
    expect(notes()).toEqual([]);
  });

  it('are noted again by who keeps them, when somebody removed the notes', () => {
    takeHold(at('s-1'));
    beside();
    for (const name of readdirSync(kept())) rmSync(join(kept(), name), { recursive: true });
    noteAgain(at('s-1'));
    noteAgain(make('s-2')); // nobody keeps that one
    expect(notes()).toEqual(['s-1']);
  });

  it('are looked for as before the notes with ONEBRAIN_MAIL_INDEX=0', () => {
    ended(5);
    beside();
    vi.stubEnv('ONEBRAIN_MAIL_INDEX', '0');
    writeFileSync(join(make('s-2'), 'held'), `${nameOf(running().pid as number)}\n`);
    age(8 * DAY, join(at('ended-1'), 'state'), at('ended-1'));
    looked.length = 0;
    expect(beside()).toEqual(['s-2']);
    sweepDue(home);
    expect([looks() > 5, existsSync(at('ended-1'))]).toEqual([true, false]);
  });

  it('leave no notes behind once messages are off', () => {
    const key = `obk_${'a'.repeat(43)}`;
    const url = 'http://127.0.0.1:1';
    saveDevice(home, { url, workspace: 'kenso', key, agentId: 'agent-1' });
    takeHold(at('s-1'));
    expect([beside('s-2'), notes()]).toEqual([['s-1'], ['s-1']]);
    letHoldGo(at('s-1'));
    forgetMail({ env: {}, home });
    expect(existsSync(dirname(root()))).toBe(false);
  });

  it.skipIf(isRoot)('put the folders aside too where a note cannot be removed', () => {
    const key = `obk_${'a'.repeat(43)}`;
    saveDevice(home, { url: 'http://127.0.0.1:1', workspace: 'kenso', key, agentId: 'agent-1' });
    ended(1);
    beside();
    close(kept(), 0o500);
    forgetMail({ env: {}, home });
    expect(existsSync(join(asideRoot(home), 'claude-code', 'ended-0'))).toBe(true);
    expect(existsSync(root())).toBe(false);
  });
});

describe('what a start takes away', () => {
  /** So much later. */
  const after = (ms: number) =>
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + ms }) && undefined;

  it('is a folder that got old since the last look at every one, with no look at the others', async () => {
    ended(20);
    const child = running();
    const [soon, kept_, later] = [make('soon'), make('kept'), make('later')];
    const pointers = [`.${child.pid}`, '.99999999'].map((name) => join(root(), name));
    const aside = join(asideRoot(home), 'claude-code', 'aside');
    mkdirSync(aside, { recursive: true });
    for (const file of [...pointers, join(soon, 'state')]) writeFileSync(file, '');
    writeFileSync(join(kept_, 'held'), `${nameOf(child.pid as number)}\n`);
    age(7 * DAY - 30 * MINUTE, ...pointers, join(soon, 'state'), soon, kept_, aside);
    age(7 * DAY - 90 * MINUTE, later);
    const there = () => [soon, ...pointers, aside, kept_, later].map((path) => existsSync(path));
    sweepDue(home);
    expect(there()).toEqual([true, true, true, true, true, true]);
    looked.length = 0;
    after(29 * MINUTE);
    sweepDue(home);
    expect(there()).toEqual([true, true, true, true, true, true]);
    // Its line is kept, or its Claude Code runs: those stay, however old they look.
    after(2 * MINUTE);
    sweepDue(home);
    expect(there()).toEqual([false, true, false, false, true, true]);
    expect(looks()).toBe(0);
    await end(child);
    sweepDue(home);
    expect(there()).toEqual([false, false, false, false, false, true]);
    // An hour after that look the next start looks at every folder again.
    after(65 * MINUTE);
    sweepDue(home);
    expect(existsSync(later)).toBe(false);
    expect(looks()).toBeGreaterThan(20);
  });

  it('is no folder that was written to since', () => {
    const dir = make('soon');
    writeFileSync(join(dir, 'state'), 'idle\n');
    age(7 * DAY - 30 * MINUTE, join(dir, 'state'), dir);
    sweepDue(home);
    after(31 * MINUTE);
    age(0, join(dir, 'state')); // the next prompt of a session that was resumed
    sweepDue(home);
    expect(existsSync(dir)).toBe(true);
  });

  it('is nothing outside the mail folders, whatever the list says', () => {
    const device = join(home, '.config/onebrain/device.json');
    writeFileSync(device, '{}');
    age(8 * DAY, device);
    sweepDue(home);
    const [all, old] = ['all', 'old'].map((name) => join(kept(), name)) as [string, string];
    const last = JSON.parse(readFileSync(old, 'utf8'));
    const due = ['device.json', 'mail/claude-code/../../device.json', 'mail/..', 7, '../x'];
    writeFileSync(old, JSON.stringify({ ...last, due }));
    sweepDue(home);
    expect(existsSync(device)).toBe(true);
    for (const text of ['', '{', 'null', '7', '{"mark":7,"at":"x","due":{}}']) {
      writeFileSync(all, text);
      expect(beside(), text).toEqual([]);
      writeFileSync(old, text);
      sweepDue(home);
      expect(JSON.parse(readFileSync(old, 'utf8')), text).toMatchObject({ due: [] });
    }
  });

  it.skipIf(isRoot)('ends at the first folder that cannot be removed, as before the notes', () => {
    const names = ['old-1', 'old-2', 'old-3', 'soon-1'];
    const fill = () => {
      for (const name of names) make(name);
      age(7 * DAY - 30 * MINUTE, at('soon-1'));
      age(8 * DAY, ...names.slice(0, 3).map(at));
      // Not removed yet, and no reason to end before it is that old.
      for (const name of ['old-2', 'soon-1']) close(at(name), 0);
    };
    const there = () => names.filter((name) => existsSync(at(name)));
    fill();
    expect(() => older.sweep()).toThrow('EACCES');
    const left = there();
    expect(left).toEqual(['old-2', 'old-3', 'soon-1']);
    for (const name of names) if (existsSync(at(name))) chmodSync(at(name), 0o700);
    fill();
    for (const _ of [1, 2]) expect(() => sweepDue(home)).toThrow('EACCES');
    expect(there()).toEqual(left);
    // And nothing of it reaches whoever asks for the folders that are kept.
    takeHold(make('s-2'));
    for (const _ of [1, 2]) expect(maybeKept(at('s-1'))).toEqual([at('s-2')]);
    chmodSync(at('old-2'), 0o700);
    age(8 * DAY, at('old-2'));
    sweepDue(home);
    expect(there()).toEqual(['soon-1']);
  });
});

describe.skipIf(process.platform === 'win32')('a session with a line', () => {
  let server: Awaited<ReturnType<typeof messagesServer>>;
  let stop = async () => {};
  const warned: string[] = [];
  beforeEach(async () => {
    warned.length = 0;
    server = await messagesServer();
    ({ home } = messagesHome());
    ended(50);
  });
  afterEach(async () => {
    await stop();
    await server.stop();
  });
  /** Its line is open. `stop` ends it. */
  async function start(session: string, look = 10_000, sweep = 0) {
    const over = new AbortController();
    const line = keepLine({
      env: { ...server.env(home), CLAUDE_CODE_SESSION_ID: session },
      home,
      cwd: home,
      signal: over.signal,
      warn: (code) => warned.push(code),
      waits: { first: 30, spread: 0, look, sweep },
    });
    stop = async () => {
      over.abort();
      await line.done;
      await vi.waitFor(() => expect(server.lines()).toEqual([]));
    };
    await vi.waitFor(() => expect(server.lines()).toHaveLength(1), { timeout: 10_000 });
  }
  /** For what a later look does, on a machine that is busy. */
  const long = { timeout: 10_000 };
  const ids = () => server.bodies('PUT agent-sessions').map(({ session }) => session);

  it('starts with no look at those before it, and finds one that has its id', async () => {
    await start('s-1');
    await stop();
    looked.length = 0;
    await start('s-2');
    await stop();
    expect(looks()).toBe(0);
    expect(new Set(ids())).toEqual(new Set(['s-1', 's-2']));
    // An older onebrain mcp went on from s-3 as s-4, in another window: the server knows it as s-3.
    older.start('s-4');
    writeFileSync(join(at('s-4'), SESSION), 's-3\n');
    await start('s-3');
    expect(ids()).not.toContain('s-3');
    expect(readCard(at('s-3'))?.address).toBe('n3w3');
  });

  it('is noted under its new name after a /clear, and not once another window has its folder', async () => {
    await start('s-1');
    beside();
    const input = { source: 'clear' };
    moved({ event: 'SessionStart', dir: at('s-2'), input }, home, String(process.ppid));
    await vi.waitFor(() => expect(notes()).toEqual(['s-2']));
    looked.length = 0;
    expect([beside(), looks()]).toEqual([['s-2'], 0]);
    // Somebody removed the notes: its next look writes its own again.
    rmSync(kept(), { recursive: true });
    writeFileSync(join(at('s-2'), 'state'), 'working\n');
    await vi.waitFor(() => expect(notes()).toEqual(['s-2']));
    const child = older.start('s-2');
    await vi.waitFor(() => expect(notes()).toEqual([]));
    beside();
    looked.length = 0;
    expect([beside(), looks()]).toEqual([['s-2'], 0]);
    expect(heldBy(at('s-2'))).toBe(child.pid);
  });

  /** An older one in another window that the server knows as a-before since a /clear. */
  function goesOn(child: ChildProcess, name = 'a-now') {
    const held = `${nameOf(child.pid as number)}\n`;
    writeFileSync(join(make(name), 'held'), held);
    writeFileSync(join(at(name), SESSION), 'a-before\n');
  }
  const idNow = () => readFileSync(join(at('a-before'), SESSION), 'utf8').trim();

  it.skipIf(isRoot)('has an id of its own beside a folder that cannot be removed', async () => {
    const bad = make('z-of-root');
    age(8 * DAY, bad);
    close(bad, 0);
    goesOn(running());
    await start('a-before');
    expect(readCard(at('a-before'))?.address).toBe('n3w3');
    expect(ids()).not.toContain('a-before');
    // Said once, and the line did not wait for it.
    expect(warned).toEqual(['message_line: EACCES']);
    expect(server.count('PUT agent-sessions')).toBe(1);
    expect(existsSync(bad)).toBe(true);
  });

  /** What a start finds, each with an older one that has its id. */
  const states: [string, (child: ChildProcess) => void][] = [
    ['with no notes yet', (child) => goesOn(child)],
    [
      'that goes by the notes',
      (child) => {
        goesOn(child);
        beside();
        sweepDue(home);
      },
    ],
    [
      'after the other one got another name',
      (child) => {
        goesOn(child, 'a-then');
        beside();
        sweepDue(home);
        renameSync(at('a-then'), at('a-now'));
      },
    ],
  ];
  it.each(states)(
    'has an id of its own whatever goes wrong with the notes and the sweep: a start %s',
    async (_, prepare) => {
      const child = running();
      let calls = 0;
      for (const toEnd of [false, true]) {
        for (let i = 0; ; i += 1) {
          rmSync(join(home, '.config/onebrain/mail'), { recursive: true, force: true });
          ended(2);
          age(8 * DAY, join(at('ended-1'), 'state'), at('ended-1'));
          prepare(child);
          Object.assign(fault, { at: i, toEnd, seen: 0 });
          await start('a-before');
          const { seen } = fault;
          fault.at = -1;
          const what = `call ${i}${toEnd ? ' and all after it' : ''}`;
          expect([what, readCard(at('a-before'))?.address, heldBy(at('a-before'))]).toEqual([
            what,
            'n3w3',
            process.pid,
          ]);
          await stop();
          if (seen <= i) break;
          calls += 1;
        }
      }
      expect(calls).toBeGreaterThan(25);
    },
    120_000,
  );

  it('gives its id up at its next look where an older one had it, and did not say so yet', async () => {
    beside();
    // It holds, and has not removed the mark: nobody who goes by the notes sees it.
    goesOn(running());
    age(1_000, join(at('a-now'), 'held'));
    await start('a-before', 500);
    expect(ids()).toEqual(['a-before']);
    older.sweep();
    await vi.waitFor(() => expect(readCard(at('a-before'))?.address).toBe('n3w3'), long);
    await vi.waitFor(() => expect(server.lines()).toEqual(['n3w3']), long);
    expect(idNow()).toBe(ids().at(-1));
    expect(readFileSync(join(at('a-before'), INTRO), 'utf8')).toContain('you are n3w3');
    expect(readFileSync(join(at('a-now'), SESSION), 'utf8')).toBe('a-before\n');
    // Nobody tells the server that the other one's session ended.
    expect(server.bodies('PUT agent-sessions').map(({ state }) => state)).not.toContain('ended');
  });

  it('looks after its folder where it cannot give its id up, and does that at the look after', async () => {
    beside();
    goesOn(running());
    age(1_000, join(at('a-now'), 'held'));
    await start('a-before', 500);
    older.sweep();
    let failed = 0;
    middle.before = [
      /^writeFileSync .*a-before.[\w-]+\.tmp$/,
      () => {
        failed = looked.length;
        throw new Error('ENOSPC');
      },
    ];
    await vi.waitFor(() => expect(failed).toBeGreaterThan(0), long);
    // It goes on with that look, and as who it was.
    const since = looked.slice(failed);
    expect(since).toContain(join(at('a-before'), 'state'));
    expect([ids(), server.lines()]).toEqual([['a-before'], ['k7f2']]);
    await vi.waitFor(() => expect(readCard(at('a-before'))?.address).toBe('n3w3'), long);
    expect(idNow()).toBe(ids().at(-1));
  });

  it('has its line before it looks for what is old, and does not where it ends first', async () => {
    age(8 * DAY, join(at('ended-1'), 'state'), at('ended-1'));
    await start('s-1', 10_000, 1_000);
    expect(existsSync(at('ended-1'))).toBe(true);
    await vi.waitFor(() => expect(existsSync(at('ended-1'))).toBe(false), long);
    await stop();
    age(8 * DAY, join(at('ended-2'), 'state'), at('ended-2'));
    rmSync(join(kept(), 'old'));
    await start('s-2', 10_000, 1_000);
    await stop();
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    expect(existsSync(at('ended-2'))).toBe(true);
  });

  it('keeps its id where one that came after it has not taken another one yet', async () => {
    // One that was killed had it before, and left its `held`.
    const killed = running();
    goesOn(killed, 'a-dead');
    await end(killed);
    beside();
    await start('a-before', 400);
    goesOn(running());
    older.sweep();
    const before = looked.length;
    await vi.waitFor(() => expect(notes()).toEqual(['a-before', 'a-dead', 'a-now']), long);
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(looked.length).toBeGreaterThan(before);
    expect([ids(), server.lines()]).toEqual([['a-before'], ['k7f2']]);
    // It asked twice, and does not go on with that.
    const asked = () => looked.filter((path) => path === `all of ${kept()}`).length;
    const so = asked();
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(asked()).toBe(so);
  });

  it.skipIf(isRoot)(
    'looks no more often than before the notes where they cannot be read',
    async () => {
      beside();
      close(kept(), 0);
      looked.length = 0;
      await start('s-1');
      // Before: two looks for its id, one for its sub-agents and one for what is old.
      expect(looks()).toBeLessThanOrEqual(4 * 51);
      expect(looked.filter((path) => path === `all of ${root()}`).length).toBeLessThanOrEqual(4);
    },
  );
});
