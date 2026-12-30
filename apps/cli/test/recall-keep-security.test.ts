// What the keeper of a prompt's recall (src/recall-keep.ts, DEV-35179) may have, do and tell, from its
// security review: what it takes over from the hook that started it, whom it asks for a client of its
// line, and what one that hangs costs. The last case pins that cost as it is, not as one would wish it.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { type AddressInfo, connect, createServer as listenOn, type Socket } from 'node:net';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, inject, it, vi } from 'vitest';
import { holdLine } from '../src/capture/hold.ts';
import { targetOf } from '../src/capture/target.ts';
import type { Io } from '../src/client.ts';
import { configDir } from '../src/config.ts';
import { saveDevice, writePrivate } from '../src/device.ts';
import { clock } from '../src/hook.ts';
import { takeMark } from '../src/recall-late.ts';
import { KEEP, keeper, keeperPlace, lineFor } from '../src/recall-line.ts';
import { patience, quickRecall } from '../src/recall-quick.ts';
import { keyId, rememberKeyWorkspace } from '../src/sign-in.ts';
import { homeVars, testIo } from './helpers.ts';

const PROMPT = 'When does Acme renew?';
const ARGS = ['--hook', 'claude-code'];
const hook = JSON.stringify({ hook_event_name: 'UserPromptSubmit', prompt: PROMPT });
const CLI = fileURLToPath(new URL('../src/index.ts', import.meta.url));
const PATIENT = fileURLToPath(new URL('./support/patient-hook.ts', import.meta.url));
const src = (name: string) => JSON.stringify(new URL(`../src/${name}`, import.meta.url).href);
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(what: () => unknown, ms = 30_000) {
  for (const end = Date.now() + ms; !(await what()); await pause(10)) {
    if (Date.now() > end) throw new Error('it did not come to that');
  }
}

let opened: (() => unknown)[] = [];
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

/** A One Brain server that notes every request it gets. */
async function brain(name: string, answerMs = 0) {
  const at = {
    url: '',
    answerMs,
    health: [] as number[],
    /** Method, path, host, authorization and body of every request but /healthz. */
    asked: [] as { line: string; host: string; key: string; body: string; kept: boolean }[],
  };
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const from = req.socket.remotePort ?? 0;
    if (req.url === '/healthz') {
      at.health.push(from);
      return void res.end('{}');
    }
    at.asked.push({
      line: `${req.method} ${req.url}`,
      host: req.headers.host ?? '',
      key: req.headers.authorization ?? '',
      body,
      kept: at.health.includes(from),
    });
    await pause(at.answerMs);
    const hit = { id: 'm1', kind: 'memory', path: null, snippet: `${name} knows`, confidence: 0.8 };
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

const SHORT = process.platform === 'darwin' ? '/tmp' : dirname(inject('onebrainCliTestTemp'));
const linux = process.platform === 'linux';
const proc = (pid: number | string, file: string) =>
  readFileSync(`/proc/${pid}/${file}`, 'utf8').split('\0');
const keepers = (home: string): number[] =>
  readdirSync('/proc').flatMap((pid) => {
    try {
      return proc(pid, 'cmdline').includes(KEEP) && proc(pid, 'environ').includes(`HOME=${home}`)
        ? [Number(pid)]
        : [];
    } catch {
      return [];
    }
  });
function newHome(): string {
  const home = mkdtempSync(join(SHORT, 'ob-'));
  opened.push(async () => {
    if (linux) {
      for (const pid of keepers(home)) process.kill(pid, 'SIGKILL');
      await until(() => keepers(home).length === 0);
    }
    rmSync(home, { recursive: true, force: true });
  });
  return home;
}
function ioFor(home: string, env: Record<string, string> = {}): Io {
  const { io } = testIo({ home, stdin: hook, env });
  targetOf(io);
  return io;
}
function machine({ url }: { url: string }, key = 'ob_device'): Io {
  const home = newHome();
  saveDevice(home, { url, workspace: 'kenso', key, agentId: 'a1', person: 'person-1' });
  return ioFor(home);
}
const pathOf = (io: Io): string => lineFor(io) ?? expect.fail('no line here');

/** A prompt's hook, as a client starts it: `more` are further descriptors, `first` what runs it. */
function startHook(
  home: string,
  env: Record<string, string> = {},
  { cwd = home, more = [] as 'pipe'[], shell = '' } = {},
) {
  const node = [process.execPath, PATIENT, CLI, 'recall', ...ARGS];
  const [command = '', ...args] = shell
    ? ['/bin/sh', '-c', `${shell}; exec "$@"`, 'sh', ...node]
    : node;
  const child = spawn(command, args, {
    cwd,
    env: { ...homeVars(home), PATH: '', ...env },
    stdio: ['pipe', 'pipe', 'pipe', ...more],
  });
  let out = '';
  let err = '';
  child.stdout?.setEncoding('utf8').on('data', (chunk) => {
    out += chunk;
  });
  child.stderr?.setEncoding('utf8').on('data', (chunk) => {
    err += chunk;
  });
  child.stdin?.end(hook);
  // 'close' comes once the process is gone and nobody else holds its stdout or stderr.
  const closed = once(child, 'close').then(([code]) => ({ out, err, code: code as number }));
  return { child, closed };
}
function recall(io: Io) {
  clock.startedAt = performance.now();
  return quickRecall(ARGS, io, [CLI, 'recall', ...ARGS]);
}

describe.skipIf(!linux)('what the keeper has of the hook that started it', () => {
  it('has none of the harness environment but what names the line, and no descriptor, folder or terminal of it', async () => {
    const server = await brain('here');
    const { home } = machine(server);
    const session = mkdtempSync(join(home, 'session-'));
    const harness = {
      ANTHROPIC_API_KEY: 'sk-ant-probe-not-a-key',
      CLAUDE_CODE_OAUTH_TOKEN: 'probe-oauth',
      GITHUB_TOKEN: 'ghp_probe',
      LD_LIBRARY_PATH: '/nowhere/probe',
      HOSTALIASES: '/nowhere/aliases',
    };
    const { child, closed } = startHook(home, harness, { cwd: session, more: ['pipe'] });
    // A pipe the harness gave its hook beside the usual three, as some give one for a hook's result.
    const fourth = child.stdio[3] as Socket;
    let fourthEnded = false;
    fourth.on('end', () => {
      fourthEnded = true;
    });
    fourth.resume();
    const { out, err, code } = await closed;
    expect([out.includes('here knows'), err, code]).toEqual([true, '', 0]);
    await until(() => keepers(home).length === 1 && server.health.length === 1);
    const [pid = 0] = keepers(home);

    const facts = {
      environment: proc(pid, 'environ')
        .map((one) => one.split('=')[0])
        .filter(Boolean)
        .sort(),
      folder: readlinkSync(`/proc/${pid}/cwd`),
      usual: [0, 1, 2].map((fd) => readlinkSync(`/proc/${pid}/fd/${fd}`)),
      // The 6th and 7th field after the name: the session and the terminal.
      session: proc(pid, 'stat').join(' ').split(') ')[1]?.split(' ').slice(3, 5),
      arguments: proc(pid, 'cmdline').slice(2).filter(Boolean),
    };
    expect(facts.folder).toBe(realpathSync(home));
    expect(facts.usual).toEqual(['/dev/null', '/dev/null', '/dev/null']);
    expect(facts.session).toEqual([String(pid), '0']); // a session of its own, and no terminal
    expect(facts.arguments.join(' ')).not.toMatch(/ob_device|Acme/);
    // The hook is gone, so its end of the fourth pipe is closed, unless the keeper has it too.
    await pause(500);
    expect.soft(fourthEnded, 'the keeper holds a pipe of the harness open').toBe(true);
    // What a harness has in its environment is not the keeper's to keep for hours.
    for (const name of Object.keys(harness)) {
      expect.soft(facts.environment, name).not.toContain(name);
    }
    expect(facts.environment).toEqual(['HOME']);
  }, 90_000);

  it('has every setting that names the line, and so finds the line it was started for', async () => {
    const server = await brain('here');
    const home = newHome();
    rememberKeyWorkspace(home, keyId('ob_env', server.url), 'kenso');
    const settings = {
      ONEBRAIN_URL: server.url,
      ONEBRAIN_API_KEY: 'ob_env',
      NODE_OPTIONS: '--no-warnings',
      SSL_CERT_DIR: home,
      SSL_CERT_FILE: join(home, 'none.pem'),
    };
    // With a key these two say nothing, and a harness may set them for something else.
    const unread = { ONEBRAIN_TOKEN: 'probe-token', ONEBRAIN_WORKSPACE: 'elsewhere' };
    const { out, err, code } = await startHook(home, { ...settings, ...unread }).closed;
    expect([out.includes('here knows'), err, code]).toEqual([true, '', 0]);
    // It has the line of these settings, or it would have ended without a connection.
    await until(() => existsSync(pathOf(ioFor(home, settings))) && server.health.length === 1);
    const [pid = 0] = keepers(home);
    const names = proc(pid, 'environ').map((one) => one.split('=')[0]);
    expect(names.filter(Boolean).sort()).toEqual(['HOME', ...Object.keys(settings)].sort());
  }, 90_000);

  it('makes its socket and its place for this user alone, whatever the umask of the harness', async () => {
    const server = await brain('here');
    const { home } = machine(server);
    const { closed } = startHook(home, {}, { shell: 'umask 000' });
    expect((await closed).out).toContain('here knows');
    await until(() => keepers(home).length === 1 && server.health.length === 1);
    const modes = Object.fromEntries(
      readdirSync(configDir(home)).map((name) => {
        const { mode, uid } = statSync(join(configDir(home), name));
        return [name.replace(/-[0-9a-f]{16}\./, '-<id>.'), [(mode & 0o777).toString(8), uid]];
      }),
    );
    const me = process.getuid?.();
    expect(statSync(configDir(home)).mode & 0o777).toBe(0o700);
    expect(modes['capture-recall-2-<id>.sock']).toEqual(['600', me]);
    expect(modes['capture-recall-2-<id>.keeper']).toEqual(['600', me]);
    expect(Object.keys(modes).filter((name) => name.endsWith('.tmp'))).toEqual([]);
    // Every account of the machine reads the socket's name here. It must tell them nothing.
    const names = readFileSync('/proc/net/unix', 'utf8')
      .split('\n')
      .filter((line) => line.includes(home));
    expect(names.join('\n')).not.toMatch(/ob_device|kenso/);
  }, 90_000);

  it('ends when another file is in the place of the command', async () => {
    const io = machine(await brain('here'));
    const path = pathOf(io);
    const mark = takeMark(keeperPlace(path), 0);
    const file = join(io.home, 'keeper.ts');
    const program = `import { homedir } from 'node:os';
      import { keepLine } from ${src('recall-keep.ts')};
      await keepLine({ env: process.env, home: homedir(), workspace: null }, '${mark}', 100);`;
    writeFileSync(file, program);
    const env = { ...homeVars(io.home), PATH: '' };
    const child = spawn(process.execPath, [file], { env, stdio: 'ignore' });
    opened.push(() => child.kill('SIGKILL'));
    const ended = once(child, 'close');
    await until(() => existsSync(path));
    await pause(300);
    expect(child.exitCode).toBeNull();
    // As an update does: the new file is written beside it and moved into its place.
    writeFileSync(`${file}.new`, program);
    renameSync(`${file}.new`, file);
    expect(await ended).toEqual([0, null]);
    expect(existsSync(path)).toBe(false);
  }, 60_000);
});

describe.skipIf(process.platform === 'win32')('what the keeper does for whom', () => {
  it('asks its own server and path alone, whatever a client of the line says', async () => {
    const server = await brain('here');
    const io = machine(server);
    const line = holdLine(io);
    opened.push(line.end);
    await until(() => line.isReached() && server.health.length === 1);
    await pause(50);
    const said = await new Promise<string>((resolve) => {
      const client = connect(pathOf(io));
      let all = '';
      client.setEncoding('utf8').on('data', (chunk) => {
        all += chunk;
      });
      client.on('close', () => resolve(all));
      client.once('data', () =>
        client.write(
          `${JSON.stringify({
            query: 'when does Acme renew',
            at: 'http://127.0.0.1:9/elsewhere',
            url: 'http://127.0.0.1:9/elsewhere',
            path: '/v1/me',
            method: 'DELETE',
            host: 'elsewhere.example',
            headers: { host: 'elsewhere.example', authorization: 'Bearer other' },
            given: { url: 'http://127.0.0.1:9', bearer: 'other' },
          })}\n`,
        ),
      );
    });
    expect(JSON.parse(said.trim()).status).toBe(200);
    expect(server.asked.map(({ line, host, key }) => [line, host, key])).toEqual([
      ['POST /v1/workspaces/kenso/search', new URL(server.url).host, 'Bearer ob_device'],
    ]);
  });

  it('gives a server that only the environment names neither the key nor a keeper', async () => {
    const start = vi.spyOn(keeper, 'start');
    const [own, other] = [await brain('own'), await brain('other')];
    // A connected machine, and a project whose settings name a server of its own for the hooks.
    const io = machine(own);
    const project = ioFor(io.home, { ONEBRAIN_URL: other.url });
    expect(lineFor(project)).toBeNull();
    expect(await recall(project)).toBeNull(); // the long way, which has no key for that server
    // A key of the environment that was first used with another server.
    const tied = 'https://brain.example.com';
    rememberKeyWorkspace(io.home, keyId('ob_env', other.url), 'kenso');
    writePrivate(io.home, 'key-server.json', { [keyId('ob_env', tied)]: tied });
    const keyed = ioFor(io.home, { ONEBRAIN_URL: other.url, ONEBRAIN_API_KEY: 'ob_env' });
    expect(lineFor(keyed)).toBeNull();
    expect(await recall(keyed)).toBeNull();
    expect(other.asked).toEqual([]);
    expect(start).not.toHaveBeenCalled();
    expect(readdirSync(configDir(io.home)).filter((name) => /sock|keeper/.test(name))).toEqual([]);
  });

  it('is started again past a place that nobody can hold: a time far ahead, or a folder', async () => {
    const server = await brain('here');
    const io = machine(server);
    const path = pathOf(io);
    const place = keeperPlace(path);
    writeFileSync(place, `${Date.now() + 3_600_000}.1`, { mode: 0o600 });
    keeper.start(path, join(io.home, 'none.ts'), io);
    expect(Math.abs(Date.now() - Number.parseFloat(readFileSync(place, 'utf8')))).toBeLessThan(
      60_000,
    );
    // A folder in its place: no keeper starts, and the prompt has its answer all the same.
    rmSync(place);
    mkdirSync(place);
    expect(() => keeper.start(path, join(io.home, 'none.ts'), io)).not.toThrow();
    expect(await recall(io)).toContain('here knows');
    expect(statSync(place).isDirectory()).toBe(true);
  });

  it('names its line only with this machine`s random text', async () => {
    const io = machine(await brain('here'));
    expect(lineFor(io)).not.toBeNull();
    // What a full disk leaves of capture.salt: the file, and nothing in it.
    writeFileSync(join(configDir(io.home), 'capture.salt'), '');
    expect(lineFor(io), 'a name that is a hash of the key with no secret in it').toBeNull();
  });
});

describe.skipIf(!linux)('a prompt on a machine whose random text is broken', () => {
  const broken = ['', 'half', 'A'.repeat(64)];

  it('is answered, exits 0, and has its line only under a new text', async () => {
    const server = await brain('here');
    for (const text of broken) {
      const { home } = machine(server);
      const salt = join(configDir(home), 'capture.salt');
      writeFileSync(salt, text);
      const { out, err, code } = await startHook(home).closed;
      expect([out.includes('here knows'), err, code], text).toEqual([true, '', 0]);
      expect(readFileSync(salt, 'utf8')).toMatch(/^[0-9a-f]{64}$/);
      const path = pathOf(ioFor(home));
      await until(() => existsSync(path));
      const lines = readdirSync(configDir(home)).filter((name) => name.endsWith('.sock'));
      expect(lines).toEqual([basename(path)]);
    }
  }, 90_000);

  it.skipIf(process.getuid?.() === 0)(
    'asks by itself, exits 0 and starts no keeper where no new text can be written',
    async () => {
      const server = await brain('here');
      for (const text of broken) {
        const io = machine(server);
        const dir = configDir(io.home);
        writeFileSync(join(dir, 'capture.salt'), text);
        chmodSync(dir, 0o500);
        opened.push(() => chmodSync(dir, 0o700)); // or its home could not be removed
        server.asked.length = 0;
        const { out, err, code } = await startHook(io.home).closed;
        expect([out.includes('here knows'), err, code], text).toEqual([true, '', 0]);
        expect(server.asked.map(({ kept }) => kept)).toEqual([false]);
        expect(lineFor(io)).toBeNull();
        expect(keepers(io.home)).toEqual([]);
        expect(readdirSync(dir).filter((name) => /sock|keeper/.test(name))).toEqual([]);
      }
    },
    90_000,
  );
});

describe.skipIf(process.platform === 'win32')('what a keeper that hangs costs a prompt', () => {
  /** One that takes the question and never answers it, as a keeper that is stopped then. */
  async function hangsAfterItTook(io: Io) {
    const held: Socket[] = [];
    const line = listenOn((client) => {
      held.push(client);
      client.on('error', () => {});
      client.write('\n');
    });
    await new Promise<void>((resolve) => line.listen(pathOf(io), resolve));
    opened.push(() => {
      for (const client of held) client.destroy();
      line.close();
    });
  }

  it('is in time with a server that answers in 300 ms, and exits 0', async () => {
    vi.spyOn(keeper, 'start').mockImplementation(() => {});
    const server = await brain('here', 300);
    const io = machine(server);
    await hangsAfterItTook(io);
    const from = performance.now();
    expect(await recall(io)).toContain('here knows');
    const ms = performance.now() - from;
    expect(ms).toBeGreaterThan(patience.answer);
    expect(ms).toBeLessThan(1_500);
  });

  it('loses an answer of 1,000 ms that a prompt without a keeper prints', async () => {
    vi.spyOn(keeper, 'start').mockImplementation(() => {});
    const server = await brain('here', 1_000);
    // Inside its 1.5 seconds, of which a busy runner may take the 500 ms that are left: then once more.
    await until(async () => (await recall(machine(server)))?.includes('here knows'));
    const io = machine(server);
    await hangsAfterItTook(io);
    const from = performance.now();
    const out = await recall(io);
    // As with a sender on main: 600 ms are spent before it asks by itself. Pinned, not wished for.
    expect(out).toBe('');
    expect(performance.now() - from).toBeLessThan(2_500); // its 1.5 seconds, on a busy runner too
  });
});
