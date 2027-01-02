import { randomUUID } from 'node:crypto';
import { loadEnv } from '@onebrain/core';
import type { Caller } from '@onebrain/db';
import { type Ctx, DomainError } from '@onebrain/domain';
import type { Context } from 'hono';
import { describe, expect, it, vi } from 'vitest';
import { testCaller } from '../../../packages/domain/test/helpers.ts';
import {
  addressKey,
  checkRate,
  checkSessionRate,
  LIMITED_TOOLS,
  routeKey,
} from '../src/rate-limit.ts';
import type { AppEnv } from '../src/routes/shared.ts';
import type { Json } from './acceptance/helpers.ts';
import { send, testApp, testCtx, W } from './helpers.ts';

// recordRateLimited writes to a database; here it notes what it was given. remember and search
// stand in for the domain, so no MCP call below reaches a database: each throws not_implemented.
const noted = vi.hoisted(() => [] as { caller: unknown; detail: unknown }[]);
const searched = vi.hoisted(() => [] as unknown[]);
vi.mock('@onebrain/domain', async (importOriginal) => {
  const real = await importOriginal<Record<string, unknown>>();
  const RealError = real.DomainError as new (code: string, message: string) => Error;
  const standIn = async () => {
    throw new RealError('not_implemented', 'A stand-in for the domain call');
  };
  return {
    ...real,
    recordRateLimited: async (_db: unknown, caller: unknown, detail: unknown) => {
      noted.push({ caller, detail });
    },
    remember: standIn,
    search: async (_ctx: unknown, _caller: unknown, input: unknown) => {
      searched.push(input);
      return standIn();
    },
  };
});

const base = testCtx();
/** A context with these limits a minute. */
const limits = (writes: number, searches: number): Ctx => ({
  ...base,
  env: {
    ...base.env,
    RATE_LIMIT_WRITES_PER_MINUTE: writes,
    RATE_LIMIT_SEARCHES_PER_MINUTE: searches,
  },
});
/** An agent key's caller with a key id of its own, so no count carries over between tests. */
const keyCaller = (): Caller =>
  testCaller({
    kind: 'agent',
    keyId: randomUUID().replaceAll('-', '').slice(0, 12),
    ownerPrincipalId: randomUUID(),
  });
const T0 = Date.parse('2026-11-15T10:00:00.000Z');
/** What a promise rejects with, or null. */
const refusal = (promise: Promise<void>): Promise<unknown> =>
  promise.then(
    () => null,
    (error: unknown) => error,
  );

describe('checkRate', () => {
  it('lets an agent key make RATE_LIMIT_WRITES_PER_MINUTE writes in a window and refuses the next with the seconds left', async () => {
    const ctx = limits(3, 5);
    const key = keyCaller();
    for (let i = 0; i < 3; i++) await checkRate(ctx, key, 'write', T0 + i * 1000);
    const refused = await refusal(checkRate(ctx, key, 'write', T0 + 18_000));
    expect(refused).toBeInstanceOf(DomainError);
    expect(refused).toMatchObject({
      code: 'too_many_requests',
      message: 'This key is over its limit of 3 writes a minute. Try again in 42 seconds.',
      extra: { kind: 'write', limit: 3, retryAfterSeconds: 42 },
    });
  });

  it('opens a new window 60 seconds after the first counted call, and says 1 second at the end of one', async () => {
    const ctx = limits(3, 5);
    const key = keyCaller();
    for (let i = 0; i < 3; i++) await checkRate(ctx, key, 'write', T0);
    expect(await refusal(checkRate(ctx, key, 'write', T0 + 59_999))).toMatchObject({
      message: 'This key is over its limit of 3 writes a minute. Try again in 1 second.',
      extra: { retryAfterSeconds: 1 },
    });
    // The window closes 60 seconds after it opened: three more pass, the fourth waits a minute.
    for (let i = 0; i < 3; i++) await checkRate(ctx, key, 'write', T0 + 60_000);
    expect(await refusal(checkRate(ctx, key, 'write', T0 + 60_000))).toMatchObject({
      extra: { retryAfterSeconds: 60 },
    });
  });

  it('counts writes and searches apart, each with its own limit, and each key apart', async () => {
    const ctx = limits(3, 5);
    const key = keyCaller();
    for (let i = 0; i < 3; i++) await checkRate(ctx, key, 'write', T0);
    for (let i = 0; i < 5; i++) await checkRate(ctx, key, 'search', T0);
    expect(await refusal(checkRate(ctx, key, 'search', T0))).toMatchObject({
      code: 'too_many_requests',
      message: 'This key is over its limit of 5 searches a minute. Try again in 60 seconds.',
      extra: { kind: 'search', limit: 5, retryAfterSeconds: 60 },
    });
    // A second key of the same agent has a count of its own.
    expect(
      await refusal(checkRate(ctx, { ...key, keyId: keyCaller().keyId }, 'write', T0)),
    ).toBeNull();
  });

  it('limits a person through MCP per person and workspace, and never a person on REST or in the CLI', async () => {
    const ctx = limits(3, 5);
    const person = testCaller({ via: 'mcp' });
    for (let i = 0; i < 3; i++) await checkRate(ctx, person, 'write', T0);
    expect(await refusal(checkRate(ctx, person, 'write', T0))).toMatchObject({
      code: 'too_many_requests',
      message: 'You are over your limit of 3 writes a minute through MCP. Try again in 60 seconds.',
      extra: { kind: 'write', limit: 3, retryAfterSeconds: 60 },
    });
    // The same person in another workspace has a count of their own.
    expect(
      await refusal(checkRate(ctx, { ...person, workspaceId: randomUUID() }, 'write', T0)),
    ).toBeNull();
    // On REST and in the CLI nobody without a key is counted, this person included.
    for (const via of ['rest', 'cli']) {
      for (const caller of [{ ...person, via }, testCaller({ via })]) {
        for (let i = 0; i < 10; i++) await checkRate(ctx, caller, 'write', T0);
      }
    }
  });

  it('counts every question of a batch, and refuses a batch that would pass the limit whole, counting none of it', async () => {
    const ctx = limits(3, 5);
    const key = keyCaller();
    await checkRate(ctx, key, 'search', T0, 3);
    expect(await refusal(checkRate(ctx, key, 'search', T0 + 18_000, 3))).toMatchObject({
      code: 'too_many_requests',
      message:
        'These 3 searches would put this key over its limit of 5 searches a minute (2 left), so none ran. Send fewer at once, or try again in 42 seconds.',
      extra: { kind: 'search', limit: 5, retryAfterSeconds: 42 },
    });
    // The two that were left still are.
    await checkRate(ctx, key, 'search', T0 + 18_000, 2);
    expect(await refusal(checkRate(ctx, key, 'search', T0 + 18_000))).toMatchObject({
      message: 'This key is over its limit of 5 searches a minute. Try again in 42 seconds.',
    });
    // A person through MCP, and a batch larger than the limit itself, in a new window too.
    const person = testCaller({ via: 'mcp' });
    expect(await refusal(checkRate(limits(3, 2), person, 'search', T0, 3))).toMatchObject({
      message:
        'These 3 searches would put you over your limit of 2 searches a minute through MCP (2 left), so none ran. Send fewer at once, or try again in 60 seconds.',
    });
    await checkRate(limits(3, 0), person, 'search', T0, 5); // 0: no limit
  });

  it('records no event and starts no quiet period for a batch refused while places are left', async () => {
    const ctx = limits(3, 5);
    const key = keyCaller();
    noted.length = 0;
    await checkRate(ctx, key, 'search', T0, 3);
    for (let i = 0; i < 3; i++) {
      expect(await refusal(checkRate(ctx, key, 'search', T0 + i, 3))).toMatchObject({
        code: 'too_many_requests',
      });
    }
    expect(noted).toEqual([]);
    // The limit itself, hit right after: recorded, and once.
    await checkRate(ctx, key, 'search', T0 + 10, 2);
    for (let i = 0; i < 3; i++) await refusal(checkRate(ctx, key, 'search', T0 + 11 + i));
    const event = { caller: key, detail: { keyId: key.keyId, kind: 'search', limit: 5 } };
    expect(noted).toEqual([event]);
    // A batch with no place left hits the limit as a single call does.
    const other = keyCaller();
    await checkRate(ctx, other, 'search', T0, 5);
    await refusal(checkRate(ctx, other, 'search', T0 + 1, 3));
    expect(noted).toHaveLength(2);
  });

  it('counts nothing when a limit is 0', async () => {
    const ctx = limits(0, 0);
    const key = keyCaller();
    for (let i = 0; i < 100; i++) {
      await checkRate(ctx, key, 'write', T0);
      await checkRate(ctx, key, 'search', T0);
    }
  });

  it('records key.rate_limited for the first refusal of a subject and kind, then none for 10 minutes', async () => {
    const ctx = limits(3, 5);
    const key = keyCaller();
    const fill = async (at: number) => {
      for (let i = 0; i < 3; i++) await checkRate(ctx, key, 'write', at);
    };
    noted.length = 0;
    await fill(T0);
    for (let i = 0; i < 5; i++) await refusal(checkRate(ctx, key, 'write', T0 + i));
    expect(noted).toEqual([{ caller: key, detail: { keyId: key.keyId, kind: 'write', limit: 3 } }]);
    // Refused again in a window 9 minutes later: still the one event.
    await fill(T0 + 9 * 60_000);
    await refusal(checkRate(ctx, key, 'write', T0 + 9 * 60_000));
    expect(noted).toHaveLength(1);
    // 10 minutes after the first event: one more.
    await fill(T0 + 10 * 60_000);
    await refusal(checkRate(ctx, key, 'write', T0 + 10 * 60_000));
    expect(noted).toHaveLength(2);
    // A person through MCP: the event has no keyId.
    const person = testCaller({ via: 'mcp' });
    for (let i = 0; i < 6; i++) await refusal(checkRate(ctx, person, 'search', T0));
    expect(noted[2]).toEqual({ caller: person, detail: { kind: 'search', limit: 5 } });
  });

  it('reads both limits from settings: 60 and 120 by default, from 0 to 6000', () => {
    expect(loadEnv({}).RATE_LIMIT_WRITES_PER_MINUTE).toBe(60);
    expect(loadEnv({}).RATE_LIMIT_SEARCHES_PER_MINUTE).toBe(120);
    for (const name of ['RATE_LIMIT_WRITES_PER_MINUTE', 'RATE_LIMIT_SEARCHES_PER_MINUTE']) {
      const read = (value: string) => (loadEnv({ [name]: value }) as Record<string, unknown>)[name];
      expect(read('0')).toBe(0);
      expect(read('6000')).toBe(6000);
      expect(() => read('6001')).toThrow(new RegExp(name));
      expect(() => read('-1')).toThrow(new RegExp(name));
    }
  });

  it('names a route by method and pattern, the workspace prefix left off', () => {
    expect(routeKey('post', '/v1/workspaces/:workspace/memories/:id/forget')).toBe(
      'POST memories/{id}/forget',
    );
    expect(routeKey('PUT', '/v1/workspaces/{workspace}/files')).toBe('PUT files');
    expect(routeKey('put', '/v1/me/workspace')).toBe('PUT /v1/me/workspace');
    expect(routeKey('patch', '/v1/workspaces/{workspace}')).toBe(
      'PATCH /v1/workspaces/{workspace}',
    );
  });
});

/** One JSON-RPC call to /mcp on the app, as an MCP client sends it: its result. */
async function mcp(
  app: ReturnType<typeof testApp>,
  method: string,
  params: unknown,
): Promise<Json> {
  const response = await app.request('/mcp', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer test-token',
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  return ((await response.json()) as { result: Json }).result;
}

/** One tool call: the JSON the tool answered with. */
async function tool(app: ReturnType<typeof testApp>, name: string, args: unknown): Promise<Json> {
  const result = await mcp(app, 'tools/call', { name, arguments: args });
  return JSON.parse(result.content[0].text);
}

describe('the REST middleware', () => {
  it('counts a write when it arrives, before its body is checked, and answers the 61st with 429, Retry-After and the error body', async () => {
    const key = keyCaller();
    const app = testApp(async () => key);
    for (let i = 1; i <= 60; i++) {
      const reply = await send(app, ['POST', `${W}/memories`, {}]);
      expect([i, reply.status]).toEqual([i, 400]);
    }
    const refused = await send(app, ['POST', `${W}/memories`, {}]);
    expect(refused.status).toBe(429);
    const body = (await refused.json()) as { error: Record<string, unknown> };
    expect(body.error).toMatchObject({ code: 'too_many_requests', kind: 'write', limit: 60 });
    const retryAfter = Number(refused.headers.get('retry-after'));
    expect(retryAfter).toBeGreaterThanOrEqual(1);
    expect(retryAfter).toBeLessThanOrEqual(60);
    expect(body.error.retryAfterSeconds).toBe(retryAfter);
    // Every write route shares the count.
    expect((await send(app, ['PUT', `${W}/files`, {}])).status).toBe(429);
    expect((await send(app, ['DELETE', `${W}/nodes`])).status).toBe(429);
  });

  it('counts POST search as a search, with its own limit of 120', async () => {
    const key = keyCaller();
    const app = testApp(async () => key);
    for (let i = 1; i <= 120; i++) {
      const reply = await send(app, ['POST', `${W}/search`, {}]);
      expect([i, reply.status]).toEqual([i, 400]);
    }
    const refused = await send(app, ['POST', `${W}/search`, {}]);
    expect(refused.status).toBe(429);
    expect(await refused.json()).toMatchObject({
      error: { code: 'too_many_requests', kind: 'search', limit: 120 },
    });
  });

  it('never counts a GET, nor a person on REST', async () => {
    const key = keyCaller();
    const keyApp = testApp(async () => key);
    for (let i = 0; i < 61; i++) {
      expect((await send(keyApp, ['GET', `${W}/files`])).status).toBe(400);
    }
    const person = testCaller({ via: 'rest' });
    const personApp = testApp(async () => person);
    for (let i = 0; i < 61; i++) {
      expect((await send(personApp, ['POST', `${W}/memories`, {}])).status).toBe(400);
    }
  });
});

describe('the MCP tools', () => {
  it('count remember, write and forget together and search apart, and answer over the limit with the same error object', async () => {
    const person = testCaller({ via: 'mcp' });
    const app = testApp(async () => person);
    for (let i = 0; i < 60; i++) {
      const answer = await tool(app, 'remember', { text: `MCP note ${i}` });
      expect([i, answer.error.code]).toEqual([i, 'not_implemented']);
    }
    const refused = await tool(app, 'remember', { text: 'MCP note 60' });
    expect(refused.error).toMatchObject({
      code: 'too_many_requests',
      kind: 'write',
      limit: 60,
      retryAfterSeconds: expect.any(Number),
    });
    expect(refused.error.message).toMatch(
      /^You are over your limit of 60 writes a minute through MCP\. Try again in \d+ seconds?\.$/,
    );
    // write and forget share the count, and are refused before they reach the domain.
    const write = await tool(app, 'write', { path: 'notes/a.md', body: 'x', baseVersion: 0 });
    expect(write.error.code).toBe('too_many_requests');
    const forgot = await tool(app, 'forget', { id: randomUUID(), reason: 'out of date' });
    expect(forgot.error.code).toBe('too_many_requests');
    // search has a count of its own.
    expect((await tool(app, 'search', { query: 'acme' })).error.code).toBe('not_implemented');
  });

  it('count each question of a search, and run none of a call the limit lies in the middle of', async () => {
    const person = testCaller({ via: 'mcp' });
    const app = testApp(async () => person);
    const ask = (...also: string[]) =>
      tool(app, 'search', { query: 'q', ...(also.length > 0 ? { also } : {}) });
    for (let i = 0; i < 23; i++) await ask('a', 'b', 'c', 'd'); // 115 of 120
    await ask('a', 'b'); // 118
    searched.length = 0;
    const refused = await ask('a', 'b');
    expect(refused.error).toMatchObject({ code: 'too_many_requests', kind: 'search', limit: 120 });
    expect(refused.error.message).toContain('(2 left), so none ran');
    expect(searched).toEqual([]);
    // What was left is still there: two single questions, and not a third.
    expect((await ask()).error.code).toBe('not_implemented');
    expect((await ask()).error.code).toBe('not_implemented');
    expect((await ask()).error.code).toBe('too_many_requests');
  });

  it('maps the five counted tools and those that change something at the coding agents, and leaves read and list uncounted', () => {
    expect(LIMITED_TOOLS).toEqual({
      remember: 'write',
      write: 'write',
      forget: 'write',
      search: 'search',
      move_memories: 'write',
      ...Object.fromEntries(
        `file_add create subagent_create send waiting skill_invoke command_run answer page_answer_stage page_answer_send keys
         interrupt close stop resume configure fork handoff mark_seen settle server_manage account_manage limits webhooks`
          .split(/\s+/)
          .map((name) => [`agent_${name}`, 'write']),
      ),
    });
  });

  it('lets the write tool take a body up to the 8,000,000 ceiling', async () => {
    // Called, not read from tools/list, which leaves write out (DEV-32642).
    const app = testApp();
    const write = (length: number) =>
      mcp(app, 'tools/call', {
        name: 'write',
        arguments: { path: 'notes/a.md', body: 'x'.repeat(length), baseVersion: 0 },
      });
    // At the ceiling the schema lets it through, and putFile holds it to FILE_MAX_BYTES.
    expect(JSON.parse((await write(8_000_000)).content[0].text).error.code).toBe('file_too_large');
    const over = await write(8_000_001);
    expect(over.isError).toBe(true);
    expect(over.content[0].text).toMatch(/Input validation error/);
  });
});

describe('addressKey', () => {
  it('names an IPv6 address by its /64, or by its /56 when asked; IPv4 one by one either way', () => {
    // A /64: the same block written every way, and the next one over.
    expect(addressKey('2001:db8:aa:1::1')).toBe('2001:db8:aa:1::/64');
    expect(addressKey('2001:0DB8:00aa:0001:0:0:0:abcd')).toBe('2001:db8:aa:1::/64');
    expect(addressKey('2001:db8:aa:2::1')).toBe('2001:db8:aa:2::/64');
    // A /56 (the body budget, gate.ts): the 256 /64s of one block are one, the next block another.
    for (const inside of [
      '2001:db8:aa:100::1',
      '2001:db8:aa:1ff:ffff::',
      '2001:0DB8:00aa:01ab::9',
    ]) {
      expect(addressKey(inside, 56), inside).toBe('2001:db8:aa:100::/56');
    }
    expect(addressKey('2001:db8:aa:ff::1', 56)).toBe('2001:db8:aa:0::/56');
    expect(addressKey('2001:db8:aa:200::1', 56)).toBe('2001:db8:aa:200::/56');
    // IPv4, as is or mapped, and anything else, as it is.
    expect(addressKey('192.0.2.7', 56)).toBe('192.0.2.7');
    expect(addressKey('::ffff:192.0.2.7', 56)).toBe('192.0.2.7');
    expect(addressKey('unknown', 56)).toBe('unknown');
  });
});

describe('checkSessionRate', () => {
  /** A request from `address` as the proxy names it. Only what checkSessionRate reads. */
  const from = (address: string) =>
    ({
      req: { header: (name: string) => (name === 'cf-connecting-ip' ? address : undefined) },
      header: () => undefined,
    }) as unknown as Context<AppEnv>;
  const session = (limit: number) => ({
    env: { ...base.env, RATE_LIMIT_SESSION_PER_MINUTE: limit },
  });
  /** 'ok', or the error code a refusal carries. */
  const ask = (address: string, limit: number, now: number) => {
    try {
      checkSessionRate(from(address), session(limit), 'POST /v1/session/exchange', now);
      return 'ok';
    } catch (error) {
      return (error as DomainError).code;
    }
  };

  it('counts an IPv6 address by its /64, so a sender cannot rotate past the limit inside it', () => {
    const at = T0 + 3_600_000;
    expect(ask('2001:db8:aa:1::1', 2, at)).toBe('ok');
    expect(ask('2001:db8:aa:1:ffff:ffff:ffff:ffff', 2, at)).toBe('ok');
    // The same /64, written every way: long, upper case, leading zeros.
    expect(ask('2001:0DB8:00aa:0001:0:0:0:abcd', 2, at)).toBe('too_many_requests');
    expect(ask('2001:db8:aa:1:1234::', 2, at)).toBe('too_many_requests');
    // The next /64 over is someone else.
    expect(ask('2001:db8:aa:2::1', 2, at)).toBe('ok');
    expect(ask('2001:db8:ab:1::1', 2, at)).toBe('ok');
  });

  it('counts an IPv4-mapped IPv6 address as the IPv4 address, and IPv4 addresses one by one', () => {
    const at = T0 + 3_600_000;
    expect(ask('::ffff:192.0.2.7', 2, at)).toBe('ok');
    expect(ask('0:0:0:0:0:ffff:c000:207', 2, at)).toBe('ok'); // the same address in hex
    expect(ask('192.0.2.7', 2, at)).toBe('too_many_requests');
    expect(ask('192.0.2.8', 2, at)).toBe('ok');
    expect(ask('192.0.2.8', 2, at)).toBe('ok');
    expect(ask('192.0.2.8', 2, at)).toBe('too_many_requests');
  });

  it('drops expired entries at most once a window, not on every request', () => {
    const at = T0 + 86_400_000;
    const many = 10_100;
    const address = (n: number) => `10.${(n >> 16) & 255}.${(n >> 8) & 255}.${n & 255}`;
    for (let n = 0; n < many; n += 1) expect(ask(address(n), 5, at)).toBe('ok');
    // Every walk over a map of at least `many` entries is a scan of the limiter's.
    const sizes: number[] = [];
    const iterate = Map.prototype[Symbol.iterator];
    Map.prototype[Symbol.iterator] = function (this: Map<unknown, unknown>) {
      sizes.push(this.size);
      return iterate.call(this);
    };
    const scans = () => sizes.filter((size) => size >= many).length;
    try {
      // Inside the window: nothing has expired, and no request walks the map.
      for (let n = 0; n < 200; n += 1) ask(`172.16.0.${n % 250}`, 5, at + 1_000);
      expect(scans()).toBe(0);
      // The window has passed: the first request walks the map once and drops what expired.
      for (let n = 0; n < 200; n += 1) ask(`172.17.0.${n % 250}`, 5, at + 61_000);
      expect(scans()).toBe(1);
      // A window later the map holds only what came since.
      sizes.length = 0;
      ask('172.18.0.1', 5, at + 122_000);
      expect(sizes).toHaveLength(1);
      expect(sizes[0]).toBeLessThan(1_000);
    } finally {
      Map.prototype[Symbol.iterator] = iterate;
    }
  });
});
