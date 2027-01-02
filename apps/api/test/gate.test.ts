import { once } from 'node:events';
import { type ClientRequest, request as httpRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { serve } from '@hono/node-server';
import type { Db } from '@onebrain/db';
import { DomainError } from '@onebrain/domain';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from 'vitest';
import { testCaller } from '../../../packages/domain/test/helpers.ts';
import { createApp } from '../src/app.ts';
import {
  BODY_BYTES_PER_CLIENT,
  createBodyBudget,
  createGate,
  GATE_RETRY_SECONDS,
  type Gate,
  gateMiddleware,
} from '../src/gate.ts';
import type { AppEnv, Authenticate } from '../src/routes/shared.ts';
import { ID, testCtx, W } from './helpers.ts';

// DEV-17150: at most API_MAX_IN_FLIGHT requests (16 by default) under /v1 and /mcp run at once. A
// request waits for a slot at most 5 s, or until its client leaves, and then answers 503 busy with
// Retry-After; a request whose client left runs nothing.

let printed: MockInstance<typeof console.log>;
let failed: MockInstance<typeof console.error>;

beforeEach(() => {
  printed = vi.spyOn(console, 'log').mockImplementation(() => {});
  failed = vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  printed.mockRestore();
  failed.mockRestore();
});

/** Every log line with this message, parsed. */
const logLines = (message: string) =>
  [...printed.mock.calls, ...failed.mock.calls]
    .map(([line]) => String(line))
    .filter((line) => line.includes(`"${message}"`))
    .map((line) => JSON.parse(line));

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The app with a sign-in that holds each request until the test lets it go: a held request keeps
 * its slot. `signedIn` lists the bearers that got past the gate, in order. A request let go
 * answers 401, so nothing reaches a database. healthz reads a stub that finds no workspace keys.
 */
function heldApp() {
  const signedIn: string[] = [];
  const holds = new Map<string, () => void>();
  const authenticate: Authenticate = async (_ctx, bearer) => {
    signedIn.push(bearer);
    await new Promise<void>((resolve) => holds.set(bearer, resolve));
    throw new DomainError('unauthorized', 'Invalid token');
  };
  const db = { execute: async () => [] } as unknown as Db;
  const app = createApp({ ctx: testCtx(db), authenticate });
  const letGo = (bearer: string) => holds.get(bearer)?.();
  const letAllGo = () => {
    for (const bearer of holds.keys()) letGo(bearer);
  };
  return { app, signedIn, letGo, letAllGo };
}
type App = ReturnType<typeof heldApp>['app'];

const rest = (app: App, bearer: string, signal?: AbortSignal) =>
  Promise.resolve(
    app.request(`${W}/memories/${ID}`, {
      headers: { Authorization: `Bearer ${bearer}` },
      ...(signal ? { signal } : {}),
    }),
  );
const mcp = (app: App, bearer: string, signal?: AbortSignal) =>
  Promise.resolve(
    app.request('/mcp', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${bearer}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      ...(signal ? { signal } : {}),
    }),
  );

/** 16 requests that each hold a slot: the default limit. */
async function fill(held: ReturnType<typeof heldApp>): Promise<Promise<Response>[]> {
  const requests = Array.from({ length: 16 }, (_, i) => rest(held.app, `held-${i}`));
  await vi.waitFor(() => expect(held.signedIn).toHaveLength(16), 10_000);
  return requests;
}

describe('the gate in front of /v1 and /mcp', () => {
  it('lets 16 requests run; the 17th waits 5 s, then answers 503 busy with Retry-After and runs nothing', async () => {
    const held = heldApp();
    const running = await fill(held);
    // A 17th REST request and an MCP request: both wait in line behind the 16.
    const started = performance.now();
    const [late, lateMcp] = await Promise.all([rest(held.app, 'late'), mcp(held.app, 'late-mcp')]);
    const waited = performance.now() - started;

    expect(waited).toBeGreaterThanOrEqual(4_950);
    expect(waited).toBeLessThan(7_000);
    for (const response of [late, lateMcp]) {
      expect(response.status).toBe(503);
      expect(response.headers.get('Retry-After')).toBe(String(GATE_RETRY_SECONDS));
      expect(await response.json()).toEqual({
        error: {
          code: 'busy',
          message: expect.stringContaining('busy'),
          retryAfterSeconds: GATE_RETRY_SECONDS,
        },
      });
    }
    // Neither got as far as signing in.
    expect(held.signedIn).not.toContain('late');
    expect(held.signedIn).not.toContain('late-mcp');

    // One line each for the wait, with numbers only: never the path or the workspace.
    const waits = logLines('Waited for a request slot');
    expect(waits).toHaveLength(2);
    for (const line of waits) {
      expect(line).toEqual({
        level: 'warn',
        time: expect.any(String),
        message: 'Waited for a request slot',
        waitMs: expect.any(Number),
        outcome: 'busy',
        inFlight: 16,
        waiting: expect.any(Number),
        limit: 16,
      });
      expect(line.waitMs).toBeGreaterThanOrEqual(4_950);
    }
    // That is their one line: no 'Slow or failed request' beside it.
    expect(logLines('Slow or failed request')).toEqual([]);

    held.letAllGo();
    expect((await Promise.all(running)).map((response) => response.status)).toEqual(
      Array(16).fill(401),
    );
  });

  it('lets a waiting request in as soon as a running one finishes', async () => {
    const held = heldApp();
    const running = await fill(held);
    const started = performance.now();
    const waiting = rest(held.app, 'next');
    await sleep(200);
    expect(held.signedIn).not.toContain('next');

    held.letGo('held-0');
    await vi.waitFor(() => expect(held.signedIn).toContain('next'), 10_000);
    held.letAllGo();
    expect((await waiting).status).toBe(401);
    expect(performance.now() - started).toBeLessThan(2_000);
    await Promise.all(running);
    // It waited under a second: no wait line.
    expect(logLines('Waited for a request slot')).toEqual([]);
  });

  it('frees the slot of every finished request, whatever it answered', async () => {
    let round = 0;
    const authenticate: Authenticate = async () => {
      // 401, then an unhandled error (500), then 401 again.
      if (round === 1) throw new Error('boom');
      throw new DomainError('unauthorized', 'Invalid token');
    };
    const app = createApp({ ctx: testCtx(), authenticate });
    const started = performance.now();
    for (const status of [401, 500, 401, 401]) {
      const answers = await Promise.all(
        Array.from({ length: 16 }, (_, i) => rest(app, `round-${round}-${i}`)),
      );
      expect(answers.map((response) => response.status)).toEqual(Array(16).fill(status));
      round += 1;
    }
    // A slot kept by a finished request would make a later round wait 5 s for it.
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  it('drops a request whose client leaves while it waits: it answers 499 at once and runs nothing', async () => {
    const held = heldApp();
    const running = await fill(held);
    const leaving = new AbortController();
    const left = rest(held.app, 'leaves', leaving.signal);
    const leftMcp = mcp(held.app, 'leaves-mcp', leaving.signal);
    const behind = rest(held.app, 'behind');
    await sleep(200);
    const started = performance.now();
    leaving.abort();
    expect((await left).status).toBe(499);
    expect((await leftMcp).status).toBe(499);
    expect(performance.now() - started).toBeLessThan(1_000);

    // The slots go to the request that waited behind them; the ones that left never sign in.
    held.letAllGo();
    await vi.waitFor(() => expect(held.signedIn).toContain('behind'), 10_000);
    held.letGo('behind');
    expect((await behind).status).toBe(401);
    await Promise.all(running);
    expect(held.signedIn).not.toContain('leaves');
    expect(held.signedIn).not.toContain('leaves-mcp');
  });

  it('logs one line for a request whose client left after waiting 2 s: its own, not the slow-request line too', async () => {
    const held = heldApp();
    const running = await fill(held);
    const leaving = new AbortController();
    const left = rest(held.app, 'leaves', leaving.signal);
    await sleep(2_100);
    leaving.abort();
    expect((await left).status).toBe(499);
    expect(logLines('Waited for a request slot')).toMatchObject([{ outcome: 'gone' }]);
    expect(logLines('Slow or failed request')).toEqual([]);
    held.letAllGo();
    await Promise.all(running);
  });

  it('runs nothing for a request whose client left before it arrived, even with slots free', async () => {
    const held = heldApp();
    const gone = new AbortController();
    gone.abort();
    expect((await rest(held.app, 'gone', gone.signal)).status).toBe(499);
    expect(held.signedIn).toEqual([]);
  });

  it('keeps healthz and the sign-in metadata out of the gate', async () => {
    const held = heldApp();
    const running = await fill(held);
    const started = performance.now();
    expect((await held.app.request('/healthz')).status).toBe(200);
    expect((await held.app.request('/.well-known/oauth-protected-resource')).status).toBe(200);
    expect(performance.now() - started).toBeLessThan(1_000);
    held.letAllGo();
    await Promise.all(running);
  });
});

describe('a request body', () => {
  it('arrives in full before its request takes a slot: 16 slow uploads leave a 17th request answering at once', async () => {
    // The uploads sign in, as a real caller does, so a body read after the gate (by the route's
    // validator, the MCP transport, or bodyLimit for a chunked body to /mcp) would hold a slot
    // while it arrives. 'other' is refused at once (401), so its answer shows it got past the gate.
    const authenticate: Authenticate = async (_ctx, bearer) => {
      if (bearer === 'upload') return testCaller();
      throw new DomainError('unauthorized', 'Invalid token');
    };
    // tools/list reads whether the workspace has agent messages on: here nobody has.
    const db = {
      transaction: async (run: (tx: unknown) => unknown) => run({ execute: async () => [] }),
    } as unknown as Db;
    const ctx = testCtx(db);
    // The API's own budget, held here so the test sees each body being read.
    const bodyBudget = createBodyBudget(
      ctx.env.API_MAX_BODY_BYTES_IN_FLIGHT,
      BODY_BYTES_PER_CLIENT,
    );
    const app = createApp({ ctx, authenticate, bodyBudget });
    // A real socket, as a running server has: @hono/node-server streams the body as it arrives.
    const server = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }) as Server;
    if (!server.listening) await once(server, 'listening');
    const { port } = server.address() as AddressInfo;
    const uploads: ClientRequest[] = [];
    /** Sends the headers and the first bytes of a body, and never the rest. */
    const upload = (path: string, withLength: boolean) => {
      const sent = httpRequest({
        host: '127.0.0.1',
        port,
        method: 'POST',
        path,
        headers: {
          Authorization: 'Bearer upload',
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          // Without a length, Node sends the body chunked.
          ...(withLength ? { 'Content-Length': '100000' } : {}),
        },
      });
      sent.on('error', () => {}); // destroyed at the end
      sent.write('{"text":"');
      uploads.push(sent);
    };
    try {
      // With a Content-Length to a REST route and to /mcp, and chunked to /mcp.
      for (let i = 0; i < 6; i++) upload(`${W}/memories`, true);
      for (let i = 0; i < 5; i++) upload('/mcp', true);
      for (let i = 0; i < 5; i++) upload('/mcp', false);
      // All 16 are being read, before the gate.
      await vi.waitFor(() => expect(bodyBudget.stats().reading).toBe(16), {
        timeout: 20_000,
        interval: 20,
      });

      const started = performance.now();
      const late = await fetch(`http://127.0.0.1:${port}${W}/memories/${ID}`, {
        headers: { Authorization: 'Bearer other' },
      });
      expect(late.status).toBe(401);
      expect(performance.now() - started).toBeLessThan(1_000);
      expect(logLines('Waited for a request slot')).toEqual([]);

      // A body that does arrive reaches the MCP transport whole, with a length or chunked.
      const list = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
      for (const body of [list, new Blob([list]).stream()]) {
        const answer = await fetch(`http://127.0.0.1:${port}/mcp`, {
          method: 'POST',
          headers: {
            Authorization: 'Bearer upload',
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
          },
          body,
          duplex: 'half',
        } as RequestInit);
        expect(answer.status).toBe(200);
        const listed = (await answer.json()) as { result: { tools: unknown[] } };
        expect(listed.result.tools.length).toBeGreaterThan(0);
      }
    } finally {
      for (const sent of uploads) sent.destroy();
      await sleep(200);
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
    // An upload whose client left before its body arrived is no fault: it logs no error.
    expect(logLines('Unhandled error')).toEqual([]);
  });
});

/** A slot, or the test fails with the gate's answer. */
async function take(gate: Gate, signal = new AbortController().signal): Promise<() => void> {
  const slot = await gate.acquire(signal);
  if (typeof slot !== 'function') throw new Error(`No slot: ${slot}`);
  return slot;
}

describe('what waits for another server without the slot of its request (Away)', () => {
  it('leaves the request with one slot when two calls of it come back, and with none after it', async () => {
    const gate = createGate(4);
    const app = new Hono<AppEnv>();
    app.use(gateMiddleware(gate));
    const inside: number[] = [];
    app.get('/', async (c) => {
      const work = async () => void inside.push(gate.stats().inFlight);
      await Promise.all([c.get('away')(work), c.get('away')(work)]);
      inside.push(gate.stats().inFlight);
      return c.text('done');
    });
    expect((await app.request('/')).status).toBe(200);
    expect(inside).toEqual([0, 0, 1]);
    expect(gate.stats()).toEqual({ inFlight: 0, waiting: 0, limit: 4 });
  });

  it('counts the time of two that wait at once one time', async () => {
    const app = new Hono<AppEnv>();
    app.use(gateMiddleware(createGate(4)));
    app.get('/', async (c) => {
      const started = performance.now();
      const work = () => new Promise<void>((done) => setTimeout(done, 100));
      await Promise.all([c.get('away')(work), c.get('away')(work)]);
      await c.get('away')(work);
      return c.json({ away: c.get('awayMs'), took: performance.now() - started });
    });
    const answer = await app.request('/');
    const { away, took } = (await answer.json()) as { away: number; took: number };
    expect(away).toBeGreaterThan(190);
    expect(away).toBeLessThanOrEqual(took);
  });
});

describe('createGate', () => {
  it('grants up to its limit, then hands each freed slot to the longest waiter', async () => {
    const gate = createGate(2, 1_000);
    const first = await take(gate);
    const second = await take(gate);
    const order: string[] = [];
    const third = take(gate).then((slot) => {
      order.push('third');
      return slot;
    });
    const fourth = take(gate).then((slot) => {
      order.push('fourth');
      return slot;
    });
    expect(gate.stats()).toEqual({ inFlight: 2, waiting: 2, limit: 2 });

    first();
    expect(gate.stats()).toEqual({ inFlight: 2, waiting: 1, limit: 2 });
    const thirdSlot = await third;
    expect(order).toEqual(['third']);
    // Freeing a slot twice frees it once.
    first();
    expect(gate.stats()).toEqual({ inFlight: 2, waiting: 1, limit: 2 });

    second();
    const fourthSlot = await fourth;
    expect(order).toEqual(['third', 'fourth']);
    thirdSlot();
    fourthSlot();
    expect(gate.stats()).toEqual({ inFlight: 0, waiting: 0, limit: 2 });
  });

  it('answers busy after its wait and leaves the line', async () => {
    const gate = createGate(1, 50);
    const slot = await take(gate);
    expect(await gate.acquire(new AbortController().signal)).toBe('busy');
    expect(gate.stats()).toEqual({ inFlight: 1, waiting: 0, limit: 1 });
    slot();
    expect(gate.stats()).toEqual({ inFlight: 0, waiting: 0, limit: 1 });
  });

  it('takes a request whose signal aborts out of the line, and its turn goes to the next', async () => {
    const gate = createGate(1, 5_000);
    const slot = await take(gate);
    const leaving = new AbortController();
    const left = gate.acquire(leaving.signal);
    const next = take(gate);
    expect(gate.stats().waiting).toBe(2);
    leaving.abort();
    expect(await left).toBe('gone');
    expect(gate.stats()).toEqual({ inFlight: 1, waiting: 1, limit: 1 });
    slot();
    (await next)();
    expect(gate.stats()).toEqual({ inFlight: 0, waiting: 0, limit: 1 });
  });

  it('gives no slot to a signal that has already aborted', async () => {
    const gate = createGate(1, 5_000);
    const gone = new AbortController();
    gone.abort();
    expect(await gate.acquire(gone.signal)).toBe('gone');
    expect(gate.stats()).toEqual({ inFlight: 0, waiting: 0, limit: 1 });
  });
});
