// DEV-35560, the second round. The limit of a request is how long the API may send nothing, not how
// long the whole answer may take, and it holds beside a caller's own, whatever that caller's fetch
// does with a request. Against servers that really are silent or slow, with Node's own fetch and
// its garbage collections: the faults these guard against did not show with a fetch made for a test.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createOneBrain } from '../src/index.ts';

const KEY = 'ob_abcdefabcdef_secretsecretsecret';
const found = { data: [], vector: true };

setFlagsFromString('--expose-gc');
const collect = runInNewContext('gc') as () => void;
let collecting: ReturnType<typeof setInterval> | undefined;
/**
 * Garbage collections all through the tests of a describe, as in a real minute of waiting: Node's
 * fetch loses the signal of a Request that nothing keeps at the first one.
 */
const withCollections = () =>
  beforeEach(() => {
    collecting = setInterval(collect, 20);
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

/** A server that takes each request whole and then lets `answer` do the rest; its URL and what it was asked. */
async function serverThat(answer: (req: IncomingMessage, res: ServerResponse) => void) {
  const asked: string[] = [];
  let open = 0;
  const server = createServer((req, res) => {
    open += 1;
    req.socket.once('close', () => {
      open -= 1;
    });
    req.resume();
    req.on('end', () => {
      asked.push(`${req.method} ${req.url}`);
      answer(req, res);
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  /** How many of the requests it got are on a connection still open. */
  return { url, asked, open: () => open };
}
const never = () => {};
/** Answers a search after 50 ms, and never answers anything else. */
const searchOnly = (req: IncomingMessage, res: ServerResponse) => {
  if (req.method === 'GET') return;
  setTimeout(() => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(found));
  }, 50);
};
/** The headers after `first` ms, then the body in ten pieces, `gap` ms apart; with `stall`, only four of them. */
const inPieces =
  (first: number, gap: number, stall = false) =>
  (_req: IncomingMessage, res: ServerResponse) => {
    const body = JSON.stringify({ ...found, text: 'x'.repeat(2_000) });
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
  };

const waiting = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms, 'still waiting'));
/** What the call ended with, or 'still waiting' after `ms`. */
const endOf = (call: Promise<unknown>, ms: number) =>
  Promise.race([call.then(() => 'answered').catch((error: Error) => error.name), waiting(ms)]);

/** The ways a caller's own fetch sets a signal of its own: the first three lost it to the limit's. */
const ownFetch = (mine: () => AbortSignal): Record<string, typeof fetch> => ({
  'its default first, then init': (input, init) => fetch(input, { signal: mine(), ...init }),
  'its default when init has none (as the CLI in connect/key.ts)': (input, init) =>
    fetch(input, { ...init, signal: init?.signal ?? mine() }),
  'its signal in the request, init beside it': (input, init) =>
    fetch(new Request(input as Request, { signal: mine() }), init),
  'its signal over init': (input, init) => fetch(input, { ...init, signal: mine() }),
});

// The check's tests of the first build (three of the four ways failed, and the two values of
// timeoutMs below). No collections are forced here: the third way hands fetch a Request of the
// caller's that nothing keeps, and Node loses that signal by itself at one.
describe("a caller's own fetch with a limit of 200 ms keeps it, under the default limit", () => {
  it.each(Object.entries(ownFetch(() => AbortSignal.timeout(200))))('%s', async (_name, own) => {
    const { url } = await serverThat(searchOnly);
    const brain = createOneBrain({ url, apiKey: KEY, workspace: 'w', fetch: own });
    // Far under the minute of the default limit, which is all that would end it otherwise.
    expect(await endOf(brain.read({ id: 'm1' }), 4_000)).toBe('TimeoutError');
  });

  it('and a cancel of its own, such as the end of a turn, ends the request with its reason', async () => {
    const { url } = await serverThat(never);
    const turn = new AbortController();
    const brain = createOneBrain({
      url,
      apiKey: KEY,
      workspace: 'w',
      fetch: (input, init) => fetch(input, { signal: turn.signal, ...init }),
    });
    const asked = brain.search({ query: 'x' });
    setTimeout(() => turn.abort(new Error('the turn ended')), 100);
    await expect(asked).rejects.toThrow('the turn ended');
  });
});

describe("the client's limit ends a call first when it is the shorter one", () => {
  withCollections();
  it.each(Object.entries(ownFetch(() => AbortSignal.timeout(30_000))))('%s', async (_name, own) => {
    const { url } = await serverThat(never);
    const brain = createOneBrain({ url, apiKey: KEY, workspace: 'w', fetch: own, timeoutMs: 200 });
    await expect(brain.read({ id: 'm1' })).rejects.toMatchObject({
      name: 'TimeoutError',
      message: 'The One Brain API sent nothing for 200 ms',
    });
  });

  it.each([
    ['copies the request', (input, init) => fetch(new Request(input as Request, init))],
    ['follows no redirect', (input, init) => fetch(input, { ...init, redirect: 'error' })],
  ] as [string, typeof fetch][])(
    'also in a body that stalls, with a fetch that %s',
    async (_name, own) => {
      const { url } = await serverThat(inPieces(0, 20, true));
      const brain = createOneBrain({
        url,
        apiKey: KEY,
        workspace: 'w',
        fetch: own,
        timeoutMs: 400,
      });
      expect(await endOf(brain.search({ query: 'x' }), 3_000)).toBe('TimeoutError');
    },
  );
});

describe('timeoutMs', () => {
  it.each([1_500.5, 3_000_000_000, 2 ** 32, Number.MAX_SAFE_INTEGER])(
    '%d lets a search answered in 50 ms through',
    async (ms) => {
      const { url } = await serverThat(searchOnly);
      const brain = createOneBrain({ url, apiKey: KEY, workspace: 'w', timeoutMs: ms });
      await expect(brain.search({ query: 'x' })).resolves.toEqual(found);
    },
  );

  it('with a fraction still ends a call that gets no answer', async () => {
    const { url } = await serverThat(never);
    const brain = createOneBrain({ url, apiKey: KEY, workspace: 'w', timeoutMs: 150.5 });
    await expect(brain.read({ id: 'm1' })).rejects.toMatchObject({
      message: 'The One Brain API sent nothing for 151 ms',
    });
  });

  it('over the longest timer waits that long, and not a millisecond', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const silent = (() => new Promise(() => {})) as unknown as typeof fetch;
    const brain = createOneBrain({
      url: 'https://brain.test',
      apiKey: KEY,
      workspace: 'w',
      fetch: silent,
      timeoutMs: 2 ** 40,
    });
    const ended = brain.read({ id: 'm1' }).catch((error: Error) => error.name);
    await vi.advanceTimersByTimeAsync(2 ** 31 - 2);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(await ended).toBe('TimeoutError');
  });

  it.each([0, -1, Number.POSITIVE_INFINITY, Number.NaN])(
    '%d sets no limit, and hands the fetch the request as it is',
    async (ms) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const got: Request[] = [];
      const silent = ((request: Request) => {
        got.push(request);
        return new Promise(() => {});
      }) as unknown as typeof fetch;
      const brain = createOneBrain({
        url: 'https://brain.test',
        apiKey: KEY,
        workspace: 'w',
        fetch: silent,
        timeoutMs: ms,
      });
      void brain.read({ id: 'm1' });
      void brain.capture({ messages: [{ role: 'user', content: 'x' }] });
      await vi.waitFor(() => expect(got).toHaveLength(2));
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(3_600_000);
      expect(got.map((request) => request.signal.aborted)).toEqual([false, false]);
    },
  );
});

describe('the limit is how long the API may send nothing', () => {
  withCollections();
  it('lets an answer through that takes longer than the limit, while its pieces keep coming', async () => {
    // Ten pieces 400 ms apart: 3.6 seconds in all, under a limit of 3. No wait is over a seventh
    // of the limit, so a loaded machine that stalls for two seconds still passes (DEV-19728).
    const { url } = await serverThat(inPieces(0, 400));
    const brain = createOneBrain({ url, apiKey: KEY, workspace: 'w', timeoutMs: 3_000 });
    const started = performance.now();
    await expect(brain.search({ query: 'x' })).resolves.toMatchObject(found);
    expect(performance.now() - started).toBeGreaterThan(3_000);
  });

  it('ends one whose pieces stop coming, the limit after the last', async () => {
    const { url } = await serverThat(inPieces(0, 100, true));
    const brain = createOneBrain({ url, apiKey: KEY, workspace: 'w', timeoutMs: 600 });
    const started = performance.now();
    await expect(brain.search({ query: 'x' })).rejects.toMatchObject({ name: 'TimeoutError' });
    // Four pieces in 300 ms, then the limit.
    expect(performance.now() - started).toBeGreaterThan(850);
  });

  it.each([
    ['never answers', never],
    ['stalls in the body', inPieces(0, 20, true)],
  ])('ends the request too, not only the wait for it, on an API that %s', async (_name, fault) => {
    // A request left out keeps a script that is done from ending, for fetch's own 300 seconds.
    const { url, open } = await serverThat(fault);
    const brain = createOneBrain({ url, apiKey: KEY, workspace: 'w', timeoutMs: 400 });
    await expect(brain.search({ query: 'x' })).rejects.toMatchObject({ name: 'TimeoutError' });
    await vi.waitFor(() => expect(open()).toBe(0), { timeout: 2_000 });
  });

  it('leaves no timer behind once a call is answered', async () => {
    const { url } = await serverThat(searchOnly);
    const brain = createOneBrain({ url, apiKey: KEY, workspace: 'w' });
    const timers = vi.spyOn(globalThis, 'setTimeout');
    const cleared = vi.spyOn(globalThis, 'clearTimeout');
    try {
      await brain.search({ query: 'x' });
      const minutes = timers.mock.results.filter((_, n) => timers.mock.calls[n]?.[1] === 60_000);
      expect(minutes.length).toBeGreaterThan(0);
      for (const { value } of minutes) expect(cleared).toHaveBeenCalledWith(value);
    } finally {
      timers.mockRestore();
      cleared.mockRestore();
    }
  });
});

describe('every method of the client ends at the limit on an API that never answers', () => {
  withCollections();
  const messages = [{ role: 'user' as const, content: 'When does Acme renew?' }];
  type Brain = ReturnType<typeof createOneBrain>;
  const calls: Record<string, (brain: Brain) => Promise<unknown>> = {
    search: (brain) => brain.search({ query: 'x' }),
    'read by id': (brain) => brain.read({ id: 'm1' }),
    'read by path': (brain) => brain.read({ path: 'notes/a.md' }),
    list: (brain) => brain.list({ path: 'notes' }),
    'list of skills': (brain) => brain.list({ skills: true }),
    'skills.list': (brain) => brain.skills.list(),
    'skills.get': (brain) => brain.skills.get('onboarding'),
    'skills.file': (brain) => brain.skills.file('onboarding', 'SKILL.md'),
    remember: (brain) => brain.remember({ text: 'Acme renews in March' }),
    'write on the current version, which it reads first': (brain) =>
      brain.write({ path: 'notes/a.md', body: '# A' }),
    forget: (brain) => brain.forget({ id: 'm1', reason: 'wrong' }),
    moveMemories: (brain) => brain.moveMemories({ ids: ['m1'], to: 'clients/acme' }),
    folderMap: (brain) => brain.folderMap(),
    'workspace, the lookup of a key with none named': (brain) => brain.workspace(),
  };
  /** The two requests that send a file or a session: a slow line may still be sending it. */
  const uploads: Record<string, (brain: Brain) => Promise<unknown>> = {
    write: (brain) => brain.write({ path: 'notes/a.md', body: '# A', baseVersion: 0 }),
    capture: (brain) => brain.capture({ messages }),
  };
  it.each(Object.entries(uploads))(
    'but %s waits for the first word of its answer as long as the fetch does',
    async (_name, call) => {
      const { url, asked } = await serverThat(never);
      const brain = createOneBrain({ url, apiKey: KEY, workspace: 'w', timeoutMs: 400 });
      expect(await endOf(call(brain), 2_000)).toBe('still waiting');
      expect(asked.length).toBeLessThanOrEqual(1);
    },
  );
  it.each(Object.entries(calls))('%s', async (name, call) => {
    vi.stubEnv('ONEBRAIN_WORKSPACE', '');
    const { url, asked } = await serverThat(never);
    const named = name.startsWith('workspace') ? {} : { workspace: 'w' };
    const brain = createOneBrain({ url, apiKey: KEY, ...named, timeoutMs: 400 });
    expect(await endOf(call(brain), 4_000)).toBe('TimeoutError');
    // Not sent again. On a loaded machine the one request may not have arrived within the limit.
    expect(asked.length).toBeLessThanOrEqual(1);
    vi.unstubAllEnvs();
  });
});

describe('a request that sends a file or a session', () => {
  // The third round (DEV-35560). An upload cannot be seen moving, so the request that carries one
  // has no limit until its answer's headers: the fetch's own holds, as before there was a limit.
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  });
  /** A fetch that answers with `answer` after `ms`, unless the request is ended first; never with none. */
  const answering = (ms?: number, answer: () => Response = () => Response.json({ id: 'i' })) =>
    ((request: Request) =>
      new Promise((resolve, reject) => {
        request.signal.addEventListener('abort', () => reject(request.signal.reason));
        if (ms !== undefined) setTimeout(() => resolve(answer()), ms);
      })) as unknown as typeof fetch;
  const brainWith = (own: typeof fetch) =>
    createOneBrain({ url: 'https://brain.test', apiKey: KEY, workspace: 'w', fetch: own });
  /** What `call` has ended with `ms` after it was made: 'answered', its error's name, or 'still waiting'. */
  const after = async (ms: number, call: Promise<unknown>) => {
    let ended = 'still waiting';
    call.then(
      () => {
        ended = 'answered';
      },
      (error: Error) => {
        ended = error.name;
      },
    );
    await vi.advanceTimersByTimeAsync(ms);
    return ended;
  };
  // Up to 8,000,000 bytes as a transcript: a longer one asks the capture settings first (DEV-35560),
  // a request more that this fetch would answer as late.
  const session = (bytes: number) => [{ role: 'user' as const, content: 'x'.repeat(bytes) }];
  const file = (bytes: number) => ({ path: 'a.md', body: 'x'.repeat(bytes), baseVersion: 0 });

  it('is not cut on a slow line: the uploads the check measured, answered after 98 and 200 seconds', async () => {
    // 8 MB at 40 KB a second, and 4 MB at 20: 200 seconds behind a proxy that collects the body.
    const slow = brainWith(answering(200_000));
    expect(await after(200_000, slow.capture({ messages: session(7_900_000) }))).toBe('answered');
    expect(await after(200_000, slow.write(file(4_000_000)))).toBe('answered');
    // However small: 9 KB at 100 bytes a second took 98 seconds.
    const slower = brainWith(answering(98_000));
    expect(await after(98_000, slower.capture({ messages: session(9_000) }))).toBe('answered');
    expect(await after(98_000, slower.write(file(9_000)))).toBe('answered');
  });

  it('waits as long as the fetch does when no answer comes, where a search ends at the limit', async () => {
    const silent = brainWith(answering());
    expect(await after(60_000, silent.search({ query: 'x' }))).toBe('TimeoutError');
    const hour = 3_600_000;
    expect(await after(hour, silent.write(file(1_000)))).toBe('still waiting');
    expect(await after(hour, silent.capture({ messages: session(1_000) }))).toBe('still waiting');
    expect(await after(hour, silent.capture({ messages: session(1_500_000) }))).toBe(
      'still waiting',
    );
  });

  it('has the limit again once its answer starts: a body that stops is cut a limit after its last piece', async () => {
    const stalled = () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"id":'));
          },
        }),
      );
    const call = brainWith(answering(200_000, stalled)).capture({ messages: session(7_900_000) });
    expect(await after(259_000, call)).toBe('still waiting');
    expect(await after(2_000, call)).toBe('TimeoutError');
  });

  it('leaves the limit on the requests around it: a write that first reads the version of its file', async () => {
    const asked: string[] = [];
    const silent = answering();
    const brain = brainWith(((request: Request) => {
      asked.push(request.method);
      return silent(request);
    }) as unknown as typeof fetch);
    expect(await after(60_000, brain.write({ path: 'a.md', body: 'x'.repeat(1_000) }))).toBe(
      'TimeoutError',
    );
    expect(asked).toEqual(['GET']);
  });
});

describe('a lookup of the workspace that the limit ended', () => {
  it('is not asked again by a call that joined it: that is for a deadline that passed', async () => {
    vi.stubEnv('ONEBRAIN_WORKSPACE', '');
    const { url, asked } = await serverThat(never);
    const brain = createOneBrain({ url, apiKey: KEY, timeoutMs: 500 });
    const first = endOf(brain.workspace({ deadline: Date.now() + 30_000 }), 4_000);
    const second = endOf(brain.search({ query: 'x' }), 4_000);
    expect(await first).toBe('TimeoutError');
    expect(await second).toBe('TimeoutError');
    // Asked once: a second lookup would have waited the limit over again.
    await waiting(100);
    expect(asked).toEqual(['GET /v1/me']);
    vi.unstubAllEnvs();
  });
});
