// DEV-32615: the tick hands the memories that wait for the check to its jobs.
import { QUEUES } from '@onebrain/core';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { checkMemoryAccess, queueAccessCheck } from '../../src/access-rules/index.ts';
import { ACCESS_CHECKS_PER_TICK, queueAccessChecks } from '../../src/loop/tick/queue-access.ts';
import { loopTick } from '../../src/loop/tick.ts';
import { answer, type CheckFixture, checkFixture, entry } from './check-fixture.ts';

let fx: CheckFixture;
beforeAll(async () => {
  fx = await checkFixture();
});
afterAll(() => fx?.close());
beforeEach(async () => {
  await fx.sql`delete from memories`;
  await fx.sql`delete from access_rules`;
  await fx.sql`delete from model_usage`;
  await fx.sql`update loop_settings set enabled = true, paused_reason = null`;
  fx.sent.length = 0;
  fx.provider.calls.length = 0;
});

const queued = () =>
  fx.sent.filter((job) => job.name === QUEUES.accessCheck).map((job) => job.data.memoryId);
const tick = async () => queueAccessChecks(fx.deps, await fx.state());
/** `count` memories that wait, oldest first, as one statement: the text is never read here. */
const many = async (count: number) => {
  const rows = await fx.sql`
    insert into memories (workspace_id, folder_node_id, text_enc, author_principal_id, dedupe_key,
                          access_keys)
    select ${fx.kenso}, ${fx.folderId}, '\\x00', ${fx.a}, 'k' || i, array[${fx.a}]::uuid[]
      from generate_series(1, ${count}) i returning id, dedupe_key`;
  await fx.sql`
    update memory_access a set created_at = now() - interval '1 day'
           + make_interval(secs => substr(m.dedupe_key, 2)::int)
      from memories m where m.id = a.memory_id`;
  return rows
    .sort((x, y) => Number(x.dedupe_key.slice(1)) - Number(y.dedupe_key.slice(1)))
    .map((row) => row.id as string);
};

it('sends one job a memory, keyed by its id, and a lost send throws nothing', async () => {
  await queueAccessCheck(fx.ctx, fx.kenso, fx.a);
  expect(fx.sent).toMatchObject([
    {
      name: 'access-check',
      data: { workspaceId: fx.kenso, memoryId: fx.a },
      options: { singletonKey: fx.a },
    },
  ]);
  const broken = { send: async () => Promise.reject(new Error('no queue')) } as never;
  await expect(queueAccessCheck({ queue: broken }, fx.kenso, fx.a)).resolves.toBeUndefined();
});

it('takes the oldest 100, one job for each 20, named by its first', async () => {
  await fx.rule('What people are paid');
  const ids = await many(ACCESS_CHECKS_PER_TICK + 5);
  expect(await tick()).toBe(100);
  expect(queued()).toEqual([ids[0], ids[20], ids[40], ids[60], ids[80]]);
  expect(fx.calls()).toHaveLength(0);
});

it('gives one whose last answer failed a job of its own', async () => {
  await fx.rule('What people are paid');
  const ids = await many(4);
  await fx.sql`update memory_access set attempts = 2 where memory_id = ${ids[0] as string}`;
  expect(await tick()).toBe(4);
  expect(queued()).toEqual([ids[1], ids[0]]);
});

it('queues nothing when nothing waits, at the cap, and with the loop off', async () => {
  await fx.rule('What people are paid');
  expect(await tick()).toBe(0);
  const [id] = await many(1);
  const state = await fx.state();
  await fx.spend(500);
  expect(await queueAccessChecks(fx.deps, state)).toBe(0);
  await fx.sql`delete from model_usage`;
  await fx.sql`update loop_settings set enabled = false`;
  expect((await loopTick(fx.deps)).counts.queueAccessChecks).toBe(0);
  expect(queued()).toEqual([]);
  await fx.sql`update loop_settings set enabled = true, paused_reason = null`;
  expect((await loopTick(fx.deps)).counts.queueAccessChecks).toBe(1);
  expect(queued()).toEqual([id]);
});

it('queues nothing while the endpoint the server keeps for the rules cannot be asked', async () => {
  await fx.rule('What people are paid');
  const [id] = await many(1);
  await fx.sql`update loop_settings set endpoint = null`;
  const { env } = fx.deps;
  const entries = env.MODEL_ENDPOINTS.map((one) =>
    one.name === 'fake-two' ? { ...one, keyEnv: 'ONEBRAIN_TEST_NO_KEY' } : one,
  );
  try {
    fx.deps.env = { ...env, MODEL_ENDPOINTS: entries, MODEL_ACCESS_RULES: ['fake-two'] };
    expect(await tick()).toBe(0);
    // The loop itself has its endpoint, so it is not paused for one.
    expect(await fx.sql`select paused_reason from loop_settings`).toEqual([
      { paused_reason: null },
    ]);
    fx.deps.env = env;
    expect(await tick()).toBe(1);
    expect(queued()).toEqual([id]);
  } finally {
    fx.deps.env = env;
    await fx.sql`update loop_settings set endpoint = 'fake'`;
  }
});

it('passes over a retired memory and one a person overruled', async () => {
  const pay = await fx.rule('What people are paid');
  const [retired, overruled] = (await many(2)) as [string, string];
  await fx.sql`update memories set status = 'retired', valid_to = now() where id = ${retired}`;
  await fx.overrule(overruled, [pay]);
  expect(await tick()).toBe(0);
});

it('queues an unsure memory again only when a rule changed since', async () => {
  await fx.rule('What people are paid');
  const id = await fx.memory('Bonus talk');
  fx.provider.script([answer(entry(1, [], true))]);
  await checkMemoryAccess(fx.deps, fx.kenso, id);
  expect(await fx.read(id)).toMatchObject({ state: 'unsure', keys: [fx.a] });
  expect(await tick()).toBe(0);
  await fx.laterRule('Still a draft', 'draft');
  expect(await tick()).toBe(0);

  await fx.laterRule('Bonuses');
  expect(await tick()).toBe(1);
  fx.provider.script([answer(entry(1, [], true)), answer(entry(1, []))]); // one for each half
  await checkMemoryAccess(fx.deps, fx.kenso, id);
  expect(await tick()).toBe(0);
});

it('queues an unsure memory again when an active rule gets a new wording', async () => {
  const pay = await fx.rule('What people are paid');
  const id = await fx.memory('Bonus talk');
  fx.provider.script([answer(entry(1, [], true))]);
  await checkMemoryAccess(fx.deps, fx.kenso, id);
  expect(await tick()).toBe(0);

  // Both columns, as waiting.ts asks of whoever changes a rule.
  await fx.sql`
    update access_rules set version = version + 1, activated_at = now() where id = ${pay}`;
  expect(await tick()).toBe(1);
  expect(queued()).toEqual([id]);
  fx.provider.script([answer(entry(1, [1]))]);
  expect(await checkMemoryAccess(fx.deps, fx.kenso, id)).toEqual({ decided: 1, waiting: false });
  expect(await fx.read(id)).toMatchObject({ state: 'ruled', keys: [pay] });
});

it('queues an overruled memory only while it is back with its person, after a rule changed', async () => {
  const pay = await fx.rule('What people are paid');
  const id = await fx.memory('Bo earns 90k at Acme');
  await fx.overrule(id, [pay]);
  await fx.laterRule('Anything about Acme');
  expect(await tick()).toBe(0); // it shows as the person left it: the new rule's own job names it
  fx.provider.script([answer(entry(1, [], true))]);
  await checkMemoryAccess(fx.deps, fx.kenso, id);
  expect(await fx.read(id)).toMatchObject({ state: 'overruled', keys: [fx.a] });
  expect(await tick()).toBe(0);
  await fx.laterRule('Bonuses');
  expect(await tick()).toBe(1);
  expect(queued()).toEqual([id]);
});

it('queues what still waits once no rule is active, also at the cap', async () => {
  await fx.rule('What people are paid');
  const ids = await many(2);
  await fx.sql`update memory_access set state = 'unsure', attempts = 5`;
  await fx.removeRules();
  await fx.spend(500);
  expect(await tick()).toBe(2);
  expect(queued()).toEqual([ids[0]]);
});
