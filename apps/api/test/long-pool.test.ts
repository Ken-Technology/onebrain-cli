import { randomBytes } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadEnv } from '@onebrain/core';
import type { Caller, Db, Sql } from '@onebrain/db';
import { createTestDatabase, type TestDatabase } from '@onebrain/db/testing';
import { type Ctx, LONG_JOB_RETRY_SECONDS, LocalKeyStore } from '@onebrain/domain';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import { strFromU8, unzipSync } from 'fflate';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { bootstrap } from '../../../packages/domain/src/bootstrap.ts';
import { testCaller } from '../../../packages/domain/test/helpers.ts';
import { createApp } from '../src/app.ts';
import { testCtx } from './helpers.ts';

// DEV-17150: export and audit verify run their long transactions on a pool of their own
// (ctx.longDb, 3 connections in the API), so they never hold one of the connections every other
// request shares. Same role and the same app.* settings as before. At most 3 run at once, so none
// waits for that pool: a fourth answers 503 busy at once. A workspace delete was one of them until
// it moved to the worker (DEV-17155): it answers 202 at once and takes no turn.

let database: TestDatabase;
let base: Ctx;
const callers = new Map<string, Caller>();

beforeAll(async () => {
  database = await createTestDatabase();
  const kekFile = join(mkdtempSync(join(tmpdir(), 'onebrain-kek-')), 'kek.key');
  writeFileSync(kekFile, randomBytes(32).toString('base64'));
  const keys = new LocalKeyStore(kekFile);
  for (const slug of ['kenso', 'other']) {
    const made = await bootstrap({
      databaseUrl: database.url,
      keys,
      org: slug,
      ownerEmail: `${slug}@test`,
      workspace: slug,
    });
    callers.set(
      slug,
      testCaller({
        principalId: made.ownerPrincipalId,
        workspaceId: made.workspaceId as string,
        workspaceSlug: slug,
        email: `${slug}@test`,
      }),
    );
  }
  base = { ...testCtx(database.connect('app')), keys, env: loadEnv({}) };
});
afterAll(() => database?.drop());

/**
 * A pool as onebrain_app in which every statement that `match` picks waits until `letGo()`. A long
 * job that reaches one holds its connection, its transaction begun, without running it. Drizzle
 * sends each statement through the client's unsafe(), and a transaction's through the client
 * begin() hands it, so both are wrapped.
 */
function holding(match: RegExp) {
  const client = database.connect('app').$client;
  let letGo = () => {};
  const gate = new Promise<void>((resolve) => {
    letGo = resolve;
  });
  let held = 0;
  type Fn = (...args: unknown[]) => unknown;
  const wrap = <T extends object>(target: T): T =>
    new Proxy(target, {
      get(object, prop) {
        const value: unknown = Reflect.get(object, prop);
        if (typeof value !== 'function') return value;
        const call = (...args: unknown[]) => (value as Fn).apply(object, args);
        if (prop === 'begin') {
          return (...args: unknown[]) => {
            const inside = args.pop() as (tx: object) => unknown;
            return call(...args, (tx: object) => inside(wrap(tx)));
          };
        }
        if (prop !== 'unsafe') return call;
        return (query: string, ...rest: unknown[]) => {
          if (!match.test(query)) return call(query, ...rest);
          held += 1;
          const later = (values: boolean) =>
            gate.then(() => {
              const pending = call(query, ...rest) as { values: () => unknown };
              return values ? pending.values() : pending;
            });
          return {
            // biome-ignore lint/suspicious/noThenProperty: stands in for postgres.js's query, which is awaited
            then: (ok: Fn, fail: Fn) => later(false).then(ok, fail),
            values: () => later(true),
          };
        };
      },
    });
  const db = drizzle(wrap(client as Sql), { casing: 'snake_case' }) as unknown as Db;
  return { db, letGo, held: () => held, stats: () => client.stats };
}

const send = (app: ReturnType<typeof createApp>, slug: string, method: string, path = '') =>
  Promise.resolve(
    app.request(`/v1/workspaces/${slug}${path}`, {
      method,
      headers: { Authorization: `Bearer ${slug}` },
    }),
  );

/** Whether a request has answered yet. */
const answered = async (response: Promise<Response>) =>
  Promise.race([
    response.then(() => true),
    new Promise((resolve) => setTimeout(resolve, 50, false)),
  ]);

/** The workspace.export events of a workspace. */
async function exportEvents(admin: Db, slug: string): Promise<number> {
  const workspaceId = callers.get(slug)?.workspaceId as string;
  const [row] = await admin.execute<{ n: number }>(
    sql`select count(*)::int as n from audit_events
        where action = 'workspace.export' and workspace_id = ${workspaceId}::uuid`,
  );
  return row?.n ?? -1;
}

it('runs export and audit verify on their own pool, answers a fourth 503 busy at once, and other requests still get a connection while they hold all 3', async () => {
  // The statement each long job holds its connection for: the export's first page (it reads each
  // page in a short transaction of its own, DEV-17152), the chain check.
  const long = holding(/from "memories" left join|audit_verify\(/);
  const ctx: Ctx = { ...base, longDb: long.db };
  const app = createApp({
    ctx,
    authenticate: async (_ctx, bearer) => callers.get(bearer) as Caller,
  });

  const exporting = send(app, 'kenso', 'GET', '/export');
  const verifying = send(app, 'kenso', 'GET', '/audit/verify');
  const verifyingOther = send(app, 'other', 'GET', '/audit/verify');
  await vi.waitFor(() => expect(long.held()).toBe(3), 10_000);
  expect(long.stats()).toMatchObject({ leased: 3, waiting: 0 });
  // A fourth long job never waits for one of the three, which it would do holding its gate slot:
  // a verify and a second export (MAX_EXPORTS allows two) answer 503 busy at once, with
  // Retry-After, and run nothing. The refused export records no event.
  const refusedAt = performance.now();
  const refused = await Promise.all([
    send(app, 'kenso', 'GET', '/audit/verify'),
    send(app, 'kenso', 'GET', '/export'),
    send(app, 'other', 'GET', '/audit/verify'),
  ]);
  expect(performance.now() - refusedAt).toBeLessThan(1_000);
  for (const response of refused) {
    expect(response.status).toBe(503);
    expect(response.headers.get('Retry-After')).toBe(String(LONG_JOB_RETRY_SECONDS));
    expect(await response.json()).toEqual({
      error: {
        code: 'busy',
        message: expect.stringContaining('long jobs'),
        retryAfterSeconds: LONG_JOB_RETRY_SECONDS,
      },
    });
  }
  expect(long.stats()).toMatchObject({ leased: 3, waiting: 0 });
  const admin = database.connect('admin');
  expect(await exportEvents(admin, 'kenso')).toBe(1);

  // Meanwhile every other request runs: twice as many at once as the test's pool has connections
  // (3), then a write and a read of it.
  const started = performance.now();
  const reads = await Promise.all(Array.from({ length: 6 }, () => send(app, 'kenso', 'GET')));
  expect(reads.map((response) => response.status)).toEqual(Array(6).fill(200));
  const write = await app.request('/v1/workspaces/kenso/files', {
    method: 'PUT',
    headers: { Authorization: 'Bearer kenso', 'Content-Type': 'application/json' },
    body: JSON.stringify({
      path: 'notes/pool.md',
      body: 'Interactive while the long jobs hold their pool',
      baseVersion: 0,
    }),
  });
  expect(write.status).toBe(200);
  const read = await send(app, 'kenso', 'GET', '/files?path=notes%2Fpool.md');
  expect(read.status).toBe(200);
  expect(performance.now() - started).toBeLessThan(5_000);
  for (const job of [verifying, verifyingOther]) {
    expect(await answered(job)).toBe(false);
  }
  // The export answered 200 once its event was recorded; its zip waits on the held page.
  const exported = await exporting;
  expect(exported.status).toBe(200);
  const body = exported.arrayBuffer();
  expect(await answered(body.then(() => new Response()))).toBe(false);

  long.letGo();
  for (const job of [verifying, verifyingOther]) {
    const verified = await job;
    expect(verified.status).toBe(200);
    expect(await verified.json()).toMatchObject({ status: 'ok' });
  }
  const entries = unzipSync(new Uint8Array(await body));
  expect(JSON.parse(strFromU8(entries['manifest.json'] ?? new Uint8Array())).workspace).toBe(
    'kenso',
  );
  await vi.waitFor(() => expect(long.stats()).toMatchObject({ leased: 0, waiting: 0 }), 10_000);

  // Each ended job gave its turn back: three run at once again. One verify per workspace runs at
  // a time (a second answers 409, DEV-17154), so the three are a verify and two exports.
  const again = await Promise.all([
    send(app, 'kenso', 'GET', '/audit/verify'),
    send(app, 'kenso', 'GET', '/export'),
    send(app, 'kenso', 'GET', '/export'),
  ]);
  expect(again.map((response) => response.status)).toEqual([200, 200, 200]);
  await Promise.all([again[1]?.arrayBuffer(), again[2]?.arrayBuffer()]);
});
