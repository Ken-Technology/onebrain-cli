// The API's own process, told to stop as a deploy tells it (DEV-35560): apps/api/src/index.ts runs
// as the image runs it, on a test database, and gets the signal Docker sends. drain.test.ts holds
// the parts; this holds that the entry file calls them.
import { type ChildProcess, spawn } from 'node:child_process';
import { type IncomingMessage, request } from 'node:http';
import { type AddressInfo, connect, createServer } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import type { Ctx } from '@onebrain/domain';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { type Stack, startStack } from './acceptance/helpers.ts';

const entry = fileURLToPath(new URL('../src/index.ts', import.meta.url));

/** A port nothing listens on now. */
async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address() as AddressInfo;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

/** Whether something takes a connection there. Linux answers at all of 127.0.0.0/8, so 127.0.0.2 is not 127.0.0.1. */
const answersAt = (host: string, port: number): Promise<boolean> =>
  new Promise((resolve) => {
    const socket = connect({ host, port });
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('error', () => resolve(false));
  });

type Api = {
  port: number;
  /** What it has logged so far. */
  logged(): string;
  /** Sends the signal: how the process ended, and how long after the signal. */
  stop(): void;
  ended: Promise<{ code: number | null; signal: string | null; afterMs: number }>;
};

describe("the API's own process, told to stop", () => {
  let stack: Stack;
  let token = '';
  const children: ChildProcess[] = [];

  beforeAll(async () => {
    stack = await startStack();
    await stack.bootstrap('Kenso', 'admin@test', 'kenso');
    token = await stack.token('admin@test');
  }, 300_000);
  afterEach(() => {
    for (const child of children.splice(0)) if (child.exitCode === null) child.kill('SIGKILL');
  });
  afterAll(async () => {
    await stack?.stop();
  });

  /** index.ts as `node apps/api/src/index.ts`, on the stack's database, issuer and key file. */
  async function startApi(settings: Record<string, string> = {}): Promise<Api> {
    const env = (stack.ctx as Ctx).env;
    const port = await freePort();
    const child = spawn(process.execPath, [entry], {
      env: {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        DATABASE_APP_URL: stack.appUrl,
        OIDC_ISSUER: env.OIDC_ISSUER ?? '',
        OIDC_AUDIENCE: env.OIDC_AUDIENCE ?? '',
        OIDC_WEB_CLIENT_ID: env.OIDC_WEB_CLIENT_ID ?? '',
        ONEBRAIN_KEK_FILE: env.ONEBRAIN_KEK_FILE ?? '',
        EMBEDDINGS: 'fake',
        PORT: String(port),
        PUBLIC_URL: `http://127.0.0.1:${port}`,
        ...settings,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    children.push(child);
    let text = '';
    child.stdout?.on('data', (part: Buffer) => {
      text += part.toString();
    });
    child.stderr?.on('data', (part: Buffer) => {
      text += part.toString();
    });
    let signalled = 0;
    const ended = new Promise<Awaited<Api['ended']>>((resolve) => {
      child.once('exit', (code, signal) =>
        resolve({ code, signal, afterMs: Math.round(performance.now() - signalled) }),
      );
    });
    for (let waited = 0; !text.includes('API listening'); waited += 50) {
      if (child.exitCode !== null || waited > 120_000)
        throw new Error(`The API did not start:\n${text}`);
      await sleep(50);
    }
    return {
      port,
      logged: () => text,
      stop: () => {
        signalled = performance.now();
        child.kill('SIGTERM');
      },
      ended,
    };
  }

  /**
   * A file write whose body arrives in two parts: `rest` goes out when `more` lets it. Resolves
   * with the status and the answer's `connection` header, or the error's code.
   */
  function write(port: number, more: Promise<void>, name = 'held'): Promise<string> {
    const body = JSON.stringify({
      path: `stop/${port}-${name}.md`,
      body: 'x'.repeat(4_000),
      baseVersion: 0,
    });
    const first = body.slice(0, 1_000);
    return new Promise((resolve) => {
      const req = request({
        host: '127.0.0.1',
        port,
        method: 'PUT',
        path: '/v1/workspaces/kenso/files',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body),
        },
      });
      req.on('error', (error: NodeJS.ErrnoException) => resolve(error.code ?? error.name));
      req.on('response', (res: IncomingMessage) => {
        res.resume();
        res.on('end', () => resolve(`${res.statusCode} ${res.headers.connection ?? ''}`));
        res.on('error', (error: NodeJS.ErrnoException) => resolve(error.code ?? error.name));
      });
      req.write(first);
      void more.then(() => req.end(body.slice(1_000)));
    });
  }

  /** A GET with the person's token: the status, or the error's code. */
  function get(port: number, path: string): Promise<string> {
    return new Promise((resolve) => {
      const req = request({
        host: '127.0.0.1',
        port,
        path,
        agent: false,
        headers: { authorization: `Bearer ${token}` },
      });
      req.on('error', (error: NodeJS.ErrnoException) => resolve(error.code ?? error.name));
      req.on('response', (res: IncomingMessage) => {
        res.resume();
        res.on('end', () => resolve(String(res.statusCode)));
        res.on('error', (error: NodeJS.ErrnoException) => resolve(error.code ?? error.name));
      });
      req.end();
    });
  }

  function gate(): { open(): void; opened: Promise<void> } {
    let open = () => {};
    const opened = new Promise<void>((resolve) => {
      open = resolve;
    });
    return { open, opened };
  }

  it('answers the write in flight, takes no new connection, and exits 0 when it is answered', async () => {
    const api = await startApi();
    // One whole write first: the process has signed its caller in and opened its connections, so
    // the one in flight below takes milliseconds of the 4 s it has.
    expect(await write(api.port, Promise.resolve(), 'first')).toBe('200 keep-alive');
    const more = gate();
    const inFlight = write(api.port, more.opened);
    await sleep(500);
    api.stop();
    await sleep(300);
    // Still there for the write, and gone for everyone else.
    expect(await get(api.port, '/healthz')).toBe('ECONNREFUSED');
    more.open();
    // Whole, and the last on its connection.
    expect(await inFlight, api.logged()).toBe('200 close');
    const ended = await api.ended;
    expect(ended).toMatchObject({ code: 0, signal: null });
    // When the write was answered: neither the 4 s it could have waited nor the 6 s limit.
    expect(ended.afterMs).toBeLessThan(3_500);
    expect(api.logged()).not.toContain('Stopped with the queue or a pool still open');
    // The write is in the database: the next API reads it.
    const next = await startApi();
    expect(await get(next.port, `/v1/workspaces/kenso/files?path=stop/${api.port}-held.md`)).toBe(
      '200',
    );
  }, 300_000);

  it('with API_DRAIN_MS=0 waits for nothing, as before: the write in flight is cut by the exit', async () => {
    const api = await startApi({ API_DRAIN_MS: '0' });
    expect(await get(api.port, '/healthz')).toBe('200');
    const inFlight = write(api.port, new Promise(() => {}));
    await sleep(500);
    api.stop();
    const ended = await api.ended;
    expect(ended).toMatchObject({ code: 0, signal: null });
    expect(ended.afterMs).toBeLessThan(3_500);
    expect(await inFlight).toBe('ECONNRESET');
  }, 300_000);

  // The second agent's check, round 2: cut when the wait ran out, such a caller got a connection
  // reset for a write that was stored, and a 409 for its next try.
  it.each([
    ['1000', 'after the wait for the answers, while the pools close'],
    ['0', 'while the pools close, as before'],
  ])(
    'answers a write it stores, also one whose statement ends late (API_DRAIN_MS=%s: %s)',
    async (ms) => {
      const api = await startApi({ API_DRAIN_MS: ms });
      expect(await write(api.port, Promise.resolve(), 'first')).toBe('200 keep-alive');
      const held = gate();
      const locked = gate();
      // The audit event is the last statement of a write's transaction.
      const lock = stack.adminSql.begin(async (tx) => {
        await tx`lock table audit_events in exclusive mode`;
        locked.open();
        await held.opened;
      });
      try {
        await locked.opened;
        const slow = write(api.port, Promise.resolve(), 'slow');
        await sleep(1_500);
        api.stop();
        // Past the wait, and 4 s before the limit, which would cut it on a stalled runner.
        await sleep(2_000);
        held.open();
        const got = await slow;
        const ended = await api.ended;
        const [row] = await stack.adminSql`
        select count(*)::int as stored from nodes where path = ${`stop/${api.port}-slow.md`}`;
        expect(
          { got: got.slice(0, 3), stored: row?.stored, code: ended.code },
          api.logged(),
        ).toEqual({ got: '200', stored: 1, code: 0 });
        expect(api.logged()).not.toContain('Stopped with the queue or a pool still open');
      } finally {
        held.open();
        await lock;
      }
    },
    300_000,
  );

  it.runIf(process.platform === 'linux').each([
    ['127.0.0.1', false],
    ['', true],
  ])(
    'listens on the one address LISTEN_HOST names, and on all when it names none ("%s", another answers: %s)',
    async (host, other) => {
      const { port } = await startApi({ LISTEN_HOST: host });
      expect(await answersAt('127.0.0.1', port)).toBe(true);
      expect(await answersAt('127.0.0.2', port)).toBe(other);
    },
    300_000,
  );

  it('exits 6 s after the signal with a statement stuck in SQL, 4 s before Docker would kill it', async () => {
    const api = await startApi();
    // Every read of the memories waits for this lock, as for a migration's.
    const held = gate();
    const locked = gate();
    const lock = stack.adminSql.begin(async (tx) => {
      await tx`lock table memories in access exclusive mode`;
      locked.open();
      await held.opened;
    });
    try {
      await locked.opened;
      const stuck = get(api.port, '/v1/workspaces/kenso/memories');
      await sleep(1_000);
      api.stop();
      const ended = await api.ended;
      // Cut by the exit, with its statement still running.
      expect(await stuck).toBe('ECONNRESET');
      expect(ended).toMatchObject({ code: 0, signal: null });
      // The limit. Without it: the 4 s of waiting and then the 5 s the pool's close gives the statement.
      expect(ended.afterMs).toBeGreaterThanOrEqual(5_900);
      expect(ended.afterMs).toBeLessThan(8_000);
      expect(api.logged()).toContain('Stopped with the queue or a pool still open');
    } finally {
      held.open();
      await lock;
    }
  }, 300_000);
});
