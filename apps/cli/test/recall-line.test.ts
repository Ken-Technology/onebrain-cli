// A recall over the connection the capture sender keeps open (src/recall-line.ts, src/capture/hold.ts).
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type IncomingMessage } from 'node:http';
import { createServer as createTlsServer } from 'node:https';
import { type AddressInfo, connect, createServer as createNetServer, type Socket } from 'node:net';
import { networkInterfaces } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  inject,
  it,
  vi,
} from 'vitest';
import { holdLine } from '../src/capture/hold.ts';
import { setMark } from '../src/capture/private.ts';
import { registerSession, takeLock } from '../src/capture/state.ts';
import { senderLock, targetOf } from '../src/capture/target.ts';
import { getClient, type Io } from '../src/client.ts';
import { syncCaptures } from '../src/commands/capture.ts';
import { handleHook } from '../src/commands/init.ts';
import longRecall from '../src/commands/recall.ts';
import { configDir } from '../src/config.ts';
import { saveDevice } from '../src/device.ts';
import { clock } from '../src/hook.ts';
import { UNWAITED, unwaited } from '../src/recall-late.ts';
import { linePath, NOTHING_ASKED, postSearch, recallTo } from '../src/recall-line.ts';
import { patience, quickRecall } from '../src/recall-quick.ts';
import { keyId, rememberKeyWorkspace } from '../src/sign-in.ts';
import { homeVars, testIo } from './helpers.ts';

const PROMPT = 'When does Acme renew?';
const ARGS = ['--hook', 'claude-code'];
/** A secret in a scope: the sender does not pass it on either (DEV-32571). */
const TOKEN = ['ghp', 'a1B2c3D4e5F6g7H8i9J0a1B2c3D4e5F6g7H8'].join('_');
/** A folder named by an id, which is none: it goes as it is written. */
const BY_ID = `notion/${'9b2c1f0e7d6a5b4c3d2e1f0a9b8c7d6e'}`;
const hook = JSON.stringify({ hook_event_name: 'UserPromptSubmit', prompt: PROMPT });
const CLI = fileURLToPath(new URL('../src/index.ts', import.meta.url));
/** Started in front of CLI: the same hook, with a minute more than its own time. */
const PATIENT = fileURLToPath(new URL('./support/patient-hook.ts', import.meta.url));
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** What a test opened, closed after it, the last first. */
let opened: (() => unknown)[] = [];
// A hook and a sender are started with no option of Node's; Vitest's own workers have some.
const { execArgv } = process;
beforeAll(() => {
  process.execArgv = [];
});
afterAll(() => {
  process.execArgv = execArgv;
});
const REAL = { ...patience };
beforeEach(() => {
  // Both ends run in this one process, and its own connection to a server here is open at once.
  patience.takes = 1_000;
});
afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of opened.reverse()) await close();
  opened = [];
  Object.assign(patience, REAL);
  clock.startedAt = 0;
});

type Asked = { line: string; body: string; from: number; headers: IncomingMessage['headers'] };
/** A One Brain server that names itself in what it finds, after `answerMs`; Infinity: never. */
async function brain(
  name: string,
  options: { answerMs?: number; tls?: object; silent?: boolean; keptOnly?: boolean } = {},
) {
  const at = { answerMs: options.answerMs ?? 0, url: '', refuses: false };
  const searches: Asked[] = [];
  const health: Asked[] = [];
  let left = 0;
  const listener: Parameters<typeof createServer>[1] = async (req, res) => {
    let body = '';
    for await (const chunk of req.setEncoding('utf8')) body += chunk;
    const { headers, socket } = req;
    const asked = { line: `${req.method} ${req.url}`, body, from: socket.remotePort ?? 0, headers };
    res.on('close', () => {
      if (!res.writableEnded) left += 1;
    });
    if (req.url === '/healthz') {
      health.push(asked);
      return options.silent ? undefined : void res.end('{}');
    }
    searches.push(asked);
    // It lets nobody new in: only a connection that was open before is answered.
    if (options.keptOnly && !health.some((one) => one.from === asked.from)) return;
    if (at.refuses) {
      res.statusCode = 401;
      return void res.end('{"error":{"code":"unauthorized","message":"No"}}');
    }
    if (req.url === '/v1/device') return void res.end('{"workspace":"kenso","agent":{"id":"a1"}}');
    if (at.answerMs === Number.POSITIVE_INFINITY) return;
    await pause(at.answerMs);
    const snippet = `${name}, for ${headers.authorization}: März\n\u2028"x"`;
    const hit = { id: 'm1', kind: 'memory', path: null, snippet, confidence: 0.8 };
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ data: [hit], vector: true, workspace: 'kenso' }));
  };
  const server = options.tls ? createTlsServer(options.tls, listener) : createServer(listener);
  server.keepAliveTimeout = 60_000;
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  opened.push(() => {
    server.closeAllConnections();
    server.close();
  });
  at.url = `${options.tls ? 'https://localhost' : 'http://127.0.0.1'}:${(server.address() as AddressInfo).port}`;
  return Object.assign(at, { searches, health, left: () => left, server });
}
type Brain = Awaited<ReturnType<typeof brain>>;

/** Not in the file's own temp folder: a socket's path may have 103 characters. */
const SHORT = process.platform === 'darwin' ? '/tmp' : dirname(inject('onebrainCliTestTemp'));
function newHome(): string {
  const home = mkdtempSync(join(SHORT, 'ob-'));
  opened.unshift(() => rmSync(home, { recursive: true, force: true }));
  return home;
}
function ioFor(home: string, env: Record<string, string> = {}, stdin = hook): Io {
  // The machine's random text, which a hook made before any sender ran.
  const { io } = testIo({ home, stdin, env });
  targetOf(io);
  return io;
}
/** A connected machine. */
function machine({ url }: { url: string }, key = 'ob_device'): Io {
  const home = newHome();
  saveDevice(home, { url, workspace: 'kenso', key, agentId: 'a1', person: 'person-1' });
  return ioFor(home);
}
const pathOf = (io: Io): string => {
  const to = recallTo(io);
  const path = to && linePath(io, to);
  if (!path) throw new Error('no line here');
  return path;
};
/**
 * Whether a sender on the line takes a question, and is free for the next one again. It is asked
 * one of which nothing is left, so the server hears nothing, and it is free before it answers. This
 * hung up on it before, and went on 20 ms later: on a busy machine the sender had not heard of that
 * yet, and turned the recall of the test away as the second at once.
 */
const takes = (path: string) =>
  new Promise<boolean>((resolve) => {
    const socket = connect(path).setEncoding('utf8');
    let said = '';
    socket.on('error', () => {}).on('close', () => resolve(said === `\n${NOTHING}`));
    socket.once('data', () => socket.write('{"query":""}\n'));
    socket.on('data', (chunk) => {
      said += chunk;
    });
  });
const NOTHING = JSON.stringify(NOTHING_ASKED);
async function until(what: () => unknown, ms = 10_000) {
  for (const end = Date.now() + ms; !(await what()); await pause(10)) {
    if (Date.now() > end) throw new Error('it did not come to that');
  }
}
/** Holds the line as a sender does, and waits until its connection is open. */
async function held(io: Io, options: Parameters<typeof holdLine>[1] = {}) {
  const line = holdLine(io, options);
  opened.push(line.end);
  await until(() => takes(pathOf(io)));
  return line;
}
/** One recall, with the whole 1.5 seconds of a new process. */
function recall(io: Io, args = ARGS) {
  clock.startedAt = performance.now();
  return quickRecall(args, io);
}
/**
 * One that no time ends, for a test of the way a question goes and not of how long it waits for that.
 * On a busy runner this process, which is the sender and the server too, stands still for longer than
 * a recall waits for its answer: it then asked by itself as well, as it should.
 */
function unhurried(io: Io, args = ARGS) {
  patience.takes = patience.answer = 60_000;
  clock.startedAt = performance.now() + 60_000;
  return quickRecall(args, io);
}
/** Starts a program of its own, which is gone after the test. */
function program(args: string[], env: Record<string, string>) {
  const child = spawn(process.execPath, args, { env, stdio: ['pipe', 'pipe', 'ignore'] });
  const ended = once(child, 'close');
  opened.push(async () => {
    child.kill('SIGKILL');
    await ended;
  });
  return child;
}
/** What a prompt's hook prints within its own 1.5 seconds, as a client starts it. */
const hookInTime = (env: Record<string, string>) => hookPrints(env, [CLI]);
/**
 * What it prints when it has the time to find it: with a minute more (support/patient-hook.ts). The
 * 1.5 seconds start when Node is up, and on a machine at work they are over before the answer is
 * back: on one busy core the short way began 0.4 to 3.2 seconds into them, and a hook whose question
 * had gone over the line printed nothing, in 2 of 5 runs (DEV-35565). hook-limit.test.ts has the limit.
 */
async function hookPrints(env: Record<string, string>, started = [PATIENT, CLI]) {
  const child = program([...started, 'recall', ...ARGS], env);
  let out = '';
  child.stdout.setEncoding('utf8').on('data', (chunk) => {
    out += chunk;
  });
  child.stdin.end(hook);
  await once(child, 'close');
  return out;
}
/**
 * The same, once it went over the line: on a busy machine a sender may say yes too late for one.
 * And not one that printed nothing while recalls that ran out of time were noted in `home`, before it
 * or after: after two of those no prompt waits, and the one that finds a server answering again does
 * so in a process that nobody waits for (recall-late.ts). Then no row is noted, and the next prints.
 */
async function printsOverLine(server: Brain, env: Record<string, string>, home: string) {
  const late = () => readdirSync(configDir(home)).some((name) => name.endsWith('.late.json'));
  let out = '';
  await until(async () => {
    const noted = late();
    out = await hookPrints(env);
    return overLine(server).at(-1) && (out !== '' || !(noted || late()));
  }, 30_000);
  return out;
}
/** Which of a server's recalls came over a connection it knew before: the one a sender opened. */
const overLine = ({ searches, health }: Brain) =>
  searches.map(({ from }) => health.some((one) => one.from === from));
/** Something else that listens where the hook looks for the sender. */
async function listens(io: Io, onLine: (socket: Socket) => void) {
  const server = createNetServer((socket) => {
    socket.on('error', () => {});
    onLine(socket);
  });
  await new Promise<void>((resolve) => server.listen(pathOf(io), resolve));
  opened.push(() => server.close());
}

describe.skipIf(process.platform === 'win32')('recall over the sender’s connection', () => {
  it('asks and prints the same as by itself, with every sign-in, on one connection', async () => {
    const server = await brain('here');
    const { url } = server;
    const agentHome = newHome();
    rememberKeyWorkspace(agentHome, keyId('ob_agent', url), 'kenso');
    const ios = [
      machine(server),
      ioFor(agentHome, { ONEBRAIN_URL: url, ONEBRAIN_API_KEY: 'ob_agent' }),
      ioFor(newHome(), {
        ONEBRAIN_URL: `${url}/`,
        ONEBRAIN_TOKEN: 'tok',
        ONEBRAIN_WORKSPACE: 'kenso',
      }),
    ];
    for (const io of ios) {
      server.searches.length = 0;
      server.health.length = 0;
      const forms = [ARGS, ['--scope', `/${BY_ID}/`, ...ARGS], ['what', 'is', 'Acme?', '--json']];
      const alone = [];
      for (const args of forms) alone.push(await unhurried(io, args));
      expect(alone[0]).toContain('here, for Bearer');
      await held(io);
      const over = [];
      for (const args of forms) over.push(await unhurried(io, args));
      expect(over).toEqual(alone);
      expect(overLine(server)).toEqual([false, false, false, true, true, true]);
      expect(server.health).toHaveLength(1);
      const what = server.searches.map(({ line, body, headers: { connection: _, ...rest } }) => ({
        line,
        body,
        rest,
      }));
      expect(what.slice(3)).toEqual(what.slice(0, 3));
      expect(JSON.parse(what[1]?.body ?? '')).toMatchObject({ scope: [BY_ID] });
      // With a key in a scope path the sender asks nothing either, and leaves the line to the long way.
      expect(await unhurried(io, ['--scope', `clients/${TOKEN}`, ...ARGS])).toBeNull();
      expect(server.searches).toHaveLength(6);
    }
  });

  it('opens no connection of its own for a question the sender takes', async () => {
    const server = await brain('here');
    const io = machine(server);
    let connections = 0;
    server.server.on('connection', () => {
      connections += 1;
    });
    await held(io);
    expect(await unhurried(io)).toContain('here, for Bearer ob_device');
    await pause(50);
    expect(connections).toBe(1); // the sender's
  });

  it('passes on what the server refuses: the long way and silence as by itself', async () => {
    const server = await brain('here');
    const io = machine(server);
    await held(io);
    const say = (status: number) =>
      server.server.prependOnceListener('request', (_, res) => {
        res.statusCode = status;
      });
    for (const [status, printed] of [
      [400, null],
      [503, ''],
      [401, ''],
    ] as const) {
      say(status);
      expect(await recall(io)).toBe(printed);
    }
    expect(overLine(server)).toEqual([true, true, true]);
  });

  it('says nothing of the key on the line, and asks once', async () => {
    const server = await brain('here');
    const io = machine(server);
    let heard = '';
    await listens(io, (socket) => {
      socket.write('\n');
      socket.on('data', (chunk) => {
        heard += chunk;
        socket.end(JSON.stringify({ status: 200, raw: '{"data":[],"workspace":"kenso"}' }));
      });
    });
    expect(await recall(io)).toBe('');
    expect(JSON.parse(heard)).toEqual({ query: PROMPT, limit: 3, mode: 'recall' });
    expect(server.searches).toEqual([]);
    expect(pathOf(io)).not.toContain('ob_device');
  });

  it('has the sender take the secrets out, and asks nothing when only they were asked', async () => {
    const server = await brain('here');
    const io = machine(server);
    await held(io);
    const token = ['ghp', 'a1B2c3D4e5F6g7H8i9J0a1B2c3D4e5F6g7H8'].join('_');
    const of = (prompt: string) =>
      recall({ ...io, readStdin: async () => JSON.stringify({ prompt }) });
    expect(await of(token)).toBe('');
    expect(server.searches).toEqual([]);
    expect(await of(`Why does ${token} fail for dana@acme.com?`)).toContain('here');
    expect(server.searches.map(({ body }) => JSON.parse(body).query)).toEqual([
      'Why does fail for dana@acme.com?',
    ]);
    expect(overLine(server)).toEqual([true]);
  });

  it('sends no prompt on any way after a refusal, and then again without its secrets', async () => {
    const server = await brain('here');
    const io = machine(server);
    await held(io);
    const now = vi.spyOn(Date, 'now');
    const later = (ms: number) => now.mockReturnValue(Date.now() + ms);
    /** As the entry does it: the short way, and where that cannot tell the long one. */
    const prompt = async (args = ARGS) => {
      let out = '';
      const all: Io = {
        ...io,
        readStdin: async () => JSON.stringify({ prompt: `Why does ${TOKEN} fail for Acme?` }),
        client: (options) => getClient({ ...options, env: io.env, home: io.home }),
        stdout: (text) => {
          out += text;
        },
      };
      const quick = await recall(all, args);
      if (quick === null) await longRecall.run(args, all);
      return quick ?? out;
    };
    const SEARCH = 'POST /v1/workspaces/kenso/search';
    const ASKS = 'GET /v1/device';
    const lines = () =>
      server.searches.splice(0).map(({ line, body }) => (body ? [line, body] : line));
    const masked = [SEARCH, expect.stringContaining('"query":"Why does fail for Acme?"')];

    server.refuses = true;
    expect(await prompt()).toBe('');
    expect(lines()).toEqual([masked]); // the one that met the refusal
    expect([await prompt(), await prompt()]).toEqual(['', '']);
    expect(lines()).toEqual([ASKS]); // which holds nothing of the prompt
    // What is wrong with a scope is said all the same, and nobody is asked for it.
    later(60_000);
    expect(await prompt(['--scope', `clients/${TOKEN}`, ...ARGS])).toContain('holds a key');
    expect(lines()).toEqual([]);

    server.refuses = false;
    expect(await prompt()).toContain('here, for Bearer ob_device');
    expect(lines()).toEqual([ASKS, masked]);
    expect(await prompt()).toContain('here, for Bearer ob_device');
    expect(overLine(server)).toEqual([true]);
    expect(lines()).toEqual([masked]);
  });

  it('asks nothing over it in a folder that nothing may leave', async () => {
    const one = await brain('one');
    const io = machine(one);
    await held(io);
    setMark(io.home, io.home, 'never');
    const stdin = JSON.stringify({ prompt: PROMPT, cwd: io.home });
    expect(await recall({ ...io, readStdin: async () => stdin })).toBe('');
    expect(one.searches).toEqual([]);
  });

  it('never mixes two servers, two keys or two config folders', async () => {
    const [a, b] = [await brain('a'), await brain('b')];
    const home = newHome();
    const as = ({ url }: Brain, key: string) => {
      rememberKeyWorkspace(home, keyId(key, url), 'kenso');
      return ioFor(home, { ONEBRAIN_URL: url, ONEBRAIN_API_KEY: key });
    };
    const all: [Io, string][] = [
      [as(a, 'ob_1'), 'a, for Bearer ob_1:'],
      [as(a, 'ob_2'), 'a, for Bearer ob_2:'],
      [as(b, 'ob_1'), 'b, for Bearer ob_1:'],
    ];
    expect(new Set(all.map(([io]) => pathOf(io))).size).toBe(3);
    for (const [io] of all) await held(io);
    for (const [io, says] of all) expect(await recall(io)).toContain(says);
    expect([...overLine(a), ...overLine(b)]).toEqual([true, true, true]);
    // The same key from another folder, and another key: nobody holds a line for them.
    const other = machine(a, 'ob_1');
    expect(await recall(other)).toContain('a, for Bearer ob_1:');
    expect(await recall(as(a, 'ob_3'))).toContain('a, for Bearer ob_3:');
    expect(overLine(a)).toEqual([true, true, false, false]);
  });

  it('gives a key that was replaced to nobody', async () => {
    const server = await brain('here');
    const io = machine(server, 'ob_old');
    await held(io);
    saveDevice(io.home, { url: server.url, workspace: 'kenso', key: 'ob_new', agentId: 'a1' });
    expect(await recall(io)).toContain('for Bearer ob_new:');
    expect(overLine(server)).toEqual([false]);
  });

  it('goes its own way when the folder, or the socket, is not this user’s alone', async () => {
    const server = await brain('here');
    const io = machine(server);
    const path = pathOf(io);
    await held(io);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    chmodSync(configDir(io.home), 0o750);
    expect(await recall(io)).toContain('here');
    chmodSync(configDir(io.home), 0o700);
    const me = process.getuid?.() ?? 0;
    vi.spyOn(process, 'getuid').mockReturnValue(me + 1);
    expect(await recall(io)).toContain('here');
    vi.restoreAllMocks();
    expect(await recall(io)).toContain('here');
    expect(overLine(server)).toEqual([false, false, true]);
    // Nor does a sender listen in such a folder.
    const open = machine(server);
    chmodSync(configDir(open.home), 0o755);
    opened.push(holdLine(open).end);
    await pause(100);
    expect(readdirSync(configDir(open.home)).filter((name) => name.endsWith('.sock'))).toEqual([]);
  });

  it('goes its own way at once when nobody answers on the socket, and asks once', async () => {
    const server = await brain('here');
    const cases: [string, (io: Io) => unknown][] = [
      ['none', () => {}],
      ['a file', (io) => writeFileSync(pathOf(io), '')],
      [
        'one whose sender was killed',
        async (io) => {
          const script = `require('node:net').createServer().listen(${JSON.stringify(pathOf(io))}, () => console.log('up'))`;
          const child = spawn(process.execPath, ['-e', script]);
          await once(child.stdout, 'data');
          child.kill('SIGKILL');
          await once(child, 'close');
          expect(existsSync(pathOf(io))).toBe(true);
        },
      ],
      ['a sender that is busy', (io) => listens(io, (socket) => socket.destroy())],
      ['a sender that hangs', (io) => listens(io, () => {})],
    ];
    patience.takes = REAL.takes;
    for (const [what, make] of cases) {
      const io = machine(server);
      await make(io);
      server.searches.length = 0;
      const from = performance.now();
      expect(await recall(io), what).toContain('here, for Bearer ob_device');
      expect(performance.now() - from, what).toBeLessThan(patience.answer);
      expect(server.searches, what).toHaveLength(1);
    }
  });

  // One of version 1 sends a prompt as it gets it.
  it('never meets a sender of another version', async () => {
    const server = await brain('here');
    const io = machine(server);
    let met = 0;
    const other = createNetServer(() => {
      met += 1;
    });
    await new Promise<void>((resolve) =>
      other.listen(pathOf(io).replace('-recall-2-', '-recall-1-'), resolve),
    );
    opened.push(() => other.close());
    expect(await recall(io)).toContain('here');
    expect(met).toBe(0);
  });

  it('asks by itself when the sender takes the question and ends, or speaks otherwise', async () => {
    const server = await brain('here');
    const whole = JSON.stringify({ status: 200, raw: '{"data":[],"workspace":"kenso"}' });
    for (const says of ['', whole.slice(0, 30), '{"found":[]}', 'HTTP/1.1 200 OK\r\n\r\n{}']) {
      const io = machine(server);
      await listens(io, (socket) => {
        socket.write('\n');
        socket.on('data', () => socket.end(says));
      });
      expect(await recall(io), says).toContain('here, for Bearer ob_device');
    }
    expect(server.searches).toHaveLength(4);
  });

  it('asks by itself too when the answer stays out, within the 1.5 seconds', async () => {
    const server = await brain('here');
    const io = machine(server);
    await listens(io, (socket) => socket.write('\n'));
    expect(await recall(io)).toContain('here, for Bearer ob_device');
    // And a server that says nothing at all still holds no prompt longer than that.
    server.answerMs = Number.POSITIVE_INFINITY;
    expect(await recall(io)).toBe('');
    expect(performance.now() - clock.startedAt).toBeLessThan(2_500);
  });

  it('answers twenty at once, those that find the line taken by themselves', async () => {
    const server = await brain('here', { answerMs: 150 });
    const io = machine(server);
    await held(io);
    const all = await Promise.all(Array.from({ length: 20 }, () => recall(io)));
    expect(new Set(all).size).toBe(1);
    expect(all[0]).toContain('here');
    expect(server.searches).toHaveLength(20);
    // A late one may find it free again.
    const over = overLine(server).filter(Boolean).length;
    expect(over).toBeGreaterThan(0);
    expect(over).toBeLessThan(20);
    // And it is free again.
    await until(() => takes(pathOf(io)));
  });

  it('opens another connection when the machine changed its network', async () => {
    const server = await brain('here');
    const io = machine(server);
    let network = networkInterfaces();
    await held(io, { interfaces: () => network, everyMs: 50 });
    network = {};
    expect(await recall(io)).toContain('here');
    expect(overLine(server)).toEqual([false]);
    network = networkInterfaces();
    await until(() => takes(pathOf(io)));
    expect(server.health.length).toBeGreaterThan(1);
  });

  it('opens another when the server ends it, and holds it where the system names no address', async () => {
    const server = await brain('here');
    const sockets: Socket[] = [];
    server.server.on('connection', (socket) => sockets.push(socket));
    const io = machine(server);
    const interfaces = () => {
      throw new Error('not here');
    };
    await held(io, { interfaces, everyMs: 50 });
    sockets[0]?.resetAndDestroy();
    await until(() => server.health.length === 2);
    await until(() => takes(pathOf(io)));
    await pause(20);
    expect(await recall(io)).toContain('here');
    expect(overLine(server)).toEqual([true]);
  });

  it('is worth staying for while the server keeps the connection, and opens one it ended', async () => {
    const server = await brain('here');
    const sockets: Socket[] = [];
    server.server.on('connection', (socket) => sockets.push(socket));
    // Its own minute never comes round in this test: all it does here is by what happens.
    let time = 0;
    const line = await held(machine(server), { now: () => time });
    expect(line.holds()).toBe(true);
    for (time of [40_000, 80_000]) expect(line.holds()).toBe(true);
    expect(server.health).toHaveLength(1);
    // After the minutes that a proxy in front of the server gives it, another is opened at once.
    sockets[0]?.destroy();
    await until(() => server.health.length === 2);
    await pause(50);
    expect(line.holds()).toBe(true);
    // One that is ended within the minute is not, and nothing asks again and again.
    time += 5_000;
    sockets[1]?.destroy();
    await until(() => !line.holds());
    expect(server.health.length).toBeLessThanOrEqual(3);
    // Nor is there anything to stay for with no server, or where there is no socket.
    const nobody = holdLine(machine({ url: 'http://127.0.0.1:9' }));
    opened.push(nobody.end);
    await until(() => !nobody.holds());
    const open = machine(server);
    chmodSync(configDir(open.home), 0o755);
    expect(holdLine(open).holds()).toBe(false);
  });

  it('asks nothing over a connection from before the machine slept', async () => {
    const server = await brain('here');
    let time = 0;
    const io = machine(server);
    const line = await held(io, { now: () => time });
    expect(await recall(io)).toContain('here');
    time += 3 * 60 * 60_000;
    expect(await recall(io)).toContain('here');
    expect(overLine(server)).toEqual([true, false]);
    expect(line.holds()).toBe(true);
    await until(() => takes(pathOf(io)));
    await pause(20);
    expect(await recall(io)).toContain('here');
    expect(overLine(server)).toEqual([true, false, true]);
  });

  it('answers when the open connection went dead without a word, and opens another', async () => {
    const server = await brain('here');
    // Between the two: what was connected before `dead` gets nothing through any more.
    let dead = false;
    const between = createNetServer((near) => {
      const far = connect(Number(new URL(server.url).port), '127.0.0.1');
      const old = () => dead && near !== last;
      last = near;
      near.on('data', (chunk) => old() || far.write(chunk)).on('error', () => {});
      far.on('data', (chunk) => old() || near.write(chunk)).on('error', () => {});
      near.on('close', () => far.destroy());
      opened.push(() => near.destroy());
    });
    let last: Socket | null = null;
    await new Promise<void>((resolve) => between.listen(0, '127.0.0.1', resolve));
    opened.push(() => between.close());
    const io = machine({ url: `http://127.0.0.1:${(between.address() as AddressInfo).port}` });
    await held(io, { everyMs: 50 });
    dead = true;
    expect(await recall(io)).toContain('here');
    dead = false;
    await until(() => takes(pathOf(io)));
    expect(await recall(io)).toContain('here');
    expect(server.searches).toHaveLength(2);
  });

  it('ends the search at the server when the hook is gone', async () => {
    const server = await brain('here', { answerMs: Number.POSITIVE_INFINITY });
    const io = machine(server);
    await held(io, { everyMs: 50 });
    const socket = connect(pathOf(io));
    await once(socket, 'data');
    socket.write('{"query":"When does Acme renew?"}\n');
    await until(() => server.searches.length === 1);
    socket.destroy();
    await until(() => server.left() === 1);
    await until(() => takes(pathOf(io)));
  });

  it('does not take the end of a search that it stopped itself for the server’s', async () => {
    const server = await brain('here', { answerMs: Number.POSITIVE_INFINITY });
    const io = machine(server);
    const line = await held(io);
    for (let n = 1; n <= 3; n++) {
      const socket = connect(pathOf(io));
      await once(socket, 'data');
      socket.write('{"query":"When does Acme renew?"}\n');
      await until(() => server.searches.length === n);
      socket.destroy();
      await until(() => server.left() === n);
      await until(() => takes(pathOf(io)));
      await pause(20);
      expect(line.holds()).toBe(true);
    }
    server.answerMs = 0;
    expect(await recall(io)).toContain('here');
    expect(overLine(server)).toEqual([true, true, true, true]);
  });

  it('ends an answer and a question that do not end, and goes on', async () => {
    // It writes as long as somebody reads.
    const endless = createServer((req, res) => {
      if (req.url === '/healthz') return void res.end('{}');
      const more = () => {
        while (!res.destroyed && res.write('x'.repeat(65_536))) written += 65_536;
      };
      res.on('drain', more);
      more();
    });
    let written = 0;
    await new Promise<void>((resolve) => endless.listen(0, '127.0.0.1', resolve));
    opened.push(() => {
      endless.closeAllConnections();
      endless.close();
    });
    const io = machine({ url: `http://127.0.0.1:${(endless.address() as AddressInfo).port}` });
    const line = await held(io);
    const socket = connect(pathOf(io)).on('error', () => {});
    let said = '';
    socket.on('data', (chunk) => {
      said += chunk;
    });
    await once(socket, 'data');
    socket.write('{"query":"When does Acme renew?"}\n');
    await until(() => socket.destroyed, 5_000);
    expect(said).toBe('\n');
    expect(written).toBeLessThan(16_000_000);
    await until(() => takes(pathOf(io)));
    expect(line.holds()).toBe(true);
    // The command's own way has the same end.
    const to = recallTo(io);
    await expect(to && postSearch(to, '{}', { port: to.at.port })).rejects.toThrow('too long');

    const server = await brain('here');
    const other = machine(server);
    await held(other);
    const asks = connect(pathOf(other)).on('error', () => {});
    await once(asks, 'data');
    let given = 0;
    const from = Date.now();
    while (!asks.destroyed && Date.now() - from < 5_000 && given < 64_000_000) {
      asks.write('x'.repeat(65_536));
      given += 65_536;
      await pause(1);
    }
    expect(asks.destroyed).toBe(true);
    expect(server.searches).toEqual([]);
    await until(() => takes(pathOf(other)));
    await pause(20);
    expect(await recall(other)).toContain('here');
    expect(overLine(server)).toEqual([true]);
  });

  it('has a name for each set of settings that say whom Node trusts and where it connects', () => {
    const { home } = machine({ url: 'https://brain.test' });
    const nameWith = (env: Record<string, string>) => pathOf(ioFor(home, env));
    const names = [
      nameWith({}),
      ...[
        'NODE_EXTRA_CA_CERTS',
        'NODE_OPTIONS',
        'NODE_TLS_REJECT_UNAUTHORIZED',
        'NODE_USE_ENV_PROXY',
        'NODE_USE_SYSTEM_CA',
        'OPENSSL_CONF',
        'OPENSSL_CONF_INCLUDE',
        'OPENSSL_ENGINES',
        'OPENSSL_MODULES',
        'SSL_CERT_DIR',
        'SSL_CERT_FILE',
      ].map((name) => nameWith({ [name]: '1' })),
    ];
    process.execArgv = ['--use-openssl-ca'];
    names.push(nameWith({}));
    process.execArgv = [];
    expect(new Set(names).size).toBe(names.length);
    // The rest says nothing of trust.
    expect(nameWith({ LANG: 'de_DE.UTF-8', HTTPS_PROXY: 'http://proxy.test' })).toBe(names[0]);
  });

  it('answers the recall it took when the sender ends, and waits for nothing else', async () => {
    const server = await brain('here', { answerMs: 200 });
    const io = machine(server);
    const { end: close } = await held(io);
    const taken = recall(io);
    await until(() => server.searches.length === 1);
    close();
    expect(existsSync(pathOf(io))).toBe(false);
    expect(await taken).toContain('here');
    expect(overLine(server)).toEqual([true]);
    expect(server.searches).toHaveLength(1);
    // Nor does a server that does not answer hold the sender.
    const silent = await brain('silent', { silent: true });
    const { end } = holdLine(machine(silent));
    await until(() => silent.health.length === 1);
    end();
    await until(() => silent.left() === 1, 1_000);
  });

  it('is asked again over the sender’s connection after two recalls that ran out of time by themselves', async () => {
    // The server's port lets nobody new in, and the sender's connection, once there is one, still answers.
    const server = await brain('here', { keptOnly: true });
    const io = machine(server);
    const start = vi.spyOn(unwaited, 'start').mockImplementation(() => true);
    const started = [CLI, 'recall', ...ARGS];
    const hooked = (as: Io = io) => {
      clock.startedAt = performance.now();
      return quickRecall(ARGS, as, started);
    };
    const late = () =>
      readdirSync(configDir(io.home)).filter((name) => name.endsWith('.late.json'));
    for (let n = 0; n < 2; n++) expect(await hooked()).toBe('');
    expect(late()).toHaveLength(1);
    await held(io);
    // No prompt waits now, and none opens the line: the one that nobody waits for asks over it.
    expect(await hooked()).toBe('');
    expect(start).toHaveBeenCalledTimes(1);
    expect(overLine(server)).toEqual([false, false]);
    const unwaitedOne = { ...io, env: { ...io.env, [UNWAITED]: '1' } };
    expect(await hooked(unwaitedOne)).toContain('here, for Bearer ob_device');
    // No row is noted any more, only what the prompt that got nothing costs.
    const [note = ''] = late();
    expect(JSON.parse(readFileSync(join(configDir(io.home), note), 'utf8')).late).toBe(0);
    // And the next prompt is waited for again, and answered over the line.
    expect(await hooked()).toContain('here, for Bearer ob_device');
    expect(overLine(server)).toEqual([false, false, true, true]);
    expect(start).toHaveBeenCalledTimes(1);
  });

  it('has no line where the path is too long for a socket', () => {
    const io = machine({ url: 'http://127.0.0.1:9' });
    const to = recallTo(io);
    expect(to && linePath(io, to)).toMatch(/\/capture-recall-2-[0-9a-f]{16}\.sock$/);
    const home = join(io.home, 'x'.repeat(80));
    mkdirSync(home);
    saveDevice(home, { url: 'http://127.0.0.1:9', workspace: 'kenso', key: 'k', agentId: 'a' });
    expect(to && linePath(ioFor(home), to)).toBeNull();
  });
});

describe.skipIf(process.platform === 'win32')('the sender that holds the line', () => {
  const socks = (home: string) =>
    readdirSync(configDir(home)).filter((name) => name.endsWith('.sock'));

  it('holds it until 30 minutes after the last change, with a look a minute and no request', async () => {
    const server = await brain('here');
    const io = machine(server);
    writeFileSync(pathOf(io), ''); // left by one that was killed
    let now = Date.now();
    const from = now;
    let over: string | null = null;
    const waits: [number, boolean][] = [];
    const sleep = async (ms: number, atRest = false) => {
      waits.push([ms, atRest]);
      if (over === null) {
        await until(() => takes(pathOf(io)));
        await pause(20);
        over = await recall(io);
      }
      now += ms;
    };
    expect(await syncCaptures(io, { now: () => now, sleep })).toBe(0);
    expect(over).toContain('here');
    expect(overLine(server)).toEqual([true]);
    expect(now - from).toBeGreaterThanOrEqual(30 * 60_000);
    expect(now - from).toBeLessThan(31 * 60_000);
    const resting = waits.findIndex(([, atRest]) => atRest);
    expect(waits.slice(0, resting).every(([ms]) => ms === 5_000)).toBe(true);
    expect(resting).toBe(12);
    expect(waits.slice(resting).every(([ms, atRest]) => atRest && ms >= 59_000)).toBe(true);
    expect(waits).toHaveLength(12 + 29);
    expect(server.health).toHaveLength(1);
    expect(socks(io.home)).toEqual([]);
    expect(await recall(io)).toContain('here');
  });

  it('is woken from its rest by a hook at once, and ends when it has no reason to stay', async () => {
    const server = await brain('here');
    const other = await brain('other');
    /** A sender whose rest no clock ends within this test. */
    const start = (io: Io) => {
      let now = Date.now();
      let rests = 0;
      let next = () => {};
      const sleep = (ms: number, atRest = false) => {
        if (!atRest) now += ms;
        else rests += 1;
        return atRest
          ? new Promise<void>((resolve) => {
              next = resolve;
            })
          : pause(1).then(() => {});
      };
      const client: Io['client'] = (options) =>
        getClient({ ...options, env: io.env, home: io.home });
      const ended = syncCaptures({ ...io, client }, { now: () => now, sleep });
      return { ended, rests: () => rests, minute: () => next() };
    };
    const io = machine(server);
    const sent: string[] = [];
    server.server.on('request', (req) => req.url?.endsWith('/sources') && sent.push(req.url));
    const path = join(io.home, 's.jsonl');
    /** A hook of the session: at its start, before there is a transcript, and at its end. */
    const hooked = (ended: boolean) => {
      const session = { client: 'claude-code', sessionId: 's', cwd: null, private: true };
      registerSession(io.home, { ...session, path, target: targetOf(io).id, ended });
    };
    hooked(false);
    const woken = start(io);
    await until(() => woken.rests() === 1);
    writeFileSync(path, '{"n":1}\n');
    hooked(true);
    await until(() => sent.length > 0);
    // Connected anew, with another key at another server: a line for the old one is of no use.
    await until(() => woken.rests() >= 2);
    saveDevice(io.home, { url: other.url, workspace: 'kenso', key: 'ob_new', agentId: 'a2' });
    woken.minute();
    await until(() => other.health.length > 0);
    await until(() => socks(io.home).length === 1 && takes(pathOf(io)));
    // Its lock is gone, as disconnect takes it.
    await until(() => woken.rests() >= 3);
    rmSync(senderLock(io.home, targetOf(io)));
    woken.minute();
    await woken.ended;
    expect(socks(io.home)).toEqual([]);
  });

  it.skipIf(process.platform !== 'linux')(
    'is one for all config folders and sessions of a home, as programs of their own',
    async () => {
      const server = await brain('here');
      const io = machine(server);
      const { home } = io;
      const env = { ...homeVars(home), PATH: '' };
      /** The senders that run with this home. */
      const senders = () =>
        readdirSync('/proc').filter((pid) => {
          try {
            const of = (name: string) => readFileSync(`/proc/${pid}/${name}`, 'utf8').split('\0');
            return of('cmdline').includes('--sync') && of('environ').includes(`HOME=${home}`);
          } catch {
            return false; // no process, or it just ended
          }
        });
      opened.push(async () => {
        for (const pid of senders()) process.kill(Number(pid), 'SIGKILL');
        await until(() => senders().length === 0);
      });
      const hooks = Array.from({ length: 12 }, (_, i) => {
        const path = join(home, `${i}.jsonl`);
        writeFileSync(path, '');
        const config = { CLAUDE_CONFIG_DIR: join(home, `config-${i % 6}`) };
        const args = [CLI, 'init', 'hook', 'claude-code', '--private'];
        const child = spawn(process.execPath, args, { env: { ...env, ...config } });
        child.stdin.end(JSON.stringify({ session_id: `s${i}`, transcript_path: path, cwd: home }));
        return once(child, 'close');
      });
      expect((await Promise.all(hooks)).map(([code]) => code)).toEqual(hooks.map(() => 0));
      await until(() => takes(pathOf({ ...io, env })));
      await until(() => senders().length === 1);
      await pause(500);
      expect(senders()).toHaveLength(1);
      expect(readdirSync(join(configDir(home), 'sessions'))).toHaveLength(12);
      expect(socks(home)).toHaveLength(1);
    },
  );

  it('stays and is still quick after ten recalls that left before a slow server answered', async () => {
    const server = await brain('here', { answerMs: 2_000 });
    const io = machine(server);
    const env = { ...homeVars(io.home), PATH: '' };
    // The sender with a clock 20 times as fast: its minute, at which it ended, is 3 seconds.
    const file = join(io.home, 'sender.ts');
    const src = (name: string) => JSON.stringify(new URL(`../src/${name}`, import.meta.url).href);
    writeFileSync(
      file,
      `import { homedir } from 'node:os';
      import { getClient } from ${src('client.ts')};
      import { syncCaptures } from ${src('commands/capture.ts')};
      const from = Date.now();
      const io = { env: process.env, home: homedir(), cwd: homedir(), client: getClient };
      const said = { stdout() {}, stderr() {}, readStdin: async () => null };
      await syncCaptures({ ...io, ...said }, {
        now: () => from + (Date.now() - from) * 20,
        sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms / 20)),
      });
      process.exit();`,
    );
    const sender = program([file], env);
    await until(() => existsSync(pathOf({ ...io, env })));
    await until(() => takes(pathOf({ ...io, env })));
    for (let n = 0; n < 10; n++) expect(await hookInTime(env)).toBe('');
    // Those that the sender took and gave up again.
    expect(overLine(server).filter(Boolean).length).toBeGreaterThan(0);
    await pause(7_000); // two of its minutes
    expect(sender.exitCode).toBeNull();
    server.answerMs = 0;
    // The first prompt after these prints nothing: it is asked where nobody waits (printsOverLine).
    expect(await printsOverLine(server, env, io.home)).toContain('here, for Bearer ob_device');
    expect(sender.exitCode).toBeNull();
  }, 90_000);

  it('sends a line that comes up to a minute after any hook that ran while it was at rest', async () => {
    const server = await brain('here');
    let sent = '';
    server.server.on('request', (req) => {
      if (req.url?.endsWith('/sources')) {
        req.on('data', (chunk) => {
          sent += chunk;
        });
      }
    });
    const io = machine(server);
    const path = join(io.home, 's.jsonl');
    writeFileSync(path, '{"n":1}\n');
    /** The hook itself. The sender runs, so it starts none. */
    const hooked = (event: object) => {
      const stdin = JSON.stringify({ hook_event_name: 'SessionEnd', cwd: io.home, ...event });
      return handleHook(['claude-code', '--private'], { ...io, readStdin: async () => stdin });
    };
    const session = { session_id: 's', transcript_path: path };
    let now = Date.now();
    let looks = 0;
    let rests = 0;
    let wake = () => {};
    const sleep = async (ms: number, atRest = false) => {
      if (atRest) {
        rests += 1;
        return new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
      looks += 1;
      now += ms;
      await pause(1);
    };
    const client: Io['client'] = (options) => getClient({ ...options, env: io.env, home: io.home });
    const ended = syncCaptures({ ...io, client }, { now: () => now, sleep });
    await until(() => rests === 1);
    await hooked(session);
    await until(() => sent.includes('{"n":1}') && rests === 2);
    let lines = '{"n":1}\n';
    // The hook of the session, and one that names none, as a client's may.
    for (const [n, event] of [
      [2, session],
      [3, {}],
    ] as const) {
      const [before, rested] = [looks, rests];
      await hooked(event);
      await until(() => looks > before);
      lines += `{"n":${n}}\n`;
      writeFileSync(path, lines);
      await until(() => sent.includes(`{"n":${n}}`));
      await until(() => rests > rested);
      expect(looks - before).toBeGreaterThanOrEqual(12);
    }
    rmSync(senderLock(io.home, targetOf(io)));
    wake();
    await ended;
  });

  it('makes the line anew when the key changes', async () => {
    const server = await brain('here');
    const io = machine(server, 'ob_old');
    let now = Date.now();
    let rests = 0;
    let minute = () => {};
    const sleep = async (ms: number, atRest = false) => {
      if (!atRest) {
        now += ms;
        return pause(1).then(() => {});
      }
      rests += 1;
      return new Promise<void>((resolve) => {
        minute = resolve;
      });
    };
    const ended = syncCaptures(io, { now: () => now, sleep });
    await until(() => rests === 1);
    // By hand: another key of the same agent, so the same sender.
    saveDevice(io.home, {
      url: server.url,
      workspace: 'kenso',
      key: 'ob_new',
      agentId: 'a1',
      person: 'person-1',
    });
    minute();
    await until(() => takes(pathOf(io)));
    await pause(20);
    expect(await recall(io)).toContain('for Bearer ob_new:');
    expect(overLine(server)).toEqual([true]);
    expect(socks(io.home)).toHaveLength(1);
    await until(() => rests === 2);
    rmSync(join(configDir(io.home), 'device.json'));
    minute();
    await ended;
    expect(socks(io.home)).toEqual([]);
  });

  it('leaves the line to the one sender there is', async () => {
    const server = await brain('here');
    const io = machine(server);
    const lock = takeLock(senderLock(io.home, targetOf(io)));
    await held(io);
    expect(await syncCaptures(io)).toBe(0); // it ends at once
    lock?.release();
    expect(await takes(pathOf(io))).toBe(true);
  });

  const openssl = spawnSync('openssl', ['version']).status === 0;
  it.skipIf(!openssl)(
    'as a program of its own, over TLS to the server’s own certificate alone',
    async () => {
      const dir = newHome();
      const make = (name: string, host: string) => {
        const [key, cert] = [join(dir, `${name}.key`), join(dir, `${name}.pem`)];
        const made = spawnSync('openssl', [
          ...['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=test'],
          ...['-addext', `subjectAltName=${host}`, '-keyout', key, '-out', cert],
        ]);
        expect(made.status).toBe(0);
        return { key: readFileSync(key), cert: readFileSync(cert), file: cert };
      };
      for (const [own, trusting] of [
        [true, (file: string) => ({ NODE_EXTRA_CA_CERTS: file })],
        [true, (file: string) => ({ NODE_OPTIONS: '--use-openssl-ca', SSL_CERT_FILE: file })],
        [false, (file: string) => ({ NODE_EXTRA_CA_CERTS: file })],
      ] as const) {
        const tls = make(`${own}`, own ? 'DNS:localhost' : 'DNS:elsewhere.test');
        const server = await brain('here', { tls });
        const io = machine(server);
        const env = { ...homeVars(io.home), PATH: '', ...trusting(tls.file) };
        const as = { ...io, env };
        program([CLI, 'capture', '--sync'], env);
        await until(() => existsSync(pathOf(as)));
        if (own) await until(() => takes(pathOf(as)));
        else await pause(500);
        if (own) {
          expect(await printsOverLine(server, env, io.home)).toContain(
            'here, for Bearer ob_device',
          );
          // A command that does not trust that certificate gets nothing by way of a sender that does.
          server.searches.length = 0;
          expect(await hookInTime({ ...homeVars(io.home), PATH: '' })).toBe('');
          expect(server.searches).toEqual([]);
        } else {
          expect(await hookInTime(env)).toBe('');
          expect(server.searches).toEqual([]);
        }
      }
    },
  );
});
