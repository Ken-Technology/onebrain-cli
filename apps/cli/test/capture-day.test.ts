import fs, {
  appendFileSync,
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { beginHere } from '../src/capture/connection.ts';
import { setMark } from '../src/capture/private.ts';
import { knownSettings } from '../src/capture/settings.ts';
import { captureStatus, readSessions } from '../src/capture/state.ts';
import { EACH_LOOK } from '../src/capture/sync.ts';
import { syncCaptures } from '../src/commands/capture.ts';
import { handleHook } from '../src/commands/init.ts';
import privateCommand from '../src/commands/private.ts';
import { captureLines } from '../src/commands/status.ts';
import { type FakeReply, fakeApi, testIo } from './helpers.ts';

// What a team wants learned, once (DEV-34294): real files in a made-up home, and a server that counts
// the lines it has. Each line is a record with an id of its own.

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const DAY = 24 * 60 * MINUTE;
const NO_PRIVATE = 'A workspace agent has no private files';

/** The process is gone: nothing of it is written or sent any more. */
class Killed extends Error {}

type Chosen = { captureSessions?: string; captureQuietMinutes?: number | null };

function machine(chosen: Chosen = {}, { teamAgent = false } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'onebrain-day-'));
  const start = Math.ceil(Date.now() / SECOND) * SECOND;
  let clock = start;
  let plan: { at: number; run: () => unknown }[] = [];
  /** A client or a hook is at work, and not the sender. */
  let outside = false;
  let asked = 0;
  let down = false;
  /** Each source once, as the server keeps it: by where it lands and its text. */
  const sources = new Map<string, { ref: string; at: number; own: boolean; lines: string[] }>();
  let posts = 0;
  /** What happens around each request: a test ends the sender there. */
  let around = async (answer: () => Promise<FakeReply>) => answer();
  const { api } = fakeApi({
    'GET /v1/workspaces/kenso/capture/config': () => {
      asked += 1;
      if (down) return { status: 500, body: { error: { code: 'internal', message: 'down' } } };
      const old = { captureFolder: 'sessions', sourceMaxBytes: 8_000_000, transcription: false };
      return { body: { ...old, ...chosen } };
    },
    'POST /v1/workspaces/kenso/sources': (call) =>
      around(async () => {
        posts += 1;
        const own = call.form?.get('visibility') === 'private';
        const error = { code: 'invalid_request', message: NO_PRIVATE };
        if (own && teamAgent) return { status: 400, body: { error } };
        const text = await new Response(call.form?.get('content') ?? '').text();
        const lines = text.split('\n').filter(Boolean);
        const ref = String(call.form?.get('externalRef'));
        const key = `${own}\n${text}`;
        if (!sources.has(key)) {
          sources.set(key, { ref, at: (clock - start) / SECOND, own, lines });
        }
        const folder = own ? null : 'sessions';
        return {
          status: 201,
          body: { id: 's', folder, visibility: own ? 'private' : 'workspace' },
        };
      }),
  });
  // With a key of its own: it is asked for at each look, and a test looks thousands of times.
  const env = { ONEBRAIN_URL: 'https://brain.test', ONEBRAIN_API_KEY: ['ob', 'key'].join('_') };
  const { io } = testIo({ api, home, env });
  beginHere(io);
  const pass = async (ms: number) => {
    const until = clock + ms;
    while (plan[0] && plan[0].at <= until) {
      const next = plan.shift();
      if (!next) break;
      clock = Math.max(clock, next.at);
      outside = true;
      await next.run();
      outside = false;
    }
    clock = until;
  };
  const write = (path: string, text: string) => {
    mkdirSync(dirname(path), { recursive: true });
    appendFileSync(path, text);
    utimesSync(path, clock / 1000, clock / 1000);
  };
  return {
    home,
    chosen,
    io,
    pass,
    write,
    asked: () => asked,
    outside: () => outside,
    posts: () => posts,
    setDown: (is: boolean) => {
      down = is;
    },
    setAround: (how: typeof around) => {
      around = how;
    },
    at: (second: number, run: () => unknown) => {
      plan = [...plan, { at: start + second * SECOND, run }].sort((a, b) => a.at - b.at);
    },
    left: () => plan.length,
    /** To the next thing that happens: no sender runs until then. */
    skip: () => pass(Math.max(0, (plan[0]?.at ?? clock) - clock) + SECOND),
    now: () => clock,
    seconds: () => (clock - start) / SECOND,
    hook: (client: string, id: string, path: string, cwd: string, event = 'Stop') =>
      handleHook(
        [client, '--shared'],
        {
          ...io,
          readStdin: async () =>
            JSON.stringify({ hook_event_name: event, session_id: id, transcript_path: path, cwd }),
        },
        () => {},
      ),
    sync: (sleep?: () => void) =>
      syncCaptures(io, {
        now: () => clock,
        sleep: async (ms, atRest) => {
          sleep?.();
          // At rest the system tells it of a hook at once. No such word comes while a clock like this one runs
          // on, and a hook and the end of its folder 14 seconds later were over before it looked: its session
          // counted as private (DEV-35565). So a rest ends with what happens next, and it asks what that was.
          const next = atRest && plan[0] ? Math.max(0, plan[0].at - clock) : ms;
          await pass(Math.min(ms, next));
        },
      }),
    folder: (name: string) => {
      const dir = join(home, name);
      mkdirSync(dir, { recursive: true });
      return dir;
    },
    /** Which lines the server has, in the order they came, by the session's id. */
    lines: () => {
      const has: Record<string, string[]> = {};
      for (const { ref, lines } of sources.values()) {
        const id = (ref.split(':')[1] ?? '').replace(/#.*/, '');
        has[id] = [...(has[id] ?? []), ...lines.map((line) => JSON.parse(line).uuid)];
      }
      for (const [id, all] of Object.entries(has)) has[id] = all.filter((one) => one !== undefined);
      return has;
    },
    sources: () => [...sources.values()],
    state: (id: string) => readSessions(home).filter(({ sessionId }) => sessionId === id),
    log: () => readFileSync(join(home, '.config/onebrain/capture.log'), 'utf8'),
  };
}

type Machine = ReturnType<typeof machine>;

/** A record of Claude Code. */
const claude = (uuid: string, cwd: string, entrypoint = 'cli') =>
  `${JSON.stringify({ type: 'user', uuid, cwd, message: { role: 'user', content: `say ${uuid}` }, entrypoint })}\n`;
/** The first line of a Codex session, and one more. */
const meta = (id: string, cwd: string, source: unknown) =>
  `${JSON.stringify({ type: 'session_meta', payload: { id, cwd, source } })}\n`;
const codex = (uuid: string) =>
  `${JSON.stringify({ type: 'event_msg', uuid, payload: { type: 'user_message', message: `say ${uuid}` } })}\n`;
const ids = (name: string, from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, n) => `${name}${from + n}`);

afterEach(() => vi.restoreAllMocks());

/** Sessions of every kind, over an hour. */
function planDay(m: Machine) {
  const app = m.folder('work/app');
  const one = (name: string) => join(m.home, '.claude-a/projects/-work-app', `${name}.jsonl`);
  const two = (name: string) => join(m.home, '.claude-b/projects/-work-app', `${name}.jsonl`);
  const rollout = (id: string) => `rollout-2026-12-24T09-00-00-${id}.jsonl`;
  const live = (id: string) => join(m.home, '.codex/sessions/2026/12/24', rollout(id));
  const say = (path: string, uuids: string[], cwd = app, by = 'cli') =>
    m.write(path, uuids.map((uuid) => claude(uuid, cwd, by)).join(''));

  // A person's, in two goes.
  m.at(0, () => say(one('p'), ids('p', 1, 3)));
  m.at(1, () => m.hook('claude-code', 'p', one('p'), app));
  m.at(1500, () => say(one('p'), ids('p', 4, 5)));
  m.at(1501, () => m.hook('claude-code', 'p', one('p'), app, 'SessionEnd'));

  // A script's, of each client.
  m.at(5, () => say(one('s'), ids('s', 1, 4), app, 'sdk-cli'));
  m.at(6, () => m.hook('claude-code', 's', one('s'), app, 'SessionEnd'));
  m.at(7, () => m.write(live('e'), meta('e', app, 'exec') + codex('e1') + codex('e2')));
  m.at(8, () => m.hook('codex', 'e', live('e'), app));

  // One that goes on under another account: what was not sent yet is in both files then.
  m.at(10, () => say(one('c'), ids('c', 1, 3)));
  m.at(11, () => m.hook('claude-code', 'c', one('c'), app));
  m.at(1000, () => say(one('c'), ids('c', 4, 6)));
  m.at(1001, () => m.hook('claude-code', 'c', one('c'), app));
  m.at(1005, () => {
    mkdirSync(dirname(two('c')), { recursive: true });
    copyFileSync(one('c'), two('c'));
    say(two('c'), ids('c', 7, 8));
  });
  m.at(1006, () => m.hook('claude-code', 'c', two('c'), app));
  m.at(2500, () => say(two('c'), ids('c', 9, 9)));
  m.at(2501, () => m.hook('claude-code', 'c', two('c'), app, 'SessionEnd'));

  // One that Codex puts away as it ends, with its last lines not sent.
  m.at(20, () => m.write(live('x'), meta('x', app, 'cli') + codex('x1')));
  m.at(21, () => m.hook('codex', 'x', live('x'), app));
  m.at(1100, () => m.write(live('x'), codex('x2')));
  m.at(1101, () => m.hook('codex', 'x', live('x'), app));
  m.at(1103, () => {
    m.write(live('x'), codex('x3'));
    mkdirSync(join(m.home, '.codex/archived_sessions'), { recursive: true });
    renameSync(live('x'), join(m.home, '.codex/archived_sessions', rollout('x')));
  });

  // One in a worktree that is deleted as soon as it is done, and with it the one of its subagent.
  const tree = join(m.home, 'work/tree');
  const sub = join(m.home, 'elsewhere/agent');
  m.at(29, () => [tree, sub].map((dir) => mkdirSync(dir, { recursive: true })));
  m.at(30, () => say(one('w'), ids('w', 1, 2), tree));
  m.at(31, () => m.hook('claude-code', 'w', one('w'), tree));
  m.at(32, () => say(join(one('w').replace('.jsonl', ''), 'subagents/agent-1.jsonl'), ['a1'], sub));
  m.at(45, () => [tree, sub].map((dir) => rmSync(dir, { recursive: true })));
}

const PERSONS = {
  p: ids('p', 1, 5),
  c: ids('c', 1, 9),
  x: ids('x', 1, 3),
  w: ids('w', 1, 2),
};
const SCRIPTS = { s: ids('s', 1, 4), e: ids('e', 1, 2) };
const sorted = (has: Record<string, string[]>) =>
  Object.fromEntries(Object.entries(has).map(([id, all]) => [id, all.sort()]));

/** Runs the day to its end, with a hook's sender started whenever there is none. */
async function runDay(m: Machine) {
  do {
    await m.sync();
    if (m.left() > 0) await m.skip();
  } while (m.left() > 0);
  await m.sync();
}

describe('a day of sessions of every kind', () => {
  it.each([
    [{}, PERSONS],
    [{ captureSessions: 'person', captureQuietMinutes: null }, PERSONS],
    [
      { captureSessions: 'all', captureQuietMinutes: null },
      { ...PERSONS, ...SCRIPTS },
    ],
    [{ captureSessions: 'person', captureQuietMinutes: 10 }, PERSONS],
    [
      { captureSessions: 'all', captureQuietMinutes: 10 },
      { ...PERSONS, ...SCRIPTS },
    ],
  ])('arrives as the settings %j say, each line once', async (chosen, expected) => {
    const m = machine(chosen);
    planDay(m);
    await runDay(m);
    expect(sorted(m.lines())).toEqual(expected);
    expect(m.sources().filter(({ own }) => own)).toEqual([]); // nothing became private on the way
    expect(captureStatus(m.home)).toMatchObject({ waiting: 0, leftOut: [] });
    expect(captureStatus(m.home).automated).toBe('s' in expected ? 0 : 2);
  });

  it('sees the folder of a subagent that is gone within the minute, whatever the times of files tell', async () => {
    const m = machine({ captureSessions: 'all', captureQuietMinutes: 10 });
    planDay(m);
    // As where a clock of files ticks slowly: the time of the folder with the states is always the same.
    const { statSync: stat } = fs;
    vi.spyOn(fs, 'statSync').mockImplementation(((path: string, options?: never) => {
      const found = stat(path, options);
      return /onebrain.sessions$/.test(String(path)) ? Object.assign(found, { mtimeMs: 1 }) : found;
    }) as never);
    syncBuiltinESMExports();
    try {
      await runDay(m);
    } finally {
      vi.restoreAllMocks();
      syncBuiltinESMExports();
    }
    expect(sorted(m.lines())).toEqual({ ...PERSONS, ...SCRIPTS });
    expect(m.sources().filter(({ own }) => own)).toEqual([]);
  });

  const killedAnywhere = async (quarter: number, { signal }: { signal: AbortSignal }) => {
    /**
     * Runs the day, and kills the sender at its nth step: before a write of a state or a request, or
     * with `answered` when the server has the request, and its answer is lost.
     */
    const run = async (nth: number, answered: boolean) => {
      // Over its limit it ends, before it kills the sender of the next test, which runs by then.
      signal.throwIfAborted();
      const m = machine();
      planDay(m);
      const requests: number[] = [];
      let steps = 0;
      let dead = false;
      const dies = () => {
        if (!dead && ++steps === nth) dead = true;
        return dead;
      };
      const step = <T>(work: () => T): T => {
        if (!m.outside() && dies()) throw new Killed();
        return work();
      };
      const { renameSync: rename, rmSync: remove } = fs;
      const isState = (path: unknown) => /onebrain.sessions.[0-9a-f]+\.json$/.test(String(path));
      vi.spyOn(fs, 'renameSync').mockImplementation((from, to) =>
        isState(to) ? step(() => rename(from, to)) : rename(from, to),
      );
      vi.spyOn(fs, 'rmSync').mockImplementation((path, options) =>
        isState(path) ? step(() => remove(path, options)) : remove(path, options),
      );
      syncBuiltinESMExports();
      m.setAround(async (answer) => {
        const isFirst = !dead;
        if (!dies()) {
          requests.push(steps);
          return answer();
        }
        if (isFirst && answered) await answer();
        throw new Killed();
      });
      try {
        for (let ended = false; !ended; ) {
          await m.sync(() => {
            signal.throwIfAborted();
            if (dead) throw new Killed();
          });
          ended = !dead && m.left() === 0;
          dead = false;
          if (m.left() > 0) await m.skip();
        }
      } finally {
        vi.restoreAllMocks();
        syncBuiltinESMExports();
      }
      const { waiting } = captureStatus(m.home);
      return { steps, requests, lines: sorted(m.lines()), waiting };
    };
    const { steps, requests } = await run(-1, false);
    expect(steps).toBeGreaterThan(20);
    const kills = Array.from({ length: steps }, (_, n) => [n + 1, false] as const);
    const all = [...kills, ...requests.map((n) => [n, true] as const)];
    for (const [nth, answered] of all.filter((_, n) => n % 4 === quarter - 1)) {
      const { lines, waiting } = await run(nth, answered);
      const expected = { nth, answered, lines: PERSONS, waiting: 0 };
      expect({ nth, answered, lines, waiting }).toEqual(expected);
    }
  };
  // Each kill is a day of its own, 71 in all, so four tests share them. Under one limit of a minute they
  // took 45 seconds on a busy machine, and more than the minute in 14 of CI's 268 jobs (DEV-35565).
  it.for([1, 2, 3, 4])(
    'arrives once, wherever the sender is killed (%i of 4)',
    { timeout: 60_000 },
    killedAnywhere,
  );
});

describe('which sessions', () => {
  const talk = (m: Machine, id: string, by: string, from = 1, to = 2) => {
    const path = join(m.home, `${id}.jsonl`);
    m.write(
      path,
      ids(id, from, to)
        .map((uuid) => claude(uuid, m.home, by))
        .join(''),
    );
    return m.hook('claude-code', id, path, m.home, 'SessionEnd');
  };

  it('sends every session whose client does not say that a script drove it', async () => {
    const m = machine();
    for (const by of ['cli', 'claude-desktop', 'claude-vscode', 'new-thing']) await talk(m, by, by);
    const scripts = ['sdk-cli', 'sdk-ts', 'sdk-py', 'claude-code-github-action'];
    for (const by of scripts) await talk(m, by, by);
    const bare = join(m.home, 'bare.jsonl');
    m.write(
      bare,
      '{"type":"user","uuid":"b1","message":{"content":"{\\"entrypoint\\":\\"sdk-cli\\"}"}}\n',
    );
    await m.hook('claude-code', 'bare', bare, m.home, 'SessionEnd');
    const told = join(m.home, 'told.jsonl');
    const input = { entrypoint: 'sdk-cli' };
    m.write(told, `${JSON.stringify({ type: 'assistant', uuid: 't1', message: { input } })}\n`);
    await m.hook('claude-code', 'told', told, m.home, 'SessionEnd');
    for (const [id, source] of [
      ['cli-x', 'cli'],
      ['exec-x', 'exec'],
      ['sub-x', { subagent: { thread_spawn: {} } }],
      ['none-x', undefined],
    ] as const) {
      m.write(join(m.home, `${id}.jsonl`), meta(id, m.home, source) + codex(`${id}1`));
      await m.hook('codex', id, join(m.home, `${id}.jsonl`), m.home, 'SessionEnd');
    }
    m.write(join(m.home, 'g.jsonl'), '{"uuid":"g1"}\n');
    await m.hook('cursor', 'g', join(m.home, 'g.jsonl'), m.home);
    await m.sync();
    expect(Object.keys(m.lines()).sort()).toEqual(
      [
        'bare',
        'claude-desktop',
        'claude-vscode',
        'cli',
        'cli-x',
        'g',
        'new-thing',
        'none-x',
        'told',
      ].sort(),
    );
    const status = captureStatus(m.home);
    expect(status).toMatchObject({ waiting: 0, automated: 6, automatedBySdk: 2 });
    // A person may have sat in an editor that uses the SDK: theirs do not go without a word.
    expect(captureLines(status)).toEqual([
      expect.any(String),
      expect.stringMatching(/^Not sent: 6 automated runs\. /),
      'Of these, 2 are sessions another program started through the Agent SDK, for example in the editor Zed: they count as automated.',
    ]);
    expect(captureLines({ ...status, automatedBySdk: 0 })).toHaveLength(2);
  });

  it('sends the whole of an automated run that a person goes on with', async () => {
    const m = machine();
    await talk(m, 'r', 'sdk-cli', 1, 3);
    await m.sync();
    expect(m.lines()).toEqual({});
    await talk(m, 'r', 'cli', 4, 4);
    await m.sync();
    expect(m.lines()).toEqual({ r: ids('r', 1, 4) });
    // Theirs it stays, whatever comes after.
    await talk(m, 'r', 'sdk-cli', 5, 5);
    await m.sync();
    expect(m.lines()).toEqual({ r: ids('r', 1, 5) });
  });

  it('sends the whole of a codex exec run that a person goes on with, by the turn Codex notes', async () => {
    const m = machine();
    const path = join(m.home, 'x.jsonl');
    const turn = (uuid: string, turn_trigger?: string) =>
      `${JSON.stringify({ type: 'event_msg', uuid, payload: { type: 'task_started', ...(turn_trigger ? { turn_attribution: { turn_id: uuid, turn_trigger } } : {}) } })}\n`;
    const add = async (text: string) => {
      m.write(path, text);
      await m.hook('codex', 'x', path, m.home, 'SessionEnd');
      await m.sync();
    };
    await add(meta('x', m.home, 'exec') + turn('x1', 'exec') + codex('x2'));
    await add(turn('x3') + codex('x4')); // a Codex that does not say it
    const quoted = { type: 'user_message', message: '"turn_trigger":"user"', turn_trigger: 'user' };
    await add(`${JSON.stringify({ type: 'event_msg', uuid: 'x5', payload: quoted })}\n`);
    expect(m.lines()).toEqual({});
    expect(captureStatus(m.home)).toMatchObject({ automated: 1, automatedBySdk: 0 });
    await add(turn('x6', 'user') + codex('x7'));
    // The turns themselves never go up: nobody learns from them.
    expect(m.lines()).toEqual({ x: ['x2', 'x4', 'x5', 'x7'] });
    await add(turn('x8', 'exec') + codex('x9'));
    expect(m.lines()).toEqual({ x: ['x2', 'x4', 'x5', 'x7', 'x9'] });
  });

  it('follows a change of the team within ten minutes, and goes by the last answer meanwhile', async () => {
    const m = machine();
    await talk(m, 'a', 'sdk-cli');
    m.setDown(true);
    await m.sync(); // it never had an answer: the default
    expect([m.lines(), m.asked() > 0]).toEqual([{}, true]);
    m.setDown(false);
    m.chosen.captureSessions = 'all';
    await m.pass(MINUTE);
    await m.sync();
    expect(m.lines()).toEqual({ a: ids('a', 1, 2) });

    const before = m.asked();
    await talk(m, 'b', 'sdk-cli');
    await m.sync();
    expect(m.asked()).toBe(before); // the answer is fresh
    m.setDown(true);
    await m.pass(DAY);
    await talk(m, 'c', 'sdk-cli');
    await m.sync();
    expect(m.asked()).toBeGreaterThan(before);
    expect(Object.keys(m.lines())).toEqual(['a', 'b', 'c']);

    m.setDown(false);
    m.chosen.captureSessions = 'person';
    await m.pass(MINUTE);
    await talk(m, 'd', 'sdk-cli');
    await m.sync();
    expect(Object.keys(m.lines())).toEqual(['a', 'b', 'c']);
  });
});

describe('how long a session rests', () => {
  const add = (m: Machine, uuid: string, event?: string) => {
    m.write(join(m.home, 'q.jsonl'), claude(uuid, m.home));
    return event === undefined
      ? undefined
      : m.hook('claude-code', 'q', join(m.home, 'q.jsonl'), m.home, event);
  };
  const times = (m: Machine) => m.sources().map(({ at, lines }) => [at, lines.length]);

  it('sends after ten quiet minutes, not sooner while the session goes on', async () => {
    const m = machine({ captureQuietMinutes: 10 });
    await add(m, 'q1', 'Stop');
    for (let n = 1; n <= 5; n++) m.at(n * 9 * 60, () => add(m, `q${n + 1}`, 'Stop'));
    await m.sync();
    expect(times(m)).toEqual([[55 * 60, 6]]);
  });

  it('sends what it held back at once when the session ends', async () => {
    const m = machine({ captureQuietMinutes: 10 });
    await add(m, 'q1', 'Stop');
    m.at(60, () => add(m, 'q2', 'SessionEnd'));
    await m.sync();
    expect(times(m)).toEqual([[60, 2]]);
  });

  it('sends it before the machine forgets a session at rest, however long the team chose', async () => {
    const m = machine({ captureQuietMinutes: 43_200 });
    await add(m, 'q1', 'Stop');
    const step = async (ms: number) => m.pass(ms === 5 * SECOND ? 60 * MINUTE : ms);
    await syncCaptures(m.io, { now: () => Date.now() + m.seconds() * SECOND, sleep: step });
    const [[at] = [0]] = times(m);
    expect(at).toBeGreaterThan(28 * 24 * 3600);
    expect(at).toBeLessThan(30 * 24 * 3600);
  });

  // The server refuses such a number now: one from an older or a newer server, or written by hand.
  it.each([
    [0, 1],
    [-5, 1],
    [0.2, 1],
    [1, 1],
    [43_200, 43_200],
    [43_201, 43_200],
    [1e300, 43_200],
  ])('takes %d minutes from the server as %d', async (answer, quietMinutes) => {
    const m = machine({ captureQuietMinutes: answer });
    await add(m, 'q1', 'SessionEnd');
    await m.sync();
    expect(knownSettings(m.io).quietMinutes).toBe(quietMinutes);
  });

  it('and one under a minute holds a part back for that minute', async () => {
    const m = machine({ captureQuietMinutes: 0 });
    await add(m, 'q1', 'Stop');
    await m.sync();
    expect(times(m)).toEqual([[60, 1]]);
  });

  it('rests until the next part is due, and looks no more often than without quiet minutes', async () => {
    // A machine with many sessions: each look at them all costs processor time.
    const run = async (captureQuietMinutes: number | null, minutes: number) => {
      const m = machine({ captureQuietMinutes });
      const { existsSync: isThere } = fs;
      let looks = 0;
      // Each look asks for this file, and nothing else does.
      vi.spyOn(fs, 'existsSync').mockImplementation((path) => {
        if (String(path).endsWith(EACH_LOOK)) looks += 1;
        return isThere(path);
      });
      syncBuiltinESMExports();
      try {
        await add(m, 'q1', 'Stop');
        await syncCaptures(m.io, {
          now: m.now,
          sleep: async (ms) => m.pass(ms),
        });
      } finally {
        vi.restoreAllMocks();
        syncBuiltinESMExports();
      }
      const [[at] = [0]] = times(m);
      expect(at).toBeGreaterThanOrEqual(minutes * 60);
      expect(at).toBeLessThanOrEqual(minutes * 60 + 5);
      expect(looks).toBeGreaterThan(0);
      return looks;
    };
    const without = await run(null, 0.5);
    expect(await run(10, 10)).toBeLessThanOrEqual(without);
    // Then every ten minutes, as the team may have changed its mind: not every five seconds.
    expect(await run(300, 300)).toBeLessThanOrEqual(without + 30);
  });

  it('is woken by a hook, and still sees what a client writes just after one', async () => {
    const m = machine({ captureQuietMinutes: 60 });
    await add(m, 'q1', 'Stop');
    const other = join(m.home, 'o.jsonl');
    m.at(600, () => m.write(other, claude('o1', m.home)));
    m.at(601, () => m.hook('claude-code', 'o', other, m.home, 'SessionEnd'));
    m.at(605, () => m.write(other, claude('o2', m.home)));
    await syncCaptures(m.io, {
      now: m.now,
      // As the real one: what a hook notes ends the wait at once (rest).
      sleep: async (ms) => {
        await m.pass(Math.min(ms, 60 * SECOND));
      },
    });
    const o = m.sources().filter(({ ref }) => ref.startsWith('claude-code:o'));
    expect(m.lines()).toEqual({ q: ['q1'], o: ['o1', 'o2'] });
    expect(o[0]?.at).toBeLessThanOrEqual(601 + 5);
    expect(o.at(-1)?.at).toBeLessThanOrEqual(601 + 65);
  });

  it('follows quiet minutes that the team takes back while it rests', async () => {
    const m = machine({ captureQuietMinutes: 43_200 });
    await add(m, 'q1', 'Stop');
    m.at(3600, () => {
      m.chosen.captureQuietMinutes = null;
    });
    await m.sync();
    const [[at] = [0]] = times(m);
    expect(at).toBeGreaterThanOrEqual(3600);
    expect(at).toBeLessThanOrEqual(3600 + 21 * 60);
  });

  it('counts a transcript dated ahead of the clock as at rest since it was seen', async () => {
    const m = machine({ captureQuietMinutes: 10 });
    await add(m, 'q1', 'Stop');
    utimesSync(join(m.home, 'q.jsonl'), Date.now() / 1000 + 86_400, Date.now() / 1000 + 86_400);
    await m.sync(() => {
      if (m.posts() > 0) throw new Error('that is all'); // it would stay until that time
    });
    expect(times(m)).toEqual([[600, 1]]);
  });
});

describe('a folder that is gone', () => {
  const owns = (m: Machine) => m.sources().map(({ own }) => own);

  it('stays what it was when a hook saw it: private, never or neither', async () => {
    const m = machine();
    for (const [id, mark] of [
      ['open', null],
      ['own', 'private'],
      ['shut', 'never'],
    ] as const) {
      const dir = m.folder(`work/${id}`);
      if (mark) setMark(m.home, dir, mark);
      m.write(join(m.home, `${id}.jsonl`), claude(`${id}1`, dir));
      await m.hook('claude-code', id, join(m.home, `${id}.jsonl`), dir);
      rmSync(dir, { recursive: true });
    }
    // A file in the folder said so: only the note of the hook knows it now.
    const dir = m.folder('work/said');
    writeFileSync(join(dir, '.onebrain.json'), '{"private":true}');
    m.write(join(m.home, 'said.jsonl'), claude('said1', dir));
    await m.hook('claude-code', 'said', join(m.home, 'said.jsonl'), dir);
    rmSync(dir, { recursive: true });
    await m.sync();
    const landed = m.sources().map(({ ref, own }) => [ref.split(':')[1], own]);
    expect(Object.fromEntries(landed)).toEqual({ open: false, own: true, said: true });
    expect(m.state('shut')[0]?.never).toBe(true);
  });

  it.skipIf(process.platform === 'win32')(
    'is not refused when the link to it leads nowhere by now, and keeps the mark of its real path',
    async () => {
      const m = machine();
      setMark(m.home, m.folder('other'), 'never'); // any mark at all makes a doubt a refusal
      for (const id of ['open', 'shut']) {
        const real = m.folder(`trees/${id}`);
        if (id === 'shut') setMark(m.home, real, 'never');
        const link = join(m.home, `link-${id}`);
        symlinkSync(real, link);
        m.write(join(m.home, `${id}.jsonl`), claude(`${id}1`, link));
        await m.hook('claude-code', id, join(m.home, `${id}.jsonl`), link);
        rmSync(real, { recursive: true });
      }
      await m.sync();
      expect(m.lines()).toEqual({ open: ['open1'] });
      expect(owns(m)).toEqual([false]);
      // The link too, and the session goes on elsewhere: the mark still holds.
      rmSync(join(m.home, 'link-shut'));
      m.write(join(m.home, 'shut.jsonl'), claude('shut2', m.home));
      await m.hook('claude-code', 'shut', join(m.home, 'shut.jsonl'), m.home);
      await m.sync();
      expect(m.lines()).toEqual({ open: ['open1'] });
    },
  );

  it('counts as private when nobody saw it while it was there', async () => {
    const m = machine();
    const gone = join(m.home, 'gone');
    m.write(join(m.home, 'g.jsonl'), claude('g1', gone));
    await m.hook('claude-code', 'g', join(m.home, 'g.jsonl'), gone);
    await m.sync();
    expect(owns(m)).toEqual([true]);
  });

  it("with a team agent's key it is left out, said by name, and not tried again", async () => {
    const m = machine({}, { teamAgent: true });
    const gone = join(m.home, 'gone');
    m.write(join(m.home, 'g.jsonl'), claude('g1', gone));
    m.write(join(m.home, 'h.jsonl'), claude('h1', m.home));
    await m.hook('claude-code', 'g', join(m.home, 'g.jsonl'), gone, 'SessionEnd');
    await m.hook('claude-code', 'h', join(m.home, 'h.jsonl'), m.home, 'SessionEnd');
    expect(await m.sync()).toBe(0);
    expect(m.lines()).toEqual({ h: ['h1'] });
    expect(m.posts()).toBe(2);
    const left = { waiting: 0, leftOut: [{ session: 'claude-code:g', folder: gone }] };
    expect(captureStatus(m.home)).toMatchObject(left);
    // Neither by the next sender, nor when the session goes on.
    m.write(join(m.home, 'g.jsonl'), claude('g2', gone));
    await m.hook('claude-code', 'g', join(m.home, 'g.jsonl'), gone, 'SessionEnd');
    await m.pass(2 * DAY);
    expect(await m.sync()).toBe(0);
    expect(m.posts()).toBe(2);
    expect(captureStatus(m.home)).toMatchObject(left);
    expect(m.log()).toContain('claude-code:g: not sent, only for its person');
    // Another key may have a place for it.
    m.io.env.ONEBRAIN_API_KEY = ['ob', 'other', 'key'].join('_');
    await m.hook('claude-code', 'g', join(m.home, 'g.jsonl'), gone, 'SessionStart');
    expect(captureStatus(m.home)).toMatchObject({ waiting: 0 }); // what was said before it had that key
    m.write(join(m.home, 'g.jsonl'), claude('g3', gone));
    await m.hook('claude-code', 'g', join(m.home, 'g.jsonl'), gone, 'SessionEnd');
    expect(captureStatus(m.home)).toMatchObject({ waiting: 1, leftOut: [] });
  });
});

describe('one session in several files', () => {
  const files = (m: Machine) => {
    const path = (account: string) => join(m.home, account, 'projects/-work-app/k.jsonl');
    return {
      path,
      say: (account: string, uuids: string[]) =>
        m.write(path(account), uuids.map((uuid) => claude(uuid, m.home)).join('')),
      hook: (account: string, event?: string) =>
        m.hook('claude-code', 'k', path(account), m.home, event),
      copy: (from: string, to: string, how = copyFileSync) => {
        mkdirSync(dirname(path(to)), { recursive: true });
        how(path(from), path(to));
      },
    };
  };

  it('goes up once when a person goes back and forth between two accounts', async () => {
    const m = machine();
    const f = files(m);
    f.say('.claude-a', ids('k', 1, 2));
    await f.hook('.claude-a');
    await m.sync();
    f.copy('.claude-a', '.claude-b');
    f.say('.claude-b', ids('k', 3, 4));
    await f.hook('.claude-b');
    await m.sync();
    f.copy('.claude-b', '.claude-a');
    f.say('.claude-a', ids('k', 5, 6));
    await f.hook('.claude-a', 'SessionEnd');
    await m.sync();
    expect(m.lines()).toEqual({ k: ids('k', 1, 6) });
    const refs = m.sources().map(({ ref }) => ref);
    expect(new Set(refs).size).toBe(refs.length);
  });

  it('goes up once when no sender ran before the copies were made', async () => {
    const m = machine();
    const f = files(m);
    f.say('.claude-a', ids('k', 1, 2));
    await f.hook('.claude-a');
    for (const account of ['.claude-b', '.claude-0']) {
      f.copy('.claude-a', account);
      await f.hook(account);
    }
    f.say('.claude-a', ['fork-a']);
    f.say('.claude-b', ['fork-b']);
    f.say('.claude-0', ['fork-0']);
    await f.hook('.claude-b', 'SessionEnd');
    await m.sync();
    expect(m.lines().k?.sort()).toEqual(['fork-0', 'fork-a', 'fork-b', 'k1', 'k2']);
    expect(captureStatus(m.home).waiting).toBe(0);
  });

  it('goes on where the first file was when that one was moved, by hand too', async () => {
    for (const sentFirst of [true, false]) {
      const m = machine();
      const f = files(m);
      f.say('.claude-a', ids('k', 1, 2));
      await f.hook('.claude-a');
      if (sentFirst) await m.sync();
      f.copy('.claude-a', '.claude-b', renameSync);
      f.say('.claude-b', ['k3']);
      await f.hook('.claude-b', 'SessionEnd');
      await m.sync();
      expect(m.lines()).toEqual({ k: ids('k', 1, 3) });
    }
  });

  // The independent check of DEV-34294, finding 1: what another file sent went up again once it was gone.
  it.each<[string, (f: ReturnType<typeof files>) => string]>([
    [
      'copied back, and deleted there',
      (f) => {
        f.copy('.claude-b', '.claude-a');
        rmSync(f.path('.claude-b'));
        return '.claude-a';
      },
    ],
    [
      'moved back over the first',
      (f) => {
        f.copy('.claude-b', '.claude-a', renameSync);
        return '.claude-a';
      },
    ],
    [
      'moved on to a third account',
      (f) => {
        f.copy('.claude-b', '.claude-c', renameSync);
        return '.claude-c';
      },
    ],
    [
      'copied to a third account, and deleted there',
      (f) => {
        f.copy('.claude-b', '.claude-c');
        rmSync(f.path('.claude-b'));
        return '.claude-c';
      },
    ],
    [
      'moved to a third account and from there to the first',
      (f) => {
        f.copy('.claude-b', '.claude-c', renameSync);
        f.copy('.claude-c', '.claude-a', renameSync);
        return '.claude-a';
      },
    ],
  ])('goes up once when its second file is %s', async (_what, move) => {
    for (const isSent of [true, false]) {
      const m = machine();
      const f = files(m);
      f.say('.claude-a', ids('k', 1, 2));
      await f.hook('.claude-a');
      await m.sync();
      f.copy('.claude-a', '.claude-b');
      f.say('.claude-b', ids('k', 3, 4));
      await f.hook('.claude-b');
      await m.sync();
      f.say('.claude-b', ['k5']);
      await f.hook('.claude-b');
      if (isSent) await m.sync();
      const now = move(f);
      f.say(now, ['k6']);
      await f.hook(now, 'SessionEnd');
      await m.sync();
      expect({ isSent, ...m.lines() }).toEqual({ isSent, k: ids('k', 1, 6) });
      expect(captureStatus(m.home).waiting).toBe(0);
    }
  });

  it('sends what was said in one file after a copy, when the copy that went further is gone', async () => {
    const m = machine();
    const f = files(m);
    f.say('.claude-a', ['k1']);
    await f.hook('.claude-a');
    await m.sync();
    f.copy('.claude-a', '.claude-b');
    f.say('.claude-b', ['b1', 'b2', 'b3']);
    await f.hook('.claude-b');
    await m.sync();
    rmSync(f.path('.claude-b'));
    // Lines as long as the other's: only their text tells the two apart.
    f.say('.claude-a', ['a1', 'a2', 'a3', 'a4']);
    await f.hook('.claude-a', 'SessionEnd');
    await m.sync();
    expect(m.lines().k?.sort()).toEqual(['a1', 'a2', 'a3', 'a4', 'b1', 'b2', 'b3', 'k1']);
  });

  it('loses nothing when a file is written over with another text, and that one is copied', async () => {
    const m = machine();
    const f = files(m);
    f.say('.claude-a', ids('k', 1, 6));
    await f.hook('.claude-a');
    await m.sync();
    // What was sent of the old text says nothing about the new one, nor about its copy.
    rmSync(f.path('.claude-a'));
    f.say('.claude-a', ['k1', 'n2', 'n3']);
    f.copy('.claude-a', '.claude-b');
    await f.hook('.claude-b', 'SessionEnd');
    await m.sync();
    expect(m.lines()).toEqual({ k: [...ids('k', 1, 6), 'k1', 'n2', 'n3'] });
  });

  it('goes on in a copy after a new key, as one file does', async () => {
    const m = machine();
    const f = files(m);
    f.say('.claude-a', ids('k', 1, 3));
    await f.hook('.claude-a');
    await m.sync();
    m.io.env.ONEBRAIN_API_KEY = ['ob', 'other', 'key'].join('_');
    f.copy('.claude-a', '.claude-b');
    await f.hook('.claude-b', 'SessionStart'); // the first run with that key: it goes on from here
    f.say('.claude-b', ['k4']);
    await f.hook('.claude-b');
    await m.sync();
    await f.hook('.claude-a', 'SessionStart'); // it goes on with that key too
    f.say('.claude-a', ['a4']);
    await f.hook('.claude-a', 'SessionEnd');
    await m.sync();
    expect(m.lines()).toEqual({ k: [...ids('k', 1, 4), 'a4'] });
    // One that waits for the old key's sender holds nothing back: that one may never run again.
    m.write(join(m.home, '.claude-a/n.jsonl'), claude('n1', m.home));
    await m.hook('claude-code', 'n', join(m.home, '.claude-a/n.jsonl'), m.home);
    m.io.env.ONEBRAIN_API_KEY = ['ob', 'third', 'key'].join('_');
    const next = join(m.home, '.claude-b/n.jsonl');
    m.write(next, claude('n1', m.home));
    await m.hook('claude-code', 'n', next, m.home, 'SessionStart');
    m.write(next, claude('n2', m.home));
    await m.hook('claude-code', 'n', next, m.home, 'SessionEnd');
    await m.sync();
    // Not `n1`: it was said before the third key was here, and nobody knows whose that one is.
    expect(m.lines().n).toEqual(['n2']);
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'is not held back by a first file that cannot be read, and does not send again what that one sent',
    async () => {
      for (const sentFirst of [true, false]) {
        const m = machine();
        const f = files(m);
        f.say('.claude-a', ids('k', 1, 2));
        await f.hook('.claude-a');
        if (sentFirst) await m.sync();
        f.copy('.claude-a', '.claude-b');
        f.say('.claude-b', ['k3']);
        chmodSync(f.path('.claude-a'), 0);
        await f.hook('.claude-b', 'SessionEnd');
        await m.sync();
        expect(m.lines()).toEqual({ k: ids('k', 1, 3) });
        // Readable again, it goes on after what both share.
        chmodSync(f.path('.claude-a'), 0o600);
        f.say('.claude-a', ['a3']);
        await f.hook('.claude-a', 'SessionEnd');
        await m.sync();
        expect(m.lines()).toEqual({ k: [...ids('k', 1, 3), 'a3'] });
        expect(captureStatus(m.home).waiting).toBe(0);
      }
    },
  );

  it('goes up once on random days, with copies that come and go', { timeout: 60_000 }, async () => {
    for (let seed = 1; seed <= (Number(process.env.RANDOM_DAYS) || 12); seed++) {
      const { lines, there, refs } = await randomDays(seed, false);
      const twice = lines.filter((one, n) => lines.indexOf(one) !== n);
      const lost = there.filter((one) => !lines.includes(one));
      expect({ seed, twice, lost }).toEqual({ seed, twice: [], lost: [] });
      expect({ seed, refs: new Set(refs).size }).toEqual({ seed, refs: refs.length });
      // Without the sender's having seen each fork while the file it left was there, nobody can tell what
      // the two share: a text that is new to it goes up from its start. So does one that was written over
      // another. That sends lines twice, and never loses one.
      const mixed = await randomDays(seed, true);
      const gone = mixed.there.filter((one) => !mixed.lines.includes(one));
      expect({ seed, gone }).toEqual({ seed, gone: [] });
    }
  });

  /**
   * One session over some days in four accounts: a person goes on where they are, in a copy or in a file
   * they moved, or goes back to an older one, and deletes files. `mixed`: also to one the sender does not
   * know, and over one that said something of its own. `there`: what is in a file at the end.
   */
  async function randomDays(seed: number, mixed: boolean) {
    let state = seed * 2_654_435_761;
    const random = () => {
      state = (state + 0x6d2b79f5) | 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
    };
    const pick = <T>(all: T[]): T => all[Math.floor(random() * all.length)] as T;
    const m = machine();
    const f = files(m);
    const accounts = ['.claude-a', '.claude-b', '.claude-c', '.claude-d'];
    const here = () => accounts.filter((account) => existsSync(f.path(account)));
    let said = 0;
    const say = async (account: string) => {
      // Of one length, so that two texts often have a line that starts at the same place.
      const uuids = Array.from({ length: 1 + Math.floor(random() * 3) }, () => `${1000 + said++}`);
      f.say(account, uuids);
      if (random() < 0.9) await f.hook(account, random() < 0.2 ? 'SessionEnd' : 'Stop');
    };
    const text = (account: string) => readFileSync(f.path(account), 'utf8');
    /** What was last in each place, also in one that is empty now. */
    const last: Record<string, string> = {};
    const isSent = (account: string) =>
      m
        .state('k')
        .some(({ path, offset }) => path === f.path(account) && offset === last[account]?.length);
    let at = pick(accounts);
    await say(at);
    for (let n = 0; n < 25; n++) {
      const what = random();
      if (what < 0.35) await say(at);
      else if (what < 0.6) await m.sync();
      else if (what < 0.85) {
        const older = accounts.filter(
          (account) => account !== at && (mixed || text(at).startsWith(last[account] ?? '')),
        );
        if (older.length === 0) continue;
        const to = pick(older);
        f.copy(at, to, random() < 0.5 ? renameSync : copyFileSync);
        at = to;
        await say(at);
      } else if (what < 0.93) {
        const old = here().filter((account) => account === at || mixed || isSent(account));
        at = pick(old);
        await say(at);
      } else {
        const old = here().filter((account) => account !== at);
        if (old.length > 0) rmSync(f.path(pick(old)));
      }
      if (random() < 0.1) await m.pass(DAY);
      for (const account of here()) last[account] = text(account);
    }
    for (const account of here()) await f.hook(account, 'SessionEnd');
    await m.sync();
    const there = here().flatMap((account) =>
      readFileSync(f.path(account), 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line).uuid as string),
    );
    return { lines: m.lines().k ?? [], there, refs: m.sources().map(({ ref }) => ref) };
  }

  it('does not send the last line again that went without its line end', async () => {
    const m = machine();
    const f = files(m);
    f.say('.claude-a', ['k1']);
    m.write(f.path('.claude-a'), claude('k2', m.home).trim());
    await f.hook('.claude-a', 'SessionEnd');
    await m.sync();
    f.copy('.claude-a', '.claude-b');
    m.write(f.path('.claude-b'), `\n${claude('k3', m.home)}`);
    await f.hook('.claude-b', 'SessionEnd');
    await m.sync();
    expect(m.lines()).toEqual({ k: ids('k', 1, 3) });
  });

  it('keeps what was private in one file private in the other', async () => {
    const m = machine();
    const f = files(m);
    const own = m.folder('own');
    setMark(m.home, own, 'private');
    m.write(f.path('.claude-a'), claude('k1', m.home));
    await m.hook('claude-code', 'k', f.path('.claude-a'), own); // only the hook names that folder
    await m.sync();
    f.copy('.claude-a', '.claude-b');
    f.say('.claude-b', ['k2']);
    await f.hook('.claude-b', 'SessionEnd');
    await m.sync();
    expect(m.sources().map(({ own, lines }) => [own, lines.length])).toEqual([
      [true, 1],
      [true, 1],
    ]);
  });

  it('sends two texts whole that only have the same id', async () => {
    const m = machine();
    const f = files(m);
    f.say('.claude-a', ['k1']);
    f.say('.claude-b', ['other']);
    await f.hook('.claude-a', 'SessionEnd');
    await f.hook('.claude-b', 'SessionEnd');
    await m.sync();
    expect(m.lines().k?.sort()).toEqual(['k1', 'other']);
  });

  it.skipIf(process.platform === 'win32')(
    'goes up once when two accounts are links to the same folder',
    async () => {
      const m = machine();
      const f = files(m);
      f.say('.claude-a', ['k1']);
      symlinkSync(join(m.home, '.claude-a'), join(m.home, '.claude-b'));
      await f.hook('.claude-a');
      for (let n = 2; n <= 6; n++) {
        m.at(n * 10, () => {
          f.say('.claude-b', [`k${n}`]);
          return f.hook('.claude-b');
        });
      }
      m.at(300, () => f.say('.claude-b', ['k7']));
      m.at(301, () => f.hook('.claude-b', 'SessionEnd'));
      await m.sync();
      if (m.left() > 0) await m.pass(5 * MINUTE);
      await m.sync();
      expect(m.lines()).toEqual({ k: ids('k', 1, 7) });
      expect(m.sources().length).toBeLessThanOrEqual(3);
    },
  );

  it('follows a Codex session into the archive and back', async () => {
    const m = machine();
    const name = 'rollout-2026-12-24T09-00-00-x.jsonl';
    const live = join(m.home, '.codex/sessions/2026/12/24', name);
    const away = join(m.home, '.codex/archived_sessions', name);
    mkdirSync(dirname(away), { recursive: true });
    m.write(live, meta('x', m.home, 'cli') + codex('x1'));
    await m.hook('codex', 'x', live, m.home);
    await m.sync();
    m.write(live, codex('x2'));
    renameSync(live, away);
    await m.sync();
    expect(m.lines()).toEqual({ x: ['x1', 'x2'] });
    expect(m.state('x').map(({ path }) => path)).toEqual([away]);
    renameSync(away, live);
    m.write(live, codex('x3'));
    await m.hook('codex', 'x', live, m.home, 'SessionEnd');
    await m.sync();
    expect(m.lines()).toEqual({ x: ['x1', 'x2', 'x3'] });
    expect(existsSync(away)).toBe(false);
  });
});

// What decides who a line goes to may be gone within the minute: the mark of a folder, the folder itself, the
// other file of the session. The sender finds a line within 5 seconds and notes that then, on a machine that
// knows 30,000 sessions too. With the real hook and the real onebrain private.
describe('a session at rest that goes on with no hook, while another one keeps the sender at work', () => {
  const AGAIN = 163;
  const pathOf = (m: Machine, id: string) => join(m.home, `.claude/projects/-work-app/${id}.jsonl`);
  /** Where each line of session a went, by its id. */
  const wentTo = (m: Machine) =>
    Object.fromEntries(
      m
        .sources()
        .filter(({ ref }) => ref.startsWith('claude-code:a'))
        .flatMap(({ own, lines }) =>
          lines.map((one) => [JSON.parse(one).uuid, own ? 'private' : 'team']),
        ),
    );
  /** Session a ended at second 2, and another one has a hook every 10 seconds. */
  const start = () => {
    const m = machine();
    const app = m.folder('work/app');
    const other = m.folder('work/other');
    m.at(1, () => m.write(pathOf(m, 'a'), claude('a1', app)));
    m.at(2, () => m.hook('claude-code', 'a', pathOf(m, 'a'), app, 'SessionEnd'));
    m.at(3, () => m.write(pathOf(m, 'live'), claude('live1', other)));
    for (let second = 4; second <= AGAIN + 100; second += 10) {
      m.at(second, () => m.hook('claude-code', 'live', pathOf(m, 'live'), other));
    }
    return { m, app };
  };
  const run = async (m: Machine) => {
    await m.skip();
    await m.sync();
    expect(m.left()).toBe(0);
  };

  it('goes to the team though the worktree it ran in is deleted 20 seconds later', async () => {
    const { m, app } = start();
    setMark(m.home, m.folder('work/mine'), 'private'); // then a folder nobody can ask may be that one
    const tree = join(m.home, 'work/tree');
    m.at(AGAIN - 1, () => mkdirSync(tree));
    m.at(AGAIN, () => m.write(pathOf(m, 'a'), claude('a2', app) + claude('a3', tree)));
    m.at(AGAIN + 20, () => rmSync(tree, { recursive: true }));
    m.at(AGAIN + 90, () => m.write(pathOf(m, 'a'), claude('a4', app)));
    await run(m);
    expect(wentTo(m)).toEqual({ a1: 'team', a2: 'team', a3: 'team', a4: 'team' });
  });

  it('goes as private though the mark of its folder is taken off 40 seconds later', async () => {
    const { m, app } = start();
    const mark = (args: string[]) => privateCommand.run(args, { ...m.io, cwd: app });
    m.at(AGAIN - 2, () => mark([app]));
    m.at(AGAIN, () => m.write(pathOf(m, 'a'), claude('a2', app)));
    m.at(AGAIN + 40, () => mark(['--off', app]));
    await run(m);
    expect(wentTo(m)).toEqual({ a1: 'team', a2: 'private' });
  });

  it('goes to its own team though another sign-in takes the session up 40 seconds later', async () => {
    const { m, app } = start();
    const { api } = fakeApi({});
    const env = { ...m.io.env, ONEBRAIN_API_KEY: ['ob', 'other'].join('_') };
    const { io: other } = testIo({ api, home: m.home, env });
    beginHere(other);
    m.at(AGAIN, () => m.write(pathOf(m, 'a'), claude('a2', app)));
    m.at(AGAIN + 40, async () => {
      const input = {
        hook_event_name: 'SessionStart',
        session_id: 'a',
        transcript_path: pathOf(m, 'a'),
        cwd: app,
      };
      const readStdin = async () => JSON.stringify(input);
      await handleHook(['claude-code', '--shared'], { ...other, readStdin }, () => {});
    });
    m.at(AGAIN + 45, () => m.write(pathOf(m, 'a'), claude('a3', app)));
    await run(m);
    expect(wentTo(m)).toEqual({ a1: 'team', a2: 'team' }); // what comes after is the other one's
  });

  it('goes as private though the private copy that another sign-in noted is deleted before that', async () => {
    const { m, app } = start();
    const mine = m.folder('work/mine');
    setMark(m.home, mine, 'private');
    const copy = join(m.home, '.claude-b/projects/-work-mine/a.jsonl');
    const env = { ...m.io.env, ONEBRAIN_API_KEY: ['ob', 'other'].join('_') };
    // It goes on, so its line waits 30 seconds.
    m.at(AGAIN - 1, () => m.hook('claude-code', 'a', pathOf(m, 'a'), app));
    m.at(AGAIN, () => m.write(pathOf(m, 'a'), claude('a2', app)));
    m.at(AGAIN + 4, async () => {
      mkdirSync(dirname(copy), { recursive: true });
      copyFileSync(pathOf(m, 'a'), copy);
      m.write(copy, claude('b1', mine));
      const input = {
        hook_event_name: 'Stop',
        session_id: 'a',
        transcript_path: copy,
        cwd: mine,
      };
      const readStdin = async () => JSON.stringify(input);
      await handleHook(['claude-code', '--shared'], { ...m.io, env, readStdin }, () => {});
    });
    m.at(AGAIN + 23, () => rmSync(copy));
    await run(m);
    expect(wentTo(m)).toEqual({ a1: 'team', a2: 'private' });
  });
});
