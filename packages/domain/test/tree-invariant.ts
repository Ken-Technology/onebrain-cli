// Web wiring, task 08b (DEV-12104): what nodes_parent_guard (packages/db/sql/102-node-parent-guard.sql)
// keeps true, as one query, and the two-connection steps the race tests are built from.
import type { Sql } from '@onebrain/db';

export type BrokenNode = { id: string; path: string; why: string };

/**
 * The live nodes of a workspace that do not agree with their parent: the parent is missing or
 * deleted, the path is not the parent's path plus '/' plus the name (the name alone at the top
 * level), or the ancestors are not the parent's with the parent's id added (none at the top
 * level). Empty when the tree is sound. Run it as a role that sees every row.
 */
export async function brokenNodes(admin: Sql, workspaceId: string): Promise<BrokenNode[]> {
  const rows = await admin<BrokenNode[]>`
    select c.id, c.path,
           case when c.parent_id is null then 'top level'
                when p.id is null then 'no parent row'
                when p.deleted_at is not null then 'deleted parent'
                when c.path <> p.path || '/' || c.name then 'path'
                else 'ancestors' end as why
      from nodes c
      left join nodes p on p.workspace_id = c.workspace_id and p.id = c.parent_id
     where c.workspace_id = ${workspaceId} and c.deleted_at is null
       and case when c.parent_id is null
                then c.path <> c.name or cardinality(c.ancestors) <> 0
                else p.id is null or p.deleted_at is not null
                     or c.path <> p.path || '/' || c.name
                     or c.ancestors <> p.ancestors || p.id end
     order by c.path`;
  return rows.map((row) => ({ ...row }));
}

/** What the backends of this database wait for, one entry each: 'advisory', 'transactionid', 'tuple'. */
export async function lockWaits(admin: Sql): Promise<string[]> {
  const rows = await admin<{ locktype: string }[]>`
    select min(l.locktype) as locktype
      from pg_locks l join pg_stat_activity a on a.pid = l.pid
     where a.datname = current_database() and not l.granted
     group by l.pid order by 1`;
  return rows.map((row) => row.locktype);
}

/** Resolves with what they wait for once exactly `n` backends wait for a lock; fails after 20 seconds. */
export async function untilWaiting(admin: Sql, n: number): Promise<string[]> {
  for (let tries = 0; tries < 800; tries++) {
    const waits = await lockWaits(admin);
    if (waits.length === n) return waits;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Not exactly ${n} backends waited for a lock`);
}

export type Hold = { release: () => Promise<void> };

/** Runs `take` in a transaction of its own and keeps that transaction open until release(). */
export async function hold(admin: Sql, take: (tx: Sql) => Promise<unknown>): Promise<Hold> {
  let taken: () => void = () => {};
  let letGo: () => void = () => {};
  const ready = new Promise<void>((resolve) => {
    taken = resolve;
  });
  const released = new Promise<void>((resolve) => {
    letGo = resolve;
  });
  const done = admin.begin(async (tx) => {
    // A transaction takes the same tagged queries as the client it came from.
    await take(tx as unknown as Sql);
    taken();
    await released;
  });
  await Promise.race([ready, done]);
  return {
    release: async () => {
      letGo();
      await done;
    },
  };
}

/**
 * Holds the lock every audit event of the workspace takes (03-audit.sql). A domain call records
 * its event as its last statement, so it stops there with its row locks held and nothing
 * committed.
 */
export const holdAudit = (admin: Sql, workspaceId: string): Promise<Hold> =>
  hold(
    admin,
    (tx) => tx`select pg_advisory_xact_lock(hashtextextended('audit:' || ${workspaceId}, 0))`,
  );

/** Holds one node's row the way a folder move or delete does. */
export const holdNode = (admin: Sql, nodeId: string): Promise<Hold> =>
  hold(admin, (tx) => tx`select 1 from nodes where id = ${nodeId} for update`);
