// DEV-35560: a command with no limit of its own waited as long as Node's fetch does, 300 seconds,
// for a server that took its request and never answered, and a connection cut in the middle of an
// answer ended search and read with a stack trace. Here against servers that really do so, with the
// limit made short: the code this guards against would wait five minutes, past any test's time.
import { writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ANSWER_MS,
  answering,
  busyRetryingFetch,
  connect,
  getClient,
  type Io,
  NoAnswer,
  noAnswer,
  straight,
} from '../src/client.ts';
import capture from '../src/commands/capture.ts';
import read from '../src/commands/read.ts';
import remember from '../src/commands/remember.ts';
import search from '../src/commands/search.ts';
import { send, uploadFiles } from '../src/import/upload.ts';
import { main } from '../src/main.ts';
import { fakeApi, testIo } from './helpers.ts';

const KEY = 'a-token';
const MEMORY = '0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b';
/**
 * The limits the commands ask for, divided by this: 60 seconds become 600 ms. Not less: on a busy
 * machine a request can take a tenth of a second to reach a server on the same machine.
 */
const FASTER = 100;
const SHORT = `no answer in ${ANSWER_MS / FASTER / 1000} seconds`;

// Node's garbage collections run all through a command's wait: a limit that only holds until one
// was lost in a real minute, and kept in a test's 150 ms.
setFlagsFromString('--expose-gc');
const collect = runInNewContext('gc') as () => void;
let collecting: ReturnType<typeof setInterval>;
beforeEach(() => {
  collecting = setInterval(collect, 10);
});

let servers: Server[] = [];
afterEach(() => {
  clearInterval(collecting);
  vi.useRealTimers();
  for (const server of servers) {
    server.closeAllConnections();
    server.close();
  }
  servers = [];
});

type Fault = 'never answers' | 'stalls in the body' | 'resets in the body' | 'stores it late';
/** How long 'stores it late' takes: more than three answer limits of ioFor. */
const LATE_MS = 2_000;
/** A server that takes every request whole, and then `fault`. */
async function serverThat(fault: Fault): Promise<{ url: string; asked: string[] }> {
  const asked: string[] = [];
  const server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      asked.push(`${req.method} ${req.url}`);
      if (fault === 'never answers') return;
      if (fault === 'stores it late') {
        setTimeout(() => {
          res.writeHead(201, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ id: MEMORY, duplicate: false }));
        }, LATE_MS);
        return;
      }
      // The headers and the first half of a body that says it is longer.
      const body = JSON.stringify({ data: [], vector: true, text: 'x'.repeat(2_000) });
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': body.length });
      res.write(body.slice(0, body.length / 2));
      if (fault === 'resets in the body') setTimeout(() => res.socket?.resetAndDestroy(), 20);
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, asked };
}

/** The client the command really builds, with every limit it asks for made short: divided by `faster`. */
function ioFor(url: string, faster = FASTER) {
  const t = testIo();
  const limits: (number | 'uploads' | undefined)[] = [];
  const io: Io = {
    ...t.io,
    client: (options) => {
      limits.push(options?.uploads ? 'uploads' : options?.answerMs);
      return getClient({
        ...options,
        answerMs: (options?.answerMs ?? ANSWER_MS) / faster,
        // A token and a workspace: no lookup of the key's workspace, so nothing that works is
        // held to the short limit, and a slow runner cuts nothing it should not.
        env: { ONEBRAIN_URL: url, ONEBRAIN_TOKEN: KEY, ONEBRAIN_WORKSPACE: 'kenso' },
        home: t.home,
      });
    },
  };
  const session = join(t.home, 'session.jsonl');
  const line = { type: 'user', message: { role: 'user', content: 'When does Acme renew?' } };
  writeFileSync(session, `${JSON.stringify(line)}\n`);
  return { ...t, io, limits, session };
}

const commands = [search, read, remember, capture];
const argv = (session: string) => ({
  search: ['search', 'Acme renewal'],
  read: ['read', MEMORY],
  remember: ['remember', 'Acme renews in March', '--folder', 'clients/acme'],
  capture: ['capture', session, '--ref', 'answer-limit'],
});
const NAMES = ['search', 'read', 'remember', 'capture'] as const;

describe.each(['never answers', 'stalls in the body'] as const)(
  'a server that takes the request and %s',
  (fault) => {
    // But for a capture with no answer at all: its session may still be on its way (below).
    const ended = NAMES.filter((name) => name !== 'capture' || fault !== 'never answers');
    it.each(ended)('ends %s at its answer limit, as any server it cannot reach', async (name) => {
      const { url, asked } = await serverThat(fault);
      const { io, stderr, stdout, session } = ioFor(url);
      expect(await main(argv(session)[name], io, commands)).toBe(1);
      expect(stderr().trimEnd().split('\n').at(-1)).toBe(
        `error: cannot reach the One Brain API (${SHORT})`,
      );
      expect(stdout()).toBe('');
      // Not sent again: a request that got no answer is sent once. On a loaded machine it may
      // not have arrived within the limit.
      expect(asked.length).toBeLessThanOrEqual(1);
      if (name === 'capture') expect(stderr()).toContain('not captured (network_error)');
    });
  },
);

describe('a connection cut in the middle of an answer', () => {
  it.each(NAMES)('ends %s with a line and exit code 1, not a stack trace', async (name) => {
    const { url } = await serverThat('resets in the body');
    // With the whole minute: the cut comes after 20 ms, and the limit must not come first.
    const { io, stderr, session } = ioFor(url, 1);
    expect(await main(argv(session)[name], io, commands)).toBe(1);
    expect(stderr().trimEnd().split('\n').at(-1)).toMatch(
      /^error: cannot reach the One Brain API \((ECONNRESET|UND_ERR_SOCKET)\)$/,
    );
  });
});

// The third round. An upload cannot be seen moving, so no time counted from the send tells a slow
// line from a server that says nothing: the post of a session waits as long as Node's fetch does.
describe('capture of a session, which a slow line may still be sending', () => {
  it('stores one whose answer comes after three answer limits', async () => {
    const { url, asked } = await serverThat('stores it late');
    const { io, stdout, stderr, session } = ioFor(url);
    const started = performance.now();
    expect(await main(['capture', session, '--ref', 'answer-limit'], io, commands)).toBe(0);
    expect(performance.now() - started).toBeGreaterThan(LATE_MS - 100);
    expect(stdout()).toContain(MEMORY);
    expect(stderr()).toBe('');
    expect(asked).toEqual(['POST /v1/workspaces/kenso/sources']);
  });

  it('is not ended at the limit by a server that never answers, and ends when the connection does', async () => {
    const { url, asked } = await serverThat('never answers');
    const { io, stderr, session } = ioFor(url);
    const running = main(['capture', session], io, commands);
    // From when the server has the session, however long a loaded machine takes to send it.
    await vi.waitFor(() => expect(asked).toEqual(['POST /v1/workspaces/kenso/sources']), {
      timeout: 20_000,
    });
    const waiting = new Promise((resolve) => setTimeout(resolve, LATE_MS, 'still waiting'));
    expect(await Promise.race([running, waiting])).toBe('still waiting');
    expect(asked).toHaveLength(1);
    for (const server of servers) server.closeAllConnections();
    expect(await running).toBe(1);
    expect(stderr()).toContain('not captured (network_error)');
  });
});

describe('the answer limit', () => {
  it('is a minute, and capture asks for none before the first word of the answer to its session', async () => {
    expect(ANSWER_MS).toBe(60_000);
    const { url } = await serverThat('stalls in the body');
    const { io, limits, session } = ioFor(url);
    await main(['capture', session], io, commands);
    await main(['search', 'Acme renewal'], io, commands);
    expect(limits).toEqual(['uploads', undefined]);
  });

  /** Lets what waits on no timer run until `done` holds. */
  const until = async (done: () => boolean) => {
    for (let i = 0; i < 1_000 && !done(); i++) await new Promise((r) => setImmediate(r));
    expect(done()).toBe(true);
  };
  const busy = () =>
    Response.json({ error: { code: 'busy', message: 'Busy' } }, { status: 503 }) as Response;
  /** A fetch that keeps each request's signal and answers `answer`, or never when that is null. */
  const keeping = (signals: AbortSignal[], answer: (n: number) => Response | null) =>
    ((_input: string | URL | Request, init?: RequestInit) => {
      const signal = init?.signal as AbortSignal;
      signals.push(signal);
      const response = answer(signals.length);
      if (response) return Promise.resolve(response);
      return new Promise((_, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    }) as typeof fetch;

  it('is per try: a request sent again after a 503 busy has the whole of it once more', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const signals: AbortSignal[] = [];
    // Three busy answers, each sent again a second later, then a server that says nothing.
    const base = keeping(signals, (n) => (n <= 3 ? busy() : null));
    const sent = busyRetryingFetch(answering(2_000, base))('http://brain.test/v1/x', {
      method: 'POST',
      body: 'the same body',
    });
    const failed = expect(sent).rejects.toBeInstanceOf(NoAnswer);
    for (let n = 1; n <= 3; n++) {
      await until(() => signals.length === n);
      await vi.advanceTimersByTimeAsync(1_000);
    }
    await until(() => signals.length === 4);
    // Three seconds in, past the two the limit gives one try: the fourth try is still out.
    expect(signals[3]?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1_999);
    expect(signals[3]?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await failed;
    expect(signals[3]?.reason).toMatchObject({
      message: 'no answer in 2 seconds',
      name: 'TimeoutError',
    });
  });

  it('leaves a request with a limit of its own alone, and still ends one its caller ends', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const signals: AbortSignal[] = [];
    const limited = answering(
      1_000,
      keeping(signals, () => null),
    );
    // The sign-in's issuer: cut off, it could end the sign-in (within).
    const own = new AbortController();
    const toIssuer = limited('http://issuer.test/token', { method: 'POST', signal: own.signal });
    expect(signals[0]).toBe(own.signal);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(own.signal.aborted).toBe(false);
    own.abort(new Error('the caller ended it'));
    await expect(toIssuer).rejects.toThrow('the caller ended it');

    // A signal inside a Request, as the typed client sends one: either ends it.
    const stop = new AbortController();
    const asked = limited(new Request('http://brain.test/v1/me', { signal: stop.signal }));
    stop.abort(new Error('stopped'));
    await expect(asked).rejects.toThrow('stopped');
  });

  it("is not put on a caller's own fetch: a hook's budget, the message line that stays open", async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const signals: AbortSignal[] = [];
    const own = ((input: Request) => {
      signals.push(input.signal);
      return new Promise(() => {});
    }) as unknown as typeof fetch;
    const { api } = await getClient({
      env: {
        ONEBRAIN_URL: 'https://brain.test',
        ONEBRAIN_TOKEN: 'tok',
        ONEBRAIN_WORKSPACE: 'kenso',
      },
      home: testIo().home,
      fetch: own,
    });
    void api.GET('/v1/workspaces/{workspace}/agent-messages/line', {
      params: { path: { workspace: 'kenso' }, query: { session: 'a' } },
      parseAs: 'stream',
    });
    await until(() => signals.length === 1);
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(signals[0]?.aborted).toBe(false);
  });

  it('tells no answer from a fault of ours', () => {
    expect(noAnswer(new NoAnswer(60_000))).toBe('no answer in 60 seconds');
    const cut = new TypeError('terminated', { cause: { code: 'UND_ERR_SOCKET' } });
    expect(noAnswer(cut)).toBe('UND_ERR_SOCKET');
    expect(noAnswer(new TypeError('fetch failed', { cause: new Error('bad port') }))).toBe(
      'bad port',
    );
    expect(noAnswer(new TypeError("Cannot read properties of undefined (reading 'slug')"))).toBe(
      null,
    );
    // Somebody else's timeout is theirs to explain: status, disconnect and connect say their own.
    expect(noAnswer(new DOMException('The operation timed out', 'TimeoutError'))).toBe(null);
  });

  it('with uploads, is not put on a request that sends a body until its answer starts', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const signals: AbortSignal[] = [];
    const uploading = answering(
      ANSWER_MS,
      keeping(signals, () => null),
      true,
    );
    const body = { method: 'POST', body: 'a session' };
    // However it is handed over: openapi-fetch hands a Request.
    const posts = [
      uploading('http://brain.test/v1/x', body),
      uploading(new Request('http://brain.test/v1/x', body)),
    ];
    for (const post of posts) post.catch(() => {});
    // The lookup of the workspace sends nothing: it has the limit as on any client.
    const lookup = uploading(new Request('http://brain.test/v1/me'));
    const cut = expect(lookup).rejects.toThrow('no answer in 60 seconds');
    await vi.advanceTimersByTimeAsync(ANSWER_MS);
    await cut;
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(signals.map((signal) => signal.aborted)).toEqual([false, false, true]);

    // Once its answer starts, a minute at most passes between two pieces, as for any request.
    const piece = new TextEncoder().encode('{"id":');
    const stalls = (() =>
      new Promise((resolve) => {
        setTimeout(
          resolve,
          200_000,
          new Response(new ReadableStream<Uint8Array>({ start: (c) => c.enqueue(piece) })),
        );
      })) as typeof fetch;
    const stalled = answering(ANSWER_MS, stalls, true)('http://brain.test/v1/x', body);
    const late = expect(stalled).rejects.toThrow('no answer in 60 seconds');
    let ended = false;
    void stalled.catch(() => {
      ended = true;
    });
    await vi.advanceTimersByTimeAsync(259_999);
    expect(ended).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await late;
  });

  it('runs from the send to the headers, and then anew before each piece of the body', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    // A longer limit holds until the headers: never answered, the request ends then, not sooner.
    const signals: AbortSignal[] = [];
    const never = answering(
      180_000,
      keeping(signals, () => null),
    )('http://brain.test/v1/x', { method: 'POST', body: 'a session' });
    const late = expect(never).rejects.toThrow('no answer in 180 seconds');
    await vi.advanceTimersByTimeAsync(179_999);
    expect(signals[0]?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await late;

    // After the headers a minute at most passes between two pieces, whatever the limit until them.
    // Here a piece every 50 seconds, four of them, and then nothing more.
    const piece = new TextEncoder().encode('{"data":[');
    const slow = () =>
      Promise.resolve(
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              for (let n = 0; n < 4; n++) setTimeout(() => controller.enqueue(piece), n * 50_000);
            },
          }),
        ),
      );
    const stalled = answering(180_000, slow as typeof fetch)('http://brain.test/v1/x');
    const cut = expect(stalled).rejects.toThrow('no answer in 60 seconds');
    let ended = false;
    void stalled.catch(() => {
      ended = true;
    });
    // The last piece comes at 150 seconds: still out a minute later, less a millisecond.
    await vi.advanceTimersByTimeAsync(209_999);
    expect(ended).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await cut;
  });

  it('holds for a client made with no fetch at all, as login makes its own', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const signals: AbortSignal[] = [];
    vi.stubGlobal(
      'fetch',
      keeping(signals, () => null),
    );
    try {
      const asked = connect('https://brain.test', 'tok').GET('/v1/me');
      const failed = expect(asked).rejects.toBeInstanceOf(NoAnswer);
      await until(() => signals.length === 1);
      await vi.advanceTimersByTimeAsync(ANSWER_MS - 1);
      expect(signals[0]?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await failed;
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('an answer on a slow line that keeps coming', () => {
  const memory = {
    id: MEMORY,
    text: 'Acme renews on 1 March. '.repeat(100),
    status: 'accepted',
    kind: 'fact',
    folder: 'clients/acme',
    evidence: [],
  };
  /** The headers after `first` ms, then the memory in ten pieces, `gap` ms apart; with `stall`, only four. */
  async function slowServer(first: number, gap: number, stall = false): Promise<string> {
    const server = createServer((req, res) => {
      req.resume();
      const body = JSON.stringify(memory);
      const size = Math.ceil(body.length / 10);
      setTimeout(() => {
        res.writeHead(200, { 'content-type': 'application/json', 'content-length': body.length });
        let sent = 0;
        const next = () => {
          if (res.destroyed || (stall && sent >= 4 * size)) return;
          res.write(body.slice(sent, sent + size));
          sent += size;
          if (sent >= body.length) res.end();
          else setTimeout(next, gap);
        };
        next();
      }, first);
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  it('is not cut at the limit: read prints a memory that took longer', async () => {
    // A piece every 400 ms: 3.6 seconds in all, under a limit of 3. No wait is over a seventh of
    // the limit, so a loaded machine that stalls for two seconds still passes (DEV-19728).
    const url = await slowServer(0, 400);
    const { io, stdout, stderr } = ioFor(url, 20);
    const started = performance.now();
    expect(await main(['read', MEMORY], io, commands)).toBe(0);
    expect(performance.now() - started).toBeGreaterThan(3_000);
    expect(stdout()).toContain('Acme renews on 1 March.');
    expect(stderr()).not.toContain('error:');
  });

  it('is cut once nothing more comes, the limit after its last piece', async () => {
    const url = await slowServer(0, 100, true);
    const started = performance.now();
    await expect(straight(answering(600))(`${url}/v1/x`)).rejects.toThrow(
      'no answer in 0.6 seconds',
    );
    // Four pieces in 300 ms, then the limit.
    expect(performance.now() - started).toBeGreaterThan(850);
  });
});

describe('an import and an API that gives no answer', () => {
  const ok = () => ({ response: new Response(null, { status: 200 }) });
  /** A try that ends with no answer, a moment after it was sent. */
  const unanswered = async (error: Error = new NoAnswer(60_000)): Promise<never> => {
    await new Promise((resolve) => setTimeout(resolve, 5));
    throw error;
  };
  /** What Node's fetch throws at its own 300 seconds, which a request that sends a file waits. */
  const nodesOwn = () =>
    new TypeError('fetch failed', { cause: { code: 'UND_ERR_HEADERS_TIMEOUT' } });
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    // Every run starts after an answer, as an import does after its folder setup: what stopped
    // the run of the test before says nothing about this one.
    await send(async () => ok());
  });
  /** `sending`, with every wait between two tries passed at once. */
  const settled = async <T>(sending: Promise<T>): Promise<T> => {
    sending.catch(() => {});
    await vi.runAllTimersAsync();
    return sending;
  };
  const files = (home: string, count: number) =>
    Array.from({ length: count }, (_, n) => {
      const source = join(home, `${n}.md`);
      writeFileSync(source, `# Note ${n}\n`);
      return { source, target: `notes/${n}.md` };
    });

  it('tries a request again that got none while another request of the run did, as after a network error', async () => {
    let calls = 0;
    const third = send(async () => {
      if (++calls <= 2) {
        await send(async () => ok()); // another file, answered while this one waits
        throw new NoAnswer(180_000);
      }
      return ok();
    });
    await vi.runAllTimersAsync();
    expect((await third).response.status).toBe(200);
    expect(calls).toBe(3);
  });

  it('stops at the second try in a row that got none while nothing else did, and says to run it again', async () => {
    let calls = 0;
    const silent = send(() => {
      calls += 1;
      return unanswered();
    });
    await expect(settled(silent)).rejects.toMatchObject({
      name: 'SilentApi',
      code: 'network_error',
      message:
        'cannot reach the One Brain API (no answer in 60 seconds), so the import stopped. Run it again: what is already imported is skipped.',
    });
    expect(calls).toBe(2);
  });

  it("does not stop for a file that ends at Node's own limit every time: six tries, counted as failed, and on to the next", async () => {
    // The code review's case: one file too large for the line, the API well. Stopping the run
    // there stopped every rerun at the same file, and nothing after it was ever imported.
    const t = testIo();
    let puts = 0;
    const { api, calls } = fakeApi({
      'PUT /v1/workspaces/kenso/files': (call) => {
        puts += 1;
        return (call.body as { path: string }).path === 'notes/2.md'
          ? unanswered(nodesOwn())
          : { status: 200, body: { version: 1 } };
      },
    });
    const counts = await settled(
      uploadFiles({ api, workspace: 'kenso' }, t.io, files(t.home, 6), { concurrency: 1 }),
    );
    expect(counts).toEqual({ created: 5, proposed: 0, existing: 0, failed: 1 });
    expect(calls).toHaveLength(11);
    expect(puts).toBe(11);
    expect(t.stderr()).toBe(
      'failed notes/2.md: network_error: cannot reach the One Brain API (UND_ERR_HEADERS_TIMEOUT)\n',
    );
  });

  it('goes on when the second try is answered: the API was silent for a while and is back', async () => {
    // The check's run: the answers of a minute were lost, so every request in flight waited out
    // its time, and none was left to get an answer and say the API was back.
    const t = testIo();
    let puts = 0;
    const { api, calls } = fakeApi({
      'PUT /v1/workspaces/kenso/files': () => {
        puts += 1;
        // The server stored the four in flight and lost its answers: their second try is told so.
        if (puts <= 4) return unanswered();
        return puts <= 8
          ? { status: 409, body: { error: { code: 'conflict', currentVersion: 1 } } }
          : { status: 200, body: { version: 1 } };
      },
    });
    const counts = await settled(
      uploadFiles({ api, workspace: 'kenso' }, t.io, files(t.home, 20), { concurrency: 4 }),
    );
    expect(counts).toEqual({ created: 16, proposed: 0, existing: 4, failed: 0 });
    expect(calls).toHaveLength(24);
    expect(t.stderr()).toBe('');
  });

  it('with one request at a time, goes on after one lost answer of an API that is well', async () => {
    const t = testIo();
    let puts = 0;
    const { api, calls } = fakeApi({
      'PUT /v1/workspaces/kenso/files': () => {
        puts += 1;
        if (puts === 3) return unanswered(nodesOwn());
        return puts === 4
          ? { status: 409, body: { error: { code: 'conflict', currentVersion: 1 } } }
          : { status: 200, body: { version: 1 } };
      },
    });
    const counts = await settled(
      uploadFiles({ api, workspace: 'kenso' }, t.io, files(t.home, 6), { concurrency: 1 }),
    );
    expect(counts).toEqual({ created: 5, proposed: 0, existing: 1, failed: 0 });
    expect(calls).toHaveLength(7);
  });

  it('counts the tries in a row: an answer in between, of any status, starts the count again', async () => {
    let calls = 0;
    const sending = send(() => {
      calls += 1;
      // No answer, a 503, no answer, and then the answer.
      if (calls === 1 || calls === 3) return unanswered();
      return Promise.resolve({ response: new Response(null, { status: calls === 2 ? 503 : 200 }) });
    });
    expect((await settled(sending)).response.status).toBe(200);
    expect(calls).toBe(4);
  });

  it.each([
    ['when its own try is still out then', 50],
    ['when it waits for its next try then', 5],
  ])(
    'starts no other try of a request once another found the API silent, %s',
    async (_when, ms) => {
      const tries = { early: 0, late: 0 };
      // The first try of `early` was out while another request was answered, so that try says
      // nothing: `early` has had one silent try when `late` has had its two.
      const early = send(async () => {
        tries.early += 1;
        if (tries.early === 1) await send(async () => ok());
        await new Promise((resolve) => setTimeout(resolve, ms));
        throw new NoAnswer(60_000);
      });
      await vi.advanceTimersByTimeAsync(0);
      const late = send(() => {
        tries.late += 1;
        return unanswered();
      });
      const both = Promise.allSettled([early, late]);
      await vi.runAllTimersAsync();
      expect((await both).map((ended) => (ended as PromiseRejectedResult).reason?.name)).toEqual([
        'SilentApi',
        'SilentApi',
      ]);
      expect(tries).toEqual({ early: 2, late: 2 });
    },
  );

  it('sends the files in flight twice and no file after them: not six tries of each', async () => {
    const t = testIo();
    const { api, calls } = fakeApi({
      'PUT /v1/workspaces/kenso/files': () => unanswered(new NoAnswer(60_000)),
    });
    await expect(
      settled(
        uploadFiles({ api, workspace: 'kenso' }, t.io, files(t.home, 20), { concurrency: 4 }),
      ),
    ).rejects.toMatchObject({ name: 'SilentApi' });
    expect(calls).toHaveLength(8);
    // Not counted as failed files and gone on from, as a request refused is.
    expect(t.stderr()).toBe('');
  });
});
