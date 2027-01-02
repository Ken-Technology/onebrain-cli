import { spawnSync } from 'node:child_process';
import fs, {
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
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULTS } from '../src/capture/settings.ts';
import {
  captureStatus,
  noteHook,
  readSessions,
  registerSession,
  type SessionState,
  updateSession,
} from '../src/capture/state.ts';
import { EACH_LOOK, type SendPart, syncSessions } from '../src/capture/sync.ts';
import { firstLineOf, hashOf } from '../src/capture/tail.ts';
import { sessionFile, type Target } from '../src/capture/target.ts';

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const DAY = 24 * 60 * MINUTE;
/** The target these senders run with. It is the device's, so a session noted without one goes too. */
const MINE: Target = { id: 'mine', device: true };
const LOCK = '.config/onebrain/capture-mine.lock';

type Sent = Omit<Parameters<SendPart>[0], 'content'> & { text: string; at: number };
type Answer = { status: number; retryAfter?: number };

let home = '';
/** The fake clock, in seconds since the test began, and what happens at which second. */
let start = 0;
let clock = 0;
let plan: { at: number; run: () => void }[] = [];
let sent: Sent[] = [];

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'onebrain-sync-'));
  start = Math.ceil(Date.now() / SECOND) * SECOND;
  clock = start;
  plan = [];
  sent = [];
});

const seconds = () => (clock - start) / SECOND;
const at = (second: number, run: () => void) => {
  plan.push({ at: start + second * SECOND, run });
  plan.sort((a, b) => a.at - b.at);
};
const pass = (ms: number) => {
  const until = clock + ms;
  while (plan[0] && plan[0].at <= until) {
    const next = plan.shift();
    if (!next) break;
    clock = Math.max(clock, next.at);
    next.run();
  }
  clock = until;
};

const pathOf = (id: string) => join(home, `${id}.jsonl`);
/** Writes to a transcript now, by the fake clock. */
const write = (id: string, text: string, how = appendFileSync) => {
  how(pathOf(id), text);
  utimesSync(pathOf(id), clock / 1000, clock / 1000);
};
const rewrite = (id: string, text: string) => write(id, text, writeFileSync);
const register = (id: string, more: Partial<SessionState> = {}) =>
  registerSession(home, {
    client: 'claude-code',
    sessionId: id,
    path: pathOf(id),
    cwd: '/work/app',
    private: false,
    ...more,
  });
const stateOf = (id: string) =>
  readSessions(home).find((one) => one.sessionId === id) as SessionState;
const line = (n: number | string) => `{"n":${JSON.stringify(n)}}\n`;

/** Runs the sender to its end. `answer` is what the server says to each part: 201 by default. */
const sync = (
  answer: (part: Sent) => Answer | Promise<Answer> = () => ({ status: 201 }),
  more: Partial<Parameters<typeof syncSessions>[0]> = {},
) =>
  syncSessions({
    home,
    target: () => MINE,
    send: async ({ content, ...part }) => {
      const one = { ...part, text: Buffer.from(content).toString(), at: seconds() };
      sent.push(one);
      const { status, retryAfter = null } = await answer(one);
      return { status, retryAfter };
    },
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
    sleep: async (ms) => pass(ms),
    ...more,
  });
const offline = () => Promise.reject(new TypeError('fetch failed'));
const refsAndTexts = () => sent.map((part) => [part.ref, part.text]);

describe('parts', () => {
  it('sends each part under its own ref, a Codex one with the head of its session', async () => {
    const head = `${JSON.stringify({ type: 'session_meta', payload: { id: 'x' } })}\n`;
    const long = `{"text":"${'é'.repeat(1_400_000)}"}\n`; // 2.8 MB: two never fit one part
    register('x', { client: 'codex', ended: true });
    write('x', head + long + long + long);
    expect(await sync()).toEqual({ sent: 3, stopped: null });
    expect(sent.map((part) => part.ref)).toEqual(['codex:x', 'codex:x#part-2', 'codex:x#part-3']);
    expect(sent.map((part) => part.text === head + long)).toEqual([true, true, true]);
    expect(stateOf('x')).toMatchObject({ parts: 3, offset: statSync(pathOf('x')).size });
  });

  it('keeps a part with its head at 4,000,000 bytes', async () => {
    const head = `${JSON.stringify({ type: 'session_meta', payload: { id: 'x' } })}\n`;
    const row = `${'1'.repeat(99)}\n`;
    register('x', { client: 'codex', ended: true });
    write('x', head + row.repeat(100_000));
    await sync();
    expect(Math.max(...sent.map((part) => part.text.length))).toBeLessThanOrEqual(4_000_000);
    const [first, ...others] = sent.map((part) => part.text);
    expect(others.every((text) => text.startsWith(head))).toBe(true);
    const whole = [first, ...others.map((text) => text.slice(head.length))].join('');
    expect(whole === head + row.repeat(100_000)).toBe(true);
  });

  it('slims, then masks, and sends what only its person may see as private', async () => {
    const head = `{"type":"session_meta","payload":{"url":"secret"}}\n`;
    register('x', { client: 'codex', private: true, ended: true });
    write('x', `${head}{"noise":"SECRET"}\n`);
    const slim = (client: string, bytes: Uint8Array) =>
      Buffer.from(
        Buffer.from(bytes)
          .toString()
          .replace(/.*noise.*\n/, `{"by":"${client} secret"}\n`),
      );
    const mask = (text: string) => text.replaceAll('secret', '***');
    await sync(undefined, { slim, mask });
    register('x', { client: 'codex', ended: true });
    write('x', line(3));
    await sync(undefined, { slim, mask });
    const masked = '{"type":"session_meta","payload":{"url":"***"}}\n';
    expect(refsAndTexts()).toEqual([
      ['codex:x', `${masked}{"by":"codex ***"}\n`],
      ['codex:x#part-2', masked + line(3)], // the head has its secrets masked too
    ]);
    expect(sent[0]).toMatchObject({ private: true, cwd: '/work/app' });
    expect(sent[1]?.private).toBe(true);
    expect(sent[0]?.occurredAt).toBe(new Date(start).toISOString());
  });

  it('sends nothing for a part that holds nothing, and goes on after it', async () => {
    register('a', { ended: true });
    write('a', '{"noise":1}\n\n');
    const slim = (_client: string, bytes: Uint8Array) =>
      Buffer.from(Buffer.from(bytes).toString().replaceAll('{"noise":1}', ''));
    expect(await sync(undefined, { slim })).toEqual({ sent: 0, stopped: null });
    expect(stateOf('a')).toMatchObject({ offset: 13, parts: 0 });
    write('a', line(1));
    await sync(undefined, { slim });
    expect(refsAndTexts()).toEqual([['claude-code:a', line(1)]]);
  });

  it('parks a session that cannot be slimmed or masked, and never sends it as it is', async () => {
    register('a', { ended: true });
    register('b', { ended: true });
    write('a', line('odd'));
    write('b', line('fine'));
    const mask = (text: string) => {
      if (text.includes('odd')) throw new Error('cannot read "odd"');
      return text;
    };
    at(10 * 60, () => rmSync(pathOf('a')));
    await sync(undefined, { mask });
    expect(refsAndTexts()).toEqual([['claude-code:b', line('fine')]]);
    expect(stateOf('a')).toMatchObject({ offset: 0, failures: 1, lastCode: 'error' });
    expect(readFileSync(join(home, '.config/onebrain/capture.log'), 'utf8')).not.toContain('odd');
  });
});

describe('when a part goes', () => {
  it('waits until the transcript rested for 30 seconds', async () => {
    register('a');
    write('a', line(1));
    at(20, () => write('a', line(2)));
    await sync();
    expect(sent.map((part) => [part.at, part.text])).toEqual([[50, line(1) + line(2)]]);
  });

  it('sends after 180 seconds while the transcript keeps changing', async () => {
    register('a');
    const all = Array.from({ length: 41 }, (_, n) => n);
    for (const n of all) at(n * 10, () => write('a', line(n)));
    await sync();
    expect(sent.map((part) => part.at)).toEqual([180, 370, 430]); // from 0, 190 and 380 on
    expect(sent.map((part) => part.text).join('')).toBe(all.map(line).join(''));
  });

  it('counts those 180 seconds on after the sender started again', async () => {
    register('a');
    write('a', line(1));
    updateSession(home, pathOf('a'), { unsentSince: new Date(start - 179 * SECOND).toISOString() });
    await sync();
    expect(sent[0]?.at).toBe(1);
  });

  it('sends at once when the session ended, its last line without a line end too', async () => {
    register('a');
    write('a', line(1) + line(2).trim());
    at(7, () => register('a', { ended: true }));
    await sync();
    expect(sent.map((part) => [part.at, part.text])).toEqual([[10, line(1) + line(2).trim()]]);
  });

  it('finds a session registered while it runs, and ends 60 seconds after the last change', async () => {
    register('a', { ended: true });
    write('a', line(1));
    at(41, () => {
      register('b', { ended: true });
      write('b', line(2));
    });
    await sync();
    expect(sent.map((part) => part.at)).toEqual([0, 45]);
    expect(seconds()).toBeGreaterThanOrEqual(101);
    expect(seconds()).toBeLessThanOrEqual(106);
    expect(existsSync(join(home, LOCK))).toBe(false);
  });

  it('reads the state of a session at rest once, however often it looks', async () => {
    const folder = join(home, '.config/onebrain/sessions');
    for (const id of ['a', 'b', 'c']) {
      write(id, line(1));
      register(id);
      updateSession(home, pathOf(id), { offset: line(1).length, parts: 1 });
    }
    const states = readdirSync(folder).map((name) => join(folder, name));
    for (const file of states) utimesSync(file, start / 1000 - 60, start / 1000 - 60);
    const read = vi.spyOn(fs, 'readFileSync');
    syncBuiltinESMExports();
    try {
      await sync();
      const files = read.mock.calls.map(([file]) => file);
      expect(files.filter((file) => states.includes(String(file))).sort()).toEqual(states.sort());
    } finally {
      read.mockRestore();
      syncBuiltinESMExports();
    }
    expect(seconds()).toBeGreaterThanOrEqual(60);
  });

  it('ends when a state file does not say when its session was registered', async () => {
    register('a', { ended: true });
    write('a', line(1));
    updateSession(home, pathOf('a'), { registeredAt: undefined });
    const sleep = async (ms: number) => {
      if (seconds() > 10 * 60) throw new Error('it never ends');
      pass(ms);
    };
    expect(await sync(undefined, { sleep })).toEqual({ sent: 1, stopped: null });
  });

  it('ends when nothing is left, and does not wait for half a line', async () => {
    register('a');
    write('a', '{"n":');
    expect(await sync()).toEqual({ sent: 0, stopped: null });
    expect(seconds()).toBe(60);
  });
});

describe('a sender that holds a line for the next prompt', () => {
  const MINUTES = 60;
  let holds = true;
  let looks: number[] = [];
  /** How often it held on, at which second, and that nothing was read of a session then. */
  const held = () => {
    holds = true;
    looks = [];
    return {
      beside: () => ({
        end: () => {},
        holds: () => {
          looks.push(seconds());
          return holds;
        },
      }),
    };
  };

  it('ends 30 minutes after the last change, and looks once a minute until then', async () => {
    register('a', { ended: true });
    write('a', line(1));
    expect(await sync(undefined, held())).toEqual({ sent: 1, stopped: null });
    expect(seconds()).toBeGreaterThanOrEqual(30 * MINUTES);
    expect(seconds()).toBeLessThan(31 * MINUTES);
    expect(looks[0]).toBeLessThanOrEqual(65);
    expect(looks).toHaveLength(29);
    expect(existsSync(join(home, LOCK))).toBe(false);
  });

  it('sends what a hook notes meanwhile, and stays 30 minutes from then', async () => {
    register('a', { ended: true });
    write('a', line(1));
    at(10 * MINUTES + 30, () => {
      write('b', line(2));
      register('b', { ended: true });
    });
    expect(await sync(undefined, held())).toEqual({ sent: 2, stopped: null });
    // The clock of this test moves in steps of the sender's waits. A hook wakes a real one at once.
    expect(sent[1]?.at).toBeLessThanOrEqual(12 * MINUTES);
    expect(seconds()).toBeGreaterThanOrEqual(40 * MINUTES);
    expect(seconds()).toBeLessThan(42 * MINUTES);
  });

  it('looks at the sessions once more before it ends: a long turn runs no hook', async () => {
    register('a');
    write('a', line(1));
    at(25 * MINUTES, () => write('a', line(2)));
    expect(await sync(undefined, held())).toEqual({ sent: 2, stopped: null });
    expect(sent[1]?.at).toBeLessThanOrEqual(31 * MINUTES);
    expect(seconds()).toBeGreaterThanOrEqual(55 * MINUTES);
  });

  it('ends at once when it holds nothing, lost its lock, or has something to send elsewhere', async () => {
    const first = held();
    holds = false;
    await sync(undefined, first);
    expect(seconds()).toBeLessThanOrEqual(65);
    expect(looks).toHaveLength(1);

    const began = seconds();
    at(began + 5 * MINUTES, () => {
      holds = false;
    });
    await sync(undefined, held());
    expect(seconds() - began).toBeLessThanOrEqual(7 * MINUTES);

    const from = seconds();
    at(from + 5 * MINUTES, () => rmSync(join(home, LOCK)));
    await sync(undefined, held());
    expect(seconds() - from).toBeLessThanOrEqual(7 * MINUTES);

    const again = seconds();
    const OTHER: Target = { id: 'other', device: false };
    const locks: string[] = [];
    await sync(undefined, {
      ...held(),
      target: () => {
        const now = seconds() - again < 5 * MINUTES ? MINE : OTHER;
        if (locks.at(-1) !== now.id) locks.push(now.id);
        return now;
      },
    });
    expect(locks).toEqual(['mine', 'other']);
    expect(seconds() - again).toBeGreaterThanOrEqual(30 * MINUTES);
  });
});

describe('failures', () => {
  it('waits as long as Retry-After says, then sends the same part again', async () => {
    register('a', { ended: true });
    write('a', line(1));
    at(3, () => write('a', line(2)));
    await sync(() => (sent.length === 1 ? { status: 503, retryAfter: 17 } : { status: 201 }));
    expect(sent.map((part) => [part.at, part.ref, part.text])).toEqual([
      [0, 'claude-code:a', line(1)],
      [17, 'claude-code:a', line(1)],
      [17, 'claude-code:a#part-2', line(2)],
    ]);
  });

  it.each([408, 429, 500, 502])(
    'sends again after 2, 4, 8 ... 60 seconds on %i',
    async (status) => {
      register('a', { ended: true });
      write('a', line(1));
      await sync(() => ({ status: sent.length < 9 ? status : 200 }));
      const times = sent.map((part) => part.at);
      expect(times.slice(1).map((time, i) => time - (times[i] ?? 0))).toEqual([
        2, 4, 8, 16, 32, 60, 60, 60,
      ]);
      expect(stateOf('a')).toMatchObject({ failures: 0, retryAt: null, lastCode: null, parts: 1 });
    },
  );

  it('loses nothing and sends nothing under a new ref when it is offline for ten minutes', async () => {
    register('a');
    for (let n = 0; n < 60; n++) at(n * 10, () => write('a', line(n)));
    await sync(() => (seconds() < 10 * 60 ? offline() : { status: 201 }));
    const stored = sent.filter((part) => part.at >= 10 * 60);
    expect(stored.map((part) => part.text).join('')).toBe(
      Array.from({ length: 60 }, (_, n) => line(n)).join(''),
    );
    expect(stored.map((part) => part.ref)).toEqual(['claude-code:a', 'claude-code:a#part-2']);
    const tried = sent.filter((part) => part.at < 10 * 60);
    expect(tried.length).toBeGreaterThan(5);
    for (const part of tried)
      expect([part.ref, part.text]).toEqual([stored[0]?.ref, stored[0]?.text]);
  });

  it('asks a server that is down once at a time, whatever the number of sessions', async () => {
    for (let n = 0; n < 20; n++) {
      register(`s${n}`, { ended: true });
      write(`s${n}`, line(n));
    }
    await sync(() => (seconds() < 120 ? offline() : { status: 201 }));
    expect(sent.filter((part) => part.at < 120).map((part) => part.at)).toEqual([
      0, 2, 6, 14, 30, 62,
    ]);
    expect(captureStatus(home).waiting).toBe(0);
  });

  it.each([401, 404])('stops on %i, keeps every state and says so', async (status) => {
    register('a', { ended: true });
    register('b', { ended: true });
    write('a', line(1));
    write('b', line(2));
    expect(await sync(() => ({ status }))).toEqual({ sent: 0, stopped: String(status) });
    expect(sent).toHaveLength(1);
    expect(captureStatus(home)).toEqual({
      lastSentAt: null,
      waiting: 2,
      skipped: 0,
      stopped: String(status),
      automated: 0,
      automatedBySdk: 0,
      leftOut: [],
      unclear: [],
      off: false,
    });
    // Signed in again: the next sender goes on, and the status is well again.
    expect(await sync()).toEqual({ sent: 2, stopped: null });
    expect(captureStatus(home)).toMatchObject({ waiting: 0, stopped: null });
  });

  it.each([400, 409])('parks a session on %i and sends the others', async (status) => {
    register('a', { ended: true });
    register('b', { ended: true });
    write('a', line('refused'));
    write('b', line(1));
    at(30, () => write('b', line(2)));
    const result = await sync((part) => ({ status: part.text.includes('refused') ? status : 201 }));
    expect(result).toEqual({ sent: 2, stopped: String(status) });
    const of = (id: string) => sent.filter((part) => part.ref.startsWith(`claude-code:${id}`));
    expect(of('b').map((part) => part.text)).toEqual([line(1), line(2)]);
    // After 20 minutes and after 40 more, then the hour of only failures is over.
    expect(of('a').map((part) => [part.ref, part.at / 60])).toEqual([
      ['claude-code:a', 0],
      ['claude-code:a', 20],
      ['claude-code:a', 60],
    ]);
    expect(stateOf('a')).toMatchObject({ offset: 0, parts: 0, lastCode: String(status) });
  });

  it('parks a session on 403 for a day, says why, and sends the others', async () => {
    // As the server answers a key that may not hold a private session.
    register('own', { private: true, ended: true });
    register('b', { ended: true });
    write('own', line(1));
    write('b', line(2));
    at(30, () => write('b', line(3)));
    const answer = (part: Sent) => ({ status: part.private ? 403 : 201 });
    expect(await sync(answer)).toEqual({ sent: 2, stopped: '403' });
    const refs = () => sent.map((part) => part.ref);
    expect(refs().sort()).toEqual(['claude-code:b', 'claude-code:b#part-2', 'claude-code:own']);
    expect(captureStatus(home)).toMatchObject({ waiting: 1, stopped: null });
    const log = readFileSync(join(home, '.config/onebrain/capture.log'), 'utf8');
    expect(log).toContain('claude-code:own 8 bytes: 403, not allowed, again in 86400 s\n');
    clock = Date.parse(stateOf('own').retryAt ?? '') - 1;
    sent = [];
    await sync(answer, { sleep: () => Promise.reject(new Error('died')) }).catch(() => {});
    expect(sent).toEqual([]);
    clock += 1;
    expect(await sync()).toEqual({ sent: 1, stopped: null });
  });

  it('doubles the wait of a parked session up to a day, over every sender', async () => {
    register('a', { ended: true });
    write('a', line('refused'));
    const waits: number[] = [];
    for (let n = 0; n < 9; n++) {
      // Each sender tries once and dies: what it knew is in the state file alone.
      const before = sent.length;
      await sync(() => ({ status: 400 }), {
        sleep: () => Promise.reject(new Error('died')),
      }).catch(() => {});
      expect(sent).toHaveLength(before + 1);
      const retryAt = Date.parse(stateOf('a').retryAt ?? '');
      waits.push((retryAt - clock) / MINUTE);
      clock = retryAt - 1;
      await sync(undefined, { sleep: () => Promise.reject(new Error('died')) }).catch(() => {});
      expect(sent).toHaveLength(before + 1); // not a moment early
      clock = retryAt;
    }
    expect(waits).toEqual([20, 40, 80, 160, 320, 640, 1280, 1440, 1440]);
    expect(await sync()).toEqual({ sent: 1, stopped: null });
  });

  it('ends after an hour of only failures, and the next one goes on', async () => {
    register('a', { ended: true });
    write('a', line(1));
    expect(await sync(offline)).toEqual({ sent: 0, stopped: 'network' });
    expect(seconds()).toBeGreaterThanOrEqual(3600);
    expect(seconds()).toBeLessThan(3700);
    expect(captureStatus(home)).toMatchObject({ waiting: 1, stopped: null });
    pass(MINUTE);
    expect(await sync()).toEqual({ sent: 1, stopped: null });
  });
});

describe('a part the server refuses for what it holds', () => {
  const lines = Array.from({ length: 40 }, (_, n) => line(n === 17 ? 'refused' : n));
  const others = lines.filter((text) => !text.includes('refused')).join('');
  const refusing = (status: number) => (part: Sent) => ({
    status: part.text.includes('refused') ? status : 201,
  });
  /** What the server took, in order. */
  let stored: Sent[] = [];
  const storing = (answer: (part: Sent) => Answer) => (part: Sent) => {
    const given = answer(part);
    if (given.status === 201) stored.push(part);
    return given;
  };
  /** Senders, one after the other, until nothing waits. */
  const syncAll = async (answer: (part: Sent) => Answer) => {
    for (let n = 0; n < 20 && captureStatus(home).waiting > 0; n++) {
      await sync(storing(answer));
      pass(10 * SECOND);
    }
  };
  const log = () => readFileSync(join(home, '.config/onebrain/capture.log'), 'utf8');

  beforeEach(() => {
    stored = [];
  });

  it.each([413, 422])(
    'leaves out one line refused with %i and sends the others',
    async (status) => {
      register('a', { ended: true });
      write('a', lines.join(''));
      await syncAll(refusing(status));
      expect(stored.map((part) => part.text).join('')).toBe(others);
      expect(stored.map((part) => part.ref)).toEqual(
        stored.map((_, n) => (n === 0 ? 'claude-code:a' : `claude-code:a#part-${n + 1}`)),
      );
      expect(captureStatus(home)).toMatchObject({ waiting: 0, skipped: 1 });
      // A size is refused at once; a text the third time, after 20 minutes and 40 more.
      const whole = sent.filter((part) => part.text === lines.join(''));
      expect(whole).toHaveLength(status === 413 ? 1 : 3);
      expect(sent.length).toBeLessThan(20); // cut in half each time, not line by line
      expect(log()).toMatch(new RegExp(`: ${status}, skipped a line of 16 bytes\\n`));
      expect(log()).not.toContain('refused');
      // It is done with that part: what comes later goes as ever.
      write('a', line('later'));
      await syncAll(refusing(status));
      expect(stored.at(-1)?.text).toBe(line('later'));
      expect(captureStatus(home).skipped).toBe(1);
    },
  );

  it('gets every line to a server that takes less at a time', async () => {
    register('a', { ended: true });
    write('a', lines.join(''));
    await syncAll((part) => ({ status: part.text.length > 60 ? 413 : 201 }));
    expect(stored.map((part) => part.text).join('')).toBe(lines.join(''));
    expect(captureStatus(home).skipped).toBe(0);
  });

  it('cuts a part only after three 422 in a row', async () => {
    register('a', { ended: true });
    write('a', line(1) + line(2));
    const answers = [422, 422, 503, 422, 400, 422, 422, 422];
    await syncAll(() => ({ status: answers[sent.length - 1] ?? 201 }));
    expect(sent.map((part) => part.text)).toEqual([
      ...answers.map(() => line(1) + line(2)),
      line(1),
      line(2),
    ]);
  });

  it.each([0, 400, 401, 403, 429, 503])(
    'never leaves out a line on %i, however often it comes',
    async (status) => {
      register('a', { ended: true });
      write('a', line(1));
      while (sent.length < 6 && captureStatus(home).waiting > 0) {
        await sync(() => (status === 0 ? offline() : { status }));
        pass(DAY);
      }
      expect(stateOf('a')).toMatchObject({ offset: 0, parts: 0 });
      expect(captureStatus(home)).toMatchObject({ waiting: 1, skipped: 0 });
      sent = [];
      await sync();
      expect(refsAndTexts()).toEqual([['claude-code:a', line(1)]]);
    },
  );

  it('sends the same half again when the sender died before it noted the answer', async () => {
    register('a', { ended: true });
    write('a', line(1) + line(2) + line(3) + line(4));
    void sync(() => (sent.length === 1 ? { status: 413 } : new Promise<Answer>(() => {})));
    await expect.poll(() => sent.length).toBe(2);
    rmSync(join(home, LOCK));
    write('a', line(5));
    await sync();
    expect(refsAndTexts().slice(1)).toEqual([
      ['claude-code:a', line(1) + line(2)],
      ['claude-code:a', line(1) + line(2)],
      ['claude-code:a#part-2', line(3) + line(4)],
      ['claude-code:a#part-3', line(5)],
    ]);
  });

  it('puts a first line that was left out in front of no other part', async () => {
    const head = `${JSON.stringify({ type: 'session_meta', payload: { id: 'refused' } })}\n`;
    register('x', { client: 'codex', ended: true });
    write('x', head + line(1) + line(2));
    await syncAll(refusing(413));
    write('x', line(3));
    await syncAll(refusing(413));
    expect(stored.map((part) => part.text).join('')).toBe(line(1) + line(2) + line(3));
    expect(captureStatus(home)).toMatchObject({ waiting: 0, skipped: 1 });
    // Written anew, it is another transcript, with a head of its own.
    const other = head.replace('refused', 'fine');
    rewrite('x', other + line(4));
    await sync(storing(refusing(413)));
    write('x', line(5));
    await syncAll(refusing(413));
    expect(stored.slice(-2).map((part) => part.text)).toEqual([other + line(4), other + line(5)]);
    expect(captureStatus(home).skipped).toBe(0);
  });
});

describe('one sender, that may die', () => {
  const lock = () => join(home, LOCK);
  const never = new Promise<Answer>(() => {});
  const deadPid = () => spawnSync(process.execPath, ['-e', '']).pid;

  it('sends the same bytes under the same ref when it died before it noted the answer', async () => {
    register('a', { ended: true });
    write('a', line(1));
    void sync(() => never); // the server took the part; this sender never hears of it
    await expect.poll(() => sent.length).toBe(1);
    writeFileSync(lock(), JSON.stringify({ pid: deadPid(), started: 'then' }));
    write('a', line(2)); // the transcript went on
    expect(await sync(() => ({ status: sent.length === 2 ? 200 : 201 }))).toEqual({
      sent: 2,
      stopped: null,
    });
    expect(refsAndTexts()).toEqual([
      ['claude-code:a', line(1)],
      ['claude-code:a', line(1)],
      ['claude-code:a#part-2', line(2)],
    ]);
  });

  it('leaves the work to a sender that is at it', async () => {
    register('a', { ended: true });
    write('a', line(1));
    const results = await Promise.all([sync(), sync()]);
    expect(results).toEqual([
      { sent: 1, stopped: null },
      { sent: 0, stopped: null },
    ]);
    expect(sent).toHaveLength(1);
  });

  it('stops when another sender has its lock', async () => {
    register('a', { ended: true });
    register('b', { ended: true });
    write('a', line(1));
    write('b', line(2));
    const other = JSON.stringify({ pid: process.pid, started: null });
    const result = await sync(() => {
      writeFileSync(lock(), other);
      return { status: 201 };
    });
    expect(result).toEqual({ sent: 1, stopped: null });
    expect(sent).toHaveLength(1);
    expect(readFileSync(lock(), 'utf8')).toBe(other);
  });

  it('shows that it lives while it only waits, so that another machine leaves its lock', async () => {
    register('a');
    write('a', line(1)); // due once it rested, and the server cannot be reached for a while
    const old = () => new Date(Date.now() - 5 * MINUTE);
    const ages: number[] = [];
    for (let second = 2; second < 240; second += 6) {
      at(second, () => {
        ages.push(Date.now() - statSync(lock()).mtimeMs);
        utimesSync(lock(), old(), old());
      });
    }
    await sync(() => (seconds() < 150 ? offline() : { status: 201 }));
    expect(sent.at(-1)?.at).toBeGreaterThanOrEqual(150);
    // It looks every 5 seconds, so each time the lock was made to look old it is new again.
    expect(ages.length).toBeGreaterThan(20);
    expect(Math.max(...ages.slice(1, 20))).toBeLessThan(MINUTE);
  });

  it('goes on when a session was registered while it let go of its lock', async () => {
    // Registered after the last look, before the release: the hook's own sender found the lock
    // held and left, so this one has to see the session.
    let late = true;
    const now = () => {
      if (late && seconds() >= 60) {
        late = false;
        register('a', { ended: true });
        write('a', line(1));
      }
      return clock;
    };
    expect(await sync(undefined, { now })).toEqual({ sent: 1, stopped: null });
  });

  it('sees that the session was made private while its part was being masked', async () => {
    register('a', { ended: true });
    write('a', line(1));
    const mask = (text: string) => {
      register('a', { private: true, ended: true });
      return text;
    };
    await sync(undefined, { mask });
    expect(sent.map((part) => part.private)).toEqual([true]);
  });

  it('sends a part to its person alone once the session was made private', async () => {
    register('a', { ended: true });
    write('a', line(1));
    await sync(() => {
      if (sent.length > 1) return { status: 201 };
      register('a', { private: true, ended: true });
      return { status: 503 };
    });
    expect(sent.map((part) => part.private)).toEqual([false, true]);
    expect(stateOf('a')).toMatchObject({ private: true, parts: 1 });
  });
});

describe('one sender per target', () => {
  const OTHER: Target = { id: 'other', device: false };
  const as = (target: Target) => ({ target: () => target });

  it('sends only the sessions of its own target, beside the sender of another', async () => {
    register('a', { target: 'mine', ended: true });
    register('b', { target: 'other', ended: true });
    write('a', line(1));
    write('b', line(2));
    const before = stateOf('b');
    expect(await sync()).toEqual({ sent: 1, stopped: null });
    expect(sent.map(({ ref, target }) => [ref, target])).toEqual([['claude-code:a', 'mine']]);
    expect(stateOf('b')).toEqual(before); // left alone
    write('a', line(3));
    sent = [];
    expect(await Promise.all([sync(), sync(undefined, as(OTHER))])).toEqual([
      { sent: 1, stopped: null },
      { sent: 1, stopped: null },
    ]);
    expect(sent.map(({ ref, target }) => [ref, target]).sort()).toEqual([
      ['claude-code:a#part-2', 'mine'],
      ['claude-code:b', 'other'],
    ]);
  });

  it('looks for a minute more after a hook of its own target, and rests on for what others write', async () => {
    register('a', { target: 'mine', ended: true });
    write('a', line(1));
    const looks: number[] = [];
    const sleep = async (ms: number, atRest = false) => {
      if (!atRest) looks.push(seconds());
      pass(ms);
    };
    // Another sender of this machine is at work, and its hooks run.
    for (let n = 0; n < 8; n++) {
      at(200 + n * 60, () => register('b', { target: 'other' }));
      at(230 + n * 60, () => updateSession(home, pathOf('b'), { parts: n }));
    }
    at(900, () => register('a', { target: 'mine', ended: true }));
    at(945, () => write('a', line(2)));
    await sync(undefined, { sleep, beside: () => ({ end: () => {}, holds: () => true }) });
    expect(looks.filter((second) => second >= 70 && second < 900)).toEqual([]);
    expect(sent.map(({ text }) => text)).toEqual([line(1), line(2)]);
    expect(sent[1]?.at).toBeLessThan(960);
    // The 30 minutes begin anew too.
    expect(seconds()).toBeGreaterThanOrEqual(945 + 30 * 60);
    expect(seconds()).toBeLessThan(945 + 32 * 60);
  });

  it("sends a session noted before there were targets with the device's key only", async () => {
    register('a', { ended: true });
    write('a', line(1));
    expect(await sync(undefined, as(OTHER))).toEqual({ sent: 0, stopped: null });
    expect(await sync()).toEqual({ sent: 1, stopped: null });
    expect(stateOf('a').target).toBe('mine'); // and it stays with that one
  });

  it("goes where the session's last hook pointed, though that hook ran while a part was masked", async () => {
    register('a', { target: 'mine', ended: true });
    write('a', line(1));
    const mask = (text: string) => {
      register('a', { target: 'other', ended: true });
      return text;
    };
    expect(await sync(undefined, { mask })).toEqual({ sent: 0, stopped: null });
    expect(await sync(undefined, as(OTHER))).toEqual({ sent: 1, stopped: null });
    expect(sent.map(({ target }) => target)).toEqual(['other']);
  });

  it('goes over to the new target when somebody else signs in while it runs', async () => {
    register('a', { target: 'mine', ended: true });
    register('b', { target: 'other', ended: true });
    write('a', line(1));
    write('b', line(2));
    at(20, () => write('a', line(3)));
    const target = () => (seconds() < 10 ? MINE : OTHER);
    expect(await sync(undefined, { target })).toEqual({ sent: 2, stopped: null });
    expect(sent.map((part) => [part.target, part.text])).toEqual([
      ['mine', line(1)],
      ['other', line(2)],
    ]);
    expect(captureStatus(home).waiting).toBe(1);
  });

  it("forgets another target's session once its transcript is gone for 7 days", async () => {
    register('b', { target: 'other', ended: true });
    await sync();
    pass(8 * DAY);
    await sync();
    expect(readSessions(home)).toEqual([]);
  });
});

describe('a machine that knows many sessions', () => {
  const partsOf = (id: string) => sent.filter(({ ref }) => ref.startsWith(`claude-code:${id}`));
  const timesOf = (id: string) => partsOf(id).map((part) => part.at);
  /** A session whose hook runs every 10 seconds, and that says nothing: the sender looks every 5 for as long. */
  const busyFor = (secondsLong: number) => {
    const hook = () => register('live', { target: 'mine', ended: true });
    write('live', line(0));
    hook();
    updateSession(home, pathOf('live'), { offset: line(0).length, parts: 1 });
    for (let second = 10; second <= secondsLong; second += 10) at(second, hook);
  };
  /** One of which all was sent. Nobody noted when, so its first line is looked at to know that it is the same. */
  const atRest = (id: string, more: Partial<SessionState> = {}) => {
    write(id, line(1));
    register(id, { target: 'mine', ended: true });
    const firstLine = hashOf(firstLineOf(pathOf(id)));
    updateSession(home, pathOf(id), { offset: line(1).length, parts: 1, firstLine, ...more });
    // Noted a while ago: a state file that is only just written is read twice.
    const before = Date.now() / 1000 - 60;
    utimesSync(sessionFile(home, pathOf(id)), before, before);
  };
  /** Runs the sender, and says how often it looked, and how often it did `what` with each file. */
  const counted = async (what: 'statSync' | 'openSync', more: Parameters<typeof sync>[1] = {}) => {
    let looks = 0;
    const sleep = async (ms: number) => {
      looks += 1;
      pass(ms);
    };
    const spy = vi.spyOn(fs, what);
    syncBuiltinESMExports();
    try {
      await sync(undefined, { sleep, ...more });
      const files = spy.mock.calls.map(([file]) => String(file));
      return { looks, times: (path: string) => files.filter((file) => file === path).length };
    } finally {
      spy.mockRestore();
      syncBuiltinESMExports();
    }
  };
  /** Runs the sender on a disk whose change time of session a's transcript never moves, as within one tick of it. */
  const syncInOneTick = async () => {
    const { statSync: stat } = fs;
    vi.spyOn(fs, 'statSync').mockImplementation(((path: string, options?: never) => {
      const file = stat(path, options);
      return file && path === pathOf('a') ? Object.assign(file, { ctimeMs: 1 }) : file;
    }) as never);
    syncBuiltinESMExports();
    try {
      await sync();
    } finally {
      vi.restoreAllMocks();
      syncBuiltinESMExports();
    }
  };
  const LINUX = process.platform === 'linux';
  /** Longer than a tick of the disk's clock. */
  const tick = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);

  it('asks each transcript at each look, and a state file only when it changed', async () => {
    const rested = Array.from({ length: 20 }, (_, n) => `r${n}`);
    for (const id of rested) atRest(id);
    busyFor(5 * 60);
    const { looks, times } = await counted('statSync');
    expect(looks).toBeGreaterThan(60);
    for (const id of rested) {
      expect(times(pathOf(id))).toBeGreaterThanOrEqual(looks);
      // Once a minute all the same. Another system than Linux is not trusted to tell of it in time.
      const state = times(sessionFile(home, pathOf(id)));
      if (LINUX) expect(state).toBeLessThanOrEqual(12);
      else expect(state).toBeGreaterThanOrEqual(looks);
    }
  });

  it('opens a transcript at rest once, and not at each look', async () => {
    atRest('a');
    busyFor(5 * 60);
    const { looks, times } = await counted('openSync');
    expect(looks).toBeGreaterThan(60);
    expect(times(pathOf('a'))).toBeLessThanOrEqual(4);
    expect(sent).toEqual([]);
  });

  it('does both at each look while the file that asks for it is there', async () => {
    atRest('a');
    busyFor(5 * 60);
    mkdirSync(join(home, '.config/onebrain'), { recursive: true });
    writeFileSync(join(home, '.config/onebrain', EACH_LOOK), '');
    const opened = await counted('openSync');
    expect(opened.times(pathOf('a'))).toBeGreaterThanOrEqual(opened.looks);
    busyFor(5 * 60);
    for (const one of plan) one.at += clock - start;
    const asked = await counted('statSync');
    expect(asked.looks).toBeGreaterThan(60);
    expect(asked.times(sessionFile(home, pathOf('a')))).toBeGreaterThanOrEqual(asked.looks);
  });

  it('finds at the next look what a client writes with no hook, in a session that ended and in one that did not', async () => {
    atRest('ended');
    atRest('killed', { ended: false });
    busyFor(40 * 60);
    const again = 35 * 60 + 2;
    at(again, () => {
      write('ended', line(2));
      write('killed', line(2));
    });
    await sync();
    expect(timesOf('ended')).toEqual([again + 3]);
    expect(timesOf('killed')).toEqual([again + 30]);
  });

  it('goes by a state that changed though its transcript did not', async () => {
    atRest('a');
    atRest('b', { never: true, offset: 0 });
    busyFor(3 * 60);
    at(101, () => updateSession(home, pathOf('a'), { offset: 0 })); // taken up again from its start
    at(111, () => updateSession(home, pathOf('b'), { never: false }));
    await sync();
    expect([timesOf('a'), timesOf('b')]).toEqual([[105], [115]]);
  });

  it('sees another text of the same size and with the same time', async () => {
    atRest('a');
    busyFor(3 * 60);
    at(101, () => {
      const { atimeMs, mtimeMs } = statSync(pathOf('a'));
      tick();
      writeFileSync(pathOf('a'), line(7));
      utimesSync(pathOf('a'), atimeMs / 1000, mtimeMs / 1000);
    });
    await sync();
    expect(partsOf('a').map((part) => [part.at, part.ref, part.text])).toEqual([
      [105, 'claude-code:a#v2', line(7)],
    ]);
  });

  it('looks again at a transcript that was written just now', async () => {
    atRest('a', { ended: false });
    busyFor(3 * 60);
    at(10, () => write('a', line(2).replace('}\n', '  '))); // half a line, at the moment of a look
    at(11, () => {
      writeFileSync(pathOf('a'), line(1) + line(2));
      utimesSync(pathOf('a'), clock / 1000 - 1, clock / 1000 - 1);
    });
    // Both within one tick of the disk's clock.
    await syncInOneTick();
    expect(timesOf('a')).toEqual([40]);
  });

  it('sees by its size alone, or by its time alone, that a transcript changed', async () => {
    atRest('a');
    busyFor(4 * 60);
    at(101, () => {
      const { atimeMs, mtimeMs } = statSync(pathOf('a'));
      appendFileSync(pathOf('a'), line(2));
      utimesSync(pathOf('a'), atimeMs / 1000, mtimeMs / 1000);
    });
    at(201, () => rewrite('a', line(7) + line(8)));
    await syncInOneTick();
    expect(partsOf('a').map((part) => [part.at, part.ref, part.text])).toEqual([
      [105, 'claude-code:a#part-2', line(2)],
      [205, 'claude-code:a#v2', line(7) + line(8)],
    ]);
  });

  it('sends what waited for the sign-in that is there now, once that is another one', async () => {
    write('a', line(1));
    register('a', { target: 'other', ended: true });
    busyFor(3 * 60);
    const other: Target = { id: 'other', device: true };
    at(110, () => noteHook(home, 'other'));
    await sync(undefined, { target: () => (seconds() < 101 ? MINE : other) });
    expect(partsOf('a').map((part) => [part.at, part.target])).toEqual([[105, 'other']]);
  });

  it("sends a session from before targets once its sign-in is the device's", async () => {
    write('a', line(1));
    register('a', { ended: true });
    busyFor(3 * 60);
    await sync(undefined, { target: () => ({ ...MINE, device: seconds() >= 101 }) });
    expect(timesOf('a')).toEqual([105]);
  });

  it('sends what a script drove once the team wants that too', async () => {
    write('a', '{"entrypoint":"sdk-cli"}\n');
    register('a', { target: 'mine', ended: true });
    busyFor(3 * 60);
    const settings = () => ({
      sessions: seconds() < 101 ? ('person' as const) : ('all' as const),
      quietMinutes: null,
    });
    await sync(undefined, { settings });
    expect(timesOf('a')).toEqual([105]);
  });

  it('sends what another sign-in kept waiting once there is none', async () => {
    write('a', line(1));
    const session = { client: 'claude-code', sessionId: 'a', path: pathOf('a'), cwd: '/work/app' };
    registerSession(home, { ...session, private: false, target: 'mine', ended: true, size: 0 });
    busyFor(3 * 60);
    await sync(undefined, { others: () => () => seconds() < 101 });
    expect(timesOf('a')).toEqual([105]);
  });

  it('sends what another file of the session was to send once that is gone', async () => {
    // Both hold the same, and the one that is further on sends it. It cannot: it is parked for a day.
    const copy = `${pathOf('a')}.copy`;
    write('a', line(1) + line(2));
    writeFileSync(copy, line(1) + line(2));
    register('a', { target: 'mine', ended: true });
    register('a', { target: 'mine', ended: true, path: copy });
    const retryAt = new Date(start + DAY).toISOString();
    updateSession(home, copy, { offset: line(1).length, parts: 1, retryAt, failures: 1 });
    busyFor(3 * 60);
    at(101, () => {
      rmSync(copy);
      rmSync(sessionFile(home, copy));
    });
    await sync();
    expect(partsOf('a').map((part) => [part.at, part.path])).toEqual([[105, pathOf('a')]]);
  });

  it('forgets one at rest on its thirtieth day, also while it runs', async () => {
    atRest('a');
    busyFor(3 * 60);
    const isKnown = () => readSessions(home).some((one) => one.sessionId === 'a');
    let before = false;
    at(99, () => {
      before = isKnown();
    });
    await sync(undefined, { now: () => clock + (seconds() < 101 ? 0 : 30 * DAY) });
    expect([before, isKnown()]).toEqual([true, false]);
  });

  it('stays while a transcript is ahead of the clock, as after that was set back', async () => {
    atRest('a');
    busyFor(20);
    // A hook says when something last changed, by the new time. Session a was written ten minutes after that.
    at(35, () => noteHook(home, 'mine'));
    await sync(undefined, { now: () => clock - (seconds() < 30 ? 0 : 10 * MINUTE) });
    expect(seconds()).toBeGreaterThanOrEqual(10 * 60);
  });

  it('counts a session as registered once the clock is there, when it was noted ahead of it', async () => {
    atRest('a', { registeredAt: new Date(start + 100 * SECOND).toISOString() });
    busyFor(60);
    await sync();
    expect(seconds()).toBeGreaterThanOrEqual(160);
    expect(seconds()).toBeLessThanOrEqual(165);
  });

  it('counts it so again when the clock is set back to before that, and still sends what comes with no hook', async () => {
    // A session of yesterday that is taken up again: its hook comes at second 40.
    atRest('old', { registeredAt: new Date(start + 40 * SECOND).toISOString() });
    atRest('a', { ended: false });
    busyFor(160);
    const now = () => clock - (seconds() < 100 ? 0 : 200 * SECOND);
    // The clock is at that hook again at second 240, so the sender looks until 300. By the other files, which
    // were written at 0, it would end at 260, and nothing else would find this line: it would go with the
    // next hook, by the marks and as whose the session is then.
    at(281, () => {
      appendFileSync(pathOf('a'), line(2));
      utimesSync(pathOf('a'), now() / 1000, now() / 1000);
    });
    await sync(undefined, { now });
    expect(timesOf('a')).toEqual([311]);
  });

  it('counts it so again also when the clock is set back to a moment within a long look', async () => {
    atRest('a', { registeredAt: new Date(start + 150 * SECOND).toISOString() });
    busyFor(90);
    // The look of second 100 takes a minute. Then the clock is set back to second 105, and a hook comes.
    let back = 0;
    const others = () => {
      if (seconds() === 100) clock += MINUTE;
      return () => false;
    };
    const sleep = async (ms: number) => {
      pass(ms);
      if (seconds() < 160 || back > 0) return;
      back = clock - (start + 105 * SECOND);
      noteHook(home, 'mine');
    };
    await sync(undefined, { now: () => clock - back, others, sleep });
    // It looks until a minute after second 150, and not only after the hook's 105.
    expect((clock - back - start) / SECOND).toBeGreaterThanOrEqual(210);
  });

  it('leaves nothing open when it ended', async () => {
    const watchers = () => process.getActiveResourcesInfo().filter((one) => /FSEvent/.test(one));
    const before = watchers().length;
    atRest('a');
    await sync();
    expect(watchers()).toHaveLength(before);
  });
});

describe('a tool call and its answer', () => {
  const said = (text: string) =>
    `${JSON.stringify({ type: 'user', message: { content: text } })}\n`;
  const block = (type: string, part: object) =>
    `${JSON.stringify({ type, message: { content: [part] } })}\n`;
  const call = (id: string) =>
    block('assistant', { type: 'tool_use', id, name: 'mcp__onebrain__search', input: { q: 'x' } });
  const answer = (id: string, content = 'a memory') =>
    block('user', { type: 'tool_result', tool_use_id: id, content });
  const parts = () => sent.map((part) => [part.at, part.text]);

  it('go in one part: a call with no answer yet is held back with what follows it', async () => {
    register('a');
    write('a', said('one') + call('t1'));
    at(200, () => write('a', answer('t1') + said('two')));
    await sync();
    expect(parts()).toEqual([
      [30, said('one')],
      [200, call('t1') + answer('t1') + said('two')],
    ]);
  });

  it('go in one part where calls run side by side', async () => {
    register('a');
    write('a', said('one') + call('t1') + call('t2') + answer('t1'));
    at(200, () => write('a', answer('t2')));
    await sync();
    expect(parts()).toEqual([
      [30, said('one')],
      [200, call('t1') + call('t2') + answer('t1') + answer('t2')],
    ]);
  });

  it.each(['function_call', 'custom_tool_call'])(
    "go in one part of a Codex session's %s",
    async (type) => {
      const item = (payload: object) => `${JSON.stringify({ type: 'response_item', payload })}\n`;
      const head = `${JSON.stringify({ type: 'session_meta', payload: { id: 'x' } })}\n`;
      const [ask, told] = [
        item({ type, call_id: 'c' }),
        item({ type: `${type}_output`, call_id: 'c' }),
      ];
      register('x', { client: 'codex' });
      write('x', head + ask);
      at(100, () => write('x', told));
      await sync();
      expect(parts()).toEqual([
        [30, head],
        [130, head + ask + told],
      ]);
    },
  );

  it('do not wait once the session ended, or 10 minutes passed', async () => {
    register('ended', { ended: true });
    write('ended', call('t1'));
    register('killed');
    write('killed', said('one') + call('t1'));
    await sync();
    expect(parts()).toEqual([
      [0, call('t1')],
      [30, said('one')],
      [600, call('t1')],
    ]);
  });

  it('hold nothing back for ever after a call that never got one, and keep the next ones whole', async () => {
    register('a');
    write('a', call('lost'));
    at(500, () => write('a', said('one') + call('t2')));
    at(700, () => write('a', answer('t2')));
    await sync();
    expect(parts()).toEqual([
      [600, call('lost') + said('one')],
      [700, call('t2') + answer('t2')],
    ]);
  });

  it('stay together where a long transcript is cut for its size, or one the server refused', async () => {
    const long = said('x'.repeat(1_500_000));
    register('a', { ended: true });
    write('a', long + long + call('t1') + long + answer('t1') + said('two'));
    await sync();
    expect(sent.map((part) => part.text.length)).toEqual([
      2 * long.length,
      (call('t1') + long + answer('t1') + said('two')).length,
    ]);
    sent = [];
    register('b', { ended: true });
    // The middle is in the answer, so the half ends right after the call.
    const last = answer('t1', 'y'.repeat(1_000)) + said('two');
    write('b', said('one') + call('t1') + last);
    await sync((part) => ({ status: part.text.split('\n').length > 4 ? 413 : 201 }));
    expect(sent.slice(1).map((part) => part.text)).toEqual([said('one'), call('t1') + last]);
  });
});

describe('a Gemini CLI session saved as one JSON document', () => {
  const doc = (...texts: string[]) =>
    JSON.stringify({ sessionId: 'g', projectHash: 'h', messages: texts }, null, 2);

  it('is sent whole though it has no line end, while it runs and when it ended', async () => {
    for (const ended of [false, true]) {
      sent = [];
      const id = `g-${ended}`;
      register(id, { client: 'gemini', ended });
      write(id, doc('one', 'two'));
      expect(await sync()).toEqual({ sent: 1, stopped: null });
      expect(sent.map((part) => part.text)).toEqual([doc('one', 'two')]);
      expect(captureStatus(home).waiting).toBe(0);
    }
  });

  it('is sent whole again once it grew, also when a line starts where the old one ended', async () => {
    register('g', { client: 'gemini' });
    write('g', doc('one'));
    await sync();
    pass(MINUTE);
    let grown = '';
    for (let n = 0; n < 20 && grown[doc('one').length] !== '\n'; n++) {
      grown = doc('y'.repeat(n), 'two');
    }
    expect(grown[doc('one').length]).toBe('\n');
    rewrite('g', grown);
    await sync();
    expect(refsAndTexts()).toEqual([
      ['gemini:g', doc('one')],
      ['gemini:g#v2', grown],
    ]);
  });
});

describe('a transcript that is not what it was', () => {
  it('starts again as a new version when it is shorter or its first line changed', async () => {
    const end = { ended: true };
    register('a', end);
    write('a', line(1) + line(2));
    await sync();
    rewrite('a', line(1));
    await sync();
    write('a', line(4));
    await sync();
    rewrite('a', line('other') + line(2) + line(3) + line(4));
    await sync();
    expect(refsAndTexts()).toEqual([
      ['claude-code:a', line(1) + line(2)],
      ['claude-code:a#v2', line(1)],
      ['claude-code:a#v2#part-2', line(4)],
      ['claude-code:a#v3', line('other') + line(2) + line(3) + line(4)],
    ]);
  });

  it('waits for the first whole line of a transcript that is being rewritten', async () => {
    register('a');
    write('a', line(1) + line(2));
    await sync();
    rewrite('a', '{"n":');
    at(seconds() + 20, () => write('a', '3}\n'));
    await sync();
    expect(refsAndTexts().at(-1)).toEqual(['claude-code:a#v2', line(3)]);
    expect(sent).toHaveLength(2);
  });

  it('sees another text of the same size, and one whose lines moved', async () => {
    register('a', { ended: true });
    write('a', line(1) + line(2));
    await sync();
    pass(MINUTE);
    rewrite('a', line(3) + line(4));
    await sync();
    pass(MINUTE);
    rewrite('a', line(3) + line('a longer line than before') + line(5));
    await sync();
    expect(sent.slice(1).map((part) => [part.ref, part.text])).toEqual([
      ['claude-code:a#v2', line(3) + line(4)],
      ['claude-code:a#v3', line(3) + line('a longer line than before') + line(5)],
    ]);
  });

  it('goes on after a last line that got its line end later', async () => {
    register('a', { ended: true });
    write('a', line(1).trim());
    await sync();
    write('a', `\n${line(2)}`);
    await sync();
    expect(refsAndTexts()).toEqual([
      ['claude-code:a', line(1).trim()],
      ['claude-code:a#part-2', `\n${line(2)}`],
    ]);
  });

  it('forgets one that is gone after 7 days, and one that rested for 30', async () => {
    register('gone', { ended: true });
    register('old', { ended: true });
    write('gone', line(1));
    write('old', line(2));
    await sync();
    const file = readFileSync(pathOf('gone'));
    rmSync(pathOf('gone'));
    await sync();
    pass(6 * DAY);
    await sync();
    expect(readSessions(home)).toHaveLength(2);
    writeFileSync(pathOf('gone'), file); // its disk was away: the days count from anew
    await sync();
    rmSync(pathOf('gone'));
    pass(3 * DAY);
    await sync();
    expect(readSessions(home)).toHaveLength(2);
    pass(8 * DAY);
    await sync();
    expect(readSessions(home).map((one) => one.sessionId)).toEqual(['old']);
    pass(14 * DAY);
    await sync();
    expect(readdirSync(join(home, '.config/onebrain/sessions'))).toEqual([]);
    expect(sent).toHaveLength(2);
  });

  it('sends what waited for more than 30 days before it forgets the session', async () => {
    register('a', { ended: true });
    write('a', line(1));
    pass(40 * DAY);
    expect(await sync()).toEqual({ sent: 1, stopped: null });
  });
});

describe('the log', () => {
  it('names ids, sizes and codes, never content or a path, and keeps its last 1 MB', async () => {
    const log = join(home, '.config/onebrain/capture.log');
    register('a', { ended: true });
    write('a', line('content'));
    writeFileSync(log, `${'x'.repeat(99)}\n`.repeat(20_000));
    await sync(() => ({ status: sent.length === 1 ? 503 : 201 }));
    const text = readFileSync(log, 'utf8');
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(1024 * 1024);
    expect(text.startsWith(`${'x'.repeat(99)}\n`)).toBe(true);
    expect(text).toMatch(/claude-code:a 16 bytes: 503, again in 2 s\n/);
    expect(text).toMatch(/claude-code:a 16 bytes: 201\n$/);
    expect(text).not.toContain('content');
    expect(text).not.toContain(home);
  });
});

describe('soak', () => {
  it('gets every line of a growing transcript to a server that fails, times out and dies', async () => {
    // A seeded generator: a failure can be run again.
    let seed = 32590;
    const random = () => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return seed / 2 ** 31;
    };
    const lines = Array.from({ length: 2_000 }, (_, n) =>
      line(`${n} ${'é'.repeat(random() * 40)}`),
    );
    let second = 0;
    for (const text of lines) {
      // At times two writes for one line, and pauses long enough for the sender to end.
      const middle = random() < 0.1 ? Math.floor(random() * text.length) : 0;
      if (middle > 0) at(second, () => write('a', text.slice(0, middle)));
      at(second + 0.1, () => write('a', text.slice(middle)));
      second += random() < 0.015 ? 40 + random() * 60 : 0.2 + random() * 2;
    }
    register('a');
    /** What the server stored, by its text, as the real one knows a source it has. */
    const stored = new Map<string, string>();
    const answer = (part: Sent) => {
      const luck = random();
      if (luck < 0.15) return offline(); // it never arrived
      const known = stored.has(part.text);
      if (luck < 0.2) return { status: 503 };
      stored.set(part.text, part.ref);
      if (luck < 0.33) return offline(); // it arrived, and the answer was lost
      return { status: known ? 200 : 201 };
    };
    while (plan.length > 0 || captureStatus(home).waiting > 0) {
      await sync(answer);
      pass(10 * SECOND); // until a hook starts the next one
    }
    expect([...stored.keys()].join('') === lines.join('')).toBe(true);
    const refs = [...stored.values()];
    expect(refs).toEqual(
      refs.map((_, n) => (n === 0 ? 'claude-code:a' : `claude-code:a#part-${n + 1}`)),
    );
    expect(refs.length).toBeGreaterThan(20);
    expect(sent.length).toBeGreaterThan(refs.length);
  }, 20_000);
});
