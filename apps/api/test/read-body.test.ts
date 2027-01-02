import { once } from 'node:events';
import {
  Agent,
  request as httpRequest,
  type IncomingHttpHeaders,
  type Server,
  type ServerOptions,
} from 'node:http';
import { type AddressInfo, connect, type Socket } from 'node:net';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { Worker } from 'node:worker_threads';
import { serve } from '@hono/node-server';
import { loadEnv } from '@onebrain/core';
import { DomainError } from '@onebrain/domain';
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from 'vitest';
import { createApp, MAX_BODY_BYTES, REQUEST_TIMEOUT_MS, SERVER_OPTIONS } from '../src/app.ts';
import {
  BODY_BYTES_PER_CLIENT,
  type BodyBudget,
  type BodyHold,
  createBodyBudget,
  DISCARD_BYTES,
  DISCARD_MS,
  FIRST_BYTES_MS,
  GATE_RETRY_SECONDS,
  UNCOUNTED_BODY_BYTES,
} from '../src/gate.ts';
import type { Authenticate } from '../src/routes/shared.ts';
import { testCtx, W } from './helpers.ts';

// readBodyFirst (gate.ts) reads a request's whole body before the gate and before sign-in
// (DEV-17150). These tests send bodies over a real socket, as a running server gets them, to a sign-in that
// refuses every caller: an unauthenticated upload, the case DEV-17724 bounds.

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
 * Waits until `check` passes: what the server holds or answered once it has read what was sent.
 * A busy runner only takes longer. The test fails after 20 s with the check's last failure.
 */
const settled = (check: () => void) => vi.waitFor(check, { timeout: 20_000, interval: 20 });
const MB = 1024 * 1024;

// Garbage collected on demand, so a test can measure what the server holds.
setFlagsFromString('--expose-gc');
const collectGarbage = runInNewContext('gc') as () => void;
/** The memory this process holds, garbage collected first: its heap and its buffers. */
function heldMemory(): number {
  collectGarbage();
  const { heapUsed, external } = process.memoryUsage();
  return heapUsed + external;
}

/** A chunked body of `count` chunks of `size` bytes each, as it goes on the wire, without its end. */
function inChunks(count: number, size: number): Buffer {
  const piece = Buffer.from(`${size.toString(16)}\r\n${'x'.repeat(size)}\r\n`);
  const wire = Buffer.alloc(piece.length * count);
  for (let i = 0; i < count; i++) piece.copy(wire, i * piece.length);
  return wire;
}

/** How many requests reached sign-in since the test began. */
let signIns = 0;
beforeEach(() => {
  signIns = 0;
});
/** A token whose sign-in takes a second, as a slow issuer's does. */
const SLOW_TOKEN = 'slow';
const refuseAll: Authenticate = async (_ctx, bearer) => {
  signIns += 1;
  if (bearer === SLOW_TOKEN) await sleep(1_000);
  throw new DomainError('unauthorized', 'Invalid token');
};

type Answer = { status: number; headers: IncomingHttpHeaders; body: string };
type Upload = {
  /** The server's answer; rejects when the connection closes without one. */
  answer: Promise<Answer>;
  /** The answer, once the client has it all. */
  answered: () => Answer | undefined;
  /** The connection it went on. */
  socket: Promise<Socket>;
  /** Sends `bytes` more of the body. */
  send: (bytes: number) => Promise<void>;
  end: () => void;
  /** The client leaves: its connection closes mid-body. */
  leave: () => void;
};

/**
 * The app on a real socket: @hono/node-server streams a body as it arrives. `budget` is
 * API_MAX_BODY_BYTES_IN_FLIGHT, by default its least, one 16 MB body, or a budget of the test's
 * own (watchedBudget); `firstBytesMs` scales down the deadline for a body's first MB.
 */
async function listen(
  budget: number | BodyBudget = MAX_BODY_BYTES,
  serverOptions: ServerOptions = {},
  firstBytesMs = FIRST_BYTES_MS,
) {
  const env =
    typeof budget === 'number'
      ? loadEnv({ API_MAX_BODY_BYTES_IN_FLIGHT: String(budget) })
      : loadEnv({});
  const app = createApp({
    ctx: { ...testCtx(), env },
    authenticate: refuseAll,
    bodyTimeouts: { firstBytesMs },
    bodyBudget: typeof budget === 'number' ? undefined : budget,
  });
  const server = serve({
    fetch: app.fetch,
    port: 0,
    hostname: '127.0.0.1',
    serverOptions,
  }) as Server;
  if (!server.listening) await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  // The server's end of each connection, by the client's port.
  const accepted = new Map<number, Socket>();
  server.on('connection', (socket: Socket) => accepted.set(socket.remotePort ?? 0, socket));
  const opened: Upload[] = [];
  const raw: { leave: () => void }[] = [];
  const filler = Buffer.alloc(1024 * 1024, 'x');

  /**
   * Sends a POST's headers at once: with a Content-Length of `length`, or chunked without one.
   * `client` is the address a proxy in front would pass in CF-Connecting-IP; without it, the socket's.
   * With `agent`, it goes on a connection that agent keeps open between requests.
   */
  const upload = (
    length?: number,
    {
      path = `${W}/memories`,
      client,
      agent,
    }: { path?: string; client?: string; agent?: Agent } = {},
  ): Upload => {
    const sent = httpRequest({
      host: '127.0.0.1',
      port,
      agent,
      method: 'POST',
      path,
      headers: {
        Authorization: 'Bearer nobody',
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        ...(length === undefined ? {} : { 'Content-Length': String(length) }),
        ...(client === undefined ? {} : { 'CF-Connecting-IP': client }),
      },
    });
    sent.on('error', () => {}); // a refused or cut-off upload ends in a reset
    const answer = new Promise<Answer>((resolve, reject) => {
      sent.on('response', (response) => {
        const parts: Buffer[] = [];
        response.on('data', (part: Buffer) => parts.push(part));
        response.on('end', () =>
          resolve({
            status: response.statusCode ?? 0,
            headers: response.headers,
            body: Buffer.concat(parts).toString(),
          }),
        );
        response.on('error', reject);
      });
      sent.on('close', () => reject(new Error('closed without an answer')));
    });
    let got: Answer | undefined;
    answer.then(
      (it) => {
        got = it;
      },
      () => {},
    );
    const socket = new Promise<Socket>((resolve) => sent.once('socket', resolve));
    sent.flushHeaders();
    // Node never calls back a write cut off by a closed connection: closing ends the sending too.
    const closed = new Promise<void>((resolve) => sent.once('close', () => resolve()));
    const send = async (bytes: number) => {
      for (let left = bytes; left > 0 && !sent.destroyed; left -= filler.length) {
        const piece = filler.subarray(0, Math.min(left, filler.length));
        await Promise.race([
          new Promise<void>((resolve) => sent.write(piece, () => resolve())),
          closed,
        ]);
      }
    };
    const one = {
      answer,
      answered: () => got,
      socket,
      send,
      end: () => sent.end(),
      leave: () => sent.destroy(),
    };
    opened.push(one);
    return one;
  };

  /**
   * A body as large as the API takes, sent whole: it counts in full, so it reaches sign-in only
   * when nothing else is held.
   */
  const fullBody = async (client?: string) => {
    const one = upload(MAX_BODY_BYTES, { client });
    await one.send(MAX_BODY_BYTES);
    one.end();
    return (await one.answer).status;
  };

  /** A small body sent whole, with its length or chunked: its status. */
  const small = async (bytes: number, options: { path?: string; chunked?: boolean } = {}) => {
    const one = upload(options.chunked ? undefined : bytes, { path: options.path });
    await one.send(bytes);
    one.end();
    return (await within(2_000, one)).status;
  };

  /**
   * A chunked POST over a bare socket, its body already on the wire (inChunks): Node's client cannot
   * send chunks that small fast enough. `arrived` resolves once the server has read all of it; the
   * body then stalls until `end`. `status` is the answer's.
   */
  const rawChunked = (wire: Buffer, client?: string) => {
    const head = Buffer.from(
      [
        `POST ${W}/memories HTTP/1.1`,
        'Host: 127.0.0.1',
        'Authorization: Bearer nobody',
        'Content-Type: application/json',
        'Transfer-Encoding: chunked',
        ...(client === undefined ? [] : [`CF-Connecting-IP: ${client}`]),
        '',
        '',
      ].join('\r\n'),
    );
    const socket = connect(port, '127.0.0.1');
    socket.on('error', () => {});
    let received = '';
    const status = new Promise<number>((resolve, reject) => {
      socket.on('data', (data: Buffer) => {
        received += data.toString('latin1');
        const line = /^HTTP\/1\.1 (\d{3})/.exec(received);
        if (line) resolve(Number(line[1]));
      });
      socket.on('close', () => reject(new Error('closed without an answer')));
    });
    status.catch(() => {});
    const arrived = (async () => {
      await once(socket, 'connect');
      socket.write(head);
      socket.write(wire);
      const theirs = () => accepted.get(socket.localPort ?? 0);
      // Until the server read it all, or closed the connection first.
      while ((theirs()?.bytesRead ?? 0) < head.length + wire.length && !theirs()?.destroyed) {
        await sleep(20);
      }
      // The last chunks it read reach readBodyFirst.
      await sleep(200);
    })();
    const one = {
      arrived,
      status,
      end: () => socket.write('0\r\n\r\n'),
      leave: () => socket.destroy(),
    };
    raw.push(one);
    return one;
  };
  const close = async () => {
    for (const one of [...opened, ...raw]) one.leave();
    await sleep(100);
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  };
  /** The server's end of a connection a test opened itself, from the port it opened it on. */
  const serverSide = (localPort: number) => accepted.get(localPort);
  return { app, port, upload, fullBody, small, rawChunked, serverSide, close };
}

describe('a client that leaves mid-body', () => {
  it('answers a quiet 499: no slow-request line and no error, with a length or chunked', async () => {
    const api = await listen();
    try {
      const withLength = api.upload(100_000);
      const chunked = api.upload();
      await withLength.send(1_000);
      await chunked.send(1_000);
      // Past the 2 s that log a slow request.
      await sleep(2_100);
      withLength.leave();
      chunked.leave();
      await sleep(300);
    } finally {
      await api.close();
    }
    expect(logLines('Slow or failed request')).toEqual([]);
    expect(logLines('A request body arrived too slowly')).toEqual([]);
    expect(logLines('Unhandled error')).toEqual([]);
  });
});

/** The answer, or the test fails when none came within `ms`. */
async function within(ms: number, upload: Upload): Promise<Answer> {
  const late = sleep(ms).then(() => {
    throw new Error(`no answer within ${ms} ms`);
  });
  return Promise.race([upload.answer, late]);
}

/** A 503 busy, with Retry-After, as the gate answers. */
function expectBusy(answer: Answer) {
  expect(answer.status).toBe(503);
  expect(answer.headers['retry-after']).toBe(String(GATE_RETRY_SECONDS));
  expect(JSON.parse(answer.body)).toEqual({
    error: {
      code: 'busy',
      message: expect.stringContaining('busy'),
      retryAfterSeconds: GATE_RETRY_SECONDS,
    },
  });
}

/**
 * createBodyBudget, watched: the most it and any one client ever held, and what each body still
 * being read holds. It answers as the budget does.
 */
function watchedBudget(limitBytes: number, clientLimitBytes: number) {
  const budget = createBodyBudget(limitBytes, clientLimitBytes);
  const reading = new Set<{ held: number }>();
  let most = 0;
  let mostByClient = 0;
  const watched: BodyBudget = {
    ...budget,
    open: (client, expected) => {
      const hold = budget.open(client, expected);
      if (hold === 'full') return hold;
      const body = { held: 0 };
      reading.add(body);
      return {
        add: (bytes) => {
          const fits = hold.add(bytes);
          if (fits) body.held += bytes;
          most = Math.max(most, budget.stats().heldBytes);
          mostByClient = Math.max(mostByClient, budget.heldBy(client));
          return fits;
        },
        release: () => {
          hold.release();
          reading.delete(body);
        },
      };
    },
  };
  return {
    budget: watched,
    most: () => most,
    mostByClient: () => mostByClient,
    /** What each body still being read holds, least first. */
    heldByBody: () => [...reading].map((body) => body.held).sort((a, b) => a - b),
  };
}

// DEV-17724: before sign-in, the API holds at most API_MAX_BODY_BYTES_IN_FLIGHT bytes of bodies
// still arriving, and at most BODY_BYTES_PER_CLIENT of them for one client. A body over 1 MB counts
// every byte, from its first. One that would not fit answers 503 busy before it is read, one that
// outgrows the room left answers it then, and every path gives its bytes back. A body of 1 MB or
// less counts for nothing: it has FIRST_BYTES_MS to arrive instead.
describe('the memory for bodies being read', () => {
  it('with the budget full, answers a large upload 503 busy at once and still takes small bodies', async () => {
    const budget = createBodyBudget(16 * MB, BODY_BYTES_PER_CLIENT);
    const api = await listen(budget);
    try {
      // One client fills the budget, all but a byte: 14 MB of a 15 MB upload, and a chunked one
      // of 2 MB less a byte, which counts in full once it is past its first MB.
      const withLength = api.upload(15 * MB);
      const chunked = api.upload();
      await withLength.send(14 * MB);
      await chunked.send(2 * MB - 1);
      await settled(() => expect(budget.stats().heldBytes).toBe(16 * MB - 1));

      // An upload that needs room answers before sending a byte.
      const started = performance.now();
      expectBusy(await within(1_000, api.upload(2 * MB)));
      expect(performance.now() - started).toBeLessThan(1_000);
      // A chunked one is cut off once it is past its first MB, and counts.
      const growing = api.upload();
      void growing.send(2 * MB);
      expectBusy(await within(2_000, growing));

      // 200 bytes with a length or chunked, to /v1 and to /mcp: all reach sign-in.
      expect(await api.small(200)).toBe(401);
      expect(await api.small(200, { chunked: true })).toBe(401);
      expect(await api.small(200, { path: '/mcp' })).toBe(401);
      expect(await api.small(200, { path: '/mcp', chunked: true })).toBe(401);
      // So does a body of a whole MB, which counts for nothing either.
      expect(await api.small(UNCOUNTED_BODY_BYTES)).toBe(401);

      // One line for each refusal, with numbers only, as they stood when it was refused: the
      // chunked one was being read by then, none of it counted yet. No slow-request line beside.
      expect(logLines('No room for a request body')).toEqual(
        [2, 3].map((reading) => ({
          level: 'warn',
          time: expect.any(String),
          message: 'No room for a request body',
          heldBytes: 16 * MB - 1,
          reading,
          limitBytes: 16 * MB,
          clientHeldBytes: 16 * MB - 1,
          clientLimitBytes: BODY_BYTES_PER_CLIENT,
        })),
      );
      expect(logLines('Slow or failed request')).toEqual([]);

      // The two holders leave mid-body: their bytes come back, and a full body fits again.
      withLength.leave();
      chunked.leave();
      await settled(() => expect(budget.stats()).toMatchObject({ heldBytes: 0, reading: 0 }));
      expect(await api.fullBody()).toBe(401);
    } finally {
      await api.close();
    }
    expect(logLines('Unhandled error')).toEqual([]);
  });

  it('holds at most BODY_BYTES_PER_CLIENT for one client, so another can still upload', async () => {
    const watched = watchedBudget(128 * MB, BODY_BYTES_PER_CLIENT);
    const api = await listen(watched.budget);
    // One client: the proxy passes its address, and an IPv6 address counts by its /56 here, so
    // the /64s of one home line are one client.
    const one = (i: number) => `2001:db8:1:ab0${i}::${i + 1}`;
    const other = '2001:db8:1:ac00::1';
    try {
      // 9 uploads of 16 MB from 9 /64s of one /56, each sent but for its last byte: 144 MB counted
      // if nothing held it back, more than the whole budget.
      const uploads: Upload[] = [];
      for (let i = 0; i < 9; i++) {
        const upload = api.upload(16 * MB, { client: one(i) });
        await upload.send(16 * MB - 1);
        await sleep(50);
        uploads.push(upload);
      }
      // Once the server has read them all, each was answered, or is still being read with all it
      // sent counted.
      await settled(() => {
        const open = uploads.filter((upload) => !upload.answered());
        expect(watched.heldByBody()).toEqual(open.map(() => 16 * MB - 1));
      });
      // 4 of them hold all but a byte each, 64 MB less 4 bytes: a fifth would pass 64 MB.
      expect(uploads.filter((upload) => !upload.answered()).length).toBe(4);
      expect(watched.mostByClient()).toBeLessThanOrEqual(BODY_BYTES_PER_CLIENT);
      for (const upload of uploads) {
        const answer = upload.answered();
        if (answer) expectBusy(answer);
      }
      const lines = logLines('No room for a request body');
      expect(lines.length).toBeGreaterThan(0);
      for (const line of lines) {
        expect(line.clientHeldBytes).toBeLessThanOrEqual(BODY_BYTES_PER_CLIENT);
        expect(line.heldBytes).toBeLessThanOrEqual(BODY_BYTES_PER_CLIENT);
      }

      // Another client still uploads a full body, and the first one still sends small ones.
      expect(await api.fullBody(other)).toBe(401);
      const save = api.upload(200, { client: one(0) });
      await save.send(200);
      save.end();
      expect((await within(2_000, save)).status).toBe(401);
    } finally {
      await api.close();
    }
    expect(logLines('Unhandled error')).toEqual([]);
  });

  it('cuts off a body that outgrows the room left with 503 busy, and keeps the others counted', async () => {
    const budget = createBodyBudget(16 * MB, BODY_BYTES_PER_CLIENT);
    const api = await listen(budget);
    try {
      // 12 MB counted.
      const holder = api.upload(16 * MB);
      await holder.send(12 * MB);
      await settled(() => expect(budget.stats().heldBytes).toBe(12 * MB));
      // A chunked body's 2 MB fit in the 4 left; 4 MB more do not.
      const growing = api.upload();
      await growing.send(2 * MB);
      await settled(() => expect(budget.stats().heldBytes).toBe(14 * MB));
      void growing.send(4 * MB);
      expectBusy(await within(2_000, growing));
      await sleep(200);
      // Its line shows why: what was held when it was refused, its own bytes included. The chunk
      // that did not fit, at most 64 KiB, is all that is missing from the 16 MB.
      const [line, ...more] = logLines('No room for a request body');
      expect(more).toEqual([]);
      expect(line).toMatchObject({ reading: 2, limitBytes: 16 * MB });
      expect(line.heldBytes).toBeGreaterThan(16 * MB - 64 * 1024);
      expect(line.heldBytes).toBeLessThanOrEqual(16 * MB);
      expect(line.clientHeldBytes).toBe(line.heldBytes); // the holder is the same client

      // Its 2 MB came back: a 4 MB body fits beside the holder's 12. The holder's 12 still count:
      // a 5 MB body does not.
      const fits = api.upload(4 * MB);
      await fits.send(4 * MB);
      fits.end();
      expect((await within(2_000, fits)).status).toBe(401);
      expectBusy(await within(1_000, api.upload(5 * MB)));
    } finally {
      await api.close();
    }
  });

  it('gives the bytes back on every path: done, 413, the client gone, and an error', async () => {
    const budget = createBodyBudget(16 * MB, BODY_BYTES_PER_CLIENT);
    const api = await listen(budget);
    const nothingHeld = () => expect(budget.stats()).toMatchObject({ heldBytes: 0, reading: 0 });
    try {
      // Done: the body arrived whole and went on to sign-in.
      const done = api.upload(4 * MB);
      await done.send(4 * MB);
      done.end();
      expect((await done.answer).status).toBe(401);
      expect(await api.fullBody()).toBe(401);

      // 413 by its length, read or not, and a chunked body past 16 MB.
      expect((await within(1_000, api.upload(MAX_BODY_BYTES + 1))).status).toBe(413);
      const tooLong = api.upload();
      void tooLong.send(MAX_BODY_BYTES + MB);
      expect((await within(2_000, tooLong)).status).toBe(413);
      await settled(nothingHeld);
      expect(await api.fullBody()).toBe(401);

      // The client gone mid-body, with a length and chunked.
      const gone = [api.upload(16 * MB), api.upload()];
      for (const one of gone) await one.send(4 * MB);
      await settled(() => expect(budget.stats().heldBytes).toBe(8 * MB));
      for (const one of gone) one.leave();
      await settled(nothingHeld);
      expect(await api.fullBody()).toBe(401);

      // A body that fails as it arrives, its client still there: 500, and its bytes come back.
      const failing = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(4 * MB));
        },
        pull(controller) {
          controller.error(new Error('broken body'));
        },
      });
      const broken = await api.app.request(`${W}/memories`, {
        method: 'POST',
        headers: { Authorization: 'Bearer nobody', 'Content-Type': 'application/json' },
        body: failing,
        duplex: 'half',
      } as RequestInit);
      expect(broken.status).toBe(500);
      expect(await api.fullBody()).toBe(401);
    } finally {
      await api.close();
    }
  });

  it('counts a body over 1 MB in full, from its first byte, so stalled ones never hold more than the budget', async () => {
    // A budget scaled down: 16 MB in all, 8 MB for one client, and 1 s for a small body.
    const watched = watchedBudget(16 * MB, 8 * MB);
    const api = await listen(watched.budget, {}, 1_000);
    const sent: { upload: Upload; bytes: number; small: boolean }[] = [];
    try {
      for (const client of ['192.0.2.1', '192.0.2.2', '192.0.2.3']) {
        const upload = (length?: number) => api.upload(length, { client });
        // Bodies that declare 4 MB and send exactly their first MB, chunked ones that send a byte
        // past it, and small ones a byte short of their 1 MB: then every one stalls.
        for (let i = 0; i < 12; i++) sent.push({ upload: upload(4 * MB), bytes: MB, small: false });
        for (let i = 0; i < 6; i++) sent.push({ upload: upload(), bytes: MB + 1, small: false });
        for (let i = 0; i < 2; i++) sent.push({ upload: upload(MB), bytes: MB - 1, small: true });
      }
      await Promise.all(sent.map(({ upload, bytes }) => upload.send(bytes)));
      // Once the server has read them all and the small bodies' deadline passed: each small body
      // was answered, and each large one was answered or is still being read with all it sent
      // counted.
      await settled(() => {
        const open = sent.filter(({ upload }) => !upload.answered());
        expect(open.filter(({ small }) => small).length).toBe(0);
        expect(watched.heldByBody()).toEqual(open.map(({ bytes }) => bytes).sort((a, b) => a - b));
      });

      const open: number[] = [];
      for (const { upload, bytes, small } of sent) {
        const answer = upload.answered();
        if (small) expect(answer?.status).toBe(408);
        else if (answer) expectBusy(answer);
        else open.push(bytes);
      }
      // Every large body still open counts each byte it sent; the rest were refused.
      expect(watched.heldByBody()).toEqual(open.sort((a, b) => a - b));
      expect(open.length).toBeGreaterThan(0);
      expect(sent.filter(({ upload }) => upload.answered()?.status === 503).length).toBeGreaterThan(
        0,
      );
      expect(watched.most()).toBeLessThanOrEqual(16 * MB);
      expect(watched.mostByClient()).toBeLessThanOrEqual(8 * MB);

      for (const { upload } of sent) upload.leave();
      await settled(() =>
        expect(watched.budget.stats()).toMatchObject({ heldBytes: 0, reading: 0 }),
      );
    } finally {
      await api.close();
    }
    expect(logLines('Unhandled error')).toEqual([]);
  });

  it('holds at most the budget for 50 slow 16 MB uploads at once', async () => {
    // API_MAX_BODY_BYTES_IN_FLIGHT at its least, 16 MB.
    const watched = watchedBudget(16 * MB, BODY_BYTES_PER_CLIENT);
    const api = await listen(watched.budget);
    const uploads: Upload[] = [];
    try {
      // 50 unauthenticated uploads of 16 MB, half with a length and half chunked, a third of them
      // to /mcp, that each send 2 MB and stop: 100 MB counted if nothing held them back.
      for (let i = 0; i < 50; i++) {
        const path = i % 3 ? `${W}/memories` : '/mcp';
        uploads.push(api.upload(i % 2 ? undefined : 16 * MB, { path }));
      }
      await Promise.all(uploads.map((one) => one.send(2 * MB)));
      // Once the server has read them all, each upload was answered, or is still being read with
      // all its 2 MB counted.
      await settled(() => {
        const open = uploads.filter((one) => !one.answered());
        expect(watched.heldByBody()).toEqual(open.map(() => 2 * MB));
      });

      // At most 8 of them: 16 MB.
      const held = uploads.filter((one) => !one.answered());
      expect(held.length).toBeGreaterThan(0);
      expect(held.length).toBeLessThanOrEqual(8);
      expect(watched.budget.stats()).toMatchObject({
        reading: held.length,
        heldBytes: held.length * 2 * MB,
      });
      expect(watched.most()).toBeLessThanOrEqual(16 * MB);
      for (const one of uploads) {
        const answer = one.answered();
        if (answer) expectBusy(answer);
      }
      for (const line of logLines('No room for a request body')) {
        expect(line.heldBytes).toBeLessThanOrEqual(16 * MB);
      }

      for (const one of uploads) one.leave();
      await settled(() =>
        expect(watched.budget.stats()).toMatchObject({ heldBytes: 0, reading: 0 }),
      );
      expect(await api.fullBody()).toBe(401);
    } finally {
      await api.close();
    }
    expect(logLines('Unhandled error')).toEqual([]);
  });
});

// A chunked body may come in chunks of a byte each: what the API holds for it must stay close to
// its bytes, which the budget counts, never a cost per chunk the budget cannot see (DEV-17724).
describe('a body in tiny chunks', () => {
  it('holds about its own size: a 1 MB body in 1-byte chunks', { timeout: 120_000 }, async () => {
    // A million reads take about 10 s here: more time for them than FIRST_BYTES_MS on a busy runner.
    const api = await listen(16 * MB, {}, 100_000);
    // A byte short of 1 MB, so it counts for nothing, sent in a million chunks.
    const wire = inChunks(MB - 1, 1);
    try {
      const before = heldMemory();
      const one = api.rawChunked(wire);
      await one.arrived;
      const grown = heldMemory() - before;
      expect(grown).toBeLessThan(8 * MB);
      // It still arrives whole and reaches sign-in.
      one.end();
      expect(await one.status).toBe(401);
    } finally {
      await api.close();
    }
    expect(wire.length).toBe(6 * (MB - 1));
    expect(logLines('Unhandled error')).toEqual([]);
  });

  it('holds about what the budget counts for several such bodies at once', async () => {
    const budget = createBodyBudget(16 * MB, 16 * MB);
    const api = await listen(budget);
    // 4 bodies of 1.25 MB in 16-byte chunks, each past its first MB, so each counts in full.
    const wires = [1, 2, 3, 4].map(() => inChunks((MB + MB / 4) / 16, 16));
    try {
      const before = heldMemory();
      const sent = wires.map((wire, i) => api.rawChunked(wire, `192.0.2.${i + 1}`));
      await Promise.all(sent.map((one) => one.arrived));
      await settled(() => expect(budget.stats().heldBytes).toBe(4 * (MB + MB / 4)));
      const grown = heldMemory() - before;
      expect(grown).toBeLessThan(budget.stats().heldBytes + 4 * MB);
      for (const one of sent) one.leave();
      await settled(() => expect(budget.stats()).toMatchObject({ heldBytes: 0, reading: 0 }));
    } finally {
      await api.close();
    }
    expect(wires).toHaveLength(4);
    expect(logLines('Unhandled error')).toEqual([]);
  });

  it('answers 408 at the deadline after many small reads, with one line', async () => {
    const api = await listen(16 * MB, {}, 2_000);
    try {
      const started = performance.now();
      const one = api.rawChunked(inChunks(5_000, 1));
      await one.arrived;
      expect(await one.status).toBe(408);
      expect(performance.now() - started).toBeLessThan(3_500);
      await sleep(300);
      const lines = logLines('A request body arrived too slowly');
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatchObject({ receivedBytes: 5_000 });
      expect(lines[0].ms).toBeGreaterThanOrEqual(2_000);
    } finally {
      await api.close();
    }
    expect(logLines('Slow or failed request')).toEqual([]);
    expect(logLines('Unhandled error')).toEqual([]);
  });
});

/**
 * Uploaders on a thread of their own (workerData: port, path, refusals, runs): each refusal is sent
 * `runs` times with fetch and with Node's client, its body whole and as fast as it goes. Posts what
 * each got that was not its status: a status, or `lost` with why when no answer came.
 */
const UPLOADERS = `
const { parentPort, workerData } = require('node:worker_threads');
const http = require('node:http');
const { port, path, refusals, runs } = workerData;
const MB = 1024 * 1024;
const headers = (client) => ({
  Authorization: 'Bearer nobody',
  'Content-Type': 'application/json',
  'CF-Connecting-IP': client,
});
async function viaFetch({ bytes, chunked, client }) {
  const payload = new Uint8Array(bytes);
  const body = chunked
    ? new ReadableStream({
        start(controller) {
          for (let at = 0; at < bytes; at += MB) controller.enqueue(payload.subarray(at, at + MB));
          controller.close();
        },
      })
    : payload;
  try {
    const response = await fetch('http://127.0.0.1:' + port + path, {
      method: 'POST', headers: headers(client), body, duplex: 'half',
    });
    await response.text();
    return response.status;
  } catch (error) {
    return 'lost (' + (error.cause?.code ?? error.message) + ')';
  }
}
function viaNode({ bytes, chunked, client }) {
  return new Promise((resolve) => {
    const sent = http.request({
      host: '127.0.0.1', port, path, method: 'POST', agent: false,
      headers: { ...headers(client), ...(chunked ? {} : { 'Content-Length': bytes }) },
    });
    sent.on('response', (response) => {
      response.resume();
      response.on('end', () => resolve(response.statusCode));
      response.on('error', (error) => resolve('lost (' + error.code + ')'));
    });
    sent.on('error', (error) => resolve('lost (' + (error.code ?? error.message) + ')'));
    const piece = Buffer.alloc(MB);
    let left = bytes;
    const write = () => {
      while (left > 0 && !sent.destroyed) {
        const size = Math.min(MB, left);
        left -= size;
        if (!sent.write(piece.subarray(0, size))) return void sent.once('drain', write);
      }
      sent.end();
    };
    write();
  });
}
(async () => {
  const lost = [];
  for (let run = 0; run < runs; run++) {
    for (const refusal of refusals) {
      for (const [via, send] of [['fetch', viaFetch], ['node', viaNode]]) {
        const got = await send(refusal);
        if (got !== refusal.status) lost.push(via + ', ' + refusal.name + ': ' + got);
      }
    }
  }
  parentPort.postMessage(lost);
})();
`;

// A proxy in front of the server sends every user's requests over a few connections it keeps
// open. A connection the API answered before reading the body must carry no other request:
// the next one on it would be cut off with it, and that user would get a 502.
describe('an answer before the body arrived', () => {
  it('closes its connection: the next request goes on a new one and reaches sign-in', async () => {
    // 48 MB in all, 16 MB for one client, and 300 ms for a small body.
    const budget = createBodyBudget(48 * MB, 16 * MB);
    const api = await listen(budget, {}, 300);
    const full = '192.0.2.1';
    const other = '192.0.2.2';
    /** Sends `bytes` and ends: all of it, unless the connection closes first. */
    const sendAll = async (one: Upload, bytes: number) => {
      await one.send(bytes);
      one.end();
    };
    // Each sends its body whole, as a proxy does, whatever the answer.
    const refusals: { name: string; status: number; send: (agent: Agent) => Promise<Upload> }[] = [
      {
        name: "503 for a length over the client's room",
        status: 503,
        send: async (agent) => {
          const one = api.upload(2 * MB, { client: full, agent });
          void sendAll(one, 2 * MB);
          return one;
        },
      },
      {
        name: "503 for a chunked body that outgrows the client's room",
        status: 503,
        send: async (agent) => {
          const one = api.upload(undefined, { client: full, agent });
          void sendAll(one, 3 * MB);
          return one;
        },
      },
      {
        name: '413 for a length over 16 MB',
        status: 413,
        send: async (agent) => {
          const one = api.upload(MAX_BODY_BYTES + 1, { client: other, agent });
          void sendAll(one, MAX_BODY_BYTES + 1);
          return one;
        },
      },
      {
        name: '413 for a chunked body past 16 MB',
        status: 413,
        send: async (agent) => {
          const one = api.upload(undefined, { client: other, agent });
          void sendAll(one, MAX_BODY_BYTES + MB);
          return one;
        },
      },
      {
        name: '408 for a small body that stalled, then sent the rest',
        status: 408,
        send: async (agent) => {
          const one = api.upload(200, { client: other, agent });
          await one.send(100);
          void one.answer.then(() => sendAll(one, 100));
          return one;
        },
      },
    ];
    // Then the whole budget full: 503 for a length over the room left.
    const overBudget = {
      name: 'a length over the room left',
      status: 503,
      send: async (agent: Agent) => {
        const one = api.upload(2 * MB, { client: other, agent });
        void sendAll(one, 2 * MB);
        return one;
      },
    };

    const tryEach = async (refusal: (typeof refusals)[number]) => {
      for (const gap of [0, 50, 200, 450]) {
        const agent = new Agent({ keepAlive: true, maxSockets: 1 });
        try {
          const refused = await refusal.send(agent);
          const answer = await within(3_000, refused);
          expect(answer.status, refusal.name).toBe(refusal.status);
          expect(answer.headers.connection, refusal.name).toBe('close');
          await sleep(gap);
          // Another user's small save, on the same agent.
          const next = api.upload(34, { client: '192.0.2.9', agent });
          await sendAll(next, 34);
          const reached = await next.answer.then(
            (it) => it.status,
            (error: Error) => error.message,
          );
          expect(reached, `${refusal.name}, ${gap} ms later`).toBe(401);
          expect(await next.socket, `${refusal.name}, ${gap} ms later`).not.toBe(
            await refused.socket,
          );
        } finally {
          agent.destroy();
        }
      }
    };

    try {
      // One client holds its 16 MB, all but a byte.
      const holder = api.upload(16 * MB, { client: full });
      await holder.send(16 * MB - 1);
      await settled(() => expect(budget.heldBy(full)).toBe(16 * MB - 1));
      for (const refusal of refusals) await tryEach(refusal);

      // Two more hold 16 MB each, all but a byte: the budget is full.
      for (const client of ['192.0.2.3', '192.0.2.4']) {
        const more = api.upload(16 * MB, { client });
        await more.send(16 * MB - 1);
      }
      await settled(() => expect(budget.stats().heldBytes).toBe(3 * (16 * MB - 1)));
      await tryEach(overBudget);
    } finally {
      await api.close();
    }
    expect(logLines('Unhandled error')).toEqual([]);
  });

  it('reaches the refused uploader while it still sends its body, with fetch and with Node', {
    timeout: 120_000,
  }, async () => {
    // 48 MB in all and 16 MB for one client, which one upload holds all but a byte of.
    const budget = createBodyBudget(48 * MB, 16 * MB);
    const api = await listen(budget);
    const full = '192.0.2.1';
    const other = '192.0.2.2';
    const refusals = [
      { name: '503 by its length', bytes: 16 * MB, chunked: false, client: full, status: 503 },
      { name: '503 mid-body', bytes: 16 * MB, chunked: true, client: full, status: 503 },
      { name: '413 by its length', bytes: 17 * MB, chunked: false, client: other, status: 413 },
      { name: '413 mid-body', bytes: 17 * MB, chunked: true, client: other, status: 413 },
    ];
    let lost: string[] = [];
    try {
      const holder = api.upload(16 * MB, { client: full });
      await holder.send(16 * MB - 1);
      await settled(() => expect(budget.heldBy(full)).toBe(16 * MB - 1));
      // The uploaders run on a thread of their own, as a client apart from the server does: each
      // sends its whole body as fast as it goes, whatever the answer.
      const uploaders = new Worker(UPLOADERS, {
        eval: true,
        workerData: { port: api.port, path: `${W}/memories`, refusals, runs: 10 },
      });
      [lost] = (await once(uploaders, 'message')) as [string[]];
      await uploaders.terminate();
    } finally {
      await api.close();
    }
    expect(lost).toEqual([]);
    expect(logLines('Unhandled error')).toEqual([]);
  });

  it('drops the rest of the body for at most DISCARD_MS and DISCARD_BYTES, then closes', async () => {
    const api = await listen(16 * MB, {}, 300);
    /** A client that keeps sending after the API's end, as a client that ignores the answer can. */
    const stubborn = async (length: number) => {
      const socket = connect({ port: api.port, host: '127.0.0.1', allowHalfOpen: true });
      socket.on('error', () => {});
      let answer = '';
      socket.on('data', (data: Buffer) => {
        answer += data.toString('latin1');
      });
      await once(socket, 'connect');
      const localPort = socket.localPort ?? 0;
      socket.write(
        `POST ${W}/memories HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer nobody\r\n` +
          `Content-Type: application/json\r\nContent-Length: ${length}\r\n\r\n`,
      );
      await sleep(50);
      return { socket, answer: () => answer, theirs: () => api.serverSide(localPort) };
    };
    try {
      // 100 bytes of 200, then nothing: 408, and the connection stays open DISCARD_MS for the rest.
      const stalled = await stubborn(200);
      stalled.socket.write('x'.repeat(100));
      await settled(() => expect(stalled.answer()).toMatch(/^HTTP\/1\.1 408 /));
      const answered = performance.now();
      const theirs = stalled.theirs();
      expect(theirs?.destroyed).toBe(false);
      // It closes DISCARD_MS after its answer, give or take a second of a busy runner's timers.
      await settled(() => expect(theirs?.destroyed).toBe(true));
      expect(performance.now() - answered).toBeGreaterThan(DISCARD_MS - 500);
      expect(performance.now() - answered).toBeLessThan(DISCARD_MS + 1_000);

      // 100 MB declared: 413 at once, and the client sends as fast as it goes. Past DISCARD_BYTES,
      // the API closes.
      const fast = await stubborn(100 * MB);
      const piece = Buffer.alloc(MB, 'x');
      for (let sent = 0; sent < 100 * MB && !fast.socket.destroyed; sent += MB) {
        if (!fast.socket.write(piece)) {
          // A write cut off by the API's close fails: the loop then ends.
          await Promise.race([
            new Promise((resolve) => fast.socket.once('drain', resolve)),
            new Promise((resolve) => fast.socket.once('close', resolve)),
            sleep(500),
          ]);
        }
      }
      expect(fast.answer()).toMatch(/^HTTP\/1\.1 413 /);
      const theirsFast = fast.theirs();
      expect(theirsFast?.destroyed).toBe(true);
      expect(theirsFast?.bytesRead).toBeLessThan(DISCARD_BYTES + 2 * MB);
    } finally {
      await api.close();
    }
    expect(DISCARD_MS).toBe(2_000);
    expect(logLines('Unhandled error')).toEqual([]);
  });

  // RFC 9112 section 9.6: after an answer that says close, a server runs no further request on
  // that connection. The rest of a refused body is still read (closeAfter), so a request a client
  // pipelined behind it arrives: it must not run, as its answer would never be sent.
  it('runs no request a client pipelined behind a refused body', { timeout: 60_000 }, async () => {
    // 48 MB in all, 16 MB for one client, and 1 s for a small body.
    const budget = createBodyBudget(48 * MB, 16 * MB);
    const api = await listen(budget, {}, 1_000);
    const full = '192.0.2.1';
    const other = '192.0.2.2';
    // Each refused body is sent whole with a save right behind it, without waiting for an answer.
    const refusals = [
      { name: '413 by its length', status: 413, parts: [write(post(other, 17 * MB), save)] },
      { name: '503 by its length', status: 503, parts: [write(post(full, 2 * MB), save)] },
      // Refused in the body's last bytes: the save arrives with them, before the API saw them.
      {
        name: '413 mid-body, at its end',
        status: 413,
        parts: [write(chunked(other, MAX_BODY_BYTES + 1), save)],
      },
      {
        name: '503 mid-body, at its end',
        status: 503,
        parts: [write(chunked(full, MB + 1), save)],
      },
      // Half its body; then, once it was answered, the rest and the save.
      {
        name: '408',
        status: 408,
        parts: [post(other, 200).subarray(0, -100), write(Buffer.alloc(100, 'x'), save)],
      },
    ];
    try {
      // One client holds its 16 MB, all but a byte.
      const holder = api.upload(16 * MB, { client: full });
      await holder.send(16 * MB - 1);
      await settled(() => expect(budget.heldBy(full)).toBe(16 * MB - 1));
      for (const refusal of refusals) {
        const answers = await pipelined(api.port, refusal.parts);
        // A request the API ran would reach sign-in at once.
        await sleep(300);
        expect(answers, refusal.name).toEqual([{ status: refusal.status, connection: 'close' }]);
        expect(signIns, refusal.name).toBe(0);
      }
    } finally {
      await api.close();
    }
    expect(logLines('Unhandled error')).toEqual([]);
    expect(logLines('Slow or failed request')).toEqual([]);
  });

  // RFC 9112 section 9.6 again: a server that closes answers the requests it took before the one
  // whose answer says close. A save sent ahead of the refused body, its sign-in still running when
  // the refusal is decided, gets its answer first; the save behind still runs nothing.
  it('answers a request sent ahead of a refused body, then the refusal, then closes', {
    timeout: 60_000,
  }, async () => {
    // 48 MB in all and 16 MB for one client.
    const budget = createBodyBudget(48 * MB, 16 * MB);
    const api = await listen(budget, {}, 1_000);
    const full = '192.0.2.1';
    const other = '192.0.2.2';
    const ahead = post('192.0.2.8', 2, SLOW_TOKEN);
    const refusals = [
      { name: '413 by its length', status: 413, body: post(other, 17 * MB) },
      { name: '503 by its length', status: 503, body: post(full, 2 * MB) },
      { name: '413 mid-body, at its end', status: 413, body: chunked(other, MAX_BODY_BYTES + 1) },
      { name: '503 mid-body, at its end', status: 503, body: chunked(full, MB + 1) },
    ];
    try {
      // One client holds its 16 MB, all but a byte.
      const holder = api.upload(16 * MB, { client: full });
      await holder.send(16 * MB - 1);
      await settled(() => expect(budget.heldBy(full)).toBe(16 * MB - 1));
      for (const refusal of refusals) {
        signIns = 0;
        // All three in one write: the slow save, the refused body, and a save behind it.
        const answers = await pipelined(api.port, [write(ahead, refusal.body, save)]);
        // A request the API ran would reach sign-in at once.
        await sleep(300);
        expect(answers, refusal.name).toEqual([
          { status: 401, connection: 'keep-alive' },
          { status: refusal.status, connection: 'close' },
        ]);
        // The save ahead signed in, and nothing else did.
        expect(signIns, refusal.name).toBe(1);
      }
    } finally {
      await api.close();
    }
    expect(logLines('Unhandled error')).toEqual([]);
  });

  it('still runs and answers requests pipelined on a connection it never refused', async () => {
    const api = await listen();
    try {
      // A small save, a body over 1 MB, which counts, and a save, in one write.
      const connection = pipelined(api.port, [write(save, post('192.0.2.1', 2 * MB), save)], {
        count: 3,
      });
      const keepAlive = { status: 401, connection: 'keep-alive' };
      expect(await connection).toEqual([keepAlive, keepAlive, keepAlive]);
      expect(signIns).toBe(3);
    } finally {
      await api.close();
    }
  });
});

/**
 * A POST of `bytes` filler bytes from `client` with its length, head and body as on the wire,
 * signed with `token`.
 */
function post(client: string, bytes: number, token = 'nobody'): Buffer {
  return Buffer.concat([
    Buffer.from(
      `POST ${W}/memories HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer ${token}\r\n` +
        `Content-Type: application/json\r\nCF-Connecting-IP: ${client}\r\n` +
        `Content-Length: ${bytes}\r\n\r\n`,
    ),
    Buffer.alloc(bytes, 'x'),
  ]);
}

/** A chunked POST of `bytes` filler bytes from `client`, in 64 KiB chunks, ended. */
function chunked(client: string, bytes: number): Buffer {
  const size = 64 * 1024;
  const whole = Math.floor(bytes / size);
  const rest = bytes - whole * size;
  return Buffer.concat([
    Buffer.from(
      `POST ${W}/memories HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer nobody\r\n` +
        `Content-Type: application/json\r\nCF-Connecting-IP: ${client}\r\n` +
        'Transfer-Encoding: chunked\r\n\r\n',
    ),
    inChunks(whole, size),
    rest > 0 ? inChunks(1, rest) : Buffer.alloc(0),
    Buffer.from('0\r\n\r\n'),
  ]);
}

/** A small save from another client. */
const save = post('192.0.2.9', 2);

/** What a client writes at once: one request after another. */
const write = (...requests: Buffer[]) => Buffer.concat(requests);

/**
 * A client that pipelines: it writes `parts` on one connection, the first at once and the rest
 * once an answer came, and reads until the API closes the connection or `count` answers came. Each
 * answer's status and Connection header, in order.
 */
async function pipelined(
  port: number,
  parts: Buffer[],
  { count = Number.POSITIVE_INFINITY } = {},
): Promise<{ status: number; connection: string | undefined }[]> {
  const socket = connect(port, '127.0.0.1');
  socket.on('error', () => {}); // a close with bytes still unread arrives as a reset
  let received = '';
  socket.on('data', (data: Buffer) => {
    received += data.toString('latin1');
  });
  const answers = () =>
    received
      .split(/(?=HTTP\/1\.1 \d{3} )/)
      .filter((answer) => answer.startsWith('HTTP/1.1 '))
      .map((answer) => ({
        status: Number(answer.slice(9, 12)),
        connection: /\r\nconnection: ([\w-]+)\r\n/i.exec(answer)?.[1]?.toLowerCase(),
      }));
  /** Once `n` answers came or the connection closed; the test fails after 30 s. */
  const answered = (n: number) =>
    new Promise<void>((resolve, reject) => {
      const check = () => {
        if (answers().length < n && !socket.destroyed) return;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(
        () => reject(new Error(`neither ${n} answers nor a close within 30 s`)),
        30_000,
      );
      socket.on('data', check);
      socket.on('close', check);
      check();
    });
  await once(socket, 'connect');
  const [first, ...rest] = parts;
  try {
    socket.write(first ?? Buffer.alloc(0));
    if (rest.length > 0) {
      await answered(1);
      for (const part of rest) socket.write(part);
    }
    await answered(count);
  } finally {
    socket.destroy();
  }
  return answers();
}

describe('a body that counts for nothing', () => {
  it('has FIRST_BYTES_MS to arrive: then 408, with one line and numbers only', async () => {
    // Past the 2 s that log a slow request, so the test sees that line stay away.
    const api = await listen(16 * MB, {}, 2_100);
    try {
      // A small body and a chunked one that stall before their end.
      const withLength = api.upload(200);
      const chunked = api.upload(undefined, { path: '/mcp' });
      await withLength.send(100);
      await chunked.send(100);
      // A body that counts has no such deadline: one that declares 4 MB, and a chunked one past
      // its first MB, both stalled as long.
      const large = api.upload(4 * MB);
      const past = api.upload();
      await large.send(100);
      await past.send(MB + 1);

      for (const one of [withLength, chunked]) {
        const answer = await within(3_000, one);
        expect(answer.status).toBe(408);
        expect(JSON.parse(answer.body)).toEqual({
          error: { code: 'request_timeout', message: expect.stringContaining('too slowly') },
        });
      }
      const lines = logLines('A request body arrived too slowly');
      expect(lines).toHaveLength(2);
      for (const line of lines) {
        expect(line).toEqual({
          level: 'warn',
          time: expect.any(String),
          message: 'A request body arrived too slowly',
          receivedBytes: 100,
          ms: expect.any(Number),
        });
        expect(line.ms).toBeGreaterThanOrEqual(2_000);
      }
      expect(logLines('Slow or failed request')).toEqual([]);

      // The bodies that count still wait for the rest.
      await sleep(300);
      for (const one of [large, past]) {
        expect(await Promise.race([one.answer.then(() => 'answered'), sleep(10)])).toBeUndefined();
      }
      await large.send(4 * MB - 100);
      large.end();
      await past.send(MB);
      past.end();
      expect((await within(2_000, large)).status).toBe(401);
      expect((await within(2_000, past)).status).toBe(401);
    } finally {
      await api.close();
    }
    expect(logLines('Unhandled error')).toEqual([]);
  });

  it('gives a 1 MB body 30 s, enough at about 280 kbit/s', () => {
    expect(UNCOUNTED_BODY_BYTES).toBe(MB);
    expect(FIRST_BYTES_MS).toBe(30_000);
    expect(((UNCOUNTED_BODY_BYTES * 8) / 280_000) * 1000).toBeLessThan(FIRST_BYTES_MS);
  });
});

/** A hold, or the test fails with the budget's answer. */
function opened(hold: BodyHold | 'full'): BodyHold {
  if (hold === 'full') throw new Error('No room');
  return hold;
}

describe('createBodyBudget', () => {
  it('counts the bytes that arrive, never past its limit, and refuses a body that would not fit', () => {
    const budget = createBodyBudget(100, 1000);
    // A length is checked, not taken: headers alone hold nothing.
    const first = opened(budget.open('a', 100));
    expect(budget.stats()).toEqual({
      heldBytes: 0,
      reading: 1,
      limitBytes: 100,
      clientLimitBytes: 1000,
    });
    expect(first.add(60)).toBe(true);
    // 60 held: a body that needs 41 bytes does not fit, one that needs 40 does.
    expect(budget.open('b', 41)).toBe('full');
    const second = opened(budget.open('b', 40));
    expect(second.add(30)).toBe(true);
    // 11 more would pass 100: refused, and nothing counted.
    expect(second.add(11)).toBe(false);
    expect(budget.stats()).toMatchObject({ heldBytes: 90, reading: 2 });
    expect(second.add(10)).toBe(true);
    // Full: a body that needs a byte does not fit; one that needs none does.
    expect(budget.open('c', 1)).toBe('full');
    opened(budget.open('c', 0)).release();
    expect(budget.stats()).toMatchObject({ heldBytes: 100, reading: 2 });
  });

  it('holds at most clientLimitBytes for one client, whatever room is left', () => {
    const budget = createBodyBudget(100, 40);
    const first = opened(budget.open('a', 0));
    const second = opened(budget.open('a', 0));
    expect(first.add(30)).toBe(true);
    // 10 left for client a, across all its bodies.
    expect(second.add(11)).toBe(false);
    expect(second.add(10)).toBe(true);
    expect(budget.open('a', 1)).toBe('full');
    expect(budget.heldBy('a')).toBe(40);
    // Another client has the rest.
    const other = opened(budget.open('b', 40));
    expect(other.add(40)).toBe(true);
    expect(budget.stats()).toMatchObject({ heldBytes: 80, reading: 3 });
    // Client a's bytes come back with its bodies.
    first.release();
    expect(budget.heldBy('a')).toBe(10);
    second.release();
    expect(budget.heldBy('a')).toBe(0);
    expect(opened(budget.open('a', 20)).add(20)).toBe(true);
  });

  it('gives back every byte of a body once, however often it is released', () => {
    const budget = createBodyBudget(100, 1000);
    const first = opened(budget.open('a', 0));
    const second = opened(budget.open('a', 0));
    first.add(50);
    second.add(20);
    first.release();
    first.release();
    expect(budget.stats()).toMatchObject({ heldBytes: 20, reading: 1 });
    expect(budget.heldBy('a')).toBe(20);
    // A released hold counts nothing more.
    expect(first.add(1)).toBe(false);
    second.release();
    expect(budget.stats()).toMatchObject({ heldBytes: 0, reading: 0 });
    expect(budget.heldBy('a')).toBe(0);
  });
});

// DEV-17724: Node cuts off a request that has not arrived whole within its request timeout, so an
// upload holds its bytes for at most that long.
describe('the request timeout', () => {
  it('gives a request REQUEST_TIMEOUT_MS to arrive: a 16 MB upload at 1.2 Mbit/s fits', async () => {
    const server = serve({ fetch: () => new Response(), port: 0, serverOptions: SERVER_OPTIONS });
    try {
      expect((server as Server).requestTimeout).toBe(REQUEST_TIMEOUT_MS);
      const slowLinkMs = ((MAX_BODY_BYTES * 8) / 1_200_000) * 1000;
      expect(slowLinkMs).toBeLessThan(REQUEST_TIMEOUT_MS);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('cuts off a body slower than the timeout and gives its bytes back; one at a steady pace arrives', async () => {
    // The API's options, with the timeout scaled down to 3 s and checked every 100 ms.
    const api = await listen(16 * MB, {
      ...SERVER_OPTIONS,
      requestTimeout: 3_000,
      connectionsCheckingInterval: 100,
    });
    try {
      // Two uploads that stall, with a length and chunked.
      const stalled = [api.upload(16 * MB), api.upload()];
      for (const one of stalled) await one.send(8 * MB);
      const started = performance.now();
      for (const one of stalled) {
        const outcome = await one.answer.then(
          (answer) => answer.status,
          () => 'closed',
        );
        expect(outcome).toBe(408);
      }
      expect(performance.now() - started).toBeLessThan(4_000);
      // Node answered the 408: each cut leaves one line, with numbers only, once its read fails.
      await settled(() => expect(logLines('A request body arrived too slowly')).toHaveLength(2));
      const lines = logLines('A request body arrived too slowly');
      for (const line of lines) {
        expect(line).toEqual({
          level: 'warn',
          time: expect.any(String),
          message: 'A request body arrived too slowly',
          receivedBytes: 8 * MB,
          ms: expect.any(Number),
        });
        expect(line.ms).toBeGreaterThanOrEqual(2_900);
      }
      // Their 16 MB came back: a full body fits.
      expect(await api.fullBody()).toBe(401);

      // 16 MB in 1 MB pieces over about a second: within the timeout, it reaches sign-in.
      const steady = api.upload(MAX_BODY_BYTES);
      for (let i = 0; i < 16; i++) {
        await steady.send(MB);
        await sleep(60);
      }
      steady.end();
      expect((await steady.answer).status).toBe(401);
    } finally {
      await api.close();
    }
    expect(logLines('Slow or failed request')).toEqual([]);
    expect(logLines('Unhandled error')).toEqual([]);
  });
});
