// DEV-32619: access-apply on a real pg-boss, read as the worker reads it: four previews hold its four
// places, and a rule that is switched on gets one of them at once. A job that goes on in a new one is
// sent while it still runs.
import { createQueue, type PgBoss, QUEUES, type QueueName } from '@onebrain/core';
import { activateRule, type LoopDeps, startPreview } from '@onebrain/domain';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import {
  type ApplyFixture,
  applyFixture,
} from '../../../packages/domain/test/access-rules/apply-fixture.ts';
import { jobs } from '../src/jobs/index.ts';
import { type JobHandler, startWorkers } from '../src/work.ts';

const loop = vi.hoisted(() => ({ deps: null as LoopDeps | null }));
vi.mock('../src/loop.ts', async (original) => ({
  ...(await original<typeof import('../src/loop.ts')>()),
  getLoopDeps: () => loop.deps,
}));

let fx: ApplyFixture;
let boss: PgBoss;
beforeAll(async () => {
  fx = await applyFixture();
  boss = createQueue(fx.database.workerUrl, 'worker');
  boss.on('error', () => {});
  await boss.start();
  loop.deps = { ...fx.deps, queue: boss };
  const none: JobHandler = async () => {};
  const handlers = {
    ...Object.fromEntries(Object.values(QUEUES).map((name) => [name, none])),
    [QUEUES.accessApply]: jobs[QUEUES.accessApply],
  } as Record<QueueName, JobHandler>;
  await startWorkers(
    boss,
    { db: fx.database.connect('worker'), keys: fx.keys, env: fx.deps.env, queue: boss },
    handlers,
  );
}, 120_000);
afterAll(async () => {
  await boss?.stop({ graceful: false });
  await fx?.close();
});

const until = async (done: () => Promise<boolean>) => {
  for (let waited = 0; !(await done()); waited += 100) {
    if (waited > 60_000) throw new Error('It never happened');
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
};

it('four previews that run give a place to a rule that was switched on, and end after it', async () => {
  const covered = await fx.seed(['The wages of Bo', 'The wages of Al']);
  // Near each of the sentences: 100 calls for each, eight at once, a second each.
  await fx.seed(fx.other(2_000), { near: true });
  const rule = await fx.draft('Only Ana may know their wages');
  await fx.preview(rule.id);
  fx.calls.length = 0;
  fx.model.delay = 1_000;
  const ctx = { ...fx.ctx, queue: boss };
  const drafts: string[] = [];
  for (const word of ['salary', 'falcon', 'merger', 'lawsuit']) {
    const { id } = await fx.draft(`Only Ana may know of the ${word}`);
    await startPreview(ctx, fx.asAdmin, id);
    drafts.push(id);
  }
  const judging = async () =>
    (
      await fx.sql`select distinct rule_id from access_rule_hits where rule_id = any (${drafts}::uuid[])`
    ).length;
  await until(async () => (await judging()) === 4);

  await activateRule(ctx, fx.asAdmin, rule.id);
  await until(async () => (await fx.ruleRow(rule.id)).applied);
  const previewed = async () =>
    (
      await fx.sql`
        select id from access_rules where id = any (${drafts}::uuid[]) and previewed_at is not null`
    ).length;
  expect(await previewed()).toBe(0);
  expect(await fx.sees(fx.asB, covered)).toEqual([]);

  // Each goes on in the job it sent while it still ran, and asks about nothing twice.
  fx.model.delay = 0;
  await until(async () => (await previewed()) === 4);
  const asked = fx.calls.filter((call) => call.rules[0]?.endsWith('falcon'));
  expect(new Set(asked.flatMap((call) => call.texts)).size).toBe(
    asked.flatMap((call) => call.texts).length,
  );
  const failed = await fx.admin.execute(
    sql`select 1 from pgboss.job where name = ${QUEUES.accessApply} and state = 'failed'`,
  );
  expect(failed).toHaveLength(0);
}, 120_000);
