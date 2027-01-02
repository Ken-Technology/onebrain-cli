import { setTimeout as sleep } from 'node:timers/promises';
import type { Db } from '@onebrain/db';
import { sql } from 'drizzle-orm';

const LOOK_MS = 50;
/** As long as one statement of the API may take (its statement_timeout, packages/db/src/migrate.ts). */
const NO_KEY_MS = 60_000;

/**
 * Every transaction that is open in this database under one of the server's own roles, but for the
 * one that asks, and whether it has read a workspace key: a lock on a table is kept until its
 * transaction ends, also the one a read takes. Any role may read both views. A backup reads the keys
 * too, under the admin's role, and goes on for hours: it is not in the answer.
 */
const OPEN = sql`
  select l.virtualtransaction as id,
         coalesce(bool_or(l.relation = 'workspace_keys'::regclass), false) as "readKey"
    from pg_locks l join pg_stat_activity a on a.pid = l.pid
   where a.datname = current_database() and a.pid <> pg_backend_pid()
     and a.usename in ('onebrain_app', 'onebrain_worker', 'onebrain_loop')
   group by l.virtualtransaction
  having bool_or(l.locktype = 'virtualxid')`;

/**
 * For a job that deletes what a request may still be writing: waits until every transaction that was
 * open at the call has ended. Nobody sees what a transaction wrote before it commits, so without the
 * wait the job can be done before a save that began ahead of its trigger commits. After it, the job
 * sees all of that, and whatever began later saw what the trigger committed (a revoked key). The
 * writers know nothing of it: they take no lock for it and never wait.
 *
 * What is written of a workspace is encrypted, so its transaction reads the key first. One that has
 * not after `noKeyMs` is no save but a long job on ids and hashes, an audit check for one, and is
 * waited for no longer. One that has read it is waited for until `signal` aborts, which throws.
 */
export async function openTransactionsEnded(
  db: Db,
  { signal, noKeyMs = NO_KEY_MS }: { signal?: AbortSignal | undefined; noKeyMs?: number } = {},
): Promise<void> {
  const began = performance.now();
  let left: Set<string> | undefined;
  for (;;) {
    signal?.throwIfAborted();
    const open = await db.execute<{ id: string; readKey: boolean }>(OPEN);
    const late = performance.now() - began >= noKeyMs;
    left = new Set(
      open
        .filter(({ id, readKey }) => (left?.has(id) ?? true) && (readKey || !late))
        .map(({ id }) => id),
    );
    if (left.size === 0) return;
    await sleep(LOOK_MS, undefined, signal && { signal });
  }
}
