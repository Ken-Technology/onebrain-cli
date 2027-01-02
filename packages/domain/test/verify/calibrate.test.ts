// Task 132 (F1): the worker measures the verifier itself, so it is trusted without anyone recording
// a calibration by hand (S-tier D8).
import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { LoopDeps } from '../../src/types.ts';
import { calibrateVerifiers, calibrationSet } from '../../src/verify/calibrate.ts';
import { isCalibrated } from '../../src/verify/calibration.ts';
import { verify } from '../../src/verify/call.ts';
import { type LoopFixture, loopFixture } from '../loop/helpers.ts';

const DAY = 86_400_000;

let fx: LoopFixture;
beforeAll(async () => {
  fx = await loopFixture(); // the endpoint `fake` has no calibration, by hand or recorded
});
afterAll(() => fx?.close());

/**
 * A fake verifier's answers to the set: "supported" for `right` items labeled supported and for
 * `wrong` items labeled not, "not supported" for the rest. Precision is right / (right + wrong).
 */
const answers = (right: number, wrong: number) => {
  let yes = 0;
  let no = 0;
  return calibrationSet().map((item) => {
    const supported = item.supported ? yes++ < right : no++ < wrong;
    return { answer: { supported, confidence: 0.9, reason: 'From the label.' } };
  });
};
const rows = () =>
  fx.admin.execute<{
    endpoint: string;
    model: string;
    precision: number;
    items: number;
    calls: number;
    cost_microusd: number;
  }>(
    sql`select endpoint, model, precision, items, calls, cost_microusd from verifier_calibrations order by measured_at`,
  );
const verifyUsage = async () =>
  (
    await fx.one<{ n: number }>(
      sql`select count(*)::int as n from model_usage where job_kind = 'verify'`,
    )
  ).n;

/** The workspace learns something, at the time the fixture's clock shows. */
const learn = () =>
  fx.admin.execute(sql`
    insert into memories (workspace_id, owner_principal_id, author_principal_id, text_enc, status,
                          dedupe_key, created_at)
    values (${fx.kenso}, ${fx.a}, ${fx.a}, 'x', 'unreviewed', ${randomUUID()},
            ${fx.clock.now.toISOString()}::timestamptz)`);
const NOTHING = { measured: [], fresh: [], skipped: [] };

it('measures nothing on a server where nobody learned anything yet', async () => {
  const calls = fx.provider.calls.length;
  expect(await calibrateVerifiers(fx.deps)).toEqual(NOTHING);
  expect(fx.provider.calls.length).toBe(calls);
});

it('records a calibration of 0.95 on the set, under the cap of the one workspace', async () => {
  await learn();
  expect(await isCalibrated(fx.deps, 'fake')).toBe(false);
  const usageBefore = await verifyUsage();
  fx.provider.script(answers(38, 2)); // 38 / 40
  const calls = fx.provider.calls.length;

  expect(await calibrateVerifiers(fx.deps)).toEqual({ measured: ['fake'], fresh: [], skipped: [] });
  expect(fx.provider.calls.length - calls).toBe(100); // the set once, one call an item
  const [row] = await rows();
  expect(row).toMatchObject({
    endpoint: 'fake',
    model: 'fake-model',
    precision: 0.95,
    items: 100,
    calls: 100,
  });
  expect(Number(row?.cost_microusd)).toBeGreaterThan(0); // metered at the endpoint's prices
  expect(await verifyUsage()).toBe(usageBefore + 100); // the workspace's own, under its cap
  expect(await isCalibrated(fx.deps, 'fake')).toBe(true);
});

it('a second run inside 7 days makes no model call', async () => {
  const calls = fx.provider.calls.length;
  fx.clock.now = new Date(Date.now() + 6 * DAY);
  expect(await calibrateVerifiers(fx.deps)).toEqual({ measured: [], fresh: ['fake'], skipped: [] });
  expect(fx.provider.calls.length).toBe(calls);
  expect(await rows()).toHaveLength(1);
});

it('a week later it measures again: at 0.8 it records it, and the endpoint is calibrated no more', async () => {
  fx.clock.now = new Date(Date.now() + 8 * DAY);
  const calls = fx.provider.calls.length;
  expect(await calibrateVerifiers(fx.deps)).toEqual(NOTHING); // nobody learned anything since
  expect(fx.provider.calls.length).toBe(calls);
  await learn();
  fx.provider.script(answers(40, 10)); // 40 / 50
  expect((await calibrateVerifiers(fx.deps)).measured).toEqual(['fake']);
  expect((await rows()).map((row) => Number(row.precision))).toEqual([0.95, 0.8]);
  expect(await isCalibrated(fx.deps, 'fake')).toBe(false); // the newest row counts
});

it('a verifier set by hand on the endpoint wins over the recorded one, and is never measured', async () => {
  const byHand = (precision: number): LoopDeps => ({
    ...fx.deps,
    env: {
      ...fx.deps.env,
      MODEL_ENDPOINTS: fx.deps.env.MODEL_ENDPOINTS.map((entry) =>
        entry.name === 'fake'
          ? { ...entry, verifier: { precision, items: 100, measuredAt: '2026-11-25' } }
          : entry,
      ),
    },
  });
  expect(await isCalibrated(byHand(0.92), 'fake')).toBe(true); // the recorded 0.8 is overridden
  fx.clock.now = new Date(Date.now() + 30 * DAY);
  const calls = fx.provider.calls.length;
  expect(await calibrateVerifiers(byHand(0.5))).toEqual({
    measured: [],
    fresh: [],
    skipped: ['fake'],
  });
  expect(await isCalibrated(byHand(0.5), 'fake')).toBe(false);
  expect(fx.provider.calls.length).toBe(calls);
});

it('records nothing after endpoint trouble, so the next run measures again', async () => {
  fx.clock.now = new Date(Date.now() + 60 * DAY);
  await learn();
  const before = (await rows()).length;
  fx.provider.script([...answers(50, 0).slice(0, 3), { fail: 'server' }]);
  const calls = fx.provider.calls.length;
  expect(await calibrateVerifiers(fx.deps)).toEqual(NOTHING);
  expect(fx.provider.calls.length - calls).toBe(4); // it stops at the trouble
  expect(await rows()).toHaveLength(before);
});

it('measures the entry MODEL_BY_KIND names for verify, and a verdict then comes from it', async () => {
  fx.clock.now = new Date(Date.now() + 90 * DAY);
  await learn();
  // On the server's default chain: a workspace that chose its entry keeps it for every kind.
  await fx.admin.execute(
    sql`update loop_settings set endpoint = null where workspace_id = ${fx.kenso}`,
  );
  const deps: LoopDeps = {
    ...fx.deps,
    env: { ...fx.deps.env, MODEL_BY_KIND: { verify: 'fake-two' } },
  };
  const [first] = calibrationSet();
  if (!first) throw new Error('the calibration set is empty');
  const ask = () => verify(deps, fx.kenso, first.input, 100);
  // Not measured yet: the change waits, with no call.
  const calls = fx.provider.calls.length;
  expect(await ask()).toEqual({ outcome: 'wait', reason: 'uncalibrated' });
  expect(fx.provider.calls.length).toBe(calls);

  fx.provider.script(answers(50, 0));
  expect(await calibrateVerifiers(deps)).toEqual({
    measured: ['fake-two'],
    fresh: [],
    skipped: [],
  });
  expect((await rows()).at(-1)).toMatchObject({ endpoint: 'fake-two', precision: 1, items: 100 });
  fx.provider.script(answers(50, 0).slice(0, 1));
  expect(await ask()).toMatchObject({ outcome: 'answered', endpoint: 'fake-two' });
});
