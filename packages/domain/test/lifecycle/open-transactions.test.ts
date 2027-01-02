// openTransactionsEnded: which transactions a job waits for that deletes what a request may still be
// writing. The two jobs beside a real write are in revoke-send.test.ts and erasure/beside-save.test.ts.
import { type Db, withPrincipal } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { openTransactionsEnded } from '../../src/lifecycle/open-transactions.ts';
import { type Fixture, setup } from '../chunks/fixture.ts';
import { someoneWaits, waitingJob } from './held.ts';

let fx: Fixture;
beforeAll(async () => {
  fx = await setup();
});
afterAll(() => fx?.close());

const READS_KEY = sql`select state from workspace_keys`;
const READS_NONE = sql`select 1`;

/** A transaction that asked `statement` and stays open until `end` is called. */
async function open(db: Db, statement: SQL): Promise<{ end: () => Promise<void> }> {
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let began = () => {};
  const running = new Promise<void>((resolve) => {
    began = resolve;
  });
  const done = withPrincipal(db, fx.asA, async (tx) => {
    await tx.execute(statement);
    began();
    await gate;
  });
  await Promise.race([running, done]);
  return {
    end: async () => {
      release();
      await done;
    },
  };
}

/** The wait, and whether it is over. */
function waiting(options: Parameters<typeof openTransactionsEnded>[1] = {}) {
  const { db, waits } = waitingJob(fx.deps.db);
  const wait = {
    over: false,
    ended: Promise.resolve(),
    waits: () => someoneWaits(fx.admin, waits),
  };
  wait.ended = openTransactionsEnded(db, options).finally(() => {
    wait.over = true;
  });
  wait.ended.catch(() => {});
  return wait;
}

it('waits for each one that was open at the call, also one that read nothing yet, and for none that began later', async () => {
  const save = await open(fx.ctx.db, READS_KEY);
  const early = await open(fx.ctx.db, READS_NONE);
  const wait = waiting();
  await wait.waits();
  const later = await open(fx.ctx.db, READS_KEY);
  await save.end();
  await new Promise((resolve) => setTimeout(resolve, 200));
  expect(wait.over).toBe(false);
  await early.end();
  await wait.ended;
  await later.end();
});

it('goes on without one that has read no key after a while, and not without one that has', async () => {
  const check = await open(fx.ctx.db, READS_NONE);
  await waiting({ noKeyMs: 100 }).ended;
  const save = await open(fx.ctx.db, READS_KEY);
  const wait = waiting({ noKeyMs: 100 });
  await new Promise((resolve) => setTimeout(resolve, 400));
  expect(wait.over).toBe(false);
  await save.end();
  await wait.ended;
  await check.end();
});

it("does not wait for the admin's own, such as a backup that reads every table for hours", async () => {
  const backup = await open(fx.admin, READS_KEY);
  await waiting().ended;
  await backup.end();
});

it('throws once its job is told to stop', async () => {
  const save = await open(fx.ctx.db, READS_KEY);
  const stop = new AbortController();
  const wait = waiting({ signal: stop.signal });
  await wait.waits();
  stop.abort();
  await expect(wait.ended).rejects.toThrow();
  await save.end();
});
