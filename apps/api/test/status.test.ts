// GET status on the real stack: one answer to "is it fine?" for anyone with a sign-in, and more for
// an admin. The problems themselves are tested in packages/domain/test/status.test.ts.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Ctx } from '@onebrain/domain';
import { createOneBrainClient } from '@useonebrain/sdk';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createApp } from '../src/app.ts';
import { type Stack, startStack } from './acceptance/helpers.ts';
import { testApp, W } from './helpers.ts';

const path = { workspace: 'kenso' };
let stack: Stack;
let dir = '';
let owner = '';
let ana = '';
let laptopKey = '';

/** A client of an app on the stack's context with the backup's state file set. */
function managed(bearer: string) {
  const ctx = stack.ctx as Ctx;
  const app = createApp({
    ctx: { ...ctx, env: { ...ctx.env, BACKUP_STATUS_FILE: join(dir, 'backup.json') } },
  });
  return createOneBrainClient({
    baseUrl: 'http://onebrain.test',
    token: bearer,
    fetch: ((input: Request) => app.request(input)) as typeof fetch,
  });
}

beforeAll(async () => {
  stack = await startStack();
  dir = mkdtempSync(join(tmpdir(), 'onebrain-status-route-'));
  await stack.bootstrap('Kenso', 'owner@test', 'kenso');
  owner = await stack.token('owner@test');
  await stack.api(owner).POST('/v1/workspaces/{workspace}/members', {
    params: { path },
    body: { email: 'ana@test', role: 'editor' },
  });
  ana = await stack.token('ana@test');
  const laptop = await stack.api(ana).POST('/v1/workspaces/{workspace}/agents', {
    params: { path },
    body: { name: 'ana-laptop', owner: 'ana@test' },
  });
  const key = await stack.api(ana).POST('/v1/workspaces/{workspace}/agents/{id}/keys', {
    params: { path: { ...path, id: laptop.data?.id as string } },
    body: {},
  });
  laptopKey = key.data?.key as string;
  await stack.api(owner).POST('/v1/workspaces/{workspace}/agents', {
    params: { path },
    body: { name: 'owner-desk', owner: 'owner@test' },
  });
});
afterAll(async () => {
  rmSync(dir, { recursive: true, force: true });
  await stack?.stop();
});

const status = (bearer: string) =>
  stack.api(bearer).GET('/v1/workspaces/{workspace}/status', { params: { path } });

it('answers an admin all is fine, the backups not managed here, and every machine with a key', async () => {
  const { data, response } = await status(owner);
  expect(response.status).toBe(200);
  expect(data).toMatchObject({
    ok: true,
    problems: [],
    backups: { managed: false },
    learning: { enabled: false, paused: null, costCents: 0 },
    sessions: { waiting: 0, since: null },
  });
  // owner-desk has no key: nothing acts as it.
  expect(data?.machines).toEqual([
    expect.objectContaining({ name: 'ana-laptop', person: 'ana@test', isNew: true }),
  ]);
});

it('answers a member and their machine with their own machines and the problems only', async () => {
  for (const bearer of [ana, laptopKey]) {
    const { data, response } = await status(bearer);
    expect(response.status).toBe(200);
    expect(Object.keys(data ?? {}).sort()).toEqual(['machines', 'ok', 'problems']);
    expect(data?.machines.map((one) => one.name)).toEqual(['ana-laptop']);
  }
  // The key was just used: the machine was last seen now.
  const { data } = await status(owner);
  expect(Date.parse(data?.machines[0]?.lastSeenAt ?? '')).toBeGreaterThan(Date.now() - 60_000);
});

it('says what is wrong with the backup in a sentence, to the admin and the member alike', async () => {
  writeFileSync(
    join(dir, 'backup.json'),
    JSON.stringify({
      lastFullAt: new Date().toISOString(),
      lastFullOk: false,
      lastWalAt: null,
      lastTestAt: null,
      lastTestOk: null,
      lastTestSeconds: null,
      failing: 'full_failed',
      since: new Date().toISOString(),
    }),
  );
  const admin = await managed(owner).GET('/v1/workspaces/{workspace}/status', { params: { path } });
  expect(admin.data).toMatchObject({
    ok: false,
    problems: [expect.stringMatching(/^The last full backup failed/)],
    backups: { managed: true, failing: 'full_failed', lastFullOk: false },
  });
  const member = await managed(ana).GET('/v1/workspaces/{workspace}/status', { params: { path } });
  expect(member.data?.problems).toEqual(admin.data?.problems);
  expect(member.data).not.toHaveProperty('backups');
});

// DEV-35730: the paused key of a whole fleet read "all is fine" here while every save was refused.
it('tells a paused key so, with since when and the command that resumes it, and its person nothing', async () => {
  const keyId = laptopKey.split('_')[1] as string;
  const [paused] = await stack.adminSql`
    update agent_keys set paused_at = '2026-12-27T22:55:14.116Z', pause_reason = 'large_deletions'
     where key_id = ${keyId} returning key_id`;
  expect(paused?.key_id).toBe(keyId);
  try {
    const { data, response } = await status(laptopKey);
    expect(response.status).toBe(200);
    expect(data).toMatchObject({
      ok: false,
      problems: [
        `This machine's key is paused since 2026-12-27 22:55 UTC, after many deletions in a short time: it still reads and searches, and every save and every message is refused. A workspace admin resumes it: onebrain admin keys resume ana-laptop ${keyId}`,
      ],
    });
    expect((await status(ana)).data).toMatchObject({ ok: true, problems: [] });
  } finally {
    await stack.adminSql`update agent_keys set paused_at = null, pause_reason = null where key_id = ${keyId}`;
  }
  expect((await status(laptopKey)).data).toMatchObject({ ok: true, problems: [] });
});

it('answers 401 without a sign-in', async () => {
  const response = await testApp(null).request(`${W}/status`);
  expect(response.status).toBe(401);
});
