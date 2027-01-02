import type { Tx } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { TEXTS_PER_CALL } from './judge.ts';

/** The answers that may fail for one memory before it is unsure and left alone. */
export const TRIES = 5;

/**
 * The tries memory `a` has: TRIES plus TRIES per rule switched on or removed since its save, so a rule change
 * gets it rechecked. A draft dropped or reworded changed nothing and gives none.
 *
 * Re-wording an active rule must set `activated_at` to now(), or this cannot see it; a rule counts once, so
 * each later wording is a new rule.
 */
export const budget = sql`(
  select ${sql.raw(String(TRIES))} * (1 + count(*) filter (where r.activated_at > a.created_at)
                                        + count(*) filter (where r.removed_at > a.created_at
                                                             and r.activated_at is not null))
    from access_rules r where r.workspace_id = a.workspace_id)`;

/** An unsure memory has used its tries, so the tick leaves it alone until a rule changes (budget). */
export const spendTries = (tx: Tx, workspaceId: string, id: string) =>
  tx.execute(sql`
    update memory_access a set attempts = greatest(a.attempts, ${budget})
     where a.workspace_id = ${workspaceId} and a.memory_id = ${id}`);

/**
 * Whether there is a rule to ask about for `m`: an active one, and for a person-decided memory only a newer
 * one it is not under.
 */
const askable = sql`exists (
  select 1 from access_rules r
   where r.workspace_id = a.workspace_id and r.state = 'active'
     and (a.state <> 'overruled'
          or r.id <> all (a.overruled_rules || coalesce(m.access_keys, '{}'::uuid[]))))`;

/**
 * Whether it has a person's key, so the last answer was unsure (an overruled memory's state stays
 * `overruled`).
 */
const held = sql`exists (
  select 1 from unnest(m.access_keys) as k
   where not exists (select 1 from access_rules r
                      where r.workspace_id = a.workspace_id and r.id = k))`;

const live = sql`m.status in ('unreviewed', 'accepted') and m.valid_to is null`;

/**
 * Whether `m` of `a` waits for the check: live, hidden to all but its person, tries left. With no rule to ask
 * it waits whatever it used, as then it opens. The dream uses this too (waitsForCheck).
 */
export const waits = sql`(${live}
  and (a.state in ('pending', 'unsure') or (a.state = 'overruled' and ${held}))
  and (a.attempts < ${budget} or not ${askable}))`;

/**
 * Overruled, and a newer rule nobody judged for it: the tick does not look for it, the rule's job names it.
 */
const overruledAndNew = sql`(${live}
  and a.state = 'overruled' and a.attempts < ${budget} and ${askable})`;

/**
 * Whether it is asked with others. One whose last answer failed goes alone, so it does not take others'
 * tries.
 */
const together = sql`(a.state <> 'overruled' and a.attempts % ${sql.raw(String(TRIES))} = 0)`;

type Waiting = { id: string; together: boolean };

const read = (tx: Tx, workspaceId: string, where: SQL, limit: number) =>
  tx.execute<Waiting>(sql`
    select a.memory_id as id, ${together} as together
      from memory_access a
      join memories m on m.workspace_id = a.workspace_id and m.id = a.memory_id
     where a.workspace_id = ${workspaceId} and ${where}
     order by a.created_at, a.memory_id
     limit ${limit}`);

/** The memories that wait for the check, oldest first, at most `limit`. */
export async function waitingMemories(
  tx: Tx,
  workspaceId: string,
  limit: number,
): Promise<Waiting[]> {
  return [...(await read(tx, workspaceId, waits, limit))];
}

/** Those of `ids` the check still has to decide. */
export async function stillWaiting(tx: Tx, workspaceId: string, ids: string[]): Promise<string[]> {
  const named = sql`a.memory_id = any (${`{${ids.join(',')}}`}::uuid[])`;
  const rows = await read(
    tx,
    workspaceId,
    sql`${named} and (${waits} or ${overruledAndNew})`,
    ids.length,
  );
  return rows.map((row) => row.id);
}

/**
 * What one job decides: its named memory if waiting, and the next waiting ones up to TEXTS_PER_CALL. The tick
 * names every TEXTS_PER_CALLth.
 */
export async function batchFrom(tx: Tx, workspaceId: string, memoryId: string): Promise<string[]> {
  const itself = sql`a.memory_id = ${memoryId}`;
  const [first] = await read(
    tx,
    workspaceId,
    sql`${itself} and (${waits} or ${overruledAndNew})`,
    1,
  );
  if (!first) return [];
  if (!first.together) return [first.id];
  const after = sql`(a.created_at, a.memory_id) > (
    select f.created_at, f.memory_id from memory_access f where f.memory_id = ${memoryId})`;
  const next = await read(
    tx,
    workspaceId,
    sql`${after} and ${waits} and ${together}`,
    TEXTS_PER_CALL - 1,
  );
  return [first.id, ...next.map((row) => row.id)];
}
