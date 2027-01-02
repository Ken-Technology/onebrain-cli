import { type Env, loadEnv } from '@onebrain/core';
import { describe, expect, it } from 'vitest';
import { endpointWithoutKey, pickEndpoint, reportOutcome } from '../../src/models/chain.ts';
import type { UsageRow } from '../../src/models/usage.ts';

const T0 = Date.parse('2026-11-14T09:00:00.000Z');
const MINUTE = 60_000;
const WS = '6f1c2a3b-4d5e-4f60-8a71-b2c3d4e5f601';
const OTHER = '7a2b3c4d-5e6f-4a70-9b81-c2d3e4f5a602';
// Server keys are read from process.env at call time. Built at run time from parts.
const SERVER_KEY_ENV = 'ONEBRAIN_TEST_CHAIN_SERVER_KEY';
const MISSING_KEY_ENV = 'ONEBRAIN_TEST_CHAIN_MISSING_KEY';
const SERVER_KEY = ['server', 'chain', String(process.pid)].join('-');
const OWN_KEY = ['own', 'chain', String(process.pid)].join('-');
process.env[SERVER_KEY_ENV] = SERVER_KEY;
delete process.env[MISSING_KEY_ENV];

type Key = 'server' | 'none' | 'missing';
type Settings = {
  workspaceId?: string;
  endpoint?: string | null;
  hasWorkspaceKey?: boolean;
  workspaceKey?: string | null;
};
let run = 0;

/** A server list of its own, its default chain in the order given. */
function chainOf(
  entries: Record<string, Key>,
  order = Object.keys(entries),
  settings: Record<string, string> = {},
) {
  run += 1;
  const name = (short: string) => `t${run}-${short}`;
  const list = Object.entries(entries).map(([short, key]) => ({
    name: name(short),
    url: 'http://127.0.0.1:9/v1',
    shape: 'openai',
    model: 'test-model',
    batch: 'none',
    prices: { input: 1, cachedInput: 0.1, output: 2 },
    ...(key === 'server' ? { keyEnv: SERVER_KEY_ENV } : {}),
    ...(key === 'missing' ? { keyEnv: MISSING_KEY_ENV } : {}),
  }));
  const env = loadEnv({
    MODEL_ALLOW_PRIVATE: 'true',
    MODEL_ENDPOINTS: JSON.stringify(list),
    MODEL_DEFAULT: order.map(name).join(','),
    ...settings,
  });
  let clock = T0;
  const deps = { env, now: () => new Date(clock) };
  const state = (settings: Settings) => ({
    workspaceId: settings.workspaceId ?? WS,
    endpoint: settings.endpoint ?? null,
    hasWorkspaceKey: settings.hasWorkspaceKey ?? (settings.workspaceKey ?? null) !== null,
    workspaceKey: settings.workspaceKey ?? null,
  });
  return {
    name,
    /** MODEL_BY_KIND as loadEnv answers it: job kind to the full name of an entry. */
    byKind: (names: Env['MODEL_BY_KIND']) => {
      env.MODEL_BY_KIND = names;
    },
    /** Moves the clock to T0 + ms. */
    at: (ms: number) => {
      clock = T0 + ms;
    },
    pick: (settings: Settings = {}, jobKind?: UsageRow['jobKind']) =>
      pickEndpoint(deps, state(settings), { jobKind }),
    /** endpointWithoutKey, as assertCanCall asks it: no key read. */
    unread: (settings: Settings = {}, jobKind?: UsageRow['jobKind']) =>
      endpointWithoutKey(deps, state(settings), { jobKind }),
    /** As usesBatch asks: the entry the workspace is on, whether or not it rests. */
    even: (settings: Settings = {}) =>
      endpointWithoutKey(deps, state(settings), { evenResting: true }),
    fail: (short: string, ms: number, workspaceId = WS) =>
      reportOutcome(name(short), workspaceId, false, new Date(T0 + ms)),
    /** A call that went out at T0 + sentMs, among others, and failed at T0 + ms. */
    failSent: (short: string, sentMs: number, ms: number) =>
      reportOutcome(name(short), WS, false, new Date(T0 + ms), new Date(T0 + sentMs)),
    /** A 429 at T0 + ms, whose Retry-After asks for retryAfterMs (0: it named none). */
    limit: (short: string, ms: number, retryAfterMs = 0, sentMs = ms) =>
      reportOutcome(name(short), WS, false, new Date(T0 + ms), new Date(T0 + sentMs), retryAfterMs),
    succeed: (short: string, workspaceId = WS) => reportOutcome(name(short), workspaceId, true),
  };
}
const nameOf = (picked: ReturnType<typeof pickEndpoint>) => picked?.endpoint.name ?? null;

describe('pickEndpoint and reportOutcome', () => {
  it("uses the workspace's own choice with its own key, else the server's, never the server's in place of a key it saved", () => {
    const c = chainOf({ a: 'server', b: 'server' });
    expect(c.pick({ endpoint: c.name('b'), workspaceKey: OWN_KEY })).toMatchObject({
      endpoint: { name: c.name('b') },
      key: OWN_KEY,
    });
    expect(c.pick({ endpoint: c.name('b') })).toMatchObject({
      endpoint: { name: c.name('b') },
      key: SERVER_KEY,
    });
    // It saved a key, and the state was read without it: nothing to call with.
    expect(c.pick({ endpoint: c.name('b'), hasWorkspaceKey: true })).toBeNull();
  });

  // A4 of the whole-feature review: an own endpoint that never rested was called by every job of
  // every tick through an outage (a revoked key, or a hang of 60 seconds per job).
  it("never falls back from the workspace's own choice: after three failures in a row it rests, and the next call after the rest is the probe", () => {
    const c = chainOf({ a: 'server', b: 'server' });
    const own = { endpoint: c.name('b') };
    for (const minute of [0, 1, 2]) {
      expect(nameOf(c.pick(own))).toBe(c.name('b'));
      c.fail('b', minute * MINUTE);
    }
    c.at(3 * MINUTE);
    // It rests: nothing to call, and never the default chain's entry in its place.
    expect(c.pick(own)).toBeNull(); // call.ts: the pause and LoopWait('no_endpoint'), no call
    expect(c.unread(own)).toBeNull(); // assertCanCall waits before anything is decrypted
    expect(c.pick({ ...own, workspaceKey: OWN_KEY })).toBeNull();
    // Counted per workspace: another workspace on the same entry still calls it.
    expect(nameOf(c.pick({ ...own, workspaceId: OTHER }))).toBe(c.name('b'));
    c.at(11 * MINUTE);
    expect(c.pick(own)).toBeNull();
    c.at(12 * MINUTE); // the latest failure is ten minutes old: the probe goes out
    expect(c.pick(own)).toMatchObject({ endpoint: { name: c.name('b') }, key: SERVER_KEY });
    c.fail('b', 12 * MINUTE); // the probe failed too: another ten minutes
    c.at(21 * MINUTE);
    expect(c.pick(own)).toBeNull();
    c.at(22 * MINUTE);
    expect(nameOf(c.pick(own))).toBe(c.name('b'));
    c.succeed('b'); // an answer clears the count
    c.fail('b', 22 * MINUTE);
    expect(nameOf(c.pick(own))).toBe(c.name('b'));
  });

  it("never calls an endpoint that is not on the server's list, even with the workspace's key", () => {
    const c = chainOf({ a: 'server' });
    expect(c.pick({ endpoint: 'taken-off-the-list', workspaceKey: OWN_KEY })).toBeNull();
    expect(c.pick({ endpoint: 'taken-off-the-list' })).toBeNull();
    expect(c.unread({ endpoint: 'taken-off-the-list', hasWorkspaceKey: true })).toBeNull();
  });

  it('gives null for a chosen entry with no key at all, and its own key when it brought one', () => {
    const c = chainOf({ a: 'none', b: 'missing' });
    expect(c.pick({ endpoint: c.name('a') })).toBeNull();
    expect(c.pick({ endpoint: c.name('b') })).toBeNull();
    expect(c.pick({ endpoint: c.name('a'), workspaceKey: OWN_KEY })).toMatchObject({
      key: OWN_KEY,
    });
  });

  it("skips default-chain entries without a server key, and never sends the workspace's own key down the chain", () => {
    const c = chainOf({ a: 'none', b: 'missing', c: 'server' });
    expect(c.pick()).toMatchObject({ endpoint: { name: c.name('c') }, key: SERVER_KEY });
    expect(c.pick({ workspaceKey: OWN_KEY })).toMatchObject({
      endpoint: { name: c.name('c') },
      key: SERVER_KEY,
    });
  });

  it('moves down the default chain after three failures in a row, and tries the first again ten minutes after the latest', () => {
    const c = chainOf({ a: 'server', b: 'server' });
    expect(nameOf(c.pick())).toBe(c.name('a'));
    c.fail('a', 0);
    c.fail('a', MINUTE);
    c.at(2 * MINUTE);
    expect(nameOf(c.pick())).toBe(c.name('a')); // two failures: still the first
    c.fail('a', 2 * MINUTE);
    expect(nameOf(c.pick())).toBe(c.name('b')); // three in a row
    expect(c.unread()?.name).toBe(c.name('b')); // the keyless check answers the same entry
    c.at(11 * MINUTE);
    expect(nameOf(c.pick())).toBe(c.name('b'));
    c.at(12 * MINUTE); // the latest failure is ten minutes old
    expect(nameOf(c.pick())).toBe(c.name('a'));
  });

  it('moves down for a quiet workspace too: one failure every five minutes, as the paused tick probes', () => {
    const c = chainOf({ a: 'server', b: 'server' });
    for (const minute of [0, 5, 10]) c.fail('a', minute * MINUTE);
    c.at(10 * MINUTE);
    expect(nameOf(c.pick())).toBe(c.name('b'));
  });

  it('counts calls that fail together once: only a call sent after the latest counted failure adds to the count', () => {
    const c = chainOf({ a: 'server', b: 'server' });
    // Sixteen calls out at once, all refused within the same second.
    for (let i = 0; i < 16; i++) c.failSent('a', i, 1_000 + i);
    c.at(2_000);
    expect(nameOf(c.pick())).toBe(c.name('a')); // one failure in a row, not sixteen
    // The next sixteen went out after that failure and fail too, then a third lot: an outage.
    for (let i = 0; i < 16; i++) c.failSent('a', 2_000 + i, 3_000 + i);
    c.at(4_000);
    expect(nameOf(c.pick())).toBe(c.name('a')); // two in a row
    for (let i = 0; i < 16; i++) c.failSent('a', 4_000 + i, 5_000 + i);
    c.at(6_000);
    expect(nameOf(c.pick())).toBe(c.name('b')); // three in a row: the chain moves
    // Calls that were still out when the third was counted change nothing: the rest runs from it.
    c.failSent('a', 4_500, 9 * MINUTE);
    c.at(5_000 + 10 * MINUTE - 1);
    expect(nameOf(c.pick())).toBe(c.name('b'));
    c.at(5_000 + 10 * MINUTE);
    expect(nameOf(c.pick())).toBe(c.name('a'));
  });

  it('counts a call sent in the very millisecond the last failure was counted, as calls one at a time are', () => {
    const c = chainOf({ a: 'server', b: 'server' });
    c.failSent('a', 0, 1_000);
    c.failSent('a', 1_000, 2_000);
    c.failSent('a', 2_000, 3_000);
    c.at(3_000);
    expect(nameOf(c.pick())).toBe(c.name('b'));
  });

  it('clears the count when one of the calls out at once is answered, whenever it was sent', () => {
    const c = chainOf({ a: 'server', b: 'server' });
    c.failSent('a', 0, 1_000);
    c.failSent('a', 1_000, 2_000);
    c.succeed('a'); // sent before either failure, answered after both
    c.failSent('a', 2_000, 3_000);
    c.at(3_000);
    expect(nameOf(c.pick())).toBe(c.name('a')); // one in a row again
  });

  it('clears the count on a success', () => {
    const c = chainOf({ a: 'server', b: 'server' });
    c.fail('a', 0);
    c.fail('a', MINUTE);
    c.succeed('a');
    c.fail('a', 2 * MINUTE);
    c.at(3 * MINUTE);
    expect(nameOf(c.pick())).toBe(c.name('a'));
  });

  it('waits without calling while every entry with a key rests, then tries the first again', () => {
    const c = chainOf({ off: 'none', a: 'server', b: 'server' });
    for (const short of ['a', 'b']) for (const minute of [0, 1, 2]) c.fail(short, minute * MINUTE);
    c.at(3 * MINUTE);
    expect(c.pick()).toBeNull(); // call.ts: the pause and LoopWait('no_endpoint'), no call
    expect(c.unread()).toBeNull(); // assertCanCall waits before anything is decrypted
    c.at(12 * MINUTE);
    expect(c.pick()).toMatchObject({ endpoint: { name: c.name('a') }, key: SERVER_KEY });
  });

  // Loop task 48: whether a workspace batches is asked of its endpoint, resting or not.
  it('with evenResting it names the entry the workspace is on while it rests, and a call still waits', () => {
    const c = chainOf({ off: 'none', a: 'server', b: 'server' });
    const own = { endpoint: c.name('b') };
    for (const short of ['a', 'b']) for (const minute of [0, 1, 2]) c.fail(short, minute * MINUTE);
    c.at(3 * MINUTE);
    expect(c.pick(own)).toBeNull();
    expect(c.unread(own)).toBeNull();
    expect(c.even(own)?.name).toBe(c.name('b'));
    expect(c.even({ ...own, hasWorkspaceKey: true })?.name).toBe(c.name('b')); // no key is read
    expect(c.pick()).toBeNull();
    expect(c.even()?.name).toBe(c.name('a')); // the default chain: its first entry with a key
    // An entry off the list, or a chain without a key, is null either way.
    expect(c.even({ endpoint: 'not-on-the-list' })).toBeNull();
    expect(c.even({ endpoint: c.name('off') })).toBeNull();
  });

  it('gives null when no entry of the default chain has a key', () => {
    const c = chainOf({ a: 'none', b: 'missing' });
    expect(c.pick()).toBeNull();
  });

  // DEV-33653: a 429 says "not so fast", not "out of order", and the loop has one endpoint.
  it('rests 30 seconds after three 429s in a row, and 30 more when the next call is refused too', () => {
    const c = chainOf({ a: 'server' });
    const own = { endpoint: c.name('a') };
    c.limit('a', 0);
    c.limit('a', 1_000);
    c.at(1_500);
    expect(nameOf(c.pick())).toBe(c.name('a')); // two: no rest yet
    c.limit('a', 2_000);
    for (const [from, next] of [
      [2_000, 40_000],
      [40_000, 80_000],
    ] as const) {
      c.at(from + 29_999);
      expect(c.pick()).toBeNull();
      expect(c.pick(own)).toBeNull(); // a workspace's own endpoint rests the same way
      expect(c.unread()).toBeNull();
      c.at(from + 30_000);
      expect(nameOf(c.pick())).toBe(c.name('a'));
      expect(nameOf(c.pick(own))).toBe(c.name('a'));
      c.limit('a', next);
    }
    c.succeed('a'); // an answer clears the count
    c.limit('a', 90_000);
    c.limit('a', 91_000);
    c.at(91_000);
    expect(nameOf(c.pick())).toBe(c.name('a'));
  });

  it('rests as long as Retry-After asks when that is over 30 seconds, and at most ten minutes', () => {
    for (const [asked, rest] of [
      [5_000, 30_000],
      [30_001, 30_001],
      [120_000, 120_000],
      [10 * MINUTE, 10 * MINUTE],
      [60 * MINUTE, 10 * MINUTE],
    ] as const) {
      const c = chainOf({ a: 'server' });
      for (const ms of [0, 1_000, 2_000]) c.limit('a', ms, asked);
      c.at(2_000 + rest - 1);
      expect(c.pick()).toBeNull();
      c.at(2_000 + rest);
      expect(nameOf(c.pick())).toBe(c.name('a'));
    }
  });

  it('keeps the longest Retry-After of the 429s in a row, though the last of them names none', () => {
    const c = chainOf({ a: 'server' });
    c.limit('a', 0, 120_000);
    c.limit('a', 1_000, 5_000);
    c.limit('a', 2_000);
    c.at(119_999);
    expect(c.pick()).toBeNull();
    c.at(120_000);
    expect(nameOf(c.pick())).toBe(c.name('a'));
    c.succeed('a'); // an answer: what was asked before it is over
    for (const ms of [121_000, 122_000, 123_000]) c.limit('a', ms);
    c.at(153_000);
    expect(nameOf(c.pick())).toBe(c.name('a'));
  });

  it('counts 429s of calls out at once as one, and rests as long as the longest Retry-After among them asks', () => {
    const c = chainOf({ a: 'server' });
    for (let i = 0; i < 16; i++) c.limit('a', 100 + i, 0, i);
    for (let i = 0; i < 16; i++) c.limit('a', 300 + i, 0, 200 + i);
    c.at(400);
    expect(nameOf(c.pick())).toBe(c.name('a')); // two lots of sixteen: two in a row
    c.limit('a', 500, 40_000, 400);
    c.limit('a', 600, 60_000, 401); // out with the counted one: not counted, and it asks for longer
    c.limit('a', 700, 1_000, 402); // it asks for less: nothing is cut short
    c.at(60_599);
    expect(c.pick()).toBeNull();
    c.at(60_600);
    expect(nameOf(c.pick())).toBe(c.name('a'));
  });

  it('keeps the ten minutes when any of the last three failures in a row was no 429', () => {
    type Chain = ReturnType<typeof chainOf>;
    const limited = (c: Chain, ms: number) => c.limit('a', ms);
    const failed = (c: Chain, ms: number) => c.fail('a', ms);
    for (const [run, rest] of [
      [[failed, failed, failed], 10 * MINUTE],
      [[failed, failed, limited], 10 * MINUTE], // a 429 after other errors
      [[limited, failed, limited], 10 * MINUTE],
      [[limited, limited, failed], 10 * MINUTE], // another error after 429s
      [[limited, limited, limited, failed], 10 * MINUTE], // the call after a short rest: a wrong key
      [[limited, limited, limited, failed, limited, limited], 10 * MINUTE],
      [[failed, limited, limited, limited], 30_000], // three 429s in a row again
    ] as const) {
      const c = chainOf({ a: 'server' });
      run.forEach((fail, i) => {
        fail(c, i * 1_000);
      });
      const last = (run.length - 1) * 1_000;
      c.at(last + rest - 1);
      expect(c.pick()).toBeNull();
      c.at(last + rest);
      expect(nameOf(c.pick())).toBe(c.name('a'));
    }
  });

  it('rests ten minutes after 429s when the chain has another entry to hand over to, and 30 seconds when it has none', () => {
    const rush = (c: ReturnType<typeof chainOf>) => {
      for (const ms of [0, 1_000, 2_000]) c.limit('a', ms);
    };
    const two = chainOf({ a: 'server', b: 'server' });
    rush(two);
    two.at(2_000 + 10 * MINUTE - 1);
    expect(nameOf(two.pick())).toBe(two.name('b'));
    // The workspace's own choice hands over to no other, whatever the chain holds.
    expect(nameOf(two.pick({ endpoint: two.name('a') }))).toBe(two.name('a'));
    two.at(2_000 + 10 * MINUTE);
    expect(nameOf(two.pick())).toBe(two.name('a'));
    // An entry without a key is no other: nothing can be handed to it.
    const alone = chainOf({ off: 'none', a: 'server', gone: 'missing' });
    rush(alone);
    alone.at(31_999);
    expect(alone.pick()).toBeNull();
    alone.at(32_000);
    expect(nameOf(alone.pick())).toBe(alone.name('a'));
  });

  it('rests ten minutes after another error, also when the settings ask for no failures in a row', () => {
    const c = chainOf({ a: 'server' }, undefined, { LOOP_THRESHOLDS: '{"fallbackFailures":0}' });
    c.fail('a', 0);
    c.at(10 * MINUTE - 1);
    expect(c.pick()).toBeNull();
    c.at(10 * MINUTE);
    expect(nameOf(c.pick())).toBe(c.name('a'));
  });

  it("counts per workspace: one workspace's failures never move the chain for another", () => {
    const c = chainOf({ a: 'server', b: 'server' });
    // A source of OTHER that fails every time, a request over the key's tokens per minute, say.
    for (const minute of [0, 1, 2]) c.fail('a', minute * MINUTE, OTHER);
    c.at(3 * MINUTE);
    expect(nameOf(c.pick({ workspaceId: OTHER }))).toBe(c.name('b'));
    expect(nameOf(c.pick())).toBe(c.name('a'));
  });
});

describe('MODEL_BY_KIND: the entry a job kind tries first', () => {
  it("puts the kind's entry in front of the default chain for that kind alone", () => {
    const c = chainOf({ a: 'server', b: 'server', small: 'server' }, ['a', 'b']);
    c.byKind({ dream: c.name('small'), merge: c.name('b') });
    expect(nameOf(c.pick({}, 'dream'))).toBe(c.name('small'));
    expect(c.unread({}, 'dream')?.name).toBe(c.name('small'));
    expect(nameOf(c.pick({}, 'merge'))).toBe(c.name('b'));
    expect(nameOf(c.pick({}, 'extract'))).toBe(c.name('a'));
    expect(nameOf(c.pick())).toBe(c.name('a')); // a caller that names no kind: the chain as it is
  });

  it("hands the kind's calls to the default chain while its entry rests, and tries it again after the rest", () => {
    const c = chainOf({ a: 'server', small: 'server' }, ['a']);
    c.byKind({ dream: c.name('small') });
    c.fail('small', 0);
    c.fail('small', MINUTE);
    c.fail('small', 2 * MINUTE);
    c.at(2 * MINUTE);
    expect(nameOf(c.pick({}, 'dream'))).toBe(c.name('a'));
    c.at(12 * MINUTE);
    expect(nameOf(c.pick({}, 'dream'))).toBe(c.name('small'));
    // The chain's own entry resting moves no kind to an entry that is not the kind's.
    c.fail('a', 12 * MINUTE);
    c.fail('a', 13 * MINUTE);
    c.fail('a', 14 * MINUTE);
    c.at(14 * MINUTE);
    expect(nameOf(c.pick({}, 'extract'))).toBeNull();
    expect(nameOf(c.pick({}, 'dream'))).toBe(c.name('small'));
  });

  it("leaves a workspace's own choice alone, with its own key", () => {
    const c = chainOf({ a: 'server', b: 'server', small: 'server' }, ['a']);
    c.byKind({ dream: c.name('small') });
    expect(c.pick({ endpoint: c.name('b'), workspaceKey: OWN_KEY }, 'dream')).toMatchObject({
      endpoint: { name: c.name('b') },
      key: OWN_KEY,
    });
  });

  it('passes over a name that is not on the list or has no server key, and never names an entry for access', () => {
    const c = chainOf({ a: 'server', keyless: 'none', small: 'server' }, ['a']);
    c.byKind({ dream: 'not-on-the-list', merge: c.name('keyless'), access: c.name('small') });
    expect(nameOf(c.pick({}, 'dream'))).toBe(c.name('a'));
    expect(nameOf(c.pick({}, 'merge'))).toBe(c.name('a'));
    expect(nameOf(c.pick({}, 'access'))).toBe(c.name('a'));
  });

  it('calls nothing for a server with no default chain', () => {
    const c = chainOf({ small: 'server' }, []);
    c.byKind({ dream: c.name('small') });
    expect(c.pick({}, 'dream')).toBeNull();
  });
});
