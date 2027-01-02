// DEV-32632: how `onebrain server up` sets the cap and switches the loop on, on the server itself.
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { KeyStore } from '@onebrain/core';
import { createTestDatabase, type TestDatabase } from '@onebrain/db/testing';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { bootstrap } from '../../src/bootstrap.ts';
import { addMember } from '../../src/identity/members.ts';
import type { Ctx } from '../../src/index.ts';
import { setupLoop } from '../../src/loop-setup.ts';
import { NoAdminAnyMore } from '../../src/orchestration-setup.ts';
import { testCaller } from '../helpers.ts';

const keys = {
  wrap: async () => ({ wrappedKey: new Uint8Array(1), keyRef: 'test' }),
} as unknown as KeyStore;
const endpoint = {
  name: 'main',
  url: 'https://models.example.com/v1',
  shape: 'openai',
  model: 'm',
  keyEnv: 'LOOP_SETUP_TEST_KEY',
  batch: 'none',
  prices: { input: 1, cachedInput: 1, output: 1 },
};

let database: TestDatabase;
let sql: ReturnType<TestDatabase['connect']>['$client'];
let ctx: Ctx;
let boss: { principalId: string; workspace: string };
let editor: { principalId: string; workspace: string };
const sent = vi.fn(async () => 'job');

beforeAll(async () => {
  database = await createTestDatabase();
  sql = database.connect('admin').$client;
  const env = {
    PUBLIC_URL: 'http://localhost:8787',
    MODEL_ENDPOINTS: [endpoint],
    MODEL_DEFAULT: ['main'],
    MODEL_ALLOW_OPENAI_ANTHROPIC: false,
  };
  ctx = { db: database.connect('app'), env, keys, queue: { send: sent } } as unknown as Ctx;
  const made = await bootstrap({
    databaseUrl: database.url,
    keys,
    org: 'Acme',
    ownerEmail: 'boss@test',
    workspace: 'acme',
  });
  boss = { principalId: made.ownerPrincipalId, workspace: 'acme' };
  const caller = testCaller({
    workspaceId: made.workspaceId as string,
    workspaceSlug: 'acme',
    principalId: made.ownerPrincipalId,
  });
  const { principalId } = await addMember(ctx, caller, { email: 'ed@test', role: 'editor' });
  editor = { principalId, workspace: 'acme' };
  for (let i = 0; i < 4; i++) await addMember(ctx, caller, { email: `p${i}@test`, role: 'viewer' });
});
afterAll(() => database?.drop());
afterEach(() => vi.unstubAllEnvs());

const saved = async () =>
  (await sql`select enabled, monthly_cap_cents as cap from loop_settings`)[0] ?? null;

it('sets a cap of a dollar a person before anything is switched on, and at least five', async () => {
  // Six people.
  expect(await setupLoop(ctx, boss, {})).toMatchObject({ enabled: false, monthlyCapCents: 600 });
  await sql`delete from workspace_members where principal_id in
    (select id from principals where email in ('p0@test', 'p1@test', 'p2@test'))`;
  await sql`delete from loop_settings`;
  expect(await setupLoop(ctx, boss, {})).toMatchObject({ enabled: false, monthlyCapCents: 500 });
});

it('works its own cap out again, and leaves one that a person chose', async () => {
  await sql`delete from loop_settings`;
  const people = (n: number) => sql`
    with p as (insert into principals (kind, display_name, email)
      select 'user', 'q', 'q' || g || '@test' from generate_series(1, ${n}::int) g returning id)
    insert into workspace_members (workspace_id, principal_id, role)
      select (select id from workspaces where slug = 'acme'), id, 'viewer' from p`;
  const mine = async (cents: number, chosen: boolean, input = {}) =>
    expect(await setupLoop(ctx, boss, input)).toMatchObject({
      monthlyCapCents: cents,
      capChosen: chosen,
    });
  await mine(500, false); // three people
  await people(6);
  await mine(900, false, { workedOut: 500 });
  await sql`delete from workspace_members where principal_id in
    (select id from principals where email like 'q%@test')`;
  await mine(500, false, { workedOut: 900 });
  // An admin's own, higher or lower, from their page or from --cap.
  await sql`update loop_settings set monthly_cap_cents = 200`;
  await mine(200, true, { workedOut: 500 });
  await mine(700, true, { capCents: 700, workedOut: 500 });
  await mine(700, true);
});

it('switches on only with a model key on the server, and never lifts a saved cap by itself', async () => {
  await setupLoop(ctx, boss, { capCents: 200 });
  await expect(setupLoop(ctx, boss, { on: true })).rejects.toThrow(/No model endpoint/);
  expect(await saved()).toEqual({ enabled: false, cap: 200 });
  vi.stubEnv('LOOP_SETUP_TEST_KEY', 'k');
  expect(await setupLoop(ctx, boss, { on: true })).toMatchObject({
    enabled: true,
    monthlyCapCents: 200,
  });
  // No first pass since DEV-32643: the next tick finds the workspace (settings.ts).
  expect(sent).not.toHaveBeenCalled();
  // A new cap leaves the switch as it is, whichever way an admin has it.
  expect(await setupLoop(ctx, boss, { capCents: 900 })).toMatchObject({ enabled: true });
  await sql`update loop_settings set enabled = false`;
  expect(await setupLoop(ctx, boss, { capCents: 0 })).toMatchObject({ enabled: false });
  expect(await saved()).toEqual({ enabled: false, cap: 0 });
});

it('is refused for a person who is no admin', async () => {
  const before = await saved();
  // The server's first admin, made an editor since, and one who is not on the team any more.
  const gone = { principalId: '00000000-0000-4000-8000-000000000000', workspace: 'acme' };
  for (const who of [editor, gone]) {
    await expect(setupLoop(ctx, who, { capCents: 1 })).rejects.toBeInstanceOf(NoAdminAnyMore);
  }
  expect(await saved()).toEqual(before);
});

it('ends with 3 for a person who is no admin, and with 1 for any other failure', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'onebrain-kek-'));
  try {
    writeFileSync(join(scratch, 'kek.key'), randomBytes(32).toString('base64'));
    const script = fileURLToPath(new URL('../../src/loop-setup.ts', import.meta.url));
    const run = (principal: string, ...args: string[]) =>
      spawnSync(
        process.execPath,
        [script, '--workspace=acme', `--principal=${principal}`, ...args],
        {
          encoding: 'utf8',
          env: {
            PATH: process.env.PATH,
            DATABASE_APP_URL: database.appUrl,
            KEY_STORE: 'local',
            ONEBRAIN_KEK_FILE: join(scratch, 'kek.key'),
          },
        },
      );
    // What `onebrain server up` goes by: only this exit code has it ask who the admin is today.
    const refused = run(editor.principalId, '--cap-cents=1');
    expect([refused.status, refused.stdout, refused.stderr]).toEqual([
      3,
      '',
      'The person this was asked as is no admin of the team any more.\n',
    ]);
    // An admin, and a server without a model key: another failure, which ends as it always did.
    const other = run(boss.principalId, '--on');
    expect(other.status).toBe(1);
    expect(other.stderr).toContain('No model endpoint');
    expect(other.stderr).not.toContain('no admin of the team');
    expect(run(boss.principalId, '--cap-cents=300').status).toBe(0);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
