import { readFileSync } from 'node:fs';
import { Agent, createServer, type IncomingMessage, request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { serve } from '@hono/node-server';
import { loadEnv } from '@onebrain/core';
import { afterEach, describe, expect, it } from 'vitest';
import { drainer, staysOpen, stopApi } from '../src/drain.ts';

// The API's stop (DEV-35560): a deploy stops it every time, and index.ts used to exit with the
// requests in flight unanswered.

let server: Server | undefined;
const servers: Server[] = [];
afterEach(() => {
  for (const made of [server, ...servers.splice(0)]) {
    made?.closeAllConnections();
    made?.close();
  }
});

/** Resolves when the test lets go. */
function gate(): { open(): void; opened: Promise<void> } {
  let open = () => {};
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, opened };
}

/** More than a connection's buffers hold: the server cannot write it all until the client reads. */
const LARGE = Buffer.alloc(64 * 1024 * 1024, 'x');

/** An agent's message line, as the API has it. */
const LINE = '/v1/workspaces/kenso/agent-messages/line?session=one';

/**
 * A server that answers each request with the size of its body, or /large with LARGE, once `hold`
 * lets it. LINE it answers at once and leaves open, and /now it answers without `hold`.
 */
async function start(hold: Promise<void> = Promise.resolve()) {
  const seen = gate();
  const made = createServer((req, res) => {
    seen.open();
    if (req.url === LINE) return void res.write(': open\n\n');
    let size = 0;
    req.on('data', (part: Buffer) => {
      size += part.length;
    });
    const held = req.url === '/now' ? Promise.resolve() : hold;
    req.on('end', () => void held.then(() => res.end(req.url === '/large' ? LARGE : String(size))));
  });
  server = made;
  const drain = drainer(made, staysOpen);
  await new Promise<void>((resolve) => made.listen(0, '127.0.0.1', resolve));
  return { made, drain, port: (made.address() as AddressInfo).port, seen: seen.opened };
}

/** A GET: what the answer's `connection` header says once its headers are in, and how it ends. */
function get(port: number, path: string, agent: Agent | false = false) {
  let opened = (_connection: string) => {};
  const open = new Promise<string>((resolve) => {
    opened = resolve;
  });
  const over = new Promise<string>((resolve) => {
    const req = request({ host: '127.0.0.1', port, path, agent });
    req.on('error', (error: NodeJS.ErrnoException) => resolve(error.code ?? error.name));
    req.on('response', (res: IncomingMessage) => {
      opened(res.headers.connection ?? '');
      res.resume();
      res.on('end', () => resolve('ended'));
      res.on('error', (error: NodeJS.ErrnoException) => resolve(error.code ?? error.name));
    });
    req.end();
  });
  return { open, over };
}

/** `first`, or 'still open' after 20 s: far above the milliseconds a stop takes, far below its limit. */
async function soon(first: Promise<unknown>): Promise<unknown> {
  const late = new AbortController();
  const won = await Promise.race([
    first,
    sleep(20_000, 'still open', { signal: late.signal }).catch(() => 'still open'),
  ]);
  late.abort();
  return won;
}

/** One request: its answer's status and text, or the error's code. `rest` is sent when `more` lets it. */
function ask(
  port: number,
  options: { agent?: Agent; first?: string; rest?: string; more?: Promise<void> } = {},
): Promise<string> {
  const { first = '', rest = '', more = Promise.resolve() } = options;
  return new Promise((resolve) => {
    const req = request({
      host: '127.0.0.1',
      port,
      method: 'POST',
      agent: options.agent ?? false,
      headers: { 'content-length': first.length + rest.length },
    });
    req.on('error', (error: NodeJS.ErrnoException) => resolve(error.code ?? error.name));
    req.on('response', (res: IncomingMessage) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (part: string) => {
        text += part;
      });
      res.on('end', () => resolve(`${res.statusCode} ${text}`));
      res.on('error', (error: NodeJS.ErrnoException) => resolve(error.code ?? error.name));
    });
    req.write(first);
    void more.then(() => req.end(rest));
  });
}

describe('drainer', () => {
  it('answers what is in flight and takes no new connection', async () => {
    const hold = gate();
    const { drain, port, seen } = await start(hold.opened);
    const inFlight = ask(port);
    await seen;
    let drained = false;
    const done = drain(60_000).then(() => {
      drained = true;
    });
    expect(await ask(port)).toBe('ECONNREFUSED');
    expect(drained).toBe(false);
    hold.open();
    expect(await inFlight).toBe('200 0');
    await done;
  });

  it('takes an upload that is still arriving whole', async () => {
    const { drain, port, seen } = await start();
    const more = gate();
    const upload = ask(port, {
      first: 'a'.repeat(1000),
      rest: 'b'.repeat(2000),
      more: more.opened,
    });
    await seen;
    const done = drain(60_000);
    more.open();
    expect(await upload).toBe('200 3000');
    await done;
  });

  it('does not wait out the keep-alive time of a connection it has answered', async () => {
    const hold = gate();
    const { made, drain, port, seen } = await start(hold.opened);
    // Node's own close() waits this long for a connection that was answering when it was called.
    made.keepAliveTimeout = 120_000;
    const agent = new Agent({ keepAlive: true });
    try {
      const inFlight = ask(port, { agent });
      await seen;
      const done = drain(120_000).then(() => 'drained');
      hold.open();
      expect(await inFlight).toBe('200 0');
      // Milliseconds here, and not the 120 s that waiting for the connection, or the limit, takes.
      expect(await soon(done)).toBe('drained');
    } finally {
      agent.destroy();
    }
  });

  it('does not cut an answer that is ended and still being written, and closes its connection after it', async () => {
    const { made, drain, port, seen } = await start();
    made.keepAliveTimeout = 120_000;
    // A kept connection whose answer says so: its headers are out before the stop. The client takes
    // them and then nothing, so most of the answer waits in the server.
    const agent = new Agent({ keepAlive: true });
    const paused = gate();
    const read = gate();
    let size = 0;
    const got = new Promise<number | string>((resolve) => {
      const req = request({ host: '127.0.0.1', port, path: '/large', agent });
      req.on('error', (error: NodeJS.ErrnoException) => resolve(error.code ?? error.name));
      req.on('response', (res: IncomingMessage) => {
        res.pause();
        paused.open();
        res.on('data', (part: Buffer) => {
          size += part.length;
        });
        res.on('end', () => resolve(size));
        res.on('error', (error: NodeJS.ErrnoException) => resolve(error.code ?? error.name));
        void read.opened.then(() => res.resume());
      });
      req.end();
    });
    try {
      await seen;
      await paused.opened;
      const done = drain(120_000).then(() => 'drained');
      // Node calls this connection idle, its answer being ended.
      await sleep(500);
      read.open();
      expect(await got).toBe(LARGE.length);
      expect(await soon(done)).toBe('drained');
    } finally {
      agent.destroy();
    }
  });

  it('waits no longer than the time it was given, and cuts nothing then: a late answer goes out whole', async () => {
    const hold = gate();
    const { made, drain, port, seen } = await start(hold.opened);
    made.keepAliveTimeout = 120_000;
    const agent = new Agent({ keepAlive: true });
    try {
      const late = get(port, '/', agent);
      await seen;
      const began = performance.now();
      expect(await soon(drain(200).then(() => 'over'))).toBe('over');
      expect(performance.now() - began).toBeGreaterThanOrEqual(190);
      // The pools close now, and a write whose statement ends meanwhile is stored: its caller is
      // answered. What is still open when the API exits is cut by that.
      expect(await Promise.race([late.over, sleep(300, 'open')])).toBe('open');
      hold.open();
      expect([await late.open, await late.over]).toEqual(['close', 'ended']);
      // Still the last on its connection.
      expect(await get(port, '/now', agent).over).toBe('ECONNREFUSED');
    } finally {
      agent.destroy();
    }
  });

  it('ends an answer that stays open, and does not wait for it', async () => {
    const { drain, port } = await start();
    const line = get(port, LINE);
    await line.open;
    expect(await soon(drain(120_000).then(() => 'drained'))).toBe('drained');
    // Cut, as when the API exits: the line's client opens the next one.
    expect(await line.over).toBe('ECONNRESET');
  });

  it('takes no request on a kept connection once its answers are out', async () => {
    const hold = gate();
    const { drain, port, seen } = await start(hold.opened);
    // As a proxy in front of the API holds them: one is idle at the stop, one is being answered.
    const idle = new Agent({ keepAlive: true, maxSockets: 1 });
    const busy = new Agent({ keepAlive: true, maxSockets: 1 });
    try {
      const { open, over } = get(port, '/now', idle);
      expect([await open, await over]).toEqual(['keep-alive', 'ended']);
      const inFlight = get(port, '/', busy);
      await seen;
      await sleep(100);
      const done = drain(120_000).then(() => 'drained');
      // The idle one is closed at the stop: its caller's next request finds no API.
      expect(await get(port, '/now', idle).over).toBe('ECONNREFUSED');
      hold.open();
      // The one in flight is answered whole, and told that it was the last on its connection.
      expect([await inFlight.open, await inFlight.over]).toEqual(['close', 'ended']);
      expect(await get(port, '/now', busy).over).toBe('ECONNREFUSED');
      expect(await soon(done)).toBe('drained');
    } finally {
      idle.destroy();
      busy.destroy();
    }
  });

  it('does not run out its time under callers that keep their connections', async () => {
    const { drain, port } = await start();
    const agents = Array.from({ length: 4 }, () => new Agent({ keepAlive: true, maxSockets: 1 }));
    let asking = true;
    const answers: string[] = [];
    // Each sends its next request as soon as the last one is answered, as long as the test runs.
    const callers = agents.map(async (agent) => {
      while (asking) answers.push(await ask(port, { agent, first: 'abc' }));
    });
    try {
      await sleep(200);
      const before = answers.length;
      expect(before).toBeGreaterThan(0);
      expect(await soon(drain(120_000).then(() => 'drained'))).toBe('drained');
      asking = false;
      await Promise.all(callers);
      // Whole answers until the stop. After it, a caller meets a closed connection or no API.
      expect(answers.slice(0, before)).toEqual(Array(before).fill('200 3'));
      expect(new Set(answers.slice(before))).not.toContain('200');
      for (const answer of answers.slice(before)) {
        expect(['200 3', 'ECONNRESET', 'ECONNREFUSED', 'EPIPE']).toContain(answer);
      }
    } finally {
      asking = false;
      for (const agent of agents) agent.destroy();
    }
  });

  it("does both under the API's own server: a line is ended, an answer in flight says it is the last", async () => {
    const hold = gate();
    const seen = gate();
    const made = serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: async (req: Request) => {
        // A line as routes/agent-messages-line.ts answers one: a stream that nothing ends.
        if (staysOpen({ url: new URL(req.url).pathname } as IncomingMessage)) {
          const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
          void writable.getWriter().write(new TextEncoder().encode(': open\n\n'));
          return new Response(readable, { headers: { 'Content-Type': 'text/event-stream' } });
        }
        seen.open();
        await hold.opened;
        return Response.json({ ok: true });
      },
    }) as Server;
    server = made;
    const drain = drainer(made, staysOpen);
    await new Promise<void>((resolve) => made.once('listening', resolve));
    const port = (made.address() as AddressInfo).port;
    const kept = new Agent({ keepAlive: true, maxSockets: 1 });
    try {
      const line = get(port, LINE);
      await line.open;
      const inFlight = get(port, '/v1/workspaces/kenso/memories', kept);
      await seen.opened;
      const done = drain(120_000).then(() => 'drained');
      expect(await line.over).toBe('ECONNRESET');
      hold.open();
      expect([await inFlight.open, await inFlight.over]).toEqual(['close', 'ended']);
      expect(await soon(done)).toBe('drained');
    } finally {
      kept.destroy();
    }
  });
});

describe('staysOpen', () => {
  it('names the routes that answer with server-sent events, and no other', () => {
    type Paths = Record<
      string,
      Record<string, { responses?: Record<string, { content?: object }> }>
    >;
    const { paths } = JSON.parse(
      readFileSync(new URL('../../../packages/sdk/openapi.json', import.meta.url), 'utf8'),
    ) as { paths: Paths };
    const lines = Object.entries(paths)
      .filter(([, methods]) =>
        Object.values(methods).some((route) =>
          Object.values(route.responses ?? {}).some(
            (r) => 'text/event-stream' in (r.content ?? {}),
          ),
        ),
      )
      .map(([path]) => path);
    expect(lines).toEqual([
      '/v1/workspaces/{workspace}/agent-messages/line',
      '/v1/workspaces/{workspace}/coding-agents/{id}/stream',
    ]);
    const called = (path: string) =>
      staysOpen({ url: path.replace('{workspace}', 'kenso') } as IncomingMessage);
    expect(Object.keys(paths).filter(called)).toEqual(lines);
    expect(staysOpen({ url: LINE } as IncomingMessage)).toBe(true);
    expect(
      staysOpen({ url: '/v1/workspaces/kenso/agent-messages/waiting' } as IncomingMessage),
    ).toBe(false);
  });
});

describe('stopApi', () => {
  /** The parts of a stop, each writing its name to `calls` as it begins. */
  function parts(calls: string[], how: { drain?: Promise<void>; pools?: Promise<void> } = {}) {
    return {
      server: { close: () => void calls.push('close') },
      drain: (ms: number) => {
        calls.push(`drain ${ms}`);
        return how.drain ?? Promise.resolve();
      },
      queue: { stop: async () => void calls.push('queue') },
      closePools: () => {
        calls.push('pools');
        return how.pools ?? Promise.resolve();
      },
    };
  }

  it('waits for the answers, then stops the queue, then closes the pools', async () => {
    const calls: string[] = [];
    const answers = gate();
    const stop = stopApi({
      ...parts(calls, { drain: answers.opened }),
      drainMs: 4_000,
      stopMs: 60_000,
    });
    await sleep(50);
    // Nothing behind the wait has begun: the requests in flight still need the queue and the pools.
    expect(calls).toEqual(['drain 4000']);
    answers.open();
    expect(await stop).toBe('stopped');
    expect(calls).toEqual(['drain 4000', 'queue', 'pools']);
  });

  it('is over at its limit, counted from the start, when a pool does not close', async () => {
    const calls: string[] = [];
    const began = performance.now();
    const stop = stopApi({
      ...parts(calls, { drain: sleep(4_000), pools: new Promise(() => {}) }),
      drainMs: 4_000,
      stopMs: 4_500,
    });
    expect(await soon(stop)).toBe('cut');
    const took = performance.now() - began;
    expect(calls).toEqual(['drain 4000', 'queue', 'pools']);
    // 4.5 s from the start: not the 4 s of waiting and then 4.5 s more (8.5 s), and not for ever.
    // The bound leaves a stalled runner 3.5 s.
    expect(took).toBeGreaterThanOrEqual(4_490);
    expect(took).toBeLessThan(8_000);
  });

  it('is over at its limit when the answers themselves do not end', async () => {
    const calls: string[] = [];
    const stop = stopApi({
      ...parts(calls, { drain: new Promise(() => {}) }),
      drainMs: 4_000,
      stopMs: 100,
    });
    expect(await soon(stop)).toBe('cut');
    expect(calls).toEqual(['drain 4000']);
  });

  it('with 0 is the stop from before: the same calls, and the same for every caller', async () => {
    // Two servers alike, each with a line, a request in flight on a kept connection and an idle kept
    // connection. One is stopped by the three lines index.ts had on main, the other by stopApi.
    async function stopped(by: (made: Server, calls: string[]) => Promise<unknown>) {
      const hold = gate();
      const { made, port, seen } = await start(hold.opened);
      servers.push(made);
      const idle = new Agent({ keepAlive: true, maxSockets: 1 });
      const busy = new Agent({ keepAlive: true, maxSockets: 1 });
      try {
        expect(await get(port, '/now', idle).over).toBe('ended');
        const line = get(port, LINE);
        await line.open;
        const inFlight = get(port, '/', busy);
        await seen;
        await sleep(100);
        const calls: string[] = [];
        const result = await soon(by(made, calls));
        const saw = {
          calls,
          result,
          // The stop is over with the request in flight unanswered and the line open.
          newConnection: await get(port, '/now').over,
          idleConnection: await get(port, '/now', idle).over,
          line: await Promise.race([line.over, sleep(300, 'open')]),
          inFlight: [] as string[],
        };
        // On main the API's exit cuts what is in flight. Here nothing exits, so it is answered.
        hold.open();
        saw.inFlight = [await inFlight.open, await inFlight.over];
        return saw;
      } finally {
        idle.destroy();
        busy.destroy();
      }
    }
    const main = await stopped(async (made, calls) => {
      const { queue, closePools } = parts(calls);
      made.close();
      await queue.stop();
      await closePools();
      return 'stopped';
    });
    const now = await stopped((made, calls) => {
      const { queue, closePools, drain } = parts(calls);
      return stopApi({ server: made, drain, drainMs: 0, stopMs: 1, queue, closePools });
    });
    expect(now).toEqual(main);
    expect(now).toEqual({
      calls: ['queue', 'pools'],
      result: 'stopped',
      newConnection: 'ECONNREFUSED',
      idleConnection: 'ECONNREFUSED',
      line: 'open',
      inFlight: ['keep-alive', 'ended'],
    });
  });

  it('with 0 has no limit: it waits for the pools as long as they take', async () => {
    const calls: string[] = [];
    const pools = gate();
    let over = false;
    const stop = stopApi({
      ...parts(calls, { pools: pools.opened }),
      drain: undefined,
      drainMs: 0,
      stopMs: 50,
    }).then((how) => {
      over = true;
      return how;
    });
    await sleep(300);
    expect(over).toBe(false);
    pools.open();
    expect(await stop).toBe('stopped');
    expect(calls).toEqual(['close', 'queue', 'pools']);
  });
});

describe("the API's entry file", () => {
  const source = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');

  it('hands its stop to stopApi with the setting, and exits inside the 10 s Docker gives', () => {
    // Nothing of the new stop is on the server when the setting is 0.
    expect(source).toContain(
      'const drain = env.API_DRAIN_MS > 0 ? drainer(server as Server, staysOpen) : undefined;',
    );
    const stop = source.slice(source.indexOf('async function shutdown('));
    expect(stop.replace(/\s+/g, ' ')).toContain(
      'const how = await stopApi({ server, drain, drainMs: env.API_DRAIN_MS, stopMs: STOP_MS, queue, closePools: () => Promise.all([closeDb(db), closeDb(longDb)]), });',
    );
    expect(stop.indexOf('await stopApi(')).toBeLessThan(stop.indexOf('process.exit(0)'));
    // Nothing else in the file closes the server, the queue or a pool.
    expect(source.match(/server\.close\(|queue\.stop\(|closeDb\(/g)).toEqual([
      'closeDb(',
      'closeDb(',
    ]);
    const ms = Number(/const STOP_MS = ([\d_]+);/.exec(source)?.[1]?.replaceAll('_', ''));
    // 4 s of Docker's 10 are left when the stop gives up, and the longest wait for the answers
    // leaves the queue and the pools 2 s of it.
    expect(ms).toBeGreaterThan(0);
    expect(ms).toBeLessThanOrEqual(10_000 - 4_000);
    expect(loadEnv({}).API_DRAIN_MS).toBe(4_000);
    expect(loadEnv({}).API_DRAIN_MS + 2_000).toBeLessThanOrEqual(ms);
    expect(loadEnv({ API_DRAIN_MS: '0' }).API_DRAIN_MS).toBe(0);
    expect(loadEnv({ API_DRAIN_MS: '1500' }).API_DRAIN_MS).toBe(1_500);
    expect(() => loadEnv({ API_DRAIN_MS: '4001' })).toThrow(/API_DRAIN_MS/);
    expect(() => loadEnv({ API_DRAIN_MS: '-1' })).toThrow(/API_DRAIN_MS/);
  });
});
