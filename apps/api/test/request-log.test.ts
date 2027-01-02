import type { Db } from '@onebrain/db';
import { DomainError } from '@onebrain/domain';
import { afterEach, beforeEach, expect, it, type MockInstance, vi } from 'vitest';
import { testCaller } from '../../../packages/domain/test/helpers.ts';
import { createApp } from '../src/app.ts';
import { authed, ID, testApp, testCtx, W } from './helpers.ts';

// DEV-16069: a request that took 2 s or more, or answered 5xx, leaves one log line with its route
// pattern, status, time, via and request id, and nothing of its content.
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

/** Every line the request log printed, as written. */
const requestLines = () =>
  [...printed.mock.calls, ...failed.mock.calls]
    .map(([line]) => String(line))
    .filter((line) => line.includes('"Slow or failed request"'));

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

it('logs a request that took 2 s or more with its route pattern, status and time, never its path', async () => {
  const app = testApp(async () => {
    await sleep(2_100);
    throw new DomainError('unauthorized', 'Invalid token');
  });
  const response = await app.request(`${W}/memories/${ID}`, { headers: authed });
  expect(response.status).toBe(401);

  const [text, ...more] = requestLines();
  expect(more).toEqual([]);
  // The workspace slug and the id are in the path, not in the line.
  expect(text).not.toContain('kenso');
  expect(text).not.toContain(ID);
  const line = JSON.parse(String(text));
  expect(line).toEqual({
    level: 'warn',
    time: expect.any(String),
    message: 'Slow or failed request',
    method: 'GET',
    route: '/v1/workspaces/{workspace}/memories/{id}',
    status: 401,
    ms: expect.any(Number),
  });
  expect(line.ms).toBeGreaterThanOrEqual(2_000);
});

it("logs a 5xx at once, with the caller's via and request id", async () => {
  const caller = testCaller({ via: 'cli' });
  // A database that fails every transaction: the route answers 500.
  const db = {
    transaction: async () => {
      throw new Error('connection refused');
    },
  } as unknown as Db;
  const app = createApp({ ctx: testCtx(db), authenticate: async () => caller });
  const response = await app.request(`${W}/memories/${ID}`, { headers: authed });
  expect(response.status).toBe(500);

  const [text, ...more] = requestLines();
  expect(more).toEqual([]);
  expect(text).not.toContain('kenso');
  const line = JSON.parse(String(text));
  expect(line).toEqual({
    level: 'warn',
    time: expect.any(String),
    message: 'Slow or failed request',
    method: 'GET',
    route: '/v1/workspaces/{workspace}/memories/{id}',
    status: 500,
    ms: expect.any(Number),
    via: 'cli',
    requestId: caller.requestId,
  });
  expect(line.ms).toBeLessThan(2_000);
});

it('logs nothing for a quick answer under 500', async () => {
  const app = testApp();
  expect((await app.request('/.well-known/oauth-protected-resource')).status).toBe(200);
  expect((await app.request(`${W}/memories/${ID}`)).status).toBe(401); // no bearer
  expect(requestLines()).toEqual([]);
});
