// AMEM-161: the routes to the coding agents. Who may call and what goes over is the domain's
// (packages/domain/test/coding-agents); here is what the API adds: one route for each operation, its
// status, the way in, and that a call that waits for them keeps nobody else out.
import type { Caller } from '@onebrain/db';
import { AGENT_OPERATIONS } from '@onebrain/domain';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import {
  type FakeBridge,
  fine,
  refusal,
  startFakeBridge,
} from '../../../packages/domain/test/coding-agents/fake-bridge.ts';
import { testCaller } from '../../../packages/domain/test/helpers.ts';
import { createApp, openApiInfo } from '../src/app.ts';
import { AWAY_BACK_MS, GATE_WAIT_MS } from '../src/gate.ts';
import { authed, ID, send, testApp, testCtx, W } from './helpers.ts';

const OTHER = '00000000-0000-4000-8000-000000000001';

let fake: FakeBridge;
let lines: string[] = [];

beforeAll(async () => {
  fake = await startFakeBridge();
});
afterAll(() => fake?.stop());
beforeEach(() => {
  fake.calls.length = 0;
  fake.answer(fine({}));
  lines = [];
  for (const method of ['log', 'warn', 'error'] as const) {
    vi.spyOn(console, method).mockImplementation((line) => void lines.push(String(line)));
  }
});
afterEach(() => vi.restoreAllMocks());

/** An app with the coding agents of `kenso`, for a caller who may do everything with them. */
function appWith(env: object = {}, who: Partial<Caller> = {}) {
  const ctx = testCtx();
  const set = {
    CODING_AGENTS_URL: fake.url,
    CODING_AGENTS_KEY: ['route', 'test', 'key'].join('-'),
    CODING_AGENTS_WORKSPACE: ID,
  };
  ctx.env = { ...ctx.env, ...set, ...env };
  return createApp({
    ctx,
    authenticate: async (_ctx, _bearer, _slug, via) =>
      testCaller({
        email: 'ed@test',
        workspaceId: ID,
        scopes: ['agents:read', 'agents:control', 'agents:admin'],
        ...(via ? { via } : {}),
        ...who,
      }),
  });
}
const post = (app: ReturnType<typeof appWith>, op: string, body: unknown = {}, headers = {}) =>
  send(app, ['POST', `${W}/coding-agents/${op}`, body], { ...authed, ...headers });
const codeOf = async (response: Response) =>
  ((await response.json()) as { error?: { code: string } }).error?.code;

it('has one described route for each operation, with its input and what its answer has', () => {
  const { paths = {} } = testApp().getOpenAPI31Document(openApiInfo) as {
    paths?: Record<string, { post?: Record<string, unknown> }>;
  };
  const all = Object.keys(paths).filter((path) => path.includes('/coding-agents/'));
  // The one that is no operation: the thread as it happens (coding-agents-stream.test.ts).
  const found = all.filter((path) => !path.endsWith('/coding-agents/{id}/stream'));
  expect(all).toHaveLength(found.length + 1);
  const route = (op: string) => `/v1/workspaces/{workspace}/coding-agents/${op}`;
  expect(found).toEqual(AGENT_OPERATIONS.map(({ op }) => route(op)));
  for (const { op, help, scope, input, answer } of AGENT_OPERATIONS) {
    const said = JSON.stringify(paths[route(op)]?.post);
    for (const words of [help, scope, ...Object.keys(input.shape), ...Object.keys(answer)]) {
      expect(said, op).toContain(words);
    }
  }
  const ids = found.map((path) => paths[path]?.post?.operationId);
  expect(ids).toContain('codingAgentsSkillInvoke');
  expect(new Set(ids).size).toBe(ids.length);
});

it('answers 404 where there are no coding agents, whatever is asked', async () => {
  const none = appWith({ CODING_AGENTS_URL: undefined });
  const elsewhere = appWith({}, { workspaceId: OTHER });
  for (const { op } of AGENT_OPERATIONS) {
    const response = await post(none, op, { nobody_has_this: 1 });
    expect([op, response.status, await codeOf(response)]).toEqual([op, 404, 'not_found']);
  }
  expect((await post(elsewhere, 'list')).status).toBe(404);
  expect((await post(appWith(), 'nothing')).status).toBe(404);
  expect(fake.calls).toEqual([]);
});

it('says the scope that is missing before it reads what was sent, and then what is wrong with it', async () => {
  const wrong = { nobody_has_this: 1 };
  const refused = await post(appWith({}, { scopes: ['agents:read'] }), 'stop', wrong);
  expect([refused.status, await codeOf(refused)]).toEqual([403, 'insufficient_scope']);
  const invalid = await post(appWith(), 'stop', wrong);
  expect([invalid.status, await codeOf(invalid)]).toEqual([400, 'invalid_request']);
  expect(fake.calls).toEqual([]);
});

it('passes the answer on, needs no body where nothing has to be said, and names the way in', async () => {
  const app = appWith();
  fake.answer(fine({ chats: [], next: null, later: 1 }));
  const response = await app.request(`${W}/coding-agents/list`, {
    method: 'POST',
    headers: authed,
  });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ v: 1, chats: [], next: null, later: 1 });
  await post(app, 'list', { mine: true }, { 'X-OneBrain-Via': 'cli' });
  await post(app, 'list', {}, { 'X-OneBrain-Via': 'ui' });
  expect(fake.calls.map(({ body }) => [body.args, body.caller.surface])).toEqual([
    [{}, 'system'],
    [{ mine: true }, 'cli'],
    [{}, 'system'],
  ]);
});

it('passes on the chat an agent calls from, and refuses what is none', async () => {
  const app = appWith();
  await post(app, 'list', {}, { 'X-OneBrain-Agent-Chat': '261229-ab2yz9' });
  await post(app, 'list');
  expect(fake.calls.map(({ body }) => body.caller.chat)).toEqual(['261229-ab2yz9', null]);
  const refused = await post(app, 'list', {}, { 'X-OneBrain-Agent-Chat': 'my chat' });
  expect([refused.status, await codeOf(refused)]).toEqual([400, 'invalid_request']);
  expect(fake.calls).toHaveLength(2);
});

it('answers each refusal with its status, and never invites a second try of what may have been done', async () => {
  const app = appWith();
  for (const [code, status] of [
    ['conflict', 409],
    ['stale_cursor', 410],
    ['limit_exceeded', 429],
    ['unavailable', 503],
  ] as const) {
    fake.answer(refusal(code === 'unavailable' ? 502 : status, code, 'max_children is 3'));
    const response = await post(app, 'events', { id: '261230-k3f9qa' });
    expect([response.status, response.headers.get('Retry-After')]).toEqual([status, null]);
    expect(await response.json()).toEqual({ error: { code, message: 'max_children is 3' } });
  }
});

it('ends a look whose client left, and answers in the time `onebrain mcp` gives a tool', async () => {
  const client = new AbortController();
  fake.answer(() => client.abort());
  const response = await appWith().request(`${W}/coding-agents/list`, {
    method: 'POST',
    headers: authed,
    signal: client.signal,
  });
  expect(response.status).toBe(499);
  // The slowest: a wait for the first slot, theirs, and one for the slot to write the event with.
  const slowest = Math.max(...AGENT_OPERATIONS.map(({ limitMs }) => limitMs));
  expect(GATE_WAIT_MS + slowest + AWAY_BACK_MS).toBeLessThan(55_000);
});

it('holds no slot while it waits for them, and no slow request of ours is logged for it', async () => {
  const app = appWith({ API_MAX_IN_FLIGHT: 1 });
  let answer = () => {};
  const asked = new Promise<void>((resolve) => {
    fake.answer((res) => {
      answer = () => void res.end(JSON.stringify({ v: 1, ok: true, result: { late: true } }));
      resolve();
    });
  });
  const waiting = post(app, 'wait', { id: '261230-k3f9qa', timeout: 45 });
  await asked;
  fake.answer(fine({ late: false }));
  // Two at once through a gate of one: each takes the slot, gives it back and gets it again.
  const others = await Promise.all([post(app, 'list'), post(app, 'list')]);
  expect(others.map(({ status }) => status)).toEqual([200, 200]);
  await new Promise((resolve) => setTimeout(resolve, 2_100)); // over SLOW_MS
  answer();
  expect(await (await waiting).json()).toEqual({ v: 1, late: true });
  expect(lines.filter((line) => line.includes('Slow or failed request'))).toEqual([]);
  // And the slot is free after it.
  expect((await post(app, 'list')).status).toBe(200);
});
