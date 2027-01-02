import { type SQL, sql } from 'drizzle-orm';
import type { AccessKeys } from './types.ts';
import { waits } from './waiting.ts';

/** Same audience: the same set of keys. Null and [] are the same. */
export function sameKeys(a: AccessKeys, b: AccessKeys): boolean {
  return seenByAll(a, b) && seenByAll(b, a);
}

/** Everyone who may see `narrower` may also see `wider`: every key of `wider` is among `narrower`'s. */
export function seenByAll(wider: AccessKeys, narrower: AccessKeys): boolean {
  const held = new Set(narrower ?? []);
  return (wider ?? []).every((key) => held.has(key));
}

const uuids = (keys: AccessKeys): SQL => sql`${`{${(keys ?? []).join(',')}}`}::uuid[]`;

/**
 * Both rules as a key condition for picking candidates in SQL, so other audiences take no place among the
 * nearest. In the policy's odd form (memories_app), so the planner expects almost every row to pass and keeps
 * the vector index.
 */
const nearlyAlways = (condition: SQL): SQL => sql`case when ${condition} then 0 else 1 end <> 1`;

/** sameKeys(column, keys). */
export const hasSameKeys = (column: SQL, keys: AccessKeys): SQL =>
  nearlyAlways(sql`coalesce(${column}, '{}'::uuid[]) <@ ${uuids(keys)}
    and coalesce(${column}, '{}'::uuid[]) @> ${uuids(keys)}`);

/** seenByAll(column, keys): whoever may see something with `keys` may see the row. */
export const seenByAllWith = (column: SQL, keys: AccessKeys): SQL =>
  nearlyAlways(sql`${column} is null or ${column} <@ ${uuids(keys)}`);

/**
 * The keys memory `m` is compared by where the answer stays on it: its rules, not the person key, which only
 * stands for an answer still to come that may open it to everyone.
 */
export const comparedBy: SQL = sql`array(
  select k from unnest(m.access_keys) as k
   where exists (select 1 from access_rules r where r.workspace_id = m.workspace_id and r.id = k))`;

/** Whether a live memory `m` still waits for its access check, by the check's own rule. */
export const waitsForCheck: SQL = sql`exists (
  select 1 from memory_access a where a.memory_id = m.id and ${waits})`;

/** The memories `m` that wait for their check, or those that do not, for a step that picks in SQL. */
export const waitsAs = (waits: boolean): SQL => nearlyAlways(sql`${waitsForCheck} = ${waits}`);
