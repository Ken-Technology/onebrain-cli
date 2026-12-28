// The keeper: what a prompt starts to hold a connection for the next ones (src/recall-keep.ts, DEV-35179).
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, inject, it, vi } from 'vitest';
import { holdLine } from '../src/capture/hold.ts';
import { setOff } from '../src/capture/switch.ts';
import { targetOf } from '../src/capture/target.ts';
import type { Io } from '../src/client.ts';
import { configDir } from '../src/config.ts';
import { saveDevice } from '../src/device.ts';
import { clock } from '../src/hook.ts';
import { keepLine } from '../src/recall-keep.ts';
import { takeMark, unwaited } from '../src/recall-late.ts';
import { KEEP, keeper, keeperPlace, lineFor } from '../src/recall-line.ts';
import { patience, quickRecall } from '../src/recall-quick.ts';
import { keyId, rememberKeyWorkspace } from '../src/sign-in.ts';
import { homeVars, testIo } from './helpers.ts';

const PROMPT = 'When does Acme renew?';
const ARGS = ['--hook', 'claude-code'];
const hook = JSON.stringify({ hook_event_name: 'UserPromptSubmit', prompt: PROMPT });
const CLI = fileURLToPath(new URL('../src/index.ts', import.meta.url));
/** Started in front of CLI: the same hook, with a minute more than its own time, for a machine at work. */
const PATIENT = fileURLToPath(new URL('./support/patient-hook.ts', import.meta.url));
const src = (name: string) => JSON.stringify(new URL(`../src/${name}`, import.meta.url).href);
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(what: () => unknown, ms = 20_000) {
  for (const end = Date.now() + ms; !(await what()); await pause(10)) {
    if (Date.now() > end) throw new Error('it did not come to that');
  }
}

/** What a test opened, closed after it, the last first. */
let opened: (() => unknown)[] = [];
// A hook is started with no option of Node's; Vitest's own workers have some.
const { execArgv } = process;
const REAL = { ...patience };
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
  Object.assign(patience, REAL);
  clock.startedAt = 0;
});

/** A One Brain server. A connection it knows from `GET /healthz` is one that somebody holds. */
async function brain(name: string, answerMs = 0) {
  const at = {
    ...{ url: '', status: 200, answerMs, keys: '' },
    ...{ health: [] as number[], searches: [] as boolean[] },
  };
  const server = createServer(async (req, res) => {
    for await (const _ of req);
    const from = req.socket.remotePort ?? 0;
    if (req.url === '/healthz') {
      at.health.push(from);
      return void res.end('{}');
    }
    at.searches.push(at.health.includes(from));
    at.keys += `${req.headers.authorization} `;
    await pause(at.answerMs);
    res.statusCode = at.status;
    const snippet = `${name} knows`;
    const hit = { id: 'm1', kind: 'memory', path: null, snippet, confidence: 0.8 };
    res.end(JSON.stringify({ data: [hit], vector: true, workspace: 'kenso' }));
  });
  server.keepAliveTimeout = 120_000;
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  opened.push(() => {
    server.closeAllConnections();
    server.close();
  });
  at.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return at;
}

/** Not in the file's own temp folder: a socket's path may have 103 characters. */
const SHORT = process.platform === 'darwin' ? '/tmp' : dirname(inject('onebrainCliTestTemp'));
/** The keepers that run with this home. */
const keepers = (home: string): number[] =>
  readdirSync('/proc').flatMap((pid) => {
    try {
      const of = (file: string) => readFileSync(`/proc/${pid}/${file}`, 'utf8').split('\0');
      return of('cmdline').includes(KEEP) && of('environ').includes(`HOME=${home}`)
        ? [Number(pid)]
        : [];
    } catch {
      return []; // no process, or it just ended
    }
  });
const kill = async (home: string) => {
  for (const pid of keepers(home)) process.kill(pid, 'SIGKILL');
  await until(() => keepers(home).length === 0);
};
function newHome(): string {
  const home = mkdtempSync(join(SHORT, 'ob-'));
  opened.push(async () => {
    if (process.platform === 'linux') await kill(home);
    rmSync(home, { recursive: true, force: true });
  });
  return home;
}
function ioFor(home: string, env: Record<string, string> = {}): Io {
  const { io } = testIo({ home, stdin: hook, env });
  targetOf(io); // the machine's random text
  return io;
}
/** A connected machine. */
function machine({ url }: { url: string }, key = 'ob_device'): Io {
  const home = newHome();
  saveDevice(home, { url, workspace: 'kenso', key, agentId: 'a1', person: 'person-1' });
  return ioFor(home);
}
const pathOf = (io: Io): string => lineFor(io) ?? expect.fail('no line here');
const inoOf = (path: string) => statSync(path, { throwIfNoEntry: false })?.ino;
/** The time after which the next prompt may start a keeper again is over. */
const longAgo = (path: string) =>
  writeFileSync(keeperPlace(path), `${Date.now() - 120_000}.1`, { mode: 0o600 });

/** A prompt's hook, as a client starts it. */
async function prompts(home: string, env: Record<string, string> = {}, first = [PATIENT]) {
  const from = performance.now();
  const child = spawn(process.execPath, [...first, CLI, 'recall', ...ARGS], {
    env: { ...homeVars(home), PATH: '', ...env },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  let out = '';
  child.stdout.setEncoding('utf8').on('data', (chunk) => {
    out += chunk;
  });
  child.stdin.end(hook);
  const [code] = await once(child, 'close');
  return { out, code, ms: performance.now() - from };
}
/** The same in this process, as the entry asks. */
function recall(io: Io, args = ARGS, started: string[] | null = [CLI, 'recall', ...ARGS]) {
  clock.startedAt = performance.now();
  return quickRecall(args, io, started);
}
/**
 * One that waits for the line as long as it takes: to a server on this machine its own connection is open at
 * once, and would win.
 */
function unhurried(io: Io) {
  patience.takes = patience.answer = 60_000;
  clock.startedAt = performance.now() + 60_000;
  return quickRecall(ARGS, io, [CLI, 'recall', ...ARGS]);
}
/** Keeps the line in this process, with a minute of `minuteMs`. */
function keeps(io: Io, minuteMs: number) {
  const place = keeperPlace(pathOf(io));
  const mark = takeMark(place, 0);
  vi.spyOn(unwaited, 'ends').mockReturnValue(() => {}); // it would end this process
  return { place, ended: keepLine(io, mark ?? '', minuteMs) };
}

describe.skipIf(process.platform !== 'linux')('the keeper, as a program of its own', () => {
  it('is one for twenty prompts at once, and the next prompts find its connection', async () => {
    const server = await brain('here', 1_500);
    const { home } = machine(server);
    const first = await Promise.all(Array.from({ length: 20 }, () => prompts(home)));
    for (const { out, code } of first) expect([out, code]).toEqual([expect.any(String), 0]);
    expect(first.every(({ out }) => out.includes('here knows'))).toBe(true);
    await until(() => server.health.length > 0);
    await pause(500);
    // Each keeper opens a connection as soon as it has the line: there was never another.
    expect(server.health).toHaveLength(1);
    const [pid, ...others] = keepers(home);
    expect(others).toEqual([]);
    const path = pathOf(ioFor(home));
    expect(statSync(path).mode & 0o777).toBe(0o600);
    // Nothing of the key or of a prompt in its arguments, nor of a prompt in a file.
    const args = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0');
    expect(args.slice(1, 4)).toEqual([CLI, 'recall', KEEP]);
    expect(args.slice(4)).toEqual([readFileSync(keeperPlace(path), 'utf8'), '']);
    for (const name of readdirSync(configDir(home), { recursive: true, encoding: 'utf8' })) {
      const file = join(configDir(home), name);
      if (statSync(file).isFile()) expect(readFileSync(file, 'utf8'), name).not.toContain('Acme');
    }

    server.answerMs = 0;
    server.searches.length = 0;
    for (let n = 0; n < 3; n++) expect(await unhurried(ioFor(home))).toContain('here knows');
    expect(server.searches).toEqual([true, true, true]);
    expect(keepers(home)).toEqual([pid]);
  }, 90_000);

  it('costs a prompt nothing when it was killed or hangs, and the next one is started', async () => {
    const server = await brain('here');
    const io = machine(server);
    const path = pathOf(io);
    expect((await prompts(io.home)).out).toContain('here knows');
    await until(() => existsSync(path) && server.health.length === 1);
    const [pid = 0] = keepers(io.home);

    // It hangs: the system still takes the connection to its socket, and nobody answers there.
    process.kill(pid, 'SIGSTOP');
    longAgo(path);
    server.searches.length = 0;
    expect((await prompts(io.home)).out).toContain('here knows');
    expect(server.searches).toEqual([false]);
    // Also of a server that says nothing: the hook ends within its own time, and prints nothing.
    server.status = 503;
    const from = performance.now();
    expect(await recall(io)).toBe('');
    expect(performance.now() - from).toBeLessThan(1_500);
    server.status = 200;
    expect(keepers(io.home)).toEqual([pid]);

    process.kill(pid, 'SIGKILL');
    await until(() => keepers(io.home).length === 0);
    expect(existsSync(path)).toBe(true); // its socket stays, and nobody listens
    server.searches.length = 0;
    expect((await prompts(io.home)).out).toContain('here knows');
    expect(server.searches).toEqual([false]);
    await until(() => server.health.length === 2);
    expect(keepers(io.home)).toHaveLength(1);
    expect(keepers(io.home)).not.toContain(pid);
  }, 90_000);

  it('is one for each key and server of a home, and each asks its own server alone', async () => {
    const [a, b] = [await brain('a'), await brain('b')];
    const home = newHome();
    const as = ({ url }: { url: string }, key: string) => {
      rememberKeyWorkspace(home, keyId(key, url), 'kenso');
      return { ONEBRAIN_URL: url, ONEBRAIN_API_KEY: key };
    };
    const shells = [
      { env: as(a, 'ob_1'), says: 'a knows', to: a },
      { env: as(b, 'ob_2'), says: 'b knows', to: b },
    ];
    for (const { env, says, to } of shells) {
      expect((await prompts(home, env)).out).toContain(says);
      await until(() => to.health.length === 1);
    }
    expect(keepers(home)).toHaveLength(2);
    expect(new Set(shells.map(({ env }) => pathOf(ioFor(home, env)))).size).toBe(2);
    for (const { env, says, to } of [...shells, ...shells]) {
      to.searches.length = 0;
      expect(await unhurried(ioFor(home, env))).toContain(says);
      expect(to.searches).toEqual([true]);
    }
    expect([a.keys, b.keys]).toEqual(['Bearer ob_1 '.repeat(3), 'Bearer ob_2 '.repeat(3)]);
    expect(keepers(home)).toHaveLength(2);
  }, 90_000);

  it('leaves the socket of another one alone, and is ended when it stands still', async () => {
    const io = machine(await brain('here'));
    const path = pathOf(io);
    /** `then` runs in it beside the line. It is killed when it stands still for three of its minutes. */
    const program = async (minuteMs: number, then = '') => {
      const mark = takeMark(keeperPlace(path), 0);
      const file = join(io.home, 'keeper.ts');
      writeFileSync(
        file,
        `import { homedir } from 'node:os';
        import { keepLine } from ${src('recall-keep.ts')};
        ${then}
        await keepLine({ env: process.env, home: homedir(), workspace: null }, '${mark}', ${minuteMs});`,
      );
      const env = { ...homeVars(io.home), PATH: '' };
      const child = spawn(process.execPath, [file], { env, stdio: 'ignore' });
      opened.push(() => child.kill('SIGKILL'));
      const ended = once(child, 'close');
      await until(() => existsSync(path) || child.exitCode !== null || child.signalCode !== null);
      return ended;
    };
    const ended = program(3_000); // nine seconds: a busy machine holds a healthy one up for a while too
    await until(() => existsSync(path));
    rmSync(path);
    writeFileSync(path, 'the socket of another one');
    const other = inoOf(path);
    expect(await ended).toEqual([0, null]);
    expect(inoOf(path)).toBe(other);
    rmSync(path);
    expect(await program(100, 'setTimeout(() => { for (;;); }, 300);')).toEqual([null, 'SIGKILL']);
  }, 60_000);
});

describe.skipIf(process.platform === 'win32')('the keeper', () => {
  it('is started by an answered hook alone, and by none that finds the line held', async () => {
    const start = vi.spyOn(keeper, 'start').mockImplementation(() => {});
    const server = await brain('here');
    const io = machine(server);
    expect(await recall(io)).toContain('here knows');
    expect(start.mock.calls).toEqual([[pathOf(io), CLI, io]]);
    start.mockClear();

    // Not by a person's own command, nor for a server that answers with an error.
    expect(await recall(io, ['what', 'is', 'Acme?'])).toContain('here knows');
    expect(await recall(io, ARGS, null)).toContain('here knows');
    server.status = 503;
    expect(await recall(io)).toBe('');
    server.status = 200;
    // Nor with the token of a sign-in service, which is another one each hour.
    const token = { ONEBRAIN_URL: server.url, ONEBRAIN_TOKEN: 't', ONEBRAIN_WORKSPACE: 'kenso' };
    expect(await recall(ioFor(newHome(), token))).toContain('here knows');
    // Nor where capture was switched off, until it is on again.
    setOff(io.home, true);
    expect(await recall(io)).toContain('here knows');
    expect(start).not.toHaveBeenCalled();
    setOff(io.home, false);

    const line = holdLine(io);
    opened.push(line.end);
    await until(() => line.isReached() && server.health.length === 1);
    await pause(50);
    // Three at once: one goes over the line, and the others hear that it is busy.
    server.searches.length = 0;
    const three = await Promise.all([unhurried(io), unhurried(io), unhurried(io)]);
    expect(three.map((out) => out?.includes('here knows'))).toEqual([true, true, true]);
    expect(server.searches.filter(Boolean).length).toBeGreaterThan(0);
    expect(start).not.toHaveBeenCalled();
  });

  it('starts once in a minute at the most, and never without the place it was given', async () => {
    const io = machine(await brain('here'));
    const path = pathOf(io);
    const place = keeperPlace(path);
    keeper.start(path, join(io.home, 'none.ts'), io);
    const mark = readFileSync(place, 'utf8');
    keeper.start(path, join(io.home, 'none.ts'), io);
    expect(readFileSync(place, 'utf8')).toBe(mark);
    longAgo(path);
    keeper.start(path, join(io.home, 'none.ts'), io);
    expect(Number.parseFloat(readFileSync(place, 'utf8'))).toBeGreaterThan(Date.now() - 60_000);
    for (const other of ['', '1.1']) await keepLine(io, other, 5);
    expect(existsSync(path)).toBe(false);
  });

  it('ends after 240 looks without a prompt, and leaves nothing behind', async () => {
    const server = await brain('here');
    const io = machine(server);
    const { place, ended } = keeps(io, 10);
    await until(() => server.health.length === 1);
    await pause(1_200);
    const from = performance.now();
    expect(await unhurried(io)).toContain('here knows');
    expect(server.searches).toEqual([true]);
    await ended;
    // Counted from the prompt on, not from its start.
    expect(performance.now() - from).toBeGreaterThan(2_300);
    expect([existsSync(pathOf(io)), existsSync(place)]).toEqual([false, false]);
  });

  it('ends when it is of no use any more: another key, capture off, no server', async () => {
    const server = await brain('here');
    const ends: ((io: Io) => void)[] = [
      (io) =>
        saveDevice(io.home, { url: server.url, workspace: 'kenso', key: 'ob_new', agentId: 'a1' }),
      (io) => rmSync(join(configDir(io.home), 'device.json')),
      (io) => setOff(io.home, true),
    ];
    for (const end of ends) {
      const io = machine(server);
      const path = pathOf(io);
      const { place, ended } = keeps(io, 100);
      await until(() => existsSync(path));
      await pause(250);
      expect(existsSync(path)).toBe(true);
      end(io);
      await ended;
      expect([existsSync(path), existsSync(place)]).toEqual([false, false]);
    }
    const nobody = machine({ url: 'http://127.0.0.1:9' });
    await keeps(nobody, 100).ended;
    expect(existsSync(pathOf(nobody))).toBe(false);
  });

  it('keeps the line beside a sender, which stays all the same and takes it once it is free', async () => {
    const server = await brain('here');
    const io = machine(server);
    const path = pathOf(io);
    const one = holdLine(io);
    await until(() => one.isReached());
    const own = inoOf(path);
    const sender = holdLine(io, { everyMs: 50 });
    opened.push(sender.end);
    await pause(200);
    expect([sender.holds(), sender.isReached(), inoOf(path)]).toEqual([true, false, own]);
    expect(one.asked()).toBe(0); // to look who has the line is no question
    expect(server.health).toHaveLength(1);
    one.end();
    await until(() => sender.isReached() && server.health.length === 2);
    await pause(50);
    expect(await unhurried(io)).toContain('here knows');
    expect([sender.asked(), server.searches]).toEqual([1, [true]]);
  });

  it('loses the line to the sender when both took it in the same moment', async () => {
    const server = await brain('here');
    const io = machine(server);
    const path = pathOf(io);
    const sender = holdLine(io);
    opened.push(sender.end);
    await until(() => sender.isReached());
    // As one that found nobody there a moment before: it deletes the sender's socket and listens in its place.
    rmSync(path);
    const other = holdLine(io);
    opened.push(other.end);
    await until(() => other.isReached());
    expect(sender.isReached()).toBe(false);
    expect(sender.holds()).toBe(true);
    await until(() => sender.isReached());
    expect(other.isReached()).toBe(false); // by which a keeper ends
    await pause(50);
    expect(await unhurried(io)).toContain('here knows');
    expect([sender.asked(), other.asked(), sender.holds()]).toEqual([1, 0, true]);
  });
});
