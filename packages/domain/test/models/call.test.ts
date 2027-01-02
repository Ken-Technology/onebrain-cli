import { randomUUID } from 'node:crypto';
import { loadEnv, type ModelEndpoint, type ModelRequest } from '@onebrain/core';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { LoopState } from '../../src/loop/guard.ts';
import { assertCanCall, callModel, callModelWithMeta } from '../../src/models/call.ts';
import { BadAnswer, EndpointTrouble, LoopWait } from '../../src/models/errors.ts';
import { createFakeProvider, type FakeStep } from '../../src/models/fake.ts';
import type { LoopDeps } from '../../src/types.ts';

// No database in this file: withLoop runs its function on a transaction that records statements,
// the guard answers a state from here, and the cap and the chain report what was asked of them.
const world = vi.hoisted(() => ({
  open: 0, // transactions open right now
  transactions: 0,
  statements: [] as unknown[],
  state: null as unknown,
  loads: [] as boolean[], // one per loadLoopState: whether the workspace's key was asked for
  usage: [] as unknown[], // the rows given to recordUsage
  failWrites: null as Error | null, // what every statement of a transaction throws
  overCap: false,
  capChecks: 0, // one per assertUnderCap
  outcomes: [] as unknown[][],
}));
vi.mock('@onebrain/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@onebrain/db')>()),
  withLoop: async (
    _db: unknown,
    _workspaceId: string,
    fn: (tx: unknown, agentId: string) => Promise<unknown>,
  ) => {
    world.transactions += 1;
    world.open += 1;
    try {
      const tx = {
        execute: async (query: unknown) => {
          if (world.failWrites) throw world.failWrites;
          world.statements.push(query);
          return [];
        },
      };
      return await fn(tx, 'agent');
    } finally {
      world.open -= 1;
    }
  },
}));
// The guard as task 04 fills it: the workspace's own key comes back only when asked for.
vi.mock('../../src/loop/guard.ts', () => ({
  loadLoopState: async (_deps: unknown, _workspaceId: string, options?: { withKey?: boolean }) => {
    world.loads.push(options?.withKey === true);
    const state = world.state as LoopState | null;
    return state && { ...state, workspaceKey: options?.withKey ? state.workspaceKey : null };
  },
}));
vi.mock('../../src/models/usage.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/models/usage.ts')>()),
  recordUsage: async (_tx: unknown, _deps: unknown, row: unknown) => void world.usage.push(row),
}));
vi.mock('../../src/models/cap.ts', async () => {
  const { LoopWait } = await import('../../src/models/errors.ts');
  return {
    assertUnderCap: async () => {
      world.capChecks += 1;
      if (world.overCap) throw new LoopWait('cap');
    },
  };
});
vi.mock('../../src/models/chain.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/models/chain.ts')>()),
  reportOutcome: (...args: unknown[]) => void world.outcomes.push(args),
}));

const W = randomUUID();
// Built at run time: no credential-shaped literal in the file.
const SERVER = ['server', 'model', randomUUID()].join('-');
const env = loadEnv({
  MODEL_ENDPOINTS: JSON.stringify([
    {
      name: 'fake',
      url: 'https://fake.example.com/v1',
      shape: 'openai',
      model: 'm',
      keyEnv: 'LOOP_TEST_CALL_KEY',
      batch: 'none',
      prices: { input: 1, cachedInput: 0, output: 1 },
    },
  ]),
  MODEL_DEFAULT: 'fake',
});
const Items = z.object({ items: z.array(z.string()) });
const PROMPT = `prompt-${randomUUID()}`;
const ANSWER = `answer-${randomUUID()}`;
const request: ModelRequest = {
  system: 'You read a transcript.',
  messages: [{ role: 'user', content: PROMPT }],
  schemaName: 'items',
  jsonSchema: z.toJSONSchema(Items) as Record<string, unknown>,
};
const call = {
  workspaceId: W,
  jobKind: 'extract' as const,
  charsRead: PROMPT.length,
  request,
  schema: Items,
};
const state = (over: Partial<LoopState> = {}): LoopState => ({
  workspaceId: W,
  mode: 'direct',
  endpoint: null,
  hasWorkspaceKey: (over.workspaceKey ?? null) !== null,
  workspaceKey: null,
  capCents: 500,
  enabledAt: new Date(),
  firstEnabledAt: new Date(),
  agentId: randomUUID(),
  ...over,
});
const sqlText = () =>
  world.statements.map((query) =>
    new PgDialect().sqlToQuery(query as SQL).sql.replace(/\s+/g, ' '),
  );

let asked: { endpoint: string; key: string; openTransactions: number }[];
function depsWith(steps: FakeStep[]) {
  const fake = createFakeProvider(steps);
  const deps = {
    db: {},
    env,
    provider: (endpoint: ModelEndpoint, key: string) => ({
      ...fake,
      complete: (...args: Parameters<typeof fake.complete>) => {
        asked.push({ endpoint: endpoint.name, key, openTransactions: world.open });
        return fake.complete(...args);
      },
    }),
  } as unknown as LoopDeps;
  return { deps, fake };
}
/** `deps` whose every call fails with what `error` answers. */
const failingWith = (deps: LoopDeps, error: () => Error) =>
  ({
    ...deps,
    provider: () => ({
      complete: async () => {
        throw error();
      },
    }),
  }) as unknown as LoopDeps;
/** What the chain hears of a failed call: only a 429 says how long it asks the caller to wait. */
const failed = (retryAfterMs?: number) => [
  'fake',
  W,
  false,
  expect.any(Date),
  expect.any(Date),
  retryAfterMs,
];
const caught = async (promise: Promise<unknown>) =>
  promise.then(
    () => null,
    (error: unknown) => error,
  );

beforeEach(() => {
  asked = [];
  Object.assign(world, {
    open: 0,
    transactions: 0,
    statements: [],
    state: state(),
    loads: [],
    usage: [],
    failWrites: null,
    overCap: false,
    capChecks: 0,
    outcomes: [],
  });
  vi.stubEnv('LOOP_TEST_CALL_KEY', SERVER);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it('returns the parsed answer, calls the model outside any transaction and writes after it', async () => {
  const { deps } = depsWith([{ answer: { items: ['a'] } }]);
  expect(await callModel(deps, call)).toEqual({ items: ['a'] });
  expect(asked).toEqual([{ endpoint: 'fake', key: SERVER, openTransactions: 0 }]);
  expect(world.transactions).toBe(1); // the usage transaction; the guard's own is mocked away
  expect(world.outcomes).toEqual([['fake', W, true]]);
  expect(sqlText()).toEqual([
    "update loop_settings set paused_reason = null, updated_at = now() where workspace_id = $1 and paused_reason = 'endpoint'",
  ]);
});

it('gives the direct path the meta an apply function takes', async () => {
  const { deps } = depsWith([{ answer: { items: [] } }]);
  expect(await callModelWithMeta(deps, call)).toEqual({
    value: { items: [] },
    meta: { endpoint: 'fake', model: 'fake-model', usage: expect.any(Object), batch: false },
  });
});

// The spec: every model call is counted. An answer that came back and cannot be used was paid for,
// so it gets its usage row like a good one, or the cap could not see three tries per source.
it('throws BadAnswer as it is for a wrong shape, text that is not JSON and an empty answer, and counts each call', async () => {
  const { deps } = depsWith([{ answer: { items: 'no' } }, { text: 'not json' }, { text: '' }]);
  const kinds: unknown[] = [];
  for (let i = 0; i < 3; i++) {
    const error = await caught(callModel(deps, call));
    expect(error).toBeInstanceOf(BadAnswer);
    kinds.push((error as BadAnswer).kind);
  }
  expect(kinds).toEqual(['wrong_shape', 'not_json', 'empty']);
  expect(world.transactions).toBe(3); // one usage transaction per call
  const input = Math.ceil((request.system?.length ?? 0) / 4 + PROMPT.length / 4);
  expect(world.usage).toEqual(
    [14, 8, 0].map((answerChars) => ({
      workspaceId: W,
      jobKind: 'extract',
      endpoint: 'fake',
      model: 'm', // the entry's: there is no answer to name one
      charsRead: PROMPT.length,
      usage: {
        inputTokens: input,
        cachedTokens: 0,
        outputTokens: Math.ceil(answerChars / 4),
      },
      batch: false,
    })),
  );
  expect(world.outcomes).toEqual([]); // a wrong answer is no endpoint trouble
  // The endpoint answered, so a pause for it is lifted, as after a good answer.
  expect(sqlText()).toEqual(
    Array.from(
      { length: 3 },
      () =>
        "update loop_settings set paused_reason = null, updated_at = now() where workspace_id = $1 and paused_reason = 'endpoint'",
    ),
  );
});

// F4 of the third review: a refused request (400, 413) says nothing about the endpoint's health.
// It lifted the pause once (E1 of the second review), and a row that is always refused then sent
// every queued row into an outage. The tick moves a refused row to the back by itself, so the
// pause is lifted only by an answer that came back 200 and carries its usage.
it('counts nothing and opens no transaction for a BadAnswer that carries no usage: a pause stays', async () => {
  const { deps } = depsWith([]);
  const refusing = {
    ...deps,
    provider: () => ({
      complete: async () => {
        throw new BadAnswer('bad_request');
      },
    }),
  } as unknown as LoopDeps;
  expect(await caught(callModel(refusing, call))).toMatchObject({ kind: 'bad_request' });
  expect([world.transactions, world.usage.length, world.outcomes.length]).toEqual([0, 0, 0]);
  expect(sqlText()).toEqual([]);
});

it('never makes a call on the server key for a workspace that has its own, whatever the state it reads', async () => {
  const OWN = ['workspace', 'model', randomUUID()].join('-');
  const { deps } = depsWith([]);
  world.state = state({ endpoint: 'fake', workspaceKey: OWN });
  await callModel(deps, call);
  expect(asked.map((a) => a.key)).toEqual([OWN]);
  // The key cannot be read (the guard answers a state without it): a wait, and no call.
  world.state = state({ endpoint: 'fake', hasWorkspaceKey: true, workspaceKey: null });
  expect(await caught(callModel(deps, call))).toMatchObject({ reason: 'no_endpoint' });
  expect(asked.map((a) => a.key)).toEqual([OWN]);
});

it('keeps the answer when the bookkeeping after a paid call fails, and logs the name only', async () => {
  class Blip extends Error {
    override name = 'Blip';
  }
  const lines: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((line: string) => void lines.push(line));
  world.failWrites = new Blip(`connection lost while writing ${PROMPT}`);
  const { deps } = depsWith([{ answer: { items: ['a'] } }, { answer: { items: 'no' } }]);
  expect(await callModelWithMeta(deps, call)).toMatchObject({
    value: { items: ['a'] },
    meta: { endpoint: 'fake' },
  });
  // The same for a bad answer: it is the BadAnswer that is thrown, not the failed write.
  expect(await caught(callModel(deps, call))).toMatchObject({
    name: 'BadAnswer',
    kind: 'wrong_shape',
  });
  expect(lines.map((line) => JSON.parse(line))).toEqual(
    Array.from({ length: 2 }, () => ({
      level: 'warn',
      time: expect.any(String),
      message: 'A model call was made and could not be recorded',
      workspaceId: W,
      error: 'Blip',
    })),
  );
  expect(world.outcomes).toEqual([['fake', W, true]]);
});

it('checks the loop, the cap and the endpoint with nothing decrypted, before a job reads a source', async () => {
  const OWN = ['workspace', 'model', randomUUID()].join('-');
  const { deps, fake } = depsWith([]);
  world.state = state({ endpoint: 'fake', workspaceKey: OWN });
  expect(await assertCanCall(deps, W)).toMatchObject({
    workspaceId: W,
    hasWorkspaceKey: true,
    workspaceKey: null,
  });
  expect(world.transactions).toBe(0);

  world.state = null; // off since the job started
  expect(await caught(assertCanCall(deps, W))).toMatchObject({ reason: 'no_endpoint' });
  expect(world.transactions).toBe(0);

  world.state = state({ endpoint: 'fake', workspaceKey: OWN });
  world.overCap = true;
  expect(await caught(assertCanCall(deps, W))).toMatchObject({ reason: 'cap' });
  expect(world.transactions).toBe(0);

  world.overCap = false;
  world.state = state();
  vi.stubEnv('LOOP_TEST_CALL_KEY', ''); // no entry with a key
  expect(await caught(assertCanCall(deps, W))).toMatchObject({ reason: 'no_endpoint' });
  expect(sqlText()).toEqual([
    "update loop_settings set paused_reason = 'endpoint', endpoint_failed_at = now(), updated_at = now() where workspace_id = $1 and paused_reason is distinct from 'endpoint'",
  ]);
  // The workspace's own key is enough to pass, without reading it.
  world.state = state({ endpoint: 'fake', workspaceKey: OWN });
  expect(await assertCanCall(deps, W)).toMatchObject({ endpoint: 'fake' });

  expect(world.loads).toEqual([false, false, false, false, false]); // the key was never asked for
  expect([fake.calls.length, asked.length]).toEqual([0, 0]);
});

it('reads the key of the workspace only for a call that is made', async () => {
  const OWN = ['workspace', 'model', randomUUID()].join('-');
  const { deps } = depsWith([]);
  world.state = state({ endpoint: 'fake', workspaceKey: OWN });
  world.overCap = true;
  await caught(callModel(deps, call)); // waits: nothing is decrypted
  expect(world.loads).toEqual([false]);
  world.overCap = false;
  await callModel(deps, call); // the checks, then the key, then the call
  expect(world.loads).toEqual([false, false, true]);
  expect(asked.map((a) => a.key)).toEqual([OWN]);
  world.state = state({ endpoint: null, workspaceKey: OWN }); // the default chain: the server's key
  await callModel(deps, call);
  expect(world.loads).toEqual([false, false, true, false]);
});

it('turns endpoint trouble into a wait, tells the chain and says so in loop_settings', async () => {
  const { deps } = depsWith([
    { fail: 'unauthorized' },
    { fail: 'rate_limited' },
    { fail: 'server' },
    { fail: 'timeout' },
  ]);
  for (let i = 0; i < 4; i++) {
    const error = await caught(callModel(deps, call));
    expect(error).toBeInstanceOf(LoopWait);
    expect((error as LoopWait).reason).toBe('endpoint');
  }
  // Only a 429 says how long it asks the caller to wait (0: it named no Retry-After).
  expect(world.outcomes).toEqual(
    [undefined, 0, undefined, undefined].map((retryAfterMs) => failed(retryAfterMs)),
  );
  // With one call out at a time every failure counts: it went out, for the chain, when it failed.
  for (const outcome of world.outcomes) expect(outcome[4]).toBe(outcome[3]);
  expect(sqlText()[0]).toBe(
    "update loop_settings set paused_reason = 'endpoint', endpoint_failed_at = now(), updated_at = now() where workspace_id = $1 and paused_reason is distinct from 'endpoint'",
  );
  expect(asked.every((a) => a.openTransactions === 0)).toBe(true);
});

// DEV-33653: the chain rests as long as a 429's Retry-After asks, and hears of it for no other error.
it('passes the Retry-After of a 429 on to the chain, and of nothing else', async () => {
  const limits = { retryAfterMs: 45_000, headers: {} };
  let next = new EndpointTrouble('rate_limited', 429, undefined, limits);
  const { deps } = depsWith([]);
  const troubled = failingWith(deps, () => next);
  await caught(callModel(troubled, call));
  next = new EndpointTrouble('server', 503, undefined, limits);
  await caught(callModel(troubled, call));
  expect(world.outcomes).toEqual([failed(45_000), failed(undefined)]);
});

// DEV-33653: the status of a failed call was logged nowhere.
it('logs a failed call with ids and numbers only, then one line in 30 seconds with a count of the rest', async () => {
  const lines: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((line: string) => void lines.push(line));
  vi.useFakeTimers({ now: Date.parse('2026-12-25T12:00:00Z'), toFake: ['Date'] });
  const workspaceId = randomUUID(); // the lines are counted per workspace
  const OWN = ['workspace', 'model', randomUUID()].join('-');
  world.state = state({ workspaceId, endpoint: 'fake', workspaceKey: OWN });
  const { deps } = depsWith([]);
  let next = new EndpointTrouble('rate_limited', 429, undefined, {
    retryAfterMs: 45_000,
    headers: { 'x-ratelimit-limit-requests': '400', 'x-ratelimit-reset-requests': '6m0s' },
  });
  const troubled = failingWith(deps, () => next);
  const fail = () => caught(callModel(troubled, { ...call, workspaceId }));
  try {
    for (let i = 0; i < 40; i++) await fail(); // a burst: one line
    vi.setSystemTime(Date.parse('2026-12-25T12:00:29.999Z'));
    await fail();
    expect(lines).toHaveLength(1);
    next = new EndpointTrouble('server', 503); // another error gets its line at once
    await fail();
    next = new EndpointTrouble('rate_limited', 429);
    vi.setSystemTime(Date.parse('2026-12-25T12:00:30Z'));
    await fail();
  } finally {
    vi.useRealTimers();
  }
  const line = {
    level: 'warn',
    time: expect.any(String),
    message: 'A model call failed at its endpoint',
    workspaceId,
    endpoint: 'fake',
    jobKind: 'extract',
  };
  expect(lines.map((text) => JSON.parse(text))).toEqual([
    {
      ...line,
      kind: 'rate_limited',
      status: 429,
      retryAfterSeconds: 45,
      rateLimits: { 'x-ratelimit-limit-requests': '400', 'x-ratelimit-reset-requests': '6m0s' },
      failedSinceLastLine: 0,
    },
    {
      ...line,
      kind: 'server',
      status: 503,
      retryAfterSeconds: null,
      rateLimits: {},
      failedSinceLastLine: 0,
    },
    {
      ...line,
      kind: 'rate_limited',
      status: 429,
      retryAfterSeconds: null,
      rateLimits: {},
      failedSinceLastLine: 40,
    },
  ]);
  for (const secret of [PROMPT, OWN, SERVER]) expect(lines.join('')).not.toContain(secret);
});

// DEV-13721: with several calls out at once the chain is told when a failed call went out, so
// calls that fail together count once. With one call at a time (above) that is when it failed.
it('with LOOP_CONCURRENCY above 1 it tells the chain when the failed call went out', async () => {
  const { deps } = depsWith([{ fail: 'server' }]);
  const several = { ...deps, env: { ...env, LOOP_CONCURRENCY: 4 } } as LoopDeps;
  expect(await caught(callModel(several, call))).toMatchObject({ reason: 'endpoint' });
  expect(world.outcomes).toEqual([
    ['fake', W, false, expect.any(Date), expect.any(Date), undefined],
  ]);
  const [, , , failedAt, startedAt] = world.outcomes[0] as [string, string, boolean, Date, Date];
  expect(startedAt.getTime()).toBeLessThanOrEqual(failedAt.getTime());
});

// B6 of the whole-feature review: a timeout was never counted, so the cap could not see a source
// whose window always runs past the timeout and is sent again on every tick.
it('counts the estimate a timeout carries and still waits for the endpoint; a refused connection counts nothing', async () => {
  const estimate = { inputTokens: 9, cachedTokens: 0, outputTokens: 2_000 };
  const { deps } = depsWith([]);
  let next: EndpointTrouble = new EndpointTrouble('timeout', null, estimate);
  const troubled = {
    ...deps,
    provider: () => ({
      complete: async () => {
        throw next;
      },
    }),
  } as unknown as LoopDeps;
  // The wait carries the kind of trouble: only a timeout may cost an extraction an attempt.
  expect(await caught(callModel(troubled, call))).toMatchObject({
    reason: 'endpoint',
    trouble: 'timeout',
  });
  expect(world.usage).toEqual([
    {
      workspaceId: W,
      jobKind: 'extract',
      endpoint: 'fake',
      model: 'm', // the entry's: there is no answer to name one
      charsRead: PROMPT.length,
      usage: estimate,
      batch: false,
    },
  ]);
  expect(world.outcomes).toEqual([failed()]);
  // The usage row alone, then the pause: a timeout says the endpoint is in trouble, so nothing is lifted.
  expect(sqlText()).toEqual([
    "update loop_settings set paused_reason = 'endpoint', endpoint_failed_at = now(), updated_at = now() where workspace_id = $1 and paused_reason is distinct from 'endpoint'",
  ]);
  expect(world.transactions).toBe(2);

  next = new EndpointTrouble('network', null);
  expect(await caught(callModel(troubled, call))).toMatchObject({
    reason: 'endpoint',
    trouble: 'network',
  });
  expect(world.usage).toHaveLength(1);
  expect(world.outcomes).toEqual([failed(), failed()]);
});

// Loop task 50, from the third review: a 504 or a 408 was counted at the timeout's estimate and
// waited as `server` trouble, so the retire rule of a timeout never reached it.
it('waits as on a timeout for any trouble counted at the timeout estimate, and keeps the kind of the rest', async () => {
  const estimate = { inputTokens: 9, cachedTokens: 0, outputTokens: 2_000 };
  const { deps } = depsWith([]);
  let next = new EndpointTrouble('server', 504, estimate);
  const troubled = {
    ...deps,
    provider: () => ({
      complete: async () => {
        throw next;
      },
    }),
  } as unknown as LoopDeps;
  for (const [trouble, wait] of [
    [new EndpointTrouble('server', 504, estimate), 'timeout'],
    [new EndpointTrouble('server', 408, estimate), 'timeout'],
    [new EndpointTrouble('network', null, estimate), 'timeout'], // a body cut off after a 200
    [new EndpointTrouble('server', 504), 'server'], // no estimate: not counted, not a timeout
    [new EndpointTrouble('server', 503), 'server'],
    [new EndpointTrouble('rate_limited', 429), 'rate_limited'],
  ] as const) {
    next = trouble;
    expect(await caught(callModel(troubled, call))).toMatchObject({
      reason: 'endpoint',
      trouble: wait,
    });
  }
  expect(world.usage).toHaveLength(3); // the three with an estimate were counted
});

// DEV-32620: the check of the access rules may have an endpoint of its own, and shares nothing with
// the loop's: neither its calls nor its pause.
it('sends the access rules alone to MODEL_ACCESS_RULES, and leaves the pause of the loop alone', async () => {
  const [fakeEntry] = env.MODEL_ENDPOINTS as [ModelEndpoint];
  const rules = { ...fakeEntry, name: 'rules', keyEnv: 'LOOP_TEST_RULES_KEY' };
  const RULES_KEY = ['rules', 'model', randomUUID()].join('-');
  vi.stubEnv('LOOP_TEST_RULES_KEY', RULES_KEY);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  const { deps } = depsWith([
    { answer: { items: [] } },
    { answer: { items: [] } },
    { answer: { items: 'no' } },
    { fail: 'server' },
  ]);
  const named = {
    ...deps,
    env: { ...env, MODEL_ENDPOINTS: [fakeEntry, rules], MODEL_ACCESS_RULES: ['rules'] },
  } as LoopDeps;
  await callModel(named, call); // an extraction: the default chain, as before
  expect(asked).toMatchObject([{ endpoint: 'fake', key: SERVER }]);
  expect(sqlText()).toHaveLength(1); // its answer lifts a pause

  const access = { ...call, jobKind: 'access' as const };
  world.statements = [];
  const checked = await assertCanCall(named, W, { jobKind: 'access' });
  await callModel(named, { ...access, checked });
  expect(await caught(callModel(named, access))).toMatchObject({ kind: 'wrong_shape' });
  expect(await caught(callModel(named, access))).toMatchObject({ reason: 'endpoint' });
  vi.stubEnv('LOOP_TEST_RULES_KEY', ''); // and never the default chain in its place
  expect(await caught(callModel(named, access))).toMatchObject({ reason: 'no_endpoint' });
  expect(asked.slice(1)).toMatchObject(Array(3).fill({ endpoint: 'rules', key: RULES_KEY }));
  expect(world.usage).toMatchObject([
    { jobKind: 'extract', endpoint: 'fake' },
    { jobKind: 'access', endpoint: 'rules' },
    { jobKind: 'access', endpoint: 'rules' },
  ]);
  expect(sqlText()).toEqual([]); // no pause set, and none lifted

  // One that chose an entry for learning, on the server's key, is checked by the measured model too.
  vi.stubEnv('LOOP_TEST_RULES_KEY', RULES_KEY);
  world.state = state({ endpoint: 'fake' });
  asked = [];
  await callModel(named, access);
  await callModel(named, call);
  expect(asked).toMatchObject([{ endpoint: 'rules' }, { endpoint: 'fake' }]);
  world.statements = [];

  // With two names a call says which it is for, and with one of them down none is made.
  const two = { ...rules, name: 'rules-2', keyEnv: 'LOOP_TEST_RULES_2_KEY' };
  const MODEL_ENDPOINTS = [fakeEntry, rules, two];
  const both = { ...named, env: { ...named.env, MODEL_ENDPOINTS } } as LoopDeps;
  both.env.MODEL_ACCESS_RULES = ['rules', 'rules-2'];
  asked = [];
  expect(await caught(assertCanCall(both, W, { jobKind: 'access' }))).toMatchObject({
    reason: 'no_endpoint', // the second has no key
  });
  vi.stubEnv('LOOP_TEST_RULES_2_KEY', 'k2');
  expect(await assertCanCall(both, W, { jobKind: 'access' })).toMatchObject({ endpoint: 'rules' });
  await callModel(both, { ...access, endpoint: 'rules-2' });
  await callModel(both, { ...access, endpoint: 'rules' });
  await callModel(both, call);
  expect(asked).toMatchObject(['rules-2', 'rules', 'fake'].map((endpoint) => ({ endpoint })));
  world.statements = [];

  // One with a key of its own keeps its model for this as well.
  const OWN = ['workspace', 'model', randomUUID()].join('-');
  world.state = state({ endpoint: 'fake', workspaceKey: OWN });
  asked = [];
  await callModel(named, access);
  expect(asked).toMatchObject([{ endpoint: 'fake', key: OWN }]);
  expect(sqlText()).toHaveLength(1);
});

// DEV-32619: the quick look at old memories, in front of the models that decide (access-rules/quick.ts).
it('sends a quick look to a model of its own, and stops nothing else when that one fails', async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  const [fakeEntry] = env.MODEL_ENDPOINTS as [ModelEndpoint];
  const thinks = (name: string): ModelEndpoint => ({
    ...fakeEntry,
    name,
    timeoutMs: 600_000,
    body: { reasoning_effort: 'high', max_tokens: 60_000, temperature: 0 },
  });
  const { deps } = depsWith([
    ...Array.from({ length: 4 }, () => ({ answer: { items: [] } })),
    { fail: 'server' as const },
  ]);
  const sent: ModelEndpoint[] = [];
  const named = (MODEL_ACCESS_QUICK?: string) =>
    ({
      ...deps,
      env: {
        ...env,
        MODEL_ENDPOINTS: [fakeEntry, thinks('rules'), thinks('rules-2'), thinks('swift')],
        MODEL_ACCESS_RULES: ['rules', 'rules-2'],
        MODEL_ACCESS_QUICK,
      },
      provider: (endpoint: ModelEndpoint, key: string) => {
        sent.push(endpoint);
        return deps.provider(endpoint, key);
      },
    }) as LoopDeps;
  const quick = { ...call, jobKind: 'access' as const, quick: true as const };

  // The first of the models that decide, with thinking off.
  await callModel(named(), quick);
  // The one the server names, as its entry says.
  await callModel(named('swift'), quick);
  // A workspace with a key of its own keeps its model, with thinking off.
  const OWN = ['workspace', 'model', randomUUID()].join('-');
  world.state = state({ endpoint: 'rules-2', workspaceKey: OWN });
  await callModel(named('swift'), quick);
  expect(asked).toMatchObject([
    { endpoint: 'rules', key: SERVER },
    { endpoint: 'swift', key: SERVER },
    { endpoint: 'rules-2', key: OWN },
  ]);
  const off = { reasoning_effort: 'none', temperature: 0 };
  expect(sent.map(({ body }) => body)).toEqual([off, thinks('swift').body, off]);
  expect(sent.map(({ timeoutMs }) => timeoutMs)).toEqual([undefined, 600_000, undefined]);
  // Without fields that say how it thinks, an entry is as it was.
  world.state = state({ endpoint: 'fake', workspaceKey: OWN });
  await callModel(named(), quick);
  expect(sent[3]).toEqual({ ...fakeEntry, body: {} });

  // Each is counted, for the month's budget. None lifts the pause of learning, and its trouble sets
  // none, not even where both have the workspace's own model.
  expect(world.usage).toMatchObject(
    ['rules', 'swift', 'rules-2', 'fake'].map((endpoint) => ({ jobKind: 'access', endpoint })),
  );
  expect(await caught(callModel(named(), quick))).toMatchObject({ reason: 'endpoint' });
  world.state = state();
  vi.stubEnv('LOOP_TEST_CALL_KEY', '');
  expect(await caught(callModel(named(), quick))).toMatchObject({ reason: 'no_endpoint' });
  expect(sqlText()).toEqual([]);
  // Nor does it rest the same entry for the calls that decide.
  expect(world.outcomes.map(([name, , ok]) => [name, ok])).toEqual([
    ['rules (quick look)', true],
    ['swift (quick look)', true],
    ['rules-2 (quick look)', true],
    ['fake (quick look)', true],
    ['fake (quick look)', false],
  ]);
  world.overCap = true;
  expect(await caught(callModel(named(), quick))).toMatchObject({ reason: 'cap' });
});

it('waits with no_endpoint when no entry has a key, and calls no model', async () => {
  vi.stubEnv('LOOP_TEST_CALL_KEY', '');
  const { deps, fake } = depsWith([]);
  expect(await caught(callModel(deps, call))).toMatchObject({
    name: 'LoopWait',
    reason: 'no_endpoint',
  });
  expect(fake.calls).toEqual([]);
  expect(sqlText()).toHaveLength(1); // paused for an endpoint
});

it('waits and writes nothing when the loop went off since the job started', async () => {
  world.state = null;
  const { deps, fake } = depsWith([]);
  expect(await caught(callModel(deps, call))).toMatchObject({
    name: 'LoopWait',
    reason: 'no_endpoint',
  });
  expect([fake.calls.length, world.transactions]).toEqual([0, 0]);
});

it('checks the cap before it picks an endpoint', async () => {
  world.overCap = true;
  const { deps, fake } = depsWith([]);
  expect(await caught(callModel(deps, call))).toMatchObject({ name: 'LoopWait', reason: 'cap' });
  expect([fake.calls.length, world.transactions]).toEqual([0, 0]);
});

// DEV-16060: a job checks before it reads a source, so a call it then makes does not check the cap
// again. It still reads the loop's state again: switched off since the check, nothing is sent.
it('checks the cap once for a call whose caller checked first, and still sees the loop go off', async () => {
  const { deps, fake } = depsWith([{ answer: { items: [] } }]);
  const checked = await assertCanCall(deps, W);
  expect(await callModel(deps, { ...call, checked })).toEqual({ items: [] });
  expect(world.capChecks).toBe(1);
  expect(world.loads).toEqual([false, false]); // the check's state, and the call's own
  expect(world.usage).toHaveLength(1);

  world.capChecks = 0;
  const again = await assertCanCall(deps, W);
  world.state = null; // switched off between the check and the call
  expect(await caught(callModel(deps, { ...call, checked: again }))).toMatchObject({
    name: 'LoopWait',
    reason: 'no_endpoint',
  });
  expect(world.capChecks).toBe(1);
  expect(fake.calls).toHaveLength(1); // the first call only

  // Without what the check answered, the call checks the cap itself.
  world.state = state();
  world.capChecks = 0;
  fake.script([{ answer: { items: [] } }]);
  await callModel(deps, call);
  expect(world.capChecks).toBe(1);
});

// DEV-17157: each read of the state is a transaction. A checked call reads it again once, with the
// workspace's own key in that same read, and one checked just now reads only the key.
it('reads the state again once for a checked call, with the key in that same read', async () => {
  const OWN = ['workspace', 'model', randomUUID()].join('-');
  world.state = state({ endpoint: 'fake', workspaceKey: OWN });
  const { deps } = depsWith([{ answer: { items: [] } }, { answer: { items: [] } }]);
  const checked = await assertCanCall(deps, W);
  world.loads = [];
  await callModel(deps, { ...call, checked });
  expect(world.loads).toEqual([true]);
  // Checked just now, nothing read since: only the key is read.
  world.loads = [];
  await callModel(deps, { ...call, checked, recheck: false });
  expect(world.loads).toEqual([true]);
  expect(asked.map((a) => a.key)).toEqual([OWN, OWN]);

  // No key of its own: a call checked just now reads nothing, and one checked before a read reads
  // the state again without a key.
  world.state = state();
  const { deps: plain } = depsWith([{ answer: { items: [] } }, { answer: { items: [] } }]);
  const unkeyed = await assertCanCall(plain, W);
  world.loads = [];
  await callModel(plain, { ...call, checked: unkeyed, recheck: false });
  expect(world.loads).toEqual([]);
  await callModel(plain, { ...call, checked: unkeyed });
  expect(world.loads).toEqual([false]);
  expect(world.capChecks).toBe(2); // the two assertCanCall above, and none at a call
});

it('sends the key of the workspace only to the endpoint the workspace chose', async () => {
  const OWN = ['workspace', 'model', randomUUID()].join('-');
  world.state = state({ endpoint: 'fake', workspaceKey: OWN });
  const { deps } = depsWith([]);
  await callModel(deps, call);
  world.state = state({ endpoint: null, workspaceKey: OWN });
  await callModel(deps, call);
  expect(asked.map((a) => a.key)).toEqual([OWN, SERVER]);
});

it('puts nothing of the prompt or the answer in a thrown message', async () => {
  const { deps } = depsWith([{ answer: { items: ANSWER } }, { text: ANSWER }, { fail: 'server' }]);
  for (let i = 0; i < 3; i++) {
    const error = (await caught(callModel(deps, call))) as Error;
    const all = `${error.message} ${JSON.stringify({ ...error })} ${error.stack}`;
    expect(all).not.toContain(PROMPT);
    expect(all).not.toContain(ANSWER);
  }
});

// DEV-35567: a job kind may have an entry of its own in front of the default chain.
it("sends a kind MODEL_BY_KIND names to its entry on the server's key and counts it there, and every other kind to the chain", async () => {
  const [fakeEntry] = env.MODEL_ENDPOINTS as [ModelEndpoint];
  const small = { ...fakeEntry, name: 'small', keyEnv: 'LOOP_TEST_SMALL_KEY' };
  const SMALL_KEY = ['small', 'model', randomUUID()].join('-');
  vi.stubEnv('LOOP_TEST_SMALL_KEY', SMALL_KEY);
  const { deps } = depsWith(Array(4).fill({ answer: { items: [] } }));
  const named = {
    ...deps,
    env: { ...env, MODEL_ENDPOINTS: [fakeEntry, small], MODEL_BY_KIND: { dream: 'small' } },
  } as LoopDeps;
  const dream = { ...call, jobKind: 'dream' as const };

  await callModel(named, dream);
  await callModel(named, call);
  // A workspace that chose its entry keeps it for the kind too.
  world.state = state({ endpoint: 'fake' });
  await callModel(named, dream);
  // The kind's entry without its key: the chain takes the call, and nothing waits.
  world.state = state();
  vi.stubEnv('LOOP_TEST_SMALL_KEY', '');
  await callModel(named, dream);

  expect(asked).toMatchObject([
    { endpoint: 'small', key: SMALL_KEY },
    { endpoint: 'fake', key: SERVER },
    { endpoint: 'fake', key: SERVER },
    { endpoint: 'fake', key: SERVER },
  ]);
  expect(world.usage).toMatchObject([
    { jobKind: 'dream', endpoint: 'small' },
    { jobKind: 'extract', endpoint: 'fake' },
    { jobKind: 'dream', endpoint: 'fake' },
    { jobKind: 'dream', endpoint: 'fake' },
  ]);
});
