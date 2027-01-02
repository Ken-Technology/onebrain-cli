// Task 193 (F6): an endpoint the server has no key for is measured with the key of a workspace
// whose gate calls it, metered under that workspace's cap, so its loop never waits for an operator
// to set `verifier` by hand (S-tier D8).
import { randomUUID } from 'node:crypto';
import { type Env, log } from '@onebrain/core';
import type { Caller } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { loadLoopState } from '../../src/loop/guard.ts';
import { putLoopSettings } from '../../src/loop/settings.ts';
import type { Ctx, LoopDeps } from '../../src/types.ts';
import { calibrateVerifiers, calibrationSet } from '../../src/verify/calibrate.ts';
import { isCalibrated } from '../../src/verify/calibration.ts';
import { testCaller } from '../helpers.ts';
import { type LoopFixture, loopFixture } from '../loop/helpers.ts';

const DAY = 86_400_000;
// Built here: never a key-shaped literal in a file.
const WORKSPACE_KEY = ['own', 'workspace', String(Date.now())].join('-');
const OTHER_KEY = ['own', 'other', String(Date.now())].join('-');

let fx: LoopFixture;
let deps: LoopDeps;
let ctx: Ctx;
const keysSent: string[] = [];
let asOther: Caller; // the admin of fx.other, from the third test on
beforeAll(async () => {
  fx = await loopFixture({ on: false });
  delete process.env.OWN_MODEL_KEY; // the server has no key for `own`
  const [fake] = fx.deps.env.MODEL_ENDPOINTS;
  if (!fake) throw new Error('the fixture has no endpoint');
  const env: Env = {
    ...fx.deps.env,
    MODEL_ENDPOINTS: [
      ...fx.deps.env.MODEL_ENDPOINTS,
      { ...fake, name: 'own', model: 'own-model', keyEnv: 'OWN_MODEL_KEY' },
    ],
  };
  deps = {
    ...fx.deps,
    env,
    provider: (_endpoint, key) => {
      keysSent.push(key);
      return fx.provider;
    },
  };
  ctx = { ...fx.ctx, env };
  await putLoopSettings(ctx, fx.asAdmin, {
    enabled: true,
    mode: 'direct',
    endpoint: 'own',
    key: WORKSPACE_KEY,
    monthlyCapCents: 500,
  });
});
afterAll(() => fx?.close());

/** "supported" for `right` items labeled supported and `wrong` labeled not: precision right / (right + wrong). */
const answers = (right: number, wrong: number) => {
  let yes = 0;
  let no = 0;
  return calibrationSet().map((item) => {
    const supported = item.supported ? yes++ < right : no++ < wrong;
    return { answer: { supported, confidence: 0.9, reason: 'From the label.' } };
  });
};
const rows = () =>
  fx.admin.execute<{ endpoint: string; model: string; precision: number; cost_microusd: number }>(
    sql`select endpoint, model, precision, cost_microusd from verifier_calibrations order by measured_at`,
  );
/** These workspaces learn something, at the time the fixture's clock shows. */
const learn = async (workspaceIds = [fx.kenso, fx.other]) => {
  for (const workspaceId of workspaceIds) {
    await fx.admin.execute(sql`
      insert into memories (workspace_id, owner_principal_id, author_principal_id, text_enc, status,
                            dedupe_key, created_at)
      values (${workspaceId}, ${fx.a}, ${fx.a}, 'x', 'unreviewed', ${randomUUID()},
              ${fx.clock.now.toISOString()}::timestamptz)`);
  }
};
const verifyUsage = (workspaceId = fx.kenso) =>
  fx.one<{ calls: number; cost: number }>(sql`
    select count(*)::int as calls, coalesce(sum(cost_microusd), 0)::int as cost from model_usage
    where workspace_id = ${workspaceId} and job_kind = 'verify'`);

it('measures the endpoint with the workspace key, metered under its cap', async () => {
  await learn();
  const state = await loadLoopState(deps, fx.kenso);
  if (!state) throw new Error('the loop is not on');
  expect(await isCalibrated(deps, 'own')).toBe(false);
  fx.provider.script(answers(38, 2)); // 38 / 40
  const calls = fx.provider.calls.length;

  expect(await calibrateVerifiers(deps)).toEqual({ measured: ['own'], fresh: [], skipped: [] });
  expect(fx.provider.calls.length - calls).toBe(100); // the set once, one call an item
  expect(keysSent).toHaveLength(100);
  expect(new Set(keysSent)).toEqual(new Set([WORKSPACE_KEY]));
  const [row] = await rows();
  expect(row).toMatchObject({ endpoint: 'own', model: 'own-model', precision: 0.95 });
  // Each call is the workspace's: counted in its model_usage at the same cost as on the row.
  const usage = await verifyUsage();
  expect(usage.calls).toBe(100);
  expect(usage.cost).toBe(Number(row?.cost_microusd));
  expect(usage.cost).toBeGreaterThan(0);
  expect(await isCalibrated(deps, 'own')).toBe(true);
});

it('at the cap it calls nothing and records nothing, and measures once there is room', async () => {
  fx.clock.now = new Date(Date.now() + 8 * DAY); // the calibration is a week old
  await learn();
  await putLoopSettings(ctx, fx.asAdmin, { monthlyCapCents: 0 });
  const calls = fx.provider.calls.length;
  const before = await verifyUsage();
  expect(await calibrateVerifiers(deps)).toEqual({ measured: [], fresh: [], skipped: [] });
  expect(fx.provider.calls.length).toBe(calls);
  expect(await rows()).toHaveLength(1);
  expect(await verifyUsage()).toEqual(before);

  await putLoopSettings(ctx, fx.asAdmin, { monthlyCapCents: 500 });
  fx.provider.script(answers(40, 0));
  expect((await calibrateVerifiers(deps)).measured).toEqual(['own']);
  expect((await rows()).map((r) => Number(r.precision))).toEqual([0.95, 1]);
});

it('a workspace at its cap leaves the measurement to the next one on the endpoint', async () => {
  const { id: otherAdmin } = await fx.one<{ id: string }>(sql`
    insert into principals (kind, display_name, email, current_workspace_id)
    values ('user', 'admin@other', 'admin@other', ${fx.other}) returning id`);
  await fx.admin.execute(
    sql`insert into workspace_members (workspace_id, principal_id, role) values (${fx.other}, ${otherAdmin}, 'admin')`,
  );
  asOther = testCaller({
    principalId: otherAdmin,
    actsAs: otherAdmin,
    displayName: 'admin@other',
    email: 'admin@other',
    workspaceId: fx.other,
    workspaceSlug: 'other',
    role: 'admin',
  });
  await putLoopSettings(ctx, asOther, {
    enabled: true,
    mode: 'direct',
    endpoint: 'own',
    key: OTHER_KEY,
    monthlyCapCents: 500,
  });
  // The worker asks the workspaces in id order: the first is at its cap, the second pays.
  const [first, second] = [
    { id: fx.kenso, admin: fx.asAdmin, key: WORKSPACE_KEY },
    { id: fx.other, admin: asOther, key: OTHER_KEY },
  ].sort((x, y) => (x.id < y.id ? -1 : 1));
  if (!first || !second) throw new Error('two workspaces');
  await putLoopSettings(ctx, first.admin, { monthlyCapCents: 0 });
  fx.clock.now = new Date(Date.now() + 16 * DAY); // the newest calibration is a week old
  await learn();
  const firstBefore = await verifyUsage(first.id);
  const secondBefore = await verifyUsage(second.id);
  keysSent.length = 0;
  fx.provider.script(answers(40, 0));

  expect((await calibrateVerifiers(deps)).measured).toEqual(['own']);
  expect(new Set(keysSent)).toEqual(new Set([second.key]));
  expect((await verifyUsage(second.id)).calls - secondBefore.calls).toBe(100);
  expect(await verifyUsage(first.id)).toEqual(firstBefore);
});

/** The second day of the month after next: a new month, with the newest calibration over a week old. */
const nextMonths = () => {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 2, 2));
};
const skippedLines = (info: { mock: { calls: unknown[][] } }) =>
  info.mock.calls.filter(([message]) => message === 'Verifier calibration passed over a workspace');

// Task 201: a cap that cannot fit the whole set spent up to the cap each month on a pass that
// recorded nothing. The workspace is passed over before any call, by what a pass is expected to cost.
it("passes over a workspace whose room cannot cover the last measurement's cost, and calls nothing", async () => {
  fx.clock.now = nextMonths(); // nothing spent this month
  await learn();
  const last = (await rows()).at(-1);
  const cents = Math.floor(Number(last?.cost_microusd) / 2 / 10_000); // half a pass
  expect(cents).toBeGreaterThan(0);
  await putLoopSettings(ctx, fx.asAdmin, { monthlyCapCents: cents });
  await putLoopSettings(ctx, asOther, { monthlyCapCents: cents });
  const info = vi.spyOn(log, 'info');
  const calls = fx.provider.calls.length;
  const before = [await verifyUsage(fx.kenso), await verifyUsage(fx.other)];
  const measured = (await rows()).length;
  try {
    expect(await calibrateVerifiers(deps)).toEqual({ measured: [], fresh: [], skipped: [] });
    expect(fx.provider.calls.length).toBe(calls);
    expect([await verifyUsage(fx.kenso), await verifyUsage(fx.other)]).toEqual(before);
    expect(await rows()).toHaveLength(measured);
    // One line a workspace, ids and numbers only.
    const lines = skippedLines(info);
    expect(
      lines.map(([, fields]) => (fields as { workspaceId: string }).workspaceId).sort(),
    ).toEqual([fx.kenso, fx.other].sort());
    expect(lines[0]?.[1]).toEqual({
      endpoint: 'own',
      workspaceId: expect.any(String),
      needMicroUsd: expect.any(Number),
      roomMicroUsd: cents * 10_000,
    });
  } finally {
    info.mockRestore();
  }

  // Room for a pass: the workspace pays, and the one still short is passed over again.
  await putLoopSettings(ctx, asOther, { monthlyCapCents: 500 });
  keysSent.length = 0;
  fx.provider.script(answers(40, 0));
  expect((await calibrateVerifiers(deps)).measured).toEqual(['own']);
  expect(new Set(keysSent)).toEqual(new Set([OTHER_KEY]));
  expect(await verifyUsage(fx.kenso)).toEqual(before[0]);
});

it('with no measurement of the endpoint yet, expects every call at its whole prompt and answer', async () => {
  await fx.admin.execute(sql`delete from verifier_calibrations where endpoint = 'own'`);
  // A cent: room for a few calls, never for the set.
  await putLoopSettings(ctx, asOther, { monthlyCapCents: 1 });
  const calls = fx.provider.calls.length;
  const before = await verifyUsage(fx.other);
  const info = vi.spyOn(log, 'info');
  try {
    expect((await calibrateVerifiers(deps)).measured).toEqual([]);
    expect(skippedLines(info)).toHaveLength(1); // the other one spent more this month: it is at its cap
  } finally {
    info.mockRestore();
  }
  expect(fx.provider.calls.length).toBe(calls);
  expect(await verifyUsage(fx.other)).toEqual(before);
});

it('with a key of its own the server pays for more than one workspace, while one of them has a use for it', async () => {
  const serverKey = ['own', 'server', String(Date.now())].join('-');
  process.env.OWN_MODEL_KEY = serverKey;
  await putLoopSettings(ctx, fx.asAdmin, { monthlyCapCents: 500 });
  const before = [await verifyUsage(fx.kenso), await verifyUsage(fx.other)];
  keysSent.length = 0;
  fx.provider.script(answers(40, 0));
  expect((await calibrateVerifiers(deps)).measured).toEqual(['own']);
  expect(keysSent).toEqual([serverKey]);
  expect([await verifyUsage(fx.kenso), await verifyUsage(fx.other)]).toEqual(before);

  // A week later the one that learned something is at its cap, and the one with room learned nothing.
  fx.clock.now = new Date(fx.clock.now.getTime() + 8 * DAY);
  await learn([fx.kenso]);
  await putLoopSettings(ctx, fx.asAdmin, { monthlyCapCents: 0 });
  await putLoopSettings(ctx, asOther, { monthlyCapCents: 500 });
  const calls = fx.provider.calls.length;
  expect(await calibrateVerifiers(deps)).toEqual({ measured: [], fresh: [], skipped: [] });
  expect(fx.provider.calls.length).toBe(calls);
});
