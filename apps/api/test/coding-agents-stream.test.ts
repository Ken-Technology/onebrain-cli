// AMEM-165: the stream of a coding agent's thread, over real HTTP, against a fake of the coding agents
// that has a log and cursors. What comes and with which id, that a reader who comes back misses
// nothing and gets nothing twice, what ends it, and what it holds while it is open.
import type { Server } from 'node:http';
import { connect, type Socket } from 'node:net';
import type { Caller } from '@onebrain/db';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type FakeBridge,
  fine,
  refusal,
  startFakeBridge,
} from '../../../packages/domain/test/coding-agents/fake-bridge.ts';
import {
  CHILD,
  type FakeThreads,
  fakeThreads,
  ROOT,
} from '../../../packages/domain/test/coding-agents/fake-threads.ts';
import { drainer, staysOpen } from '../src/drain.ts';
import type { AppDeps } from '../src/routes/shared.ts';
import { type Http, serveApi } from './agents-api.ts';
import { authed, W } from './helpers.ts';

type Got = { event: string; id: string | undefined; data: Record<string, unknown> };

let fake: FakeBridge;
let threads: FakeThreads;
let api: Http;
let lines: string[] = [];
let who: Partial<Caller> | null; // null: the key was revoked
const open: { close: () => void }[] = [];
const servers: Server[] = [];
/** So short that a test need not wait: a beat, a look at who asks, and a try after an outage. */
const QUICK = { beatMs: 40, checkMs: 60, waits: { first: 20, longest: 50 } };

const startApi = (agentStreams: AppDeps['agentStreams'] = QUICK, env = {}): Promise<Http> =>
  serveApi(fake.url, () => who, { agentStreams, env, servers });

/** Opens a stream and reads it until it ends or the test closes it, as a browser would. */
type Asked = {
  id?: string;
  cursor?: string;
  types?: string;
  descendants?: string;
  last?: string; // Last-Event-ID
  on?: Http;
};
async function follow({ id = ROOT, on = api, last, ...query }: Asked = {}) {
  const abort = new AbortController();
  const response = await fetch(
    `${on.url}${W}/coding-agents/${id}/stream?${new URLSearchParams(query)}`,
    { headers: { ...authed, ...(last ? { 'Last-Event-ID': last } : {}) }, signal: abort.signal },
  );
  let text = '';
  let over = false;
  const reading = (async () => {
    const decoder = new TextDecoder();
    try {
      for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
        text += decoder.decode(chunk, { stream: true });
      }
    } catch {
      // It was cut, or the test closed it.
    }
    over = true;
  })();
  const got = (): Got[] =>
    text
      .split('\n\n')
      .slice(0, -1)
      .filter((block) => !block.startsWith(':'))
      .map((block) => {
        const field = (name: string) => new RegExp(`^${name}: ?(.*)$`, 'm').exec(block)?.[1];
        return {
          event: field('event') ?? 'message',
          id: field('id'),
          data: JSON.parse(field('data') as string),
        };
      });
  const reader = {
    response,
    text: () => text,
    got,
    texts: () => got().flatMap(({ data }) => (data.text ? [data.text] : [])),
    has: (n: number) =>
      vi.waitFor(() => expect(got()).toHaveLength(n), { timeout: 5_000, interval: 2 }),
    ended: (timeout = 5_000) => vi.waitFor(() => expect(over).toBe(true), { timeout, interval: 2 }),
    isOver: () => over,
    close: () => {
      abort.abort();
      return reading;
    },
  };
  open.push(reader);
  return reader;
}
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const opOf = () => fake.calls.map(({ body }) => body.op);

beforeEach(async () => {
  who = {};
  lines = [];
  for (const method of ['log', 'warn', 'error', 'info'] as const) {
    vi.spyOn(console, method).mockImplementation(
      (...args) => void lines.push(args.map(String).join(' ')),
    );
  }
  fake = await startFakeBridge();
  threads = fakeThreads(fake);
  api = await startApi();
});
afterEach(async () => {
  await Promise.all(open.splice(0).map((reader) => reader.close()));
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    server.close();
  }
  await fake.stop();
  vi.restoreAllMocks();
});

describe('what comes', () => {
  it('a snapshot first, then each event as it happens, with its type and the cursor after it', async () => {
    threads.say('text', { text: 'before' });
    const reader = await follow();
    expect(reader.response.status).toBe(200);
    expect(reader.response.headers.get('content-type')).toBe('text/event-stream');
    // Neither Cloudflare nor an nginx in between holds an event back or packs it.
    expect(reader.response.headers.get('cache-control')).toBe('no-cache, no-transform');
    expect(reader.response.headers.get('x-accel-buffering')).toBe('no');
    await reader.has(1);
    const said = threads.say('tool.start', { title: 'Ran pnpm test\n\nid: forged' });
    await reader.has(2);
    const [snapshot, event] = reader.got();
    expect(snapshot).toMatchObject({ event: 'snapshot', data: { v: 1, chat: { id: ROOT } } });
    expect(snapshot?.id).toBe(snapshot?.data.cursor);
    expect(event).toEqual({ event: 'tool.start', id: expect.any(String), data: said });
    expect(reader.text().startsWith(': open\n\nid: ')).toBe(true);
    expect(opOf().slice(0, 2)).toEqual(['read', 'events']);
    // It waits at the coding agents, and does not ask every moment.
    expect(fake.calls[1]?.body.args).toEqual({
      id: ROOT,
      cursor: snapshot?.id,
      wait: 25,
      cursors: true,
    });
    expect(fake.calls[1]?.body.caller).toMatchObject({
      person: 'ed@test',
      scopes: ['agents:read'],
    });
  });

  it('only the types asked for, and with descendants those of a child too', async () => {
    const reader = await follow({ cursor: threads.start, types: 'text', descendants: 'true' });
    threads.say('text', { text: 'one' });
    threads.say('status', { state: 'busy' });
    threads.say('text', { text: 'of the child' }, CHILD);
    await reader.has(2);
    expect(reader.got().map(({ data }) => data.chat_id)).toEqual([ROOT, CHILD]);
    expect(opOf()).not.toContain('read'); // whoever has a cursor needs no snapshot
    expect(fake.calls[0]?.body.args).toMatchObject({ types: 'text', descendants: true });
  });

  it('asks for the sub-agents where it goes on, and not of the snapshot, which always has them', async () => {
    const reader = await follow({ descendants: 'true' });
    await reader.has(1);
    threads.say('text', { text: 'of the child' }, CHILD);
    await reader.has(2);
    expect(reader.got().map(({ event }) => event)).toEqual(['snapshot', 'text']);
    expect(fake.calls[0]?.body).toMatchObject({ op: 'read', args: { id: ROOT } });
    expect(fake.calls[0]?.body.args).not.toHaveProperty('descendants');
    expect(fake.calls[1]?.body).toMatchObject({ op: 'events', args: { descendants: true } });
  });

  it('says once that a chat of the tree cannot be read, and once that it can be again', async () => {
    const reader = await follow({ cursor: threads.start, descendants: 'true' });
    const away = [{ chat_id: CHILD, why: 'box-c does not answer' }];
    threads.miss(away);
    threads.say('text', { text: 'one' });
    await reader.has(2);
    threads.say('text', { text: 'two' });
    await reader.has(3);
    threads.miss([]);
    threads.say('text', { text: 'three' });
    await reader.has(5);
    const said = reader.got().filter(({ event }) => event === 'missing');
    expect(said).toEqual([
      { event: 'missing', id: undefined, data: { missing: away } },
      { event: 'missing', id: undefined, data: { missing: [] } },
    ]);
  });

  it('a comment while nothing happens, so that nobody in between closes it', async () => {
    const reader = await follow({ cursor: threads.start });
    await vi.waitFor(() => expect(reader.text()).toMatch(/^: open\n\n(: beat\n\n){3}/));
  });
});

describe('a reader who comes back', () => {
  it('goes on at every single event with none missing and none twice, on another process too', async () => {
    for (let i = 1; i <= 10; i += 1) threads.say('text', { text: `${i}` });
    for (let i = 11; i <= 14; i += 1) threads.say('text', { text: `${i}` }, i % 2 ? CHILD : ROOT);
    const all = Array.from({ length: 14 }, (_, i) => `${i + 1}`);
    const whole = await follow({ cursor: threads.start, descendants: 'true' });
    await whole.has(14);
    expect(whole.texts()).toEqual(all);
    const other = await startApi();
    for (const [i, { id }] of whole.got().entries()) {
      expect(id, all[i]).toBeTruthy();
      // The header wins over the cursor of the address, which a browser sends again as it was.
      const again = await follow({
        on: i % 2 ? other : api,
        cursor: threads.start,
        descendants: 'true',
        last: id as string,
      });
      await again.has(13 - i);
      expect(again.texts()).toEqual(all.slice(i + 1));
      await again.close();
    }
  });

  it('hears that its cursor is no good as an event, which ends the stream and clears the cursor', async () => {
    for (const cursor of ['nothing-of-ours', `${threads.start}x`]) {
      const reader = await follow({ last: cursor });
      await reader.ended();
      expect(reader.response.status).toBe(200);
      expect(reader.got()).toEqual([
        {
          event: 'stale_cursor',
          id: '', // so that a browser comes back without it, and gets a snapshot
          data: { code: 'stale_cursor', message: 'This cursor is ahead. Call read' },
        },
      ]);
    }
  });

  it('stays open while the coding agents start again, and says so once', async () => {
    const reader = await follow({ cursor: threads.start });
    threads.say('text', { text: 'one' });
    await reader.has(1);
    threads.refuse(refusal(503, 'unavailable', 'One Brain starts again'));
    await reader.has(2);
    threads.say('text', { text: 'two' });
    await pause(150);
    threads.refuse(null);
    await reader.has(3);
    threads.say('text', { text: 'three' });
    await reader.has(4);
    expect(reader.got().map(({ event, data }) => data.text ?? event)).toEqual([
      'one',
      'unavailable',
      'two',
      'three',
    ]);
    expect(reader.got()[1]).toEqual({
      event: 'unavailable',
      id: undefined, // the cursor stays the one of before
      data: { code: 'unavailable', message: 'One Brain starts again' },
    });
  });
});

describe('who gets a stream, and until when', () => {
  it('answers what is wrong with the request as its status, before anything is open', async () => {
    const statusOf = async (query: Asked = {}) => {
      const { response, text, ended } = await follow(query);
      await ended();
      return [response.status, JSON.parse(text()).error.code];
    };
    threads.refuse(refusal(404, 'not_found', 'No chat'));
    expect(await statusOf()).toEqual([404, 'not_found']);
    threads.refuse(refusal(502, 'unavailable', 'box-c does not answer'));
    expect(await statusOf()).toEqual([503, 'unavailable']);
    expect(await statusOf({ cursor: threads.start })).toEqual([503, 'unavailable']);
    expect(await statusOf({ descendants: 'maybe' })).toEqual([400, 'invalid_request']);
    threads.refuse(fine({ events: [], last_seq: 3 })); // from before they had cursors
    expect(await statusOf({ cursor: threads.start })).toEqual([503, 'unavailable']);
    fake.calls.length = 0;
    who = { scopes: ['read', 'write', 'agents:control'] };
    expect(await statusOf()).toEqual([403, 'insufficient_scope']);
    who = { workspaceId: '00000000-0000-4000-8000-000000000001' };
    expect(await statusOf()).toEqual([404, 'not_found']);
    who = null;
    expect(await statusOf()).toEqual([401, 'unauthorized']);
    expect(fake.calls).toEqual([]);
  });

  it.each([
    ['is revoked', null],
    ['loses the scope', { scopes: ['read' as const] }],
  ])('ends when the key %s, also while nothing happens', async (_, lost) => {
    const reader = await follow({ cursor: threads.start });
    await pause(3 * QUICK.checkMs);
    expect(reader.isOver()).toBe(false);
    who = lost;
    await reader.ended(1_000);
    await vi.waitFor(() => expect(threads.waits()).toBe(0));
    expect(reader.got()).toEqual([]);
    expect(lines).toEqual([]); // a refusal is how such a stream ends, and no fault
  });

  it('ends when the coding agents no longer act for the person', async () => {
    const reader = await follow({ cursor: threads.start });
    threads.refuse(refusal(403, 'forbidden', 'Not open to this person'));
    await reader.ended();
    expect(reader.got()).toEqual([]);
  });

  it('looks at who asks within a minute, as it runs', async () => {
    const { CHECK_MS } = await import('../src/routes/coding-agents-stream.ts');
    expect(CHECK_MS).toBeLessThanOrEqual(30_000);
  });
});

describe('what an open stream holds', () => {
  it('no slot of the gate, however many there are, and none is lost after', async () => {
    const one = await startApi(QUICK, { API_MAX_IN_FLIGHT: 1 });
    const readers = [];
    for (let i = 0; i < 4; i += 1) readers.push(await follow({ on: one }));
    threads.say('text', { text: 'to all' });
    for (const reader of readers) await reader.has(2);
    const list = () =>
      fetch(`${one.url}${W}/coding-agents/list`, { method: 'POST', headers: authed });
    expect((await Promise.all([list(), list(), list()])).map(({ status }) => status)).toEqual([
      200, 200, 200,
    ]);
    await Promise.all(readers.map((reader) => reader.close()));
    expect((await list()).status).toBe(200);
  });

  it('nothing after its reader left: the call that waits is ended too', async () => {
    const reader = await follow({ cursor: threads.start });
    await vi.waitFor(() => expect(threads.waits()).toBe(1));
    await reader.close();
    await vi.waitFor(() => expect(threads.waits()).toBe(0));
    const asked = fake.calls.length;
    await pause(150);
    expect(fake.calls).toHaveLength(asked);
    expect(lines).toEqual([]);
  });

  it('nothing for a HEAD, which has the status and the headers and no body to end it', async () => {
    let looks = 0;
    const on = await serveApi(
      fake.url,
      () => {
        looks += 1;
        return who;
      },
      { agentStreams: QUICK, servers },
    );
    const head = () =>
      fetch(`${on.url}${W}/coding-agents/${ROOT}/stream`, { method: 'HEAD', headers: authed });
    const { status, headers } = await head();
    expect([status, headers.get('content-type')]).toEqual([200, 'text/event-stream']);
    const before = [looks, fake.calls.length];
    await pause(5 * QUICK.checkMs);
    expect([looks, fake.calls.length]).toEqual(before);
    threads.refuse(refusal(404, 'not_found', 'No chat'));
    expect((await head()).status).toBe(404);
  });

  it('one page for a reader who does not read, and the rest once they do', async () => {
    const many = 400;
    for (let i = 0; i < many; i += 1)
      threads.say('text', { text: `${i}`, long: 'x'.repeat(50_000) });
    const socket = await rawly(`${W}/coding-agents/${ROOT}/stream?cursor=${threads.start}`);
    await vi.waitFor(() => expect(fake.calls.length).toBeGreaterThan(3));
    await pause(400);
    const asked = fake.calls.length; // what fits into the sockets in between, and no more
    expect(asked).toBeLessThan(many / 3 / 2);
    await pause(400);
    expect(fake.calls).toHaveLength(asked);
    let text = '';
    socket.on('data', (chunk) => {
      text += chunk;
    });
    socket.resume();
    const got = () => [...text.matchAll(/"text":"(\d+)"/g)].map((match) => Number(match[1]));
    await vi.waitFor(() => expect(got().length).toBe(many), { timeout: 8_000, interval: 50 });
    expect(got()).toEqual(Array.from({ length: many }, (_, i) => i));
    socket.destroy();
  });

  it('no connection for a revoked key whose reader does not read', async () => {
    for (let i = 0; i < 400; i += 1)
      threads.say('text', { text: `${i}`, long: 'x'.repeat(50_000) });
    const socket = await rawly(`${W}/coding-agents/${ROOT}/stream?cursor=${threads.start}`);
    await vi.waitFor(() => expect(fake.calls.length).toBeGreaterThan(3));
    await pause(300);
    who = null;
    const left = () =>
      new Promise<number>((resolve, reject) =>
        api.server.getConnections((error, n) => (error ? reject(error) : resolve(n))),
      );
    await vi.waitFor(async () => expect(await left()).toBe(0), { timeout: 5_000 });
    socket.destroy();
  });

  it("the server's stop, which ends it at once", async () => {
    const drained = drainer(api.server, staysOpen); // as index.ts, ahead of the first connection
    const reader = await follow({ cursor: threads.start });
    await vi.waitFor(() => expect(threads.waits()).toBe(1));
    const began = performance.now();
    await drained(4_000);
    expect(performance.now() - began).toBeLessThan(2_000);
    await reader.ended();
    await vi.waitFor(() => expect(threads.waits()).toBe(0));
    expect(staysOpen({ url: `${W}/coding-agents/${ROOT}` } as never)).toBe(false);
  });
});

/** A connection that sends the request and reads nothing until somebody listens. */
async function rawly(path: string): Promise<Socket> {
  const { port, hostname } = new URL(api.url);
  const socket = connect(Number(port), hostname);
  socket.pause();
  socket.setEncoding('utf8');
  socket.on('error', () => {});
  await new Promise<void>((resolve) => socket.once('connect', resolve));
  socket.write(`GET ${path} HTTP/1.1\r\nHost: x\r\nAuthorization: ${authed.Authorization}\r\n\r\n`);
  return socket;
}
