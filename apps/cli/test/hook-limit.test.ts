// A prompt waits 1.5 seconds for its recall at most, and a session 3 for its brief, whatever is wrong
// (D32, DEV-33138): the hooks as programs of their own, as a client starts them.
import { spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  closeSync,
  ftruncateSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type RequestListener } from 'node:http';
import { type AddressInfo, createServer as createNetServer, type Socket } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { registerSession, takeLock } from '../src/capture/state.ts';
import { senderLock, targetOf } from '../src/capture/target.ts';
import { configDir } from '../src/config.ts';
import { saveDevice } from '../src/device.ts';
import { CONTEXT_BUDGET_MS } from '../src/fail-open.ts';
import { isWaitedFor } from '../src/hook.ts';
import { RECALL_BUDGET_MS } from '../src/recall-ask.ts';
import { linePath, recallTo } from '../src/recall-line.ts';
import { homeVars, testIo } from './helpers.ts';

const windows = process.platform === 'win32';
const CLI = fileURLToPath(new URL('../src/index.ts', import.meta.url));
const PATIENT = fileURLToPath(new URL('./support/patient-hook.ts', import.meta.url));
const NOTE_ORDER = new URL('./support/note-order.ts', import.meta.url).href;
const HOOK = JSON.stringify({ prompt: 'When does Acme renew?' });
const LIMITS = { recall: RECALL_BUDGET_MS, context: CONTEXT_BUDGET_MS };
type Verb = keyof typeof LIMITS;
/** A machine at work on other tests starts and ends a process late. Each way below took 10 s or more. */
const BUSY_MS = 2_500;

const FOUND = {
  data: [
    { id: 'm1', kind: 'memory', path: null, snippet: 'Acme renews in March', confidence: 0.8 },
  ],
  vector: true,
  workspace: 'kenso',
};
const BRIEF = { text: 'The brief: Acme renews in March\n', items: [{}] };
const ME = { currentWorkspace: { slug: 'kenso' }, workspaces: [{ slug: 'kenso' }] };
const answerTo = (url = '') =>
  JSON.stringify(url.endsWith('/me') ? ME : url.includes('/context') ? BRIEF : FOUND);

// A hook and a sender are started with no option of Node's; Vitest's own workers have some.
const { execArgv } = process;
let root = '';
const close: (() => void)[] = [];
const servers = { ok: '', silent: '', drips: '', mute: '' };
beforeAll(async () => {
  process.execArgv = [];
  // Not in the file's own temp folder: a socket's path may have 103 characters.
  root = mkdtempSync(
    join(process.platform === 'darwin' ? '/tmp' : dirname(inject('onebrainCliTestTemp')), 'ob-'),
  );
  const web = async (listener: RequestListener) => {
    const server = createServer(listener);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    close.push(() => {
      server.closeAllConnections();
      server.close();
    });
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  };
  servers.ok = await web((req, res) => {
    req.resume().on('end', () => res.end(answerTo(req.url)));
  });
  servers.silent = await web(() => {});
  servers.drips = await web((req, res) => {
    const text = answerTo(req.url);
    let at = 0;
    res.writeHead(200, { 'content-type': 'application/json' });
    const timer = setInterval(() => res.write(text[at++] ?? ' '), 1_000);
    res.on('close', () => clearInterval(timer));
  });
  // Takes a connection and never says a word: a server's TLS, or a proxy.
  const sockets: Socket[] = [];
  const mute = createNetServer((socket) => {
    sockets.push(socket.on('error', () => {}));
  });
  await new Promise<void>((resolve) => mute.listen(0, '127.0.0.1', resolve));
  close.push(() => {
    for (const socket of sockets) socket.destroy();
    mute.close();
  });
  servers.mute = `127.0.0.1:${(mute.address() as AddressInfo).port}`;
});
afterAll(() => {
  process.execArgv = execArgv;
  for (const end of close) end();
  rmSync(root, { recursive: true, force: true });
});

const newHome = () => mkdtempSync(join(root, 'h-'));
type How = {
  home?: string;
  env: Record<string, string>;
  stdin?: 'open' | 'gone out';
  prompt?: string;
  /** With a minute more than its own time (support/patient-hook.ts). */
  patient?: boolean;
};
/** Runs one hook, for 15 seconds at most, and says when it was gone. */
function run(verb: Verb, how: How) {
  return runHook([verb, '--hook', 'claude-code'], how);
}
function runHook(args: string[], { home = newHome(), env, stdin, prompt = HOOK, patient }: How) {
  const system = process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {};
  const from = performance.now();
  const child = spawn(process.execPath, [...(patient ? [PATIENT] : []), CLI, ...args], {
    cwd: home,
    env: { ...homeVars(home), PATH: '', NODE_NO_WARNINGS: '1', ...system, ...env },
  });
  let out = '';
  let err = '';
  child.stdout.setEncoding('utf8').on('data', (chunk) => {
    out += chunk;
  });
  child.stderr.setEncoding('utf8').on('data', (chunk) => {
    err += chunk;
  });
  if (stdin === 'gone out') child.stdout.destroy();
  child.stdin.on('error', () => {});
  if (stdin === 'open') child.stdin.write(prompt);
  else child.stdin.end(prompt);
  const timer = setTimeout(() => child.kill('SIGKILL'), 15_000);
  return new Promise<{ code: number | null; out: string; err: string; ms: number }>((resolve) => {
    child.on('exit', (code) => {
      const ms = performance.now() - from;
      clearTimeout(timer);
      // What it printed is read by now, though a helper of it may still hold the pipe.
      setTimeout(() => {
        child.stdin.destroy();
        resolve({ code, out, err, ms });
      }, 50);
    });
  });
}
/**
 * Both hooks this way: gone in time with exit code 0 and nothing said, or with what they found. A machine
 * at work may leave a hook no time to find anything: it prints nothing then, and only when its time is
 * up. With a minute more it prints what it found, and is gone without waiting for the rest of it.
 */
async function bothEnd(how: () => How, finds = false) {
  const verbs: Verb[] = ['recall', 'context'];
  const start = (patient: boolean) =>
    Promise.all(verbs.map(async (verb) => ({ verb, ...(await run(verb, { ...how(), patient })) })));
  for (const { verb, ms, out, ...rest } of await start(false)) {
    expect(rest, verb).toEqual({ code: 0, err: '' });
    if (finds && out !== '') expect(out, verb).toContain('Acme renews in March');
    else expect(out, verb).toBe('');
    if (finds && out === '') expect(ms, verb).toBeGreaterThan(LIMITS[verb] - 100);
    expect(ms, verb).toBeLessThan(LIMITS[verb] + BUSY_MS);
  }
  if (!finds) return;
  for (const { verb, ms, out, ...rest } of await start(true)) {
    expect(rest, `${verb}, after ${ms} ms`).toEqual({ code: 0, err: '' });
    expect(out, verb).toContain('Acme renews in March');
  }
}

/** The three ways to be signed in: all is known here, the workspace has to be asked for, a login. */
const known = (url: string) => ({
  ONEBRAIN_URL: url,
  ONEBRAIN_TOKEN: 'tok',
  ONEBRAIN_WORKSPACE: 'kenso',
});
const firstUse = (url: string) => ({ ONEBRAIN_URL: url, ONEBRAIN_API_KEY: 'ob_key' });
function login(url: string): How {
  const home = newHome();
  mkdirSync(configDir(home), { recursive: true, mode: 0o700 });
  const saved = { url, issuer: url, clientId: 'c', audience: null, accessToken: 'a' };
  const until = { refreshToken: 'r', expiresAt: new Date(Date.now() + 3_600_000).toISOString() };
  const all = JSON.stringify({ [new URL(url).origin]: { ...saved, ...until } });
  writeFileSync(join(configDir(home), 'credentials.json'), all, { mode: 0o600 });
  return { home, env: { ONEBRAIN_URL: url, ONEBRAIN_WORKSPACE: 'kenso' } };
}
const signIns: [string, (url: string) => How][] = [
  ['a sign-in all of which is known', (url) => ({ env: known(url) })],
  ['the first use of a key', (url) => ({ env: firstUse(url) })],
  ['a saved login', login],
];

describe('a hook is gone in time, with exit code 0', () => {
  it('knows which commands somebody waits for', () => {
    expect(isWaitedFor(['recall', '--hook', 'codex'])).toBe(true);
    expect(isWaitedFor(['context', '--scope', 'a', '--hook=gemini'])).toBe(true);
    expect(isWaitedFor(['recall', 'what is Acme?'])).toBe(false);
    expect(isWaitedFor(['search', '--hook'])).toBe(false);
    expect(isWaitedFor([])).toBe(false);
  });

  it.concurrent.each(signIns)('and with what it found, with %s', async (_, how) => {
    await bothEnd(() => how(servers.ok), true);
  });

  const unreachable: [string, () => string][] = [
    ['an address that swallows packets', () => 'https://192.0.2.1'],
    ['a server whose TLS never answers', () => `https://${servers.mute}`],
    ['a server that never answers', () => servers.silent],
    ['a server that sends one byte a second', () => servers.drips],
  ];
  const ways = unreachable.flatMap(([server, url]) =>
    signIns.map(([who, how]) => [server, who, url, how] as const),
  );
  it.concurrent.each(ways)('with %s and %s', async (_server, _who, url, how) => {
    await bothEnd(() => how(url()));
  });

  it.concurrent.each(signIns)('while stdin stays open, with %s', async (_, how) => {
    await bothEnd(() => ({ ...how(servers.ok), stdin: 'open' }));
  });

  /** A prompt's recall in a session of a machine that has sent nothing: it has to note where that starts. */
  async function noteOrder(url: string, more: Pick<How, 'patient'> & { ends?: boolean }) {
    const home = newHome();
    const log = join(home, 'order');
    const prompt = JSON.stringify({
      prompt: 'When does Acme renew?',
      session_id: 's1',
      transcript_path: join(home, 's1.jsonl'),
    });
    const order = { NODE_OPTIONS: `--import=${NOTE_ORDER}`, NOTE_ORDER: log };
    const env = { ...known(url), ...order, NOTE_ENDS: more.ends ? '1' : '' };
    const { code } = await run('recall', { home, env, prompt, patient: more.patient === true });
    expect(code).toBe(0);
    return readFileSync(log, 'utf8').trim().split('\n');
  }

  // The code for the note took a prompt 80 ms and more on a machine that sends no sessions (DEV-35179).
  it('asks the server before it notes where the session starts', async () => {
    expect(await noteOrder(servers.ok, { patient: true })).toEqual(['question', 'note', 'gone']);
  });

  it('notes it meanwhile when the connection never opens, not after its time is over', async () => {
    const order = await noteOrder(`https://${servers.mute}`, { ends: true });
    expect(order).toEqual(['note', 'gone']);
  });

  it('still fails open when a 503 asks it to send again in three seconds', async () => {
    let requests = 0;
    const unavailable = await new Promise<ReturnType<typeof createServer>>((resolve) => {
      const server = createServer((_req, res) => {
        requests += 1;
        res.writeHead(503, {
          'Content-Type': 'application/json',
          'Retry-After': '3',
        });
        res.end(
          JSON.stringify({
            error: {
              code: 'busy',
              message:
                'The database cannot be reached right now. Send the request again in a few seconds.',
              retryAfterSeconds: 3,
            },
          }),
        );
      }).listen(0, '127.0.0.1', () => resolve(server));
    });
    const url = `http://127.0.0.1:${(unavailable.address() as AddressInfo).port}`;
    try {
      await bothEnd(() => ({ env: known(url) }));
      await bothEnd(() => ({ env: firstUse(url) }));
    } finally {
      unavailable.closeAllConnections();
      await new Promise<void>((resolve) => unavailable.close(() => resolve()));
    }
    // Known workspace: the two command calls. Unknown workspace: only the two /me lookups.
    expect(requests).toBe(4);
  });

  it('with a proxy that hangs', async () => {
    const proxy = { NODE_USE_ENV_PROXY: '1', HTTPS_PROXY: `http://${servers.mute}` };
    await bothEnd(() => ({ env: { ...known('https://brain.test'), ...proxy } }));
  });

  it.skipIf(windows)('with a keychain that does not answer, and does not end', async () => {
    await bothEnd(() => {
      const home = newHome();
      for (const name of ['security', 'secret-tool']) {
        writeFileSync(join(home, name), "#!/bin/sh\ntrap '' TERM\nsleep 8 &\nwait\nwait\n");
        chmodSync(join(home, name), 0o755);
      }
      const env = { ONEBRAIN_URL: servers.ok, ONEBRAIN_WORKSPACE: 'kenso' };
      return { home, env: { ...env, PATH: `${home}:/usr/bin:/bin` } };
    });
  });

  // To read a named pipe that nobody writes to waits for ever, and no timer runs meanwhile.
  describe.skipIf(windows)('with a named pipe in the place of a file', () => {
    const pipe = (path: string) => {
      rmSync(path, { force: true });
      expect(spawnSync('mkfifo', [path]).status).toBe(0);
    };
    /** A connected machine whose files are all there. */
    const connected = () => {
      const home = newHome();
      saveDevice(home, { url: servers.ok, workspace: 'kenso', key: 'ob_device', agentId: 'a1' });
      const { io } = testIo({ home });
      return { home, target: targetOf(io) };
    };

    it('that the repository brings along, and says so', async () => {
      const { home } = connected();
      pipe(join(home, '.onebrain.json'));
      for (const verb of ['recall', 'context'] as const) {
        const { code, out, err, ms } = await run(verb, { home, env: {} });
        expect({ code, err }, verb).toEqual({ code: 0, err: expect.stringContaining(out.trim()) });
        expect(out, verb).toMatch(/^One Brain: no brief or recall, .*\.onebrain\.json is not used/);
        expect(ms, verb).toBeLessThan(LIMITS[verb] + BUSY_MS);
      }
    });

    // Each with a sign-in that needs it.
    const token = { ONEBRAIN_TOKEN: 'tok' };
    it.concurrent.each([
      ['device.json', () => ({ ONEBRAIN_URL: servers.silent })],
      ['config.json', () => ({ ONEBRAIN_URL: servers.silent, ...token })],
      ['credentials.json', () => ({ ONEBRAIN_URL: servers.silent })],
      ['key-workspace.json', () => firstUse(servers.silent)],
    ] as const)('in the machine’s own folder: %s', async (name, env) => {
      await bothEnd(() => {
        const { home } = connected();
        rmSync(join(configDir(home), 'device.json'));
        pipe(join(configDir(home), name));
        return { home, env: env() };
      });
    });

    it('and the brief and recall come without the machine’s random text', async () => {
      await bothEnd(() => {
        const { home } = connected();
        pipe(join(configDir(home), 'capture.salt'));
        return { home, env: {} };
      }, true);
    });

    it('also at the end of a session', async () => {
      for (const name of ['desktop.json', 'private.json', 'capture.salt', 'state']) {
        const { home, target } = connected();
        const { io } = testIo({ home });
        const lock = takeLock(senderLock(home, target)); // so that it starts no sender
        const path = join(home, 's.jsonl');
        writeFileSync(path, '');
        if (name === 'state') {
          const session = { client: 'claude-code', sessionId: 's', path, cwd: home, private: true };
          registerSession(io.home, session);
          const sessions = join(configDir(home), 'sessions');
          for (const file of readdirSync(sessions)) pipe(join(sessions, file));
        } else pipe(join(configDir(home), name));
        const prompt = JSON.stringify({ session_id: 's', transcript_path: path, cwd: home });
        const args = ['init', 'hook', 'claude-code', '--private'];
        const { code, out, err, ms } = await runHook(args, { home, env: {}, prompt });
        lock?.release();
        expect({ code, out, err }, name).toEqual({ code: 0, out: '', err: '' });
        expect(ms, name).toBeLessThan(5_000);
      }
    });
  });

  // DEV-33138: 400 MB in the place of a scope file held the hook 2.8 seconds. As many bytes that take
  // no room on the disk: over a megabyte it is not read, and the line says so.
  it('with a scope file of 400 MB, which it does not read, and says so', async () => {
    for (const verb of ['recall', 'context'] as const) {
      const home = newHome();
      saveDevice(home, { url: servers.ok, workspace: 'kenso', key: 'ob_device', agentId: 'a1' });
      const fd = openSync(join(home, '.onebrain.json'), 'w');
      ftruncateSync(fd, 400 * 1024 * 1024);
      closeSync(fd);
      const { code, out, err, ms } = await run(verb, { home, env: {} });
      expect({ code, err }, verb).toEqual({ code: 0, err: expect.stringContaining(out.trim()) });
      expect(out, verb).toMatch(
        /^One Brain: no brief or recall, .*\.onebrain\.json is not used: it has more than 1 MB\./,
      );
      expect(ms, verb).toBeLessThan(LIMITS[verb] + BUSY_MS);
    }
  });

  it('and with what it found, after a prompt of 30 MB', async () => {
    const prompt = JSON.stringify({
      prompt: `When does Acme renew?\n${'so  it\n goes '.repeat(2.5e6)}`,
    });
    const { code, out, err, ms } = await run('recall', { env: known(servers.ok), prompt });
    expect({ code, err }).toEqual({ code: 0, err: '' });
    expect(out).toContain('Acme renews in March');
    expect(ms).toBeLessThan(LIMITS.recall + BUSY_MS);
  });

  it('when nobody reads what it prints', async () => {
    await bothEnd(() => ({ env: known(servers.ok), stdin: 'gone out' }));
  });

  // The system's own look-up, on its own thread, 12 s without an answer: as with DNS servers that
  // are gone. Only on Linux can a test put that in the place of the real one, with a compiler.
  const compiler = ['cc', 'gcc', 'clang'].find(
    (name) => spawnSync(name, ['--version']).status === 0,
  );
  describe.skipIf(process.platform !== 'linux' || !compiler)('with a DNS that is dead', () => {
    let dead = { LD_PRELOAD: '' };
    beforeAll(() => {
      const [source, library] = [join(root, 'dead.c'), join(root, 'dead.so')];
      writeFileSync(
        source,
        '#include <netdb.h>\n#include <unistd.h>\nint getaddrinfo(const char *n, const char *s, const struct addrinfo *h, struct addrinfo **r) { sleep(12); return EAI_AGAIN; }\n',
      );
      const made = spawnSync(compiler ?? '', ['-shared', '-fPIC', '-o', library, source]);
      expect(made.status, String(made.stderr)).toBe(0);
      dead = { LD_PRELOAD: library };
    });

    it.concurrent.each(signIns)('with %s', async (_, how) => {
      await bothEnd(() => {
        const { env, ...rest } = how('https://brain.test');
        return { ...rest, env: { ...env, ...dead } };
      });
    });

    it('and prints what the sender’s open connection still answers, without a wait', async () => {
      const home = newHome();
      const url = 'https://brain.test';
      saveDevice(home, { url, workspace: 'kenso', key: 'ob_device', agentId: 'a1' });
      const { io } = testIo({ home });
      targetOf(io); // the machine's random text, which a hook made before any sender ran
      const to = recallTo(io);
      const path = to && linePath(io, to);
      const sender = createNetServer((line) => {
        line.on('error', () => {}).write('\n');
        line.once('data', () => line.end(JSON.stringify({ status: 200, raw: answerTo() })));
      });
      await new Promise<void>((resolve) => sender.listen(path, resolve));
      const { code, out, err, ms } = await run('recall', { home, env: dead });
      sender.close();
      expect({ code, err }).toEqual({ code: 0, err: '' });
      expect(out).toContain('Acme renews in March');
      expect(ms).toBeLessThan(LIMITS.recall + BUSY_MS);
    });
  });
});
