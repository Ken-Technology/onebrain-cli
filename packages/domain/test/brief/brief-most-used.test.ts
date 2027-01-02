// DEV-34011: the whole workspace's brief walks its used memories from the most used down, through
// item_usage_most_used_idx (packages/db/sql/369-item-usage-most-used.sql), and stops at place 200
// with everything that ties there. Before, it looked up every used memory and sorted them. On the
// memories fixture, as onebrain_app under its row policies and with the planner settings of a server
// with much memory.
import { type Caller, type Tx, withPrincipal } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { briefMemoryReads } from '../../src/brief/brief.ts';
import { remember } from '../../src/memories/remember.ts';
import { ensureFolder } from '../../src/tree/nodes.ts';
import { type Fixture, setup } from '../memories/fixture.ts';

const INDEX = 'item_usage_most_used_idx';
const MEMORIES = 6_000;
const LISTED = 200; // the most used the brief reads (CANDIDATES_READ)

type PlanNode = {
  'Node Type': string;
  'Relation Name'?: string;
  'Index Name'?: string;
  'Actual Rows'?: number;
  'Actual Loops'?: number;
  'Rows Removed by Filter'?: number;
  Plans?: PlanNode[];
};
const walk = (node: PlanNode): PlanNode[] => [node, ...(node.Plans ?? []).flatMap(walk)];

let fx: Fixture;

beforeAll(async () => {
  fx = await setup();
  await withPrincipal(fx.ctx.db, fx.asA, async (tx) => {
    for (const path of ['clients/acme', 'clients/secret', 'notes']) {
      await ensureFolder(tx, fx.asA, path);
    }
  });
  const { memory } = await remember(fx.ctx, fx.asA, { text: 'Seed', folder: 'notes' });
  await fx.admin.execute(
    sql`update nodes set access = 'restricted' where workspace_id = ${fx.kenso} and path = 'clients/secret'`,
  );
  // One in ten each: in the folder neither editor reads, b@test's private one, retired, archived,
  // past its valid_to. Four share each created_at, so a tie in uses and time goes to the id. All
  // are of one strength, so the brief's strongest are the newest ones.
  await fx.admin.execute(sql`
    with f as (
      select (select id from nodes where workspace_id = ${fx.kenso} and path = 'clients/acme') acme,
             (select id from nodes where workspace_id = ${fx.kenso} and path = 'notes') notes,
             (select id from nodes where workspace_id = ${fx.kenso} and path = 'clients/secret') secret,
             (select text_enc from memories where id = ${memory.id}) text_enc)
    insert into memories (workspace_id, folder_node_id, owner_principal_id, text_enc, status,
                          author_principal_id, dedupe_key, kind, created_at, valid_to)
    select ${fx.kenso},
           case g % 10 when 0 then f.secret when 1 then null when 2 then f.notes else f.acme end,
           case when g % 10 = 1 then ${fx.b}::uuid end, f.text_enc,
           case g % 10 when 3 then 'retired' when 4 then 'archived' else 'unreviewed' end,
           ${fx.a}, 'seed-' || g, 'fact', now() - (g / 4) * interval '10 minutes',
           case when g % 10 = 5 then now() - interval '1 hour' end
      from f, generate_series(1, ${MEMORIES}) g`);
  await fx.admin.execute(sql`analyze memories`);
}, 120_000);
afterAll(() => fx?.close());

/** Gives the memory at each place of a random order (`rn`, from 1) `uses` reads; null: no row. */
async function use(uses: SQL): Promise<void> {
  await fx.admin.execute(sql`delete from item_usage where workspace_id = ${fx.kenso}`);
  // Each use counts in one of the four counters, by place, and every row was shown.
  await fx.admin.execute(sql`
    insert into item_usage (workspace_id, item_kind, item_id, shown, reads, cited, acted_ok, useful)
    select ${fx.kenso}, 'memory', id, 7, case rn % 4 when 0 then uses else 0 end,
           case rn % 4 when 1 then uses else 0 end, case rn % 4 when 2 then uses else 0 end,
           case rn % 4 when 3 then uses else 0 end
      from (select id, rn, (${uses})::int as uses
              from (select id, row_number() over (order by md5(id::text)) rn from memories
                     where workspace_id = ${fx.kenso} and dedupe_key like 'seed-%') r) x
     where uses is not null`);
  await fx.admin.execute(sql`analyze item_usage`);
}
/** A large workspace's shape, scaled: a few used a lot, place 200 inside a long tie, most used once. */
const LARGE = sql`case when rn <= 30 then 1000 / rn when rn <= 700 then 3 when rn <= 1500 then 2
                            when rn <= 4500 then 1 when rn <= 5500 then 0 end`;

/** Planner settings of a server with much memory: CI's Postgres has the defaults. */
const asLargeServer = (tx: Tx) =>
  tx.execute(sql`
    select set_config('random_page_cost', '1.1', true), set_config('jit', 'off', true),
           set_config('effective_cache_size', '44GB', true), set_config('work_mem', '32MB', true)`);

const candidates = (caller: Caller) =>
  withPrincipal(fx.ctx.db, caller, async (tx) => {
    await asLargeServer(tx);
    const rows = await tx.execute<{ id: string }>(briefMemoryReads(caller, null).candidates);
    return rows.map((row) => row.id);
  });
/** Every live memory the caller reads, sorted by uses, then newest: the list's own definition. */
const mostUsed = (caller: Caller) =>
  withPrincipal(fx.ctx.db, caller, async (tx) => {
    const rows = await tx.execute<{ id: string; uses: number }>(sql`
      select m.id, coalesce(u.reads + u.cited + u.acted_ok + u.useful, 0) as uses
        from memories m
        left join item_usage u
          on u.workspace_id = m.workspace_id and u.item_kind = 'memory' and u.item_id = m.id
       where m.workspace_id = ${caller.workspaceId}
         and (m.folder_node_id is not null or m.owner_principal_id = ${caller.actsAs})
         and m.status in ('unreviewed', 'accepted') and (m.valid_to is null or m.valid_to > now())
       order by uses desc, m.created_at desc, m.id desc`);
    return [...rows];
  });

describe("the whole workspace's most used memories", () => {
  it('are walked in order of use, down to place 200 and its ties, not all looked up', async () => {
    await use(LARGE);
    const used = 4_500;
    for (const caller of [fx.asA, fx.asAgent]) {
      const [row] = await withPrincipal(fx.ctx.db, caller, async (tx) => {
        await asLargeServer(tx);
        return tx.execute<{ 'QUERY PLAN': unknown }>(
          sql`explain (analyze, format json) ${briefMemoryReads(caller, null).candidates}`,
        );
      });
      const raw = row?.['QUERY PLAN'];
      const plans = (typeof raw === 'string' ? JSON.parse(raw) : raw) as { Plan: PlanNode }[];
      const scans = plans
        .flatMap((entry) => walk(entry.Plan))
        .filter((node) => node['Relation Name'] === 'item_usage');
      const read = scans.reduce(
        (sum, node) =>
          sum +
          ((node['Actual Rows'] ?? 0) + (node['Rows Removed by Filter'] ?? 0)) *
            (node['Actual Loops'] ?? 0),
        0,
      );
      // The 700 used three times or more, a few under them until one the caller reads ends the tie,
      // and the uses of the 200 newest and the 200 strongest.
      expect(read).toBeGreaterThanOrEqual(700);
      expect(read).toBeLessThan(700 + 2 * LISTED + 50);
      expect(read).toBeLessThan(used / 3);
      expect(scans.map((node) => node['Index Name'])).toContain(INDEX);
    }
  });

  // Each shape by the place in a random order. The random order puts hidden, retired, archived and
  // expired memories at every place, the first ones included.
  const shapes: [string, SQL][] = [
    ['place 200 inside a long tie', LARGE],
    ['every used memory used once', sql`case when rn <= 3000 then 1 end`],
    ['no two used the same', sql`case when rn <= 2000 then 2001 - rn end`],
    ['a tie of two', sql`case when rn <= 2000 then 1001 - rn / 2 end`],
    ['fewer than 200 used', sql`case when rn <= 150 then 1 + rn % 3 when rn <= 900 then 0 end`],
    ['none used', sql`case when rn <= 900 then 0 end`],
    ['no row of uses', sql`null`],
  ];
  it.each(shapes)('are the same 200 as sorting every memory gives: %s', async (_, uses) => {
    await use(uses);
    for (const caller of [fx.asA, fx.asB, fx.asAgent]) {
      const got = await candidates(caller);
      const want = (await mostUsed(caller)).map((row) => row.id);
      expect(got.slice(0, LISTED)).toEqual(want.slice(0, LISTED));
      expect(new Set(got).size).toBe(got.length);
      // What follows them, the strongest, is in the same order.
      const place = new Map(want.map((id, i) => [id, i]));
      const places = got.map((id) => place.get(id) ?? -1);
      expect(places).toEqual([...places].sort((x, y) => x - y));
      expect(places[0]).toBe(0);
    }
  });

  it('take all of a tie that place 200 splits, so the newest of it are listed', async () => {
    // 199 the caller reads are used twice and 400 once: place 200 is the newest of the 400.
    const rows = (await mostUsed(fx.asA)).map((row) => row.id);
    const twice = rows.slice(600, 799);
    const once = rows.slice(800, 1200);
    await fx.admin.execute(sql`delete from item_usage where workspace_id = ${fx.kenso}`);
    // The newest of the tie goes in last, so neither the table nor the index holds it first.
    await fx.admin.execute(sql`
      insert into item_usage (workspace_id, item_kind, item_id, reads)
      select ${fx.kenso}, 'memory', id, n
        from (select id, 2 as n, ord from unnest(${`{${twice.join(',')}}`}::uuid[]) with ordinality t(id, ord)
              union all
              select id, 1, ord from unnest(${`{${once.join(',')}}`}::uuid[]) with ordinality t(id, ord)) x
       order by ord desc`);
    await fx.admin.execute(sql`analyze item_usage`);
    const got = await candidates(fx.asA);
    expect(new Set(got.slice(0, 199))).toEqual(new Set(twice));
    expect(got[199]).toBe(once[0]);
    expect(got.slice(0, LISTED)).toEqual(
      (await mostUsed(fx.asA)).slice(0, LISTED).map((r) => r.id),
    );
  });
});
