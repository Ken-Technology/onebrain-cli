// A server that does not answer in time holds two prompts, not every one (src/recall-late.ts, DEV-35560).
import { spawn } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { targetOf } from '../src/capture/target.ts';
import type { Io } from '../src/client.ts';
import { configDir } from '../src/config.ts';
import { saveDevice } from '../src/device.ts';
import { clock, hookInput } from '../src/hook.ts';
import { hookAgain, parseRecall, recallAsk } from '../src/recall-ask.ts';
import {
  givePlace,
  LATE_COUNTS_MS,
  LATE_ROW,
  type Late,
  LOST_WAITS,
  UNWAITED,
  UNWAITED_ENDS_MS,
  unwaited,
} from '../src/recall-late.ts';
import { quickRecall } from '../src/recall-quick.ts';
import { testIo } from './helpers.ts';

const PROMPT = 'When does Acme renew?';
const ARGS = ['--hook', 'claude-code'];
const CLI = fileURLToPath(new URL('../src/index.ts', import.meta.url));
/** What a hook is started with: by it the recall that nobody waits for is started. */
const STARTED = [CLI, 'recall', ...ARGS];
const hook = (prompt = PROMPT) => JSON.stringify({ hook_event_name: 'UserPromptSubmit', prompt });
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let opened: (() => unknown)[] = [];
// A hook is started with no option of Node's; Vitest's own workers have some.
const { execArgv } = process;
beforeAll(() => {
  process.execArgv = [];
});
afterAll(() => {
  process.execArgv = execArgv;
});
afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of opened.reverse()) await close();
  opened = [];
  clock.startedAt = 0;
});

/** A One Brain server that answers a search after `answerMs`; Infinity: never. */
async function brain() {
  const at = { answerMs: 0, status: 200, url: '', searches: [] as string[], connections: 0 };
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req.setEncoding('utf8')) body += chunk;
    at.searches.push(JSON.parse(body).query);
    if (at.answerMs === Number.POSITIVE_INFINITY) return;
    await pause(at.answerMs);
    res.statusCode = at.status;
    res.setHeader('content-type', 'application/json');
    if (at.status !== 200) return void res.end('{"error":{"code":"busy","message":"Busy"}}');
    const hit = { id: 'm1', kind: 'memory', path: null, snippet: 'Acme renews', confidence: 0.8 };
    res.end(JSON.stringify({ data: [hit], vector: true, workspace: 'kenso' }));
  });
  server.on('connection', () => {
    at.connections += 1;
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const close = () => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  };
  opened.push(close);
  at.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return Object.assign(at, { close });
}

/** A connected machine. */
function machine({ url }: { url: string }, env: Record<string, string> = {}, stdin = hook()): Io {
  const home = mkdtempSync(join(tmpdir(), 'late-'));
  opened.unshift(() => rmSync(home, { recursive: true, force: true }));
  saveDevice(home, { url, workspace: 'kenso', key: 'ob_device', agentId: 'a1', person: 'p1' });
  return testIo({ home, stdin, env }).io;
}
const noteFile = (io: Io) => join(configDir(io.home), `capture-${targetOf(io).id}.late.json`);
const noted = (io: Io): { late: number; at: number; owed: number } | null =>
  existsSync(noteFile(io)) ? JSON.parse(readFileSync(noteFile(io), 'utf8')) : null;
const note = (io: Io, late: number, at = Date.now(), owed = 0) =>
  writeFileSync(noteFile(io), JSON.stringify({ late, at, owed }));
/** The place of the one recall that nobody waits for: there while one is at work. */
const placeFile = (io: Io) => noteFile(io).replace(/json$/, 'asking');
/** In the place of that process: one that is started and over at once, and has said nothing. */
const startsAndEnds = (io: Io) =>
  vi.spyOn(unwaited, 'start').mockImplementation((_started, _input, _env, mark) => {
    givePlace({ home: io.home, target: targetOf(io).id } as Late, mark);
    return true;
  });

/** One recall of a hook, with `budgetMs` of the 1.5 seconds left, and how long it was waited for. */
async function recall(
  io: Io,
  {
    budgetMs = 1_500,
    args = ARGS,
    started = STARTED,
  }: { budgetMs?: number; args?: string[]; started?: string[] | null } = {},
) {
  const from = performance.now();
  clock.startedAt = from - (1_500 - budgetMs);
  const out = await quickRecall(args, io, started);
  return { out, ms: performance.now() - from };
}
/** In the place of the process that nobody waits for: what it was started with, and when it is over. */
function unwaitedHere(io: Io) {
  const starts: { started: string[]; input: string; env: Record<string, string | undefined> }[] =
    [];
  /** What it has left of its own 1.5 seconds. */
  const left = { ms: 1_500 };
  let over: Promise<unknown> = Promise.resolve();
  vi.spyOn(unwaited, 'start').mockImplementation((started, input, env, mark) => {
    starts.push({ started, input, env });
    // As index.ts runs it: the same arguments, its own 1.5 seconds, and its mark in its environment.
    const child = { ...io, env: { ...env, [UNWAITED]: mark }, readStdin: async () => input };
    over = pause(0).then(() => {
      clock.startedAt = performance.now() - (1_500 - left.ms);
      return quickRecall(started.slice(2), child, started);
    });
    return true;
  });
  return { starts, left, over: () => over };
}

describe('a server that does not answer a recall in time', () => {
  it('holds two prompts and no third: that one is asked where nobody waits, at a fifth of the wait or less', async () => {
    const server = await brain();
    server.answerMs = Number.POSITIVE_INFINITY;
    const io = machine(server);
    const start = startsAndEnds(io);
    const waited = [];
    for (let n = 0; n < LATE_ROW; n++) {
      const { out, ms } = await recall(io);
      expect(out).toBe('');
      waited.push(ms);
      expect(noted(io)?.late).toBe(n + 1);
    }
    expect(start).not.toHaveBeenCalled();
    expect(server.searches).toHaveLength(LATE_ROW);
    const connections = server.connections;
    const quiet = [];
    for (let n = 0; n < 5; n++) {
      const { out, ms } = await recall(io);
      expect(out).toBe('');
      quiet.push(ms);
    }
    // The baseline is read in this run: the wait of the prompts before, on the same machine. The
    // middle one of five, since a machine that stalls once holds one of them for no reason of its own.
    expect((quiet.sort((a, b) => a - b)[2] ?? 0) * 5).toBeLessThan(Math.min(...waited));
    // It opened nothing itself, and handed on what a hook reads of its input.
    expect(server.connections).toBe(connections);
    expect(start).toHaveBeenCalledTimes(5);
    const [started, input, env, mark] = start.mock.calls[0] ?? [];
    expect(started).toEqual(STARTED);
    expect(hookInput(input ?? '')).toEqual({ prompt: PROMPT, cwd: null });
    expect(env).toBe(io.env);
    expect(mark).toMatch(/^\d+\.\d+$/);
  }, 60_000);

  it('loses one prompt when the server is back: the one that finds it out, where nobody waits', async () => {
    const server = await brain();
    server.answerMs = Number.POSITIVE_INFINITY;
    const io = machine(server);
    const { starts, over } = unwaitedHere(io);
    note(io, LATE_ROW, Date.now() - 1_000);
    // Still down: the one that nobody waits for runs out of time too, and the note stays.
    expect((await recall(io)).out).toBe('');
    await over();
    expect(noted(io)?.late).toBe(LATE_ROW + 1);
    expect(server.searches).toHaveLength(1);

    server.answerMs = 0;
    const lost = [];
    for (let n = 0; n < 4; n++) {
      const { out } = await recall(io);
      await over();
      lost.push(out === '');
    }
    expect(lost).toEqual([true, false, false, false]);
    // No row any more, and the three that were waited for since are off what the lost one cost.
    expect(noted(io)).toMatchObject({ late: 0, owed: LOST_WAITS - 3 });
    expect(existsSync(placeFile(io))).toBe(false);
    // One search for each prompt, as before: the lost one's was made where nobody waited.
    expect(server.searches).toHaveLength(1 + 4);
    expect(starts).toHaveLength(2);
  }, 60_000);

  it('never keeps a prompt from a server that is slow once in a while, or on a machine that is', async () => {
    const server = await brain();
    const io = machine(server);
    const start = vi.spyOn(unwaited, 'start').mockImplementation(() => true);
    const printed = [];
    // One answer in three is late, never two in a row: every other one is printed.
    for (let n = 0; n < 6; n++) {
      const slow = n % 3 === 0;
      server.answerMs = slow ? Number.POSITIVE_INFINITY : 0;
      printed.push((await recall(io)).out !== '');
      expect(noted(io)).toEqual(slow ? { late: 1, at: expect.any(Number), owed: 0 } : null);
    }
    expect(printed).toEqual([false, true, true, false, true, true]);
    // A recall that had its question ready only in the second half of its time ran out of it by
    // this machine's doing: nothing is noted of the server.
    server.answerMs = Number.POSITIVE_INFINITY;
    for (let n = 0; n < LATE_ROW + 1; n++) {
      expect((await recall(io, { budgetMs: 600 })).out).toBe('');
      expect(noted(io)).toBeNull();
    }
    expect(start).not.toHaveBeenCalled();
    expect(server.searches).toHaveLength(6 + LATE_ROW + 1);
  }, 60_000);

  it('counts fifty that began together and ran out of time together as one', async () => {
    const server = await brain();
    server.answerMs = Number.POSITIVE_INFINITY;
    const io = machine(server);
    const start = vi.spyOn(unwaited, 'start').mockImplementation(() => true);
    // On a machine too busy to have one of fifty questions ready in half its time, nothing is noted of
    // the server (the test before this one): then the fifty begin together once more.
    const fifty = async (before = noted(io)?.at) => {
      for (let tries = 0; ; tries++) {
        clock.startedAt = performance.now();
        const all = await Promise.all(
          Array.from({ length: 50 }, () => quickRecall(ARGS, io, STARTED)),
        );
        if (noted(io)?.at !== before || tries === 5) return all;
      }
    };
    const all = await fifty();
    expect(all).toEqual(all.map(() => ''));
    expect(noted(io)?.late).toBe(1);
    expect(readdirSync(configDir(io.home)).filter((name) => name.endsWith('.tmp'))).toEqual([]);
    // So the next prompt asks and waits. With that one in time, nothing is noted any more.
    server.answerMs = 0;
    expect((await recall(io)).out).toContain('Acme renews');
    expect(noted(io)).toBeNull();
    // Fifty together after one that was late before they began make the row, by one.
    server.answerMs = Number.POSITIVE_INFINITY;
    note(io, 1, Date.now() - 1_000);
    await fifty();
    expect(noted(io)?.late).toBe(2);
    expect(start).not.toHaveBeenCalled();
  }, 120_000);

  it('trusts no note that is old, from a clock that was set, or no note at all', async () => {
    const server = await brain();
    const io = machine(server);
    const start = startsAndEnds(io);
    mkdirSync(configDir(io.home), { recursive: true });
    const notes = [
      () => note(io, 5, Date.now() - LATE_COUNTS_MS - 1_000),
      () => note(io, 5, Date.now() + 3_600_000),
      () => writeFileSync(noteFile(io), '{"late":"5","at":"now"}'),
      () => writeFileSync(noteFile(io), 'x'.repeat(5_000)),
      () => note(io, LATE_ROW - 1),
    ];
    for (const write of notes) {
      write();
      expect((await recall(io)).out).toContain('Acme renews');
      expect(noted(io)).toBeNull();
    }
    expect(start).not.toHaveBeenCalled();
    // The ones it does trust: up to the last second, and one that another recall wrote a moment ago,
    // which this one's clock may read as a moment ahead.
    for (const at of [Date.now() - LATE_COUNTS_MS + 5_000, Date.now() + 2_000]) {
      note(io, LATE_ROW, at);
      expect((await recall(io)).out).toBe('');
    }
    expect(start).toHaveBeenCalledTimes(2);
    expect(server.searches).toHaveLength(notes.length);
  });

  it('notes it for one server and sign-in: another key, or another server, in the same home waits', async () => {
    const server = await brain();
    const other = await brain();
    const io = machine(server);
    const start = vi.spyOn(unwaited, 'start').mockImplementation(() => true);
    note(io, LATE_ROW);
    // Another person's token for the same server, and the same one for another server.
    const token = { ONEBRAIN_TOKEN: 'tok', ONEBRAIN_WORKSPACE: 'kenso' };
    for (const { url } of [server, other]) {
      const one = { ...io, env: { ...io.env, ONEBRAIN_URL: url, ...token } };
      expect((await recall(one)).out).toContain('Acme renews');
      expect(noted(one)).toBeNull();
    }
    expect([server.searches.length, other.searches.length]).toEqual([1, 1]);
    expect(start).not.toHaveBeenCalled();
    expect(noted(io)?.late).toBe(LATE_ROW);
    expect((await recall(io)).out).toBe('');
    expect(start).toHaveBeenCalledTimes(1);
  });

  it('waits as before where nothing can be noted, and with ONEBRAIN_RECALL_WAIT=always', async () => {
    const server = await brain();
    server.answerMs = Number.POSITIVE_INFINITY;
    const start = vi.spyOn(unwaited, 'start').mockImplementation(() => true);
    // A note that cannot be written, as on a full disk: a folder is in its place.
    const closed = machine(server);
    mkdirSync(join(noteFile(closed), 'x'), { recursive: true });
    for (let n = 0; n < LATE_ROW + 1; n++) expect((await recall(closed)).out).toBe('');
    expect(server.searches).toHaveLength(LATE_ROW + 1);
    expect(readdirSync(configDir(closed.home)).filter((name) => name.endsWith('.tmp'))).toEqual([]);
    // The setting: nothing is noted, and a note that is there is not read.
    const always = machine(server, { ONEBRAIN_RECALL_WAIT: 'always' });
    expect((await recall(always)).out).toBe('');
    expect(noted(always)).toBeNull();
    note(always, LATE_ROW);
    expect((await recall(always)).out).toBe('');
    expect(server.searches).toHaveLength(LATE_ROW + 3);
    expect(start).not.toHaveBeenCalled();
  }, 60_000);

  it('asks and waits as before on a machine that starts no process', async () => {
    const server = await brain();
    const start = vi.spyOn(unwaited, 'start').mockImplementation(() => false);
    const io = machine(server);
    note(io, LATE_ROW);
    expect((await recall(io)).out).toContain('Acme renews');
    expect(start).toHaveBeenCalledTimes(1);
    expect(server.searches).toHaveLength(1);
    expect(noted(io)).toBeNull();
    // The place it took for the process is free again: the next prompt may try.
    expect(existsSync(placeFile(io))).toBe(false);
    // And what Node itself cannot start is such a machine: no command by this name.
    vi.restoreAllMocks();
    const node = process.execPath;
    process.execPath = join(io.home, 'no-node-here');
    try {
      expect(unwaited.start(STARTED, '{}', io.env, 'mark')).toBe(false);
    } finally {
      process.execPath = node;
    }
  });

  it('still prints what needs no server, waits for a command a person typed, and starts nothing for a prompt that asks nothing', async () => {
    const server = await brain();
    const start = vi.spyOn(unwaited, 'start').mockImplementation(() => true);
    const io = machine(server);
    note(io, LATE_ROW);
    // A prompt with no subject of its own: no search before, and no process now.
    expect((await recall({ ...io, readStdin: async () => hook('yes') })).out).toBe('');
    // A .onebrain.json that cannot be used: its one line, as before.
    mkdirSync(join(io.home, '.git'));
    writeFileSync(join(io.home, '.onebrain.json'), '{"scope":"not a list"}');
    expect((await recall(io)).out).toContain('.onebrain.json');
    rmSync(join(io.home, '.onebrain.json'));
    expect(start).not.toHaveBeenCalled();
    expect(noted(io)?.late).toBe(LATE_ROW);
    // Without --hook somebody typed it and reads the answer; and without what it was started with.
    expect((await recall(io, { args: ['when', 'does', 'Acme', 'renew?'] })).out).toContain(
      'Acme renews',
    );
    note(io, LATE_ROW);
    expect((await recall(io, { started: null })).out).toContain('Acme renews');
    expect(start).not.toHaveBeenCalled();
  });

  it('takes the note away with any answer in time, and leaves it with none', async () => {
    const server = await brain();
    const io = machine(server);
    const child = { ...io, env: { ...io.env, [UNWAITED]: '1' } };
    const start = vi.spyOn(unwaited, 'start').mockImplementation(() => true);
    // The one that nobody waits for asks, whatever is noted, and starts no other. Any answer in time
    // ends the row. One that no prompt could have printed cost no prompt anything: nothing is owed
    // for it, and what was owed before still is.
    server.status = 503;
    note(io, LATE_ROW);
    expect((await recall(child)).out).toBe('');
    expect(noted(io)).toBeNull();
    note(io, LATE_ROW, Date.now(), 7);
    expect((await recall(child)).out).toBe('');
    expect(noted(io)).toMatchObject({ late: 0, owed: 7 });
    expect(server.searches).toHaveLength(2);
    // One that was waited for takes a row away and notes nothing.
    note(io, LATE_ROW - 1);
    expect((await recall(io)).out).toBe('');
    expect(noted(io)).toBeNull();
    expect(server.searches).toHaveLength(3);
    // A server that refuses the connection says nothing either way: what is noted stays.
    await server.close();
    for (const late of [LATE_ROW, 1]) {
      note(io, late);
      expect((await recall(child)).out).toBe('');
      expect(noted(io)).toMatchObject({ late, owed: 0 });
    }
    expect(start).not.toHaveBeenCalled();
  });

  it('waits for the next hundred recalls after a prompt that got nothing from a server that answers', async () => {
    const server = await brain();
    const io = machine(server);
    const { starts, over } = unwaitedHere(io);
    note(io, LATE_ROW);
    // The server is back, and the prompt that finds it out is lost.
    expect((await recall(io)).out).toBe('');
    await over();
    expect(noted(io)).toMatchObject({ late: 0, owed: LOST_WAITS });
    // Late again at once: every prompt waits, whatever the row says. One less is owed with each.
    server.answerMs = Number.POSITIVE_INFINITY;
    for (let n = 1; n <= LATE_ROW + 1; n++) {
      const { out, ms } = await recall(io);
      expect(out).toBe('');
      expect(ms).toBeGreaterThan(1_000);
      expect(noted(io)).toMatchObject({ late: n, owed: LOST_WAITS - n });
    }
    expect(starts).toHaveLength(1);
    // In time again: each one is printed, and with the last one owed nothing is noted any more.
    server.answerMs = 0;
    for (let n = LATE_ROW + 2; n < LOST_WAITS; n++) {
      expect((await recall(io)).out).toContain('Acme renews');
    }
    expect(noted(io)).toMatchObject({ late: 0, owed: 1 });
    expect((await recall(io)).out).toContain('Acme renews');
    expect(noted(io)).toBeNull();
    // What is owed is a number of recalls and no time: a note from another day still holds it, and its
    // row counts no more. A number that nobody wrote counts as the most that can be owed.
    server.answerMs = Number.POSITIVE_INFINITY;
    note(io, LATE_ROW + 5, Date.now() - 86_400_000, 3);
    expect((await recall(io)).ms).toBeGreaterThan(1_000);
    expect(noted(io)).toMatchObject({ late: 1, owed: 2 });
    note(io, LATE_ROW, Date.now(), 1e9);
    expect((await recall(io)).ms).toBeGreaterThan(1_000);
    expect(noted(io)).toMatchObject({ late: LATE_ROW + 1, owed: LOST_WAITS - 1 });
    // With nothing owed the row counts again: no prompt waits.
    note(io, LATE_ROW);
    expect((await recall(io)).ms).toBeLessThan(1_000);
    expect(starts).toHaveLength(2);
    await over();
  }, 120_000);

  it('answers a server that is late one prompt in four as often as waiting for every prompt does, but for one in a hundred', async () => {
    // The second agent's check of #1125: the first 100 prompts of its plan random-25 (seed 1125). L is
    // a prompt the server never answers. The rule before lost 6 of the 78 that it does answer.
    const PLAN =
      'ooooooooLLoLooooooLoooooLLoooooLooooooLoLLLooooooooooLooooLLooLLoLoLLooooooooLoLooooooooooooLooooooLo';
    // It answers by the number in the prompt, so every way of asking meets the same server.
    const server = createServer(async (req, res) => {
      let body = '';
      for await (const chunk of req.setEncoding('utf8')) body += chunk;
      const n = Number(/train (\d+)/.exec(JSON.parse(body).query)?.[1]);
      if (PLAN[n] !== 'o') return;
      res.setHeader('content-type', 'application/json');
      const hit = { id: 'm1', kind: 'memory', path: null, snippet: 'Hourly', confidence: 0.8 };
      res.end(JSON.stringify({ data: [hit], vector: true, workspace: 'kenso' }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    opened.push(() => {
      server.closeAllConnections();
      return new Promise((resolve) => server.close(resolve));
    });
    const io = machine({ url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` });
    const { over } = unwaitedHere(io);
    let printed = 0;
    for (let n = 0; n < PLAN.length; n++) {
      const asked = { ...io, readStdin: async () => hook(`When does deploy train ${n} leave?`) };
      if ((await recall(asked)).out !== '') printed += 1;
      await over(); // the one that nobody waits for has said what it found before the next prompt
    }
    const answerable = [...PLAN].filter((state) => state === 'o').length;
    // Waiting for every prompt, as before the note, prints every one of them.
    expect(answerable - printed).toBeLessThanOrEqual(PLAN.length / LOST_WAITS);
  }, 300_000);

  it('starts one at a time: a prompt that comes while that one is at work starts none and asks nothing', async () => {
    const server = await brain();
    server.answerMs = Number.POSITIVE_INFINITY;
    const io = machine(server);
    const { starts, over } = unwaitedHere(io);
    note(io, LATE_ROW);
    expect((await recall(io)).out).toBe('');
    expect(existsSync(placeFile(io))).toBe(true);
    for (let n = 0; n < 5; n++) expect((await recall(io)).ms).toBeLessThan(1_000);
    expect(starts).toHaveLength(1);
    await over();
    expect(server.searches).toHaveLength(1);
    expect(noted(io)?.late).toBe(LATE_ROW + 1);
    // It is over and gave its place back: of fifty prompts at once, one starts the next.
    expect(existsSync(placeFile(io))).toBe(false);
    clock.startedAt = performance.now();
    const fifty = Array.from({ length: 50 }, () => quickRecall(ARGS, io, STARTED));
    expect(await Promise.all(fifty)).toEqual(fifty.map(() => ''));
    expect(starts).toHaveLength(2);
    await over();
    expect(server.searches).toHaveLength(2);
    // A place that was never given back, as of one that was ended from outside, holds for its time.
    writeFileSync(placeFile(io), `${Date.now() - 1_000}.1`);
    expect((await recall(io)).out).toBe('');
    expect(starts).toHaveLength(2);
    writeFileSync(placeFile(io), `${Date.now() - UNWAITED_ENDS_MS - 2_000}.1`);
    expect((await recall(io)).out).toBe('');
    expect(starts).toHaveLength(3);
    await over();
    expect(existsSync(placeFile(io))).toBe(false);
    // A place with no mark in it is nobody's, however new: no recall makes one, as each makes its
    // place whole or not at all. The next prompt takes it and leaves nothing beside it.
    const nobodys = [
      () => writeFileSync(placeFile(io), ''),
      () => writeFileSync(placeFile(io), '?'),
    ];
    if (process.platform !== 'win32' && process.getuid?.() !== 0)
      nobodys.push(() => writeFileSync(placeFile(io), `${Date.now()}.1`, { mode: 0o000 }));
    for (const [n, leave] of nobodys.entries()) {
      leave();
      expect((await recall(io)).out).toBe('');
      expect(starts).toHaveLength(4 + n);
      expect(readFileSync(placeFile(io), 'utf8')).toMatch(/^\d+\.\d+$/);
      await over();
      expect(readdirSync(configDir(io.home)).filter((name) => /asking/.test(name))).toEqual([]);
    }
    // The one that nobody waits for pays nothing off what is owed: it was not waited for.
    note(io, 0, Date.now(), 5);
    const child = { ...io, env: { ...io.env, [UNWAITED]: 'a mark' } };
    expect((await recall(child)).out).toBe('');
    expect(noted(io)).toMatchObject({ late: 1, owed: 5 });
  }, 60_000);

  it('asks and waits where the place cannot be taken, though a row is noted there', async () => {
    const server = await brain();
    const start = vi.spyOn(unwaited, 'start').mockImplementation(() => true);
    // A folder is where the place would be.
    const io = machine(server);
    note(io, LATE_ROW);
    mkdirSync(join(placeFile(io), 'x'), { recursive: true });
    expect((await recall(io)).out).toContain('Acme renews');
    expect(noted(io)).toBeNull();
    // A folder that lets nothing be made or removed, so the note of a row stays in it: every prompt is
    // answered all the same. Before, each was asked where nobody waits, for ten minutes.
    const isClosed = process.platform !== 'win32' && process.getuid?.() !== 0;
    if (isClosed) {
      const closed = machine(server);
      note(closed, LATE_ROW);
      chmodSync(configDir(closed.home), 0o500);
      opened.push(() => chmodSync(configDir(closed.home), 0o700));
      for (let n = 0; n < 2; n++) expect((await recall(closed)).out).toContain('Acme renews');
      expect(noted(closed)?.late).toBe(LATE_ROW);
    }
    expect(start).not.toHaveBeenCalled();
    expect(server.searches).toHaveLength(isClosed ? 3 : 1);
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'answers every prompt on a disk that takes nothing more, though an empty place was left there',
    async () => {
      const server = await brain();
      const start = vi.spyOn(unwaited, 'start').mockImplementation(() => true);
      // What a full disk left of a recall before this change: its place, made and never written. It
      // read as held for four seconds, and the prompts of that time printed nothing and asked nothing.
      const io = machine(server);
      note(io, LATE_ROW);
      writeFileSync(placeFile(io), '');
      chmodSync(configDir(io.home), 0o500);
      opened.push(() => chmodSync(configDir(io.home), 0o700));
      const three = await Promise.all([recall(io), recall(io), recall(io)]);
      expect(three.map(({ out }) => out?.includes('Acme renews'))).toEqual([true, true, true]);
      expect(server.searches).toHaveLength(3);
      expect(start).not.toHaveBeenCalled();
    },
  );

  it('takes the usual spellings of ONEBRAIN_RECALL_WAIT, and says once that it knows no other value', async () => {
    const server = await brain();
    const start = vi.spyOn(unwaited, 'start').mockImplementation(() => true);
    const withWait = (value: string) => {
      const home = mkdtempSync(join(tmpdir(), 'late-'));
      opened.unshift(() => rmSync(home, { recursive: true, force: true }));
      saveDevice(home, { url: server.url, workspace: 'kenso', key: 'ob_device', agentId: 'a1' });
      const made = testIo({ home, stdin: hook(), env: { ONEBRAIN_RECALL_WAIT: value } });
      note(made.io, LATE_ROW);
      return made;
    };
    // Every prompt waits, and a note that is there is neither read nor changed.
    for (const value of ['always', 'Always', 'ALWAYS', ' 1 ', 'true', 'Yes', 'on']) {
      const { io, stderr } = withWait(value);
      expect((await recall(io)).out, value).toContain('Acme renews');
      expect(noted(io)?.late, value).toBe(LATE_ROW);
      expect(stderr(), value).toBe('');
    }
    expect(start).not.toHaveBeenCalled();
    // The rule, as with no setting.
    const byRule = ['', 'auto', 'AUTO', '0', 'false', 'no', 'Off'];
    for (const value of byRule) {
      const { io, stderr } = withWait(value);
      expect((await recall(io)).out, value).toBe('');
      expect(stderr(), value).toBe('');
    }
    expect(start).toHaveBeenCalledTimes(byRule.length);
    // Any other value: every prompt waits, and one line names the value, once.
    const { io, stderr } = withWait('sometimes');
    for (let n = 0; n < 3; n++) expect((await recall(io)).out).toContain('Acme renews');
    expect(stderr().match(/ONEBRAIN_RECALL_WAIT="sometimes" is not a value/g)).toHaveLength(1);
    expect(stderr().trimEnd().split('\n')).toHaveLength(1);
    expect(noted(io)?.late).toBe(LATE_ROW);
    // Another one is another mistake, and what it holds cannot write a line of its own.
    const other = { ...io, env: { ...io.env, ONEBRAIN_RECALL_WAIT: 'never\nOne Brain: x' } };
    for (let n = 0; n < 2; n++) expect((await recall(other)).out).toContain('Acme renews');
    expect(stderr().trimEnd().split('\n')).toHaveLength(2);
    expect(stderr()).toContain('ONEBRAIN_RECALL_WAIT="never one brain: x"');
    expect(start).toHaveBeenCalledTimes(byRule.length);
  });

  it('goes quiet again after one quick 503 in the middle of an outage', async () => {
    const server = await brain();
    server.answerMs = Number.POSITIVE_INFINITY;
    const io = machine(server);
    const { starts, over } = unwaitedHere(io);
    note(io, LATE_ROW);
    expect((await recall(io)).ms).toBeLessThan(1_000);
    await over();
    expect(noted(io)).toMatchObject({ late: LATE_ROW + 1, owed: 0 });
    // What stands before the server answers once, at once and with nothing a prompt prints.
    server.answerMs = 0;
    server.status = 503;
    expect((await recall(io)).out).toBe('');
    await over();
    expect(noted(io)).toBeNull();
    // It hangs again: two prompts wait and the third does not, as at the start of the outage. With a
    // hundred owed for the 503, every one of the next hundred waited.
    server.answerMs = Number.POSITIVE_INFINITY;
    for (let n = 0; n < LATE_ROW; n++) expect((await recall(io)).ms).toBeGreaterThan(1_000);
    expect((await recall(io)).ms).toBeLessThan(1_000);
    expect(starts).toHaveLength(3);
    await over();
  }, 60_000);

  it('leaves only when the system has the whole input for the process it started', async () => {
    const io = machine({ url: 'http://127.0.0.1:9' });
    // A process whose input is taken late, as on macOS, where 8 KB of it are held for a process.
    let taken = () => {};
    const stdin = {
      on: () => stdin,
      end: (_input: string, done: () => void) => {
        taken = done;
      },
    };
    const child = { pid: 1, stdin, on: () => child, unref: () => {} };
    vi.spyOn(process.getBuiltinModule('node:child_process'), 'spawn').mockReturnValue(
      child as never,
    );
    let started: boolean | undefined;
    const start = Promise.resolve(unwaited.start(STARTED, 'x'.repeat(30_000), io.env, 'a mark'));
    void start.then((ok) => {
      started = ok;
    });
    await pause(50);
    expect(started).toBeUndefined();
    taken();
    expect(await start).toBe(true);
  });

  it('hands on no more of a pasted prompt than a recall reads, and the same question comes of it', async () => {
    const pasted = `  ${'Acme renews in March and Globex in May. '.repeat(800_000)}`;
    const raw = JSON.stringify({ prompt: pasted, cwd: '/somewhere', transcript_path: '/x.jsonl' });
    expect(raw.length).toBeGreaterThan(30_000_000);
    const again = hookAgain(raw);
    expect(Buffer.byteLength(again)).toBeLessThan(64 * 1024);
    // Characters that JSON writes long, and ones of three bytes: still under what a pipe holds.
    const long = hookAgain(
      JSON.stringify({ prompt: '\u0001€'.repeat(20_000), cwd: 'c'.repeat(4_000) }),
    );
    expect(Buffer.byteLength(long)).toBeLessThan(64 * 1024);
    const parsed = parseRecall(ARGS);
    if (!parsed) throw new Error('no arguments');
    const io = { stderr: () => {}, cwd: tmpdir(), home: tmpdir() };
    const asks = [];
    for (const stdin of [raw, again]) {
      asks.push(await recallAsk(parsed, { ...io, readStdin: async () => stdin }));
    }
    expect(asks[1]).toEqual(asks[0]);
    expect(hookInput(again).cwd).toBe('/somewhere');
    expect(hookInput(hookAgain('not JSON'))).toEqual({ prompt: null, cwd: null });
  });
});

describe.skipIf(process.platform === 'win32')('the recall that nobody waits for', () => {
  it('is a process of its own that asks for the same prompt, takes the note away and is gone', async () => {
    const server = await brain();
    const io = machine(server);
    note(io, LATE_ROW);
    // On a busy machine one may run out of time itself: then the next prompt starts another.
    let lost = 0;
    const row = () => noted(io)?.late ?? 0;
    for (const end = Date.now() + 60_000; row() >= LATE_ROW; lost++) {
      if (Date.now() > end) throw new Error('the note stayed');
      expect((await recall(io)).out).toBe('');
      // Until it is over: it gave its place back, or was ended from outside.
      for (let n = 0; n < 500 && existsSync(placeFile(io)); n++) await pause(10);
      rmSync(placeFile(io), { force: true });
    }
    expect(lost).toBeGreaterThanOrEqual(1);
    expect(noted(io)).toMatchObject({ late: 0, owed: LOST_WAITS });
    expect(server.searches.every((query) => query === PROMPT)).toBe(true);
    expect((await recall(io)).out).toContain('Acme renews');
    expect(noted(io)?.owed).toBe(LOST_WAITS - 1);
  }, 90_000);

  it('is ended from outside what it does, when that never lets go', async () => {
    /** How a process ended, and after how long. One that is still there after `stopMs` is stopped. */
    const endOf = async (args: string[], env: NodeJS.ProcessEnv, input = '', stopMs = 30_000) => {
      const from = performance.now();
      const child = spawn(process.execPath, args, { env, stdio: ['pipe', 'ignore', 'ignore'] });
      child.stdin.on('error', () => {}).end(input);
      const stop = setTimeout(() => child.kill('SIGTERM'), stopMs);
      const signal = await new Promise((resolve) => child.on('close', (_code, by) => resolve(by)));
      clearTimeout(stop);
      return { signal, ms: performance.now() - from };
    };
    // Work that never gives the process's own timers a turn.
    const late = new URL('../src/recall-late.ts', import.meta.url).href;
    const busy = `import { unwaited } from ${JSON.stringify(late)}; unwaited.ends(300); for (;;);`;
    expect((await endOf(['--input-type=module', '-e', busy], process.env)).signal).toBe('SIGKILL');
    // One that stays, and says so each time, is given more; once it says nothing it is ended all the same.
    const stays = `import { unwaited } from ${JSON.stringify(late)}; const goesOn = unwaited.ends(3_000);
      let left = 45; setInterval(() => { goesOn(); if (--left === 0) for (;;); }, 100);`;
    const stayed = await endOf(['--input-type=module', '-e', stays], process.env);
    expect(stayed.signal).toBe('SIGKILL');
    expect(stayed.ms).toBeGreaterThan(4_500);
    // And the command itself, started as the one that nobody waits for, against a server that never
    // answers: after a second its work lets nothing else run, its own 1.5 seconds included.
    const server = await brain();
    server.answerMs = Number.POSITIVE_INFINITY;
    const io = machine(server);
    const hangs = join(io.home, 'hangs.mjs');
    writeFileSync(
      hangs,
      "import { isMainThread } from 'node:worker_threads';\nif (isMainThread) setTimeout(() => { for (;;); }, 1_000);\n",
    );
    const env = {
      ...process.env,
      ...io.env,
      NODE_OPTIONS: `--import=${pathToFileURL(hangs).href}`,
    };
    const asked = await endOf(STARTED, { ...env, [UNWAITED]: 'a mark' }, hook());
    expect(asked.signal).toBe('SIGKILL');
    expect(asked.ms).toBeGreaterThan(UNWAITED_ENDS_MS);
    // A hook that somebody waits for has the client's limit for that, and none of its own.
    const waited = await endOf(STARTED, env, hook(), 8_000);
    expect(waited.signal).toBe('SIGTERM');
  }, 120_000);
});
