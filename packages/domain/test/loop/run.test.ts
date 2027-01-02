import { randomUUID } from 'node:crypto';
import type { Caller } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import type { LoopState } from '../../src/loop/guard.ts';
import { runLoop, runLoopJob } from '../../src/loop/run.ts';
import type { LoopDeps } from '../../src/types.ts';
import { testCaller } from '../helpers.ts';
import { type Fixture, setup } from '../improvements/fixture.ts';

const worker = vi.hoisted(() => ({ state: null as unknown, calls: [] as unknown[][] }));
vi.mock('../../src/loop/guard.ts', () => ({ loadLoopState: async () => worker.state }));
vi.mock('../../src/loop/old-sources.ts', () => ({
  queueOldSources: async (_deps: unknown, state: unknown, since: Date) => {
    worker.calls.push(['old', state, since.toISOString()]);
    return 0;
  },
}));

let fx: Fixture;
let admin: Caller;
beforeAll(async () => {
  fx = await setup();
  const [row] = await fx.admin.execute<{ id: string }>(sql`
    insert into principals (kind, display_name, email, current_workspace_id)
    values ('user', 'admin@test', 'admin@test', ${fx.kenso}) returning id`);
  const id = (row as { id: string }).id;
  await fx.admin.execute(
    sql`insert into workspace_members (workspace_id, principal_id, role) values (${fx.kenso}, ${id}, 'admin')`,
  );
  admin = {
    ...fx.asA,
    principalId: id,
    actsAs: id,
    displayName: 'admin@test',
    email: 'admin@test',
    role: 'admin',
  };
});
afterAll(() => fx?.close());
beforeEach(() => {
  fx.sent.length = 0;
  worker.calls.length = 0;
});
const lastAudit = async () =>
  (
    await fx.admin.execute<{
      action: string;
      resource_kind: string;
      resource_id: string;
      detail: unknown;
    }>(
      sql`select action, resource_kind, resource_id, detail from audit_events order by seq desc limit 1`,
    )
  )[0];

it('answers 400 while the loop is off, and sends nothing', async () => {
  await expect(runLoop(fx.ctx, admin, {})).rejects.toMatchObject({
    code: 'invalid_request',
    message: 'The loop is off for this workspace',
  });
  expect(fx.sent).toEqual([]);
});

it('refuses an editor and an agent owned by an admin before anything is read', async () => {
  const agent = testCaller({
    ...admin,
    kind: 'agent',
    principalId: randomUUID(),
    ownerPrincipalId: admin.principalId,
  });
  for (const caller of [fx.asA, agent]) {
    await expect(runLoop(fx.ctx, caller, {})).rejects.toMatchObject({ code: 'forbidden' });
  }
  expect(fx.sent).toEqual([]);
});

it('sends one loop-run job with ids only, after the commit, and records loop.run', async () => {
  await fx.admin.execute(sql`
    insert into loop_settings (workspace_id, enabled, mode, monthly_cap_cents, enabled_at)
    values (${fx.kenso}, true, 'direct', 500, now())`);
  expect(await runLoop(fx.ctx, admin, {})).toEqual({ started: true });
  expect(fx.sent).toEqual([{ name: 'loop-run', data: { workspaceId: fx.kenso } }]);
  expect(await lastAudit()).toMatchObject({
    action: 'loop.run',
    resource_kind: 'workspace',
    resource_id: fx.kenso,
    detail: { sourcesSince: null },
  });
  await runLoop(fx.ctx, admin, { sourcesSince: '2026-11-01' });
  expect(fx.sent[1]).toEqual({
    name: 'loop-run',
    data: { workspaceId: fx.kenso, sourcesSince: '2026-11-01' },
  });
  expect((await lastAudit())?.detail).toEqual({ sourcesSince: '2026-11-01' });
});

it('the job does nothing where the loop is off, queues old sources with a date and does nothing without one', async () => {
  const deps = {} as LoopDeps;
  await runLoopJob(deps, { workspaceId: fx.kenso });
  expect(worker.calls).toEqual([]);
  worker.state = { workspaceId: fx.kenso } as LoopState;
  await runLoopJob(deps, { workspaceId: fx.kenso, sourcesSince: '2026-11-01' });
  await runLoopJob(deps, { workspaceId: fx.kenso });
  expect(worker.calls).toEqual([['old', worker.state, '2026-11-01T00:00:00.000Z']]);
});

it('answers 423 once the workspace key is revoked', async () => {
  await fx.admin.execute(
    sql`update workspace_keys set state = 'revoked' where workspace_id = ${fx.kenso}`,
  );
  await expect(runLoop(fx.ctx, admin, {})).rejects.toMatchObject({ code: 'key_revoked' });
});
