import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Db } from '@onebrain/db';
import { createTestDatabase, type TestDatabase } from '@onebrain/db/testing';
import { LocalKeyStore } from '@onebrain/domain';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bootstrap } from '../../../packages/domain/src/bootstrap.ts';
import { testCaller } from '../../../packages/domain/test/helpers.ts';
import { createApp } from '../src/app.ts';
import { authed, testCtx, W } from './helpers.ts';

let database: TestDatabase;
let db: Db;
let app: ReturnType<typeof createApp>;

beforeAll(async () => {
  database = await createTestDatabase();
  db = database.connect('app');
  app = createApp({ ctx: testCtx(db) });
});
afterAll(() => database?.drop());

it('serves /healthz as onebrain_app, without a token', async () => {
  // An empty database passes without the key file being read: this one's path does not exist.
  const response = await app.request('/healthz');
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ status: 'ok' });
});

describe('a key file that did not wrap the workspace keys', () => {
  const kekFile = () => {
    const file = join(mkdtempSync(join(tmpdir(), 'onebrain-kek-')), 'kek.key');
    writeFileSync(file, randomBytes(32).toString('base64'));
    return file;
  };
  const [rightFile, wrongFile] = [kekFile(), kekFile()];

  beforeAll(async () => {
    await bootstrap({
      databaseUrl: database.url,
      keys: new LocalKeyStore(rightFile),
      org: 'Kenso',
      ownerEmail: 'admin@test',
      workspace: 'kenso',
    });
  });

  it('makes /healthz answer 503 key_mismatch', async () => {
    const health = (file: string) =>
      createApp({ ctx: { ...testCtx(db), keys: new LocalKeyStore(file) } }).request('/healthz');
    expect((await health(rightFile)).status).toBe(200);
    const wrong = await health(wrongFile);
    expect(wrong.status).toBe(503);
    expect(await wrong.json()).toEqual({ status: 'key_mismatch' });
  });

  it('stops the API and the worker at start, with a plain message', () => {
    const start = (entry: string, urlName: string, url: string) =>
      spawnSync('node', [fileURLToPath(new URL(entry, import.meta.url))], {
        // Port 1: it must stop before it listens, and could not bind there if it did not.
        env: { ...process.env, [urlName]: url, ONEBRAIN_KEK_FILE: wrongFile, PORT: '1' },
        encoding: 'utf8',
        timeout: 30_000,
      });
    for (const run of [
      start('../src/index.ts', 'DATABASE_APP_URL', database.appUrl),
      start('../../worker/src/index.ts', 'DATABASE_WORKER_URL', database.workerUrl),
    ]) {
      expect(run.status, run.stderr).toBe(1);
      expect(run.stderr).toContain('ONEBRAIN_KEK_FILE holds key local:');
    }
  });
});

it('asks for a token on every /v1 route', async () => {
  const response = await app.request('/v1/workspaces');
  expect(response.status).toBe(401);
  expect(await response.json()).toMatchObject({ error: { code: 'unauthorized' } });
});

it('answers 403 forbidden when our own SQL refuses the caller with OB403', async () => {
  const refusing = createApp({
    ctx: testCtx(db),
    authenticate: async (ctx) => {
      await ctx.db.execute(
        sql`do $$ begin raise exception 'Only an admin can do this' using errcode = 'OB403'; end $$`,
      );
      return testCaller();
    },
  });
  const response = await refusing.request(`${W}/tree`, { headers: authed });
  expect(response.status).toBe(403);
  expect(await response.json()).toEqual({
    error: { code: 'forbidden', message: 'You may not change this' },
  });
});

// Task 08b: one handler answers every route, so PUT files, POST folders, POST nodes/move, the MCP
// write and whatever writes a node later all answer a lost race with a folder move or delete alike.
it('answers 409 conflict when the database refuses a node whose folder changed, with OB409', async () => {
  const refusing = createApp({
    ctx: testCtx(db),
    authenticate: async (ctx) => {
      await ctx.db.execute(
        sql`do $$ begin raise exception 'the folder changed while this was written' using errcode = 'OB409'; end $$`,
      );
      return testCaller();
    },
  });
  const response = await refusing.request(`${W}/tree`, { headers: authed });
  expect(response.status).toBe(409);
  expect(await response.json()).toEqual({
    error: {
      code: 'conflict',
      message: 'That folder was moved or deleted while you were saving. Try again.',
    },
  });
});
