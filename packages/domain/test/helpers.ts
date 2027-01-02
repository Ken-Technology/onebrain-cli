import { randomUUID } from 'node:crypto';
import type { Caller, Tx } from '@onebrain/db';
import { sql } from 'drizzle-orm';

/** A workspace admin, a person, with every scope. Override what the test is about. */
export function testCaller(overrides: Partial<Caller> = {}): Caller {
  const principalId = overrides.principalId ?? randomUUID();
  return {
    principalId,
    kind: 'user',
    displayName: 'Test User',
    email: 'user@test',
    workspaceId: randomUUID(),
    workspaceSlug: 'kenso',
    role: 'admin',
    ownerPrincipalId: null,
    actsAs: overrides.ownerPrincipalId ?? principalId,
    scopes: ['read', 'write', 'remember'],
    pathPrefix: null,
    via: 'rest',
    requestId: randomUUID(),
    ...overrides,
  };
}

/**
 * The pages this transaction has read so far of our own tables and indexes, in memory or not. EXPLAIN's
 * count also has what Postgres reads of its catalog. A connection does that on its first statement, and
 * again whenever another database of the server is migrated, as the test files that run beside this one do
 * all the time: 668 pages for a statement that reads 282 (DEV-33588).
 */
export const PAGES_READ = sql`(
  select sum(pg_stat_get_xact_blocks_fetched(oid))::int from pg_class where oid >= 16384)`;
/** The same of rows, those of an index included. */
const ROWS_READ = sql`(
  select sum(pg_stat_get_xact_tuples_returned(oid) + pg_stat_get_xact_tuples_fetched(oid))::int
    from pg_class where oid >= 16384)`;
/** Both of one table alone, with its indexes. */
const readOf = (table: string) => sql`
  select sum(pg_stat_get_xact_blocks_fetched(oid))::int as pages,
         sum(pg_stat_get_xact_tuples_returned(oid) + pg_stat_get_xact_tuples_fetched(oid))::int as rows
    from (select ${sql.raw(`'${table}'::regclass`)} as oid
          union all select indexrelid from pg_index where indrelid = ${sql.raw(`'${table}'::regclass`)}) t`;

/** A node of a plan, by EXPLAIN's names. */
// biome-ignore lint/suspicious/noExplicitAny: each kind of node has names of its own
export type Plan = Record<string, any> & { Plans?: Plan[] };

/**
 * A statement without parameters as Postgres ran it, with the pages and the rows it read of our own tables
 * and indexes, or of one `table` and its indexes alone. It ran once before, so planning it is not in them, but
 * for the rare time that a migration comes right in between: some 100 pages.
 */
export async function costOf(
  tx: Tx,
  statement: string,
  table?: string,
): Promise<{ plan: Plan; pages: number; rows: number }> {
  const read = table ? readOf(table) : sql`select ${PAGES_READ} as pages, ${ROWS_READ} as rows`;
  const answers = await tx.execute(
    sql`${sql.raw(`prepare counted as ${statement}; execute counted`)}; ${read};
        explain (analyze, format json) execute counted; ${read}; deallocate counted`,
  );
  const [, , before, explained, after] = (answers as unknown as Record<string, unknown>[][]).map(
    ([row]) => row,
  );
  const [ran] = (explained?.['QUERY PLAN'] ?? []) as { Plan: Plan }[];
  const since = (what: string) => Number(after?.[what]) - Number(before?.[what]);
  return { plan: ran?.Plan as Plan, pages: since('pages'), rows: since('rows') };
}

/** Numbers from 0 up to 1, the same ones for the same seed (mulberry32): random input a run can repeat. */
export function numbers(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
}
/** One of `values`, by the next number of `random`. */
export const oneOf = <T>(random: () => number, values: readonly T[]): T =>
  values[Math.floor(random() * values.length)] as T;
