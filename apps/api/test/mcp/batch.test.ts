// DEV-32859: a batched MCP call takes one slot of the gate for each question or read it runs, as
// single calls do, so batches never keep single calls out, and answers what it has once its 30
// seconds are over. No database: search is a stand-in.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { testCaller } from '../../../../packages/domain/test/helpers.ts';
import { createApp } from '../../src/app.ts';
import { createGate } from '../../src/gate.ts';
import { inOrder } from '../../src/mcp/batch.ts';
import { testCtx } from '../helpers.ts';

// The question `b1` runs until the test calls letGo(), and `slow` runs for 40 seconds.
const seen = vi.hoisted(() => ({
  began: [] as string[],
  running: 0,
  most: 0,
  held: Promise.resolve(),
  letGo: () => {},
}));
vi.mock('@onebrain/domain', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  search: async (_ctx: unknown, _caller: unknown, input: { query: string }) => {
    seen.began.push(input.query);
    seen.running += 1;
    seen.most = Math.max(seen.most, seen.running);
    if (input.query === 'b1') await seen.held;
    await new Promise((resolve) => setTimeout(resolve, input.query === 'slow' ? 40_000 : 15));
    seen.running -= 1;
    return { data: [], vector: true, workspace: 'kenso' };
  },
}));

/** The app with a gate of `slots`, and one search through /mcp. */
function appOf(slots: number) {
  const base = testCtx();
  const env = { ...base.env, API_MAX_IN_FLIGHT: slots, RATE_LIMIT_SEARCHES_PER_MINUTE: 0 };
  const app = createApp({ ctx: { ...base, env }, authenticate: async () => testCaller() });
  return (query: string, also?: string[], signal?: AbortSignal) =>
    Promise.resolve(
      app.request('/mcp', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer test-token',
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'search', arguments: { query, ...(also ? { also } : {}) } },
        }),
        ...(signal ? { signal } : {}),
      }),
    );
}

/** What the tool answered. */
async function answerOf(response: Response) {
  const { result } = (await response.json()) as {
    result: { isError?: boolean; content: { text: string }[] };
  };
  return { isError: result.isError, ...JSON.parse(result.content[0]?.text ?? '') };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

beforeEach(() => {
  Object.assign(seen, { began: [], running: 0, most: 0 });
  seen.held = new Promise((resolve) => {
    seen.letGo = resolve;
  });
});
afterEach(() => {
  vi.useRealTimers();
});

describe('a batched call and the gate', () => {
  it('goes back in line after each question, so a single call waits for one question and not for the batch', async () => {
    const search = appOf(1);
    const batch = search('b1', ['b2', 'b3', 'b4', 'b5']);
    await vi.waitFor(() => expect(seen.began).toEqual(['b1']), 10_000);
    const single = search('single');
    await sleep(100); // it is in line by now
    seen.letGo();
    expect((await single).status).toBe(200);
    expect((await batch).status).toBe(200);
    expect(seen.began).toEqual(['b1', 'single', 'b2', 'b3', 'b4', 'b5']);
    expect(seen.most).toBe(1); // a full gate: never a question more than it has slots
  });

  it('never runs more questions at once than the gate has slots, however many batches come', async () => {
    const search = appOf(4);
    const answers = await Promise.all(
      Array.from({ length: 10 }, (_, i) => search(`q${i}`, ['a', 'b', 'c', 'd'])),
    );
    expect(answers.map((answer) => answer.status)).toEqual(Array(10).fill(200));
    expect(seen.began).toHaveLength(50);
    expect(seen.most).toBe(4);
  });

  it('runs one question after another, also while slots are free, and gives every slot back', async () => {
    const search = appOf(3);
    for (let i = 0; i < 4; i++) await search('a', ['b', 'c', 'd', 'e']);
    expect(seen.began.join('')).toBe('abcde'.repeat(4));
    expect(seen.most).toBe(1);
    await Promise.all(['x', 'y', 'z'].map((query) => search(query)));
    expect(seen.most).toBe(3);
  });

  // One HTTP request may carry several tool calls (a JSON-RPC array): they share its first slot.
  it('gives every slot back when batches of one request wait in line together', async () => {
    const gate = createGate(3);
    const { signal } = new AbortController();
    const take = async () => {
      const slot = await gate.acquire(signal);
      if (typeof slot !== 'function') throw new Error(slot);
      return slot;
    };
    const own = await take();
    const nextSlot = (held = own) => {
      held();
      return take();
    };
    const others = Array.from({ length: 5 }, async () => {
      for (let i = 0; i < 4; i++) {
        const slot = await take();
        await sleep(5);
        slot();
      }
    });
    const batches = [1, 2, 3].map((n) =>
      inOrder([1, 2, 3, 4], { caller: testCaller(), nextSlot }, async (item) => {
        await sleep(5);
        if (n === 3 && item === 3) throw new Error('one fails');
        return n * item;
      }),
    );
    expect(await Promise.allSettled(batches)).toEqual([
      { status: 'fulfilled', value: [1, 2, 3, 4] },
      { status: 'fulfilled', value: [2, 4, 6, 8] },
      { status: 'rejected', reason: new Error('one fails') },
    ]);
    await Promise.all(others);
    own();
    expect(gate.stats()).toEqual({ inFlight: 0, waiting: 0, limit: 3 });
  });

  it('begins no further question once its client left', async () => {
    const search = appOf(1);
    const leaving = new AbortController();
    const batch = search('b1', ['b2', 'b3', 'b4', 'b5'], leaving.signal);
    await vi.waitFor(() => expect(seen.began).toEqual(['b1']), 10_000);
    leaving.abort();
    seen.letGo();
    await batch;
    expect(seen.began).toEqual(['b1']);
    expect((await search('single')).status).toBe(200);
  });

  const BUSY = {
    code: 'busy',
    message: expect.stringMatching(/Ask again for the busy ones only/),
    retryAfterSeconds: 2,
  };

  it('answers what it finished when no slot comes within 30 seconds of the call, and the rest as busy', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const search = appOf(1);
    const began = performance.now();
    let took = 0;
    const batch = search('b1', ['b2', 'b3']).then((response) => {
      took = performance.now() - began;
      return response;
    });
    await vi.waitFor(() => expect(seen.began).toEqual(['b1']), 10_000);
    const slow = search('slow'); // in line behind b1, and then in the only slot for 40 seconds
    await vi.advanceTimersByTimeAsync(100);
    seen.letGo();
    await vi.advanceTimersByTimeAsync(31_000);
    expect(took).toBeGreaterThanOrEqual(29_999);
    expect(took).toBeLessThan(30_100);
    expect(await answerOf(await batch)).toEqual({
      workspace: 'kenso',
      notice: expect.any(String),
      vector: true,
      data: [],
      more: [
        { query: 'b2', error: BUSY },
        { query: 'b3', error: BUSY },
      ],
    });
    // It left the line and holds no slot: the next call runs as soon as the slow one ends.
    await vi.advanceTimersByTimeAsync(10_000);
    expect((await slow).status).toBe(200);
    const after = search('after');
    await vi.advanceTimersByTimeAsync(100);
    expect((await after).status).toBe(200);
    expect(seen.began).toEqual(['b1', 'slow', 'after']);
  });

  it('begins no question after its 30 seconds, also with slots free, and keeps the one that ran past them', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const batch = appOf(4)('a', ['slow', 'c']);
    await vi.waitFor(() => expect(seen.began).toEqual(['a', 'slow']), 10_000);
    await vi.advanceTimersByTimeAsync(41_000);
    expect((await answerOf(await batch)).more).toEqual([
      { query: 'slow', data: [], vector: true },
      { query: 'c', error: BUSY },
    ]);
    expect(seen.began).toEqual(['a', 'slow']);
  });
});
