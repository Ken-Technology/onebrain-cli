// DEV-32620: memories that wait because the model that checks them is down show in both statuses, and
// not only in the worker's log. The loop's own pause says nothing of that model.
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { CHECK_WAITS } from '../../src/access-rules/down.ts';
import { checkMemoryAccess } from '../../src/access-rules/index.ts';
import { getLoopStatus } from '../../src/loop/status.ts';
import { queueAccessChecks } from '../../src/loop/tick/queue-access.ts';
import { getStatus } from '../../src/status.ts';
import { answer, type CheckFixture, checkFixture, entry } from './check-fixture.ts';

let fx: CheckFixture;
beforeAll(async () => {
  fx = await checkFixture();
  fx.deps.env = { ...fx.deps.env, MODEL_ACCESS_RULES: ['fake-two'] };
});
afterAll(() => fx?.close());
beforeEach(async () => {
  await fx.sql`delete from memories`;
  await fx.sql`delete from model_usage`;
  await fx.sql`update loop_settings set enabled = true, paused_reason = null, access_down_since = null`;
  await fx.removeRules();
  await fx.rule('What people are paid');
});

const check = (id: string) => checkMemoryAccess(fx.deps, fx.kenso, id);
const since = async () =>
  (await fx.sql`select access_down_since as at from loop_settings`)[0]?.at as Date | null;
const inLoopStatus = async () => (await getLoopStatus(fx.ctx, fx.asAdmin)).accessCheckWaits;
const onStatusScreen = async () => (await getStatus(fx.ctx, fx.asAdmin)).problems;

it('says so at once in loop/status, on the status screen after ten minutes, and stops with the answer', async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  const id = await fx.memory('Bo earns 90k');
  expect(await inLoopStatus()).toBeNull(); // it waits, and nothing is wrong yet
  fx.provider.script([{ fail: 'server' }, { fail: 'server' }, answer(entry(1, [1]))]);
  await check(id);
  expect(await inLoopStatus()).toBe(CHECK_WAITS);
  expect(CHECK_WAITS.match(/\.(?=\s|$)/g)).toHaveLength(1); // one sentence
  expect(await onStatusScreen()).toEqual([]);

  // From the first time it was down, not the last.
  await fx.sql`update loop_settings set access_down_since = now() - interval '9 minutes'`;
  await fx.sql`update memory_access set created_at = now() - interval '2 hours'`;
  await check(id);
  expect(await onStatusScreen()).toEqual([]);
  await fx.sql`update loop_settings set access_down_since = now() - interval '11 minutes'`;
  expect(await onStatusScreen()).toEqual([CHECK_WAITS]);
  // A memory saved just now has not waited ten minutes, however long the model was down.
  await fx.sql`update memory_access set created_at = now()`;
  expect(await onStatusScreen()).toEqual([]);

  expect(await check(id)).toEqual({ decided: 1, waiting: false });
  expect(await since()).toBeNull();
  expect(await inLoopStatus()).toBeNull();
});

it('answers an editor the same with and without a memory of somebody else that waits', async () => {
  await fx.sql`update loop_settings set access_down_since = now() - interval '2 hours'`;
  const without = await getStatus(fx.ctx, fx.asB);
  expect(without).toMatchObject({ ok: true, problems: [] });
  await fx.memory('Bo earns 90k'); // its keys hold only A
  await fx.sql`update memory_access set created_at = now() - interval '2 hours'`;
  expect(await getStatus(fx.ctx, fx.asB)).toEqual(without);
  expect(await onStatusScreen()).toEqual([CHECK_WAITS]);
});

it('says nothing when no memory waits, no rule is active, or learning is off', async () => {
  await fx.sql`update loop_settings set access_down_since = now() - interval '2 hours'`;
  expect(await inLoopStatus()).toBeNull();
  await fx.memory('Bo earns 90k');
  expect(await inLoopStatus()).toBe(CHECK_WAITS);
  await fx.sql`update loop_settings set enabled = false`;
  expect(await inLoopStatus()).toBeNull();
  await fx.sql`update loop_settings set enabled = true`;
  await fx.removeRules();
  expect(await inLoopStatus()).toBeNull();
});

it('notes a missing key also from the tick, which queues nothing then, and never the cap', async () => {
  await fx.memory('Bo earns 90k');
  const state = await fx.state();
  await fx.spend(500);
  expect(await queueAccessChecks(fx.deps, state)).toBe(0);
  expect(await since()).toBeNull();
  await fx.sql`delete from model_usage`;
  vi.stubEnv('FAKE_MODEL_KEY', '');
  expect(await queueAccessChecks(fx.deps, state)).toBe(0);
  vi.unstubAllEnvs();
  expect(await since()).not.toBeNull();
});
