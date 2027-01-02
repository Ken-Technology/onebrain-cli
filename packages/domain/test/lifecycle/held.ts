// A write that is held open after its last statement, for the tests that set the order of a job and
// a write that began before the job's trigger (erasure/beside-save.test.ts, delete-beside-save.test.ts),
// and whether a job waits for one.
import { setTimeout as sleep } from 'node:timers/promises';
import type { Db, Tx } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';

/** `db`, whose first transaction that wrote something commits only once `release` is called. */
export function held(db: Db): { db: Db; written: Promise<void>; release: () => void } {
  let wrote = () => {};
  const written = new Promise<void>((resolve) => {
    wrote = resolve;
  });
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let first = true;
  const holding = new Proxy(db, {
    get(target, prop) {
      const value = Reflect.get(target, prop);
      if (prop !== 'transaction') return typeof value === 'function' ? value.bind(target) : value;
      return (fn: (tx: Tx) => Promise<unknown>, config?: unknown) =>
        (target.transaction as (f: (tx: Tx) => Promise<unknown>, c?: unknown) => Promise<unknown>)(
          async (tx) => {
            const result = await fn(tx);
            const [id] = await tx.execute<{ wrote: boolean }>(
              sql`select txid_current_if_assigned() is not null as wrote`,
            );
            if (id?.wrote && first) {
              first = false;
              wrote();
              await gate;
            }
            return result;
          },
          config,
        );
    },
  });
  return { db: holding, written, release };
}

/**
 * A job's `db`. `waits` says whether the job waits for the transactions that are open
 * (openTransactionsEnded): it looked, one was open, and it looks again. That look is all the job
 * asks outside a transaction.
 */
export function waitingJob(db: Db): { db: Db; waits: () => boolean } {
  let looks = 0;
  const watched = new Proxy(db, {
    get(target, prop) {
      const value = Reflect.get(target, prop);
      if (typeof value !== 'function') return value;
      if (prop !== 'execute') return value.bind(target);
      return (query: SQL) => {
        looks += 1;
        return target.execute(query);
      };
    },
  });
  return { db: watched, waits: () => looks > 1 };
}

/**
 * Waits until a backend of this database waits for a lock, or `ended` says the job is over: a job
 * that started beside a held write has then done what it does without waiting for it.
 */
export async function someoneWaits(admin: Db, ended: () => boolean): Promise<void> {
  for (let waited = 0; !ended(); waited += 20) {
    const [row] = await admin.execute<{ waiting: number }>(sql`
      select count(*)::int as waiting from pg_locks l join pg_stat_activity a using (pid)
       where not l.granted and a.datname = current_database()`);
    if ((row?.waiting ?? 0) > 0) return;
    if (waited > 20_000) throw new Error('The job neither ended nor waited');
    await sleep(20);
  }
}
