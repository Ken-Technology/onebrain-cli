// DEV-16062: memories_created_idx (packages/db/sql/303-memories-created.sql) orders a workspace's
// memories by time. GET memories and Home's counts of the last 7 days and of each day read it from
// the newest down instead of sorting or scanning every memory, and the brief's decisions read
// memories_kind_created_idx the same way (DEV-22156, 364-search-memory-kinds.sql); the brief's
// candidates start from item_usage, the newest memories and (task 155) the strongest, from
// memories_strength_idx (packages/db/sql/311-brief-strength.sql). On the memories fixture: a@test
// and b@test are editors, clients/secret is restricted with no grant, a private memory is its
// owner's.
import { randomUUID } from 'node:crypto';
import { type Caller, type Db, type Tx, withPrincipal } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { briefMemoryReads } from '../../src/brief/brief.ts';
import { getLoopActivity } from '../../src/loop/activity.ts';
import { getLoopOverview } from '../../src/loop/overview.ts';
import { listMemories } from '../../src/memories/list.ts';
import { remember } from '../../src/memories/remember.ts';
import { visibleTo } from '../../src/memories/shape.ts';
import { confidenceOf } from '../../src/salience/confidence.ts';
import { tierOf } from '../../src/salience/tier.ts';
import { ensureFolder } from '../../src/tree/nodes.ts';
import type { Ctx, VerifyState } from '../../src/types.ts';
import { type Fixture, setup } from './fixture.ts';

const INDEX = 'memories_created_idx';
const STRENGTH_INDEX = 'memories_strength_idx';
const KIND_INDEX = 'memories_kind_created_idx';
const MEMORIES = 30_000; // over 180 days, the newest now
const DAYS = 180;

type PlanNode = {
  'Node Type': string;
  'Relation Name'?: string;
  'Index Name'?: string;
  'Index Cond'?: string;
  'Plan Rows': number;
  'Actual Rows'?: number;
  'Actual Loops'?: number;
  'Rows Removed by Filter'?: number;
  Plans?: PlanNode[];
};

let fx: Fixture;
// The memories the brief must never show a@test (or b@test), however much they were used.
const hidden = { secret: '', privateOfB: '', privateOfA: '', retired: '', expired: '' };

beforeAll(async () => {
  fx = await setup();
  await withPrincipal(fx.ctx.db, fx.asA, async (tx) => {
    for (const path of [
      'clients/acme',
      'clients/secret',
      'clients/small',
      'clients/none',
      'notes',
    ]) {
      await ensureFolder(tx, fx.asA, path);
    }
  });
  const { memory } = await remember(fx.ctx, fx.asA, { text: 'Seed', folder: 'notes' });
  await fx.admin.execute(
    sql`update nodes set access = 'restricted' where workspace_id = ${fx.kenso} and path = 'clients/secret'`,
  );
  // MEMORIES rows like a team's at work: newest first in time as inserted, every fifth status not live,
  // one in twenty a decision, a few private, a tenth in the folder neither editor reads, 30 in
  // clients/small, every tier and none, some checked by the verifier. The text is the seed's
  // ciphertext: the statements below are explained or select no text.
  await fx.admin.execute(sql`
    with f as (
      select (select id from nodes where workspace_id = ${fx.kenso} and path = 'clients/acme') acme,
             (select id from nodes where workspace_id = ${fx.kenso} and path = 'notes') notes,
             (select id from nodes where workspace_id = ${fx.kenso} and path = 'clients/secret') secret,
             (select id from nodes where workspace_id = ${fx.kenso} and path = 'clients/small') small,
             (select text_enc from memories where id = ${memory.id}) text_enc)
    insert into memories (workspace_id, folder_node_id, owner_principal_id, text_enc, status,
                          author_principal_id, dedupe_key, kind, created_at, valid_from, valid_to,
                          source_tier, verify_state, verifier_confidence)
    select ${fx.kenso},
           case when g % 1000 = 4 then f.small when g % 20 in (0, 1) then null
                when g % 20 in (2, 3) then f.secret when g % 2 = 0 then f.acme else f.notes end,
           case g % 20 when 1 then ${fx.b}::uuid else ${fx.a}::uuid end,
           f.text_enc,
           case g % 10 when 5 then 'retired' when 7 then 'archived' when 3 then 'accepted' else 'unreviewed' end,
           ${fx.a}, ${'seed-'} || g, case when g % 20 = 9 then 'decision' else 'fact' end,
           now() - (g::double precision / ${MEMORIES}) * ${DAYS} * interval '1 day',
           now() - (g::double precision / ${MEMORIES}) * ${DAYS} * interval '1 day',
           case when g % 97 = 0 then now() - interval '1 hour' end,
           nullif(g % 7, 0),
           case g % 11 when 0 then 'supported' when 1 then 'unsupported' when 2 then 'capped'
                       when 3 then 'waiting' end,
           case g % 22 when 0 then 1 when 11 then 0.6 end
      from f, generate_series(1, ${MEMORIES}) g`);
  // Used: 400 of them, uses 1 to 3 (ties on purpose), 10 in clients/small, and the most in the
  // secret folder, in b@test's and a@test's private memories, in a retired one and one past
  // valid_to. Shown only: 1,000 more.
  const pick = async (where: SQL) =>
    (
      (
        await fx.admin.execute<{ id: string }>(sql`
        select id from memories where workspace_id = ${fx.kenso} and dedupe_key like 'seed-%'
           and ${where} order by created_at limit 1`)
      )[0] as { id: string }
    ).id;
  const folder = (paths: string[]) =>
    sql`folder_node_id in (select id from nodes where workspace_id = ${fx.kenso}
                             and path in (${sql.join(
                               paths.map((p) => sql`${p}`),
                               sql`, `,
                             )}))`;
  const live = sql`status = 'unreviewed' and valid_to is null`;
  // Each hidden for one reason only.
  hidden.secret = await pick(sql`${folder(['clients/secret'])} and ${live}`);
  hidden.privateOfB = await pick(
    sql`folder_node_id is null and owner_principal_id = ${fx.b} and ${live}`,
  );
  hidden.privateOfA = await pick(
    sql`folder_node_id is null and owner_principal_id = ${fx.a} and ${live}`,
  );
  hidden.retired = await pick(sql`${folder(['clients/acme', 'notes'])} and status = 'retired'`);
  hidden.expired = await pick(
    sql`${folder(['clients/acme', 'notes'])} and status = 'unreviewed' and valid_to is not null`,
  );
  await fx.admin.execute(sql`
    insert into item_usage (workspace_id, item_kind, item_id, shown, reads, cited, acted_ok, useful)
    select ${fx.kenso}, 'memory', id, 2,
           case when rn <= 400 then rn % 3 else 0 end, case when rn <= 400 then rn % 2 else 0 end,
           0, case when rn <= 400 and rn % 3 = 0 then 1 else 0 end
      from (select id, row_number() over (order by md5(id::text)) rn
              from memories where workspace_id = ${fx.kenso} and dedupe_key like 'seed-%') x
     where rn <= 1400`);
  await fx.admin.execute(sql`
    insert into item_usage (workspace_id, item_kind, item_id, cited)
    select ${fx.kenso}, 'memory', id, 1 + n % 2
      from (select id, row_number() over (order by created_at) n from memories
             where ${folder(['clients/small'])}) x
     where n <= 10
    on conflict (workspace_id, item_kind, item_id) do update set cited = excluded.cited`);
  await fx.admin.execute(sql`
    insert into item_usage (workspace_id, item_kind, item_id, reads)
    select ${fx.kenso}, 'memory', id, 1000 - ord
      from unnest(${`{${Object.values(hidden).join(',')}}`}::uuid[]) with ordinality t(id, ord)
    on conflict (workspace_id, item_kind, item_id) do update set reads = excluded.reads`);
  // And as strong as a row makes a memory (tier 1, supported at 1: 0.9), so the strongest take them.
  await fx.admin.execute(sql`
    update memories set source_tier = 1, verify_state = 'supported', verifier_confidence = 1
     where id = any(${`{${Object.values(hidden).join(',')}}`}::uuid[])`);
  await fx.admin.execute(sql`analyze memories`);
  await fx.admin.execute(sql`analyze item_usage`);
}, 120_000);
afterAll(() => fx?.close());

const dialect = new PgDialect();
const walk = (node: PlanNode): PlanNode[] => [node, ...(node.Plans ?? []).flatMap(walk)];
const plansOf = (raw: unknown): PlanNode[] =>
  ((typeof raw === 'string' ? JSON.parse(raw) : raw) as { Plan: PlanNode }[]).map((e) => e.Plan);
/**
 * The statement's own reads of memories: not those of the improvements policy, which looks up the
 * memories a loop proposal cites (98-loop-orphan-visibility.sql) under each read of improvements.
 */
const memoryScans = (plans: PlanNode[]) => {
  const outside = (node: PlanNode): PlanNode[] =>
    node['Relation Name'] === 'improvements' ? [] : [node, ...(node.Plans ?? []).flatMap(outside)];
  return plans.flatMap(outside).filter((node) => node['Relation Name'] === 'memories');
};

/**
 * Sequential and bitmap scans off for the transaction. On a test table the planner may read every
 * row and sort, which proves nothing; on a large table it takes the index by itself (DEV-16062 has
 * the numbers). With these off, a plan that still sorts or reads every memory has no other way.
 */
const noScans = (tx: Tx) =>
  tx.execute(
    sql`select set_config('enable_seqscan', 'off', true), set_config('enable_bitmapscan', 'off', true)`,
  );

/**
 * Runs `fn` with a ctx whose transactions explain, instead of running, every statement whose text
 * `pick` matches: that statement answers no rows and its plan is kept. Every other statement runs.
 * So the domain function's own statement is planned, as onebrain_app with its app.* settings.
 */
async function explaining(
  pick: (text: string) => boolean,
  fn: (ctx: Ctx) => Promise<unknown>,
): Promise<PlanNode[]> {
  const plans: PlanNode[] = [];
  const db = fx.ctx.db;
  const explain = (tx: Tx) =>
    new Proxy(tx, {
      get(target, prop, receiver) {
        if (prop !== 'execute') return Reflect.get(target, prop, receiver);
        return async (query: SQL) => {
          if (!pick(dialect.sqlToQuery(query).sql)) return target.execute(query);
          const [row] = await target.execute<{ 'QUERY PLAN': unknown }>(
            sql`explain (format json) ${query}`,
          );
          plans.push(...plansOf(row?.['QUERY PLAN']));
          return [];
        };
      },
    });
  const wrapped = new Proxy(db, {
    get(target, prop, receiver) {
      if (prop !== 'transaction') return Reflect.get(target, prop, receiver);
      return (run: (tx: Tx) => Promise<unknown>, config?: Parameters<Db['transaction']>[1]) =>
        target.transaction(async (tx) => {
          await noScans(tx);
          return run(explain(tx));
        }, config);
    },
  }) as Db;
  await fn({ ...fx.ctx, db: wrapped });
  expect(plans.length, 'no statement matched').toBeGreaterThan(0);
  return plans;
}

/** The first Limit node of the plans, and everything under it. */
const underLimit = (plans: PlanNode[]): PlanNode[] => {
  const limit = plans.flatMap(walk).find((node) => node['Node Type'] === 'Limit');
  expect(limit, 'a Limit').toBeDefined();
  return walk(limit as PlanNode);
};
const sorts = (nodes: PlanNode[]) =>
  nodes.filter((node) => node['Node Type'] === 'Sort' || node['Node Type'] === 'Incremental Sort');

describe('GET memories', () => {
  it('reads the first page through the index, newest first, with no sort under its limit', async () => {
    const plans = await explaining(
      (text) => text.includes('with page as'),
      (ctx) => listMemories(ctx, fx.asA, {}),
    );
    const page = underLimit(plans);
    expect(sorts(page)).toEqual([]);
    expect(page.some((node) => node['Index Name'] === INDEX)).toBe(true);
  });

  it('starts a later page at its cursor in the index, not at the newest memory', async () => {
    const cursor = Buffer.from(`2026-06-01T00:00:00.000000Z|${randomUUID()}`).toString('base64url');
    const plans = await explaining(
      (text) => text.includes('with page as'),
      (ctx) => listMemories(ctx, fx.asA, { cursor }),
    );
    const page = underLimit(plans);
    expect(sorts(page)).toEqual([]);
    const scan = page.find((node) => node['Index Name'] === INDEX);
    expect(scan?.['Index Cond']).toMatch(/created_at/);
  });

  it('reads a page of one kind through the kind index, newest first, with no sort under its limit', async () => {
    // DEV-22156: a kind's own memories, not every memory walked by time for the kind's.
    const plans = await explaining(
      (text) => text.includes('with page as'),
      (ctx) => listMemories(ctx, fx.asA, { kind: 'decision' }),
    );
    const page = underLimit(plans);
    expect(sorts(page)).toEqual([]);
    const scan = page.find((node) => node['Index Name'] === KIND_INDEX);
    expect(scan?.['Index Cond']).toMatch(/kind = 'decision'::text/);
  });
});

describe("Home's counts", () => {
  it('counts the memories of the last 7 days from the index', async () => {
    const plans = await explaining(
      (text) => text.includes('from memories'),
      (ctx) => getLoopOverview(ctx, fx.asA),
    );
    const scans = memoryScans(plans);
    expect(scans.length).toBeGreaterThan(0);
    for (const scan of scans) {
      expect(scan['Index Name']).toBe(INDEX);
      expect(scan['Index Cond']).toMatch(/created_at >=/);
    }
  });

  it('counts the memories of each day from the index, and the planner knows how few that is', async () => {
    const plans = await explaining(
      (text) => text.includes('from memories'),
      (ctx) => getLoopActivity(ctx, fx.asA, { days: 7, tz: 'UTC' }),
    );
    const scans = memoryScans(plans);
    expect(scans.length).toBeGreaterThan(0);
    for (const scan of scans) {
      expect(scan['Index Name']).toBe(INDEX);
      expect(scan['Index Cond']).toMatch(/created_at >=/);
      // 7 of 180 days is about 1,200 rows. A bound the planner cannot see (a CTE's column) it
      // takes as a third of the table, and then reads every memory on a real one.
      expect(scan['Plan Rows']).toBeLessThan(MEMORIES / 10);
    }
  });
});

describe("the brief's reads", () => {
  const explainRead = (
    caller: Caller,
    read: 'decisions' | 'candidates',
    paths: string[] | null,
    noSort = false,
  ) =>
    withPrincipal(fx.ctx.db, caller, async (tx) => {
      await noScans(tx);
      if (noSort) await tx.execute(sql`select set_config('enable_sort', 'off', true)`);
      const [row] = await tx.execute<{ 'QUERY PLAN': unknown }>(
        sql`explain (format json) ${briefMemoryReads(caller, paths)[read]}`,
      );
      return plansOf(row?.['QUERY PLAN']);
    });

  it('reads the recent decisions from the index, with no sort under the limit', async () => {
    // DEV-22156: memories_kind_created_idx holds each kind newest first, so the read walks only the
    // workspace's decisions of the last days. Not every decision sorted, nor every memory walked.
    const page = underLimit(await explainRead(fx.asA, 'decisions', null));
    expect(sorts(page)).toEqual([]);
    const scan = page.find((node) => node['Index Name'] === KIND_INDEX);
    expect(scan?.['Index Cond']).toMatch(/kind = 'decision'::text\) AND \(created_at >/);
  });

  it("starts the whole workspace's candidates from the used memories, the newest and the strongest: it never sorts every memory", async () => {
    for (const caller of [fx.asA, fx.asAgent]) {
      // Sorts off too: on a table this small the planner would as soon sort every memory as walk
      // the newest 200 (at a million it walks). What sorts with sorts off cannot do otherwise.
      const plans = await explainRead(caller, 'candidates', null, true);
      // Each read of memories either finds one memory by its id (a used one) or walks an index
      // under a limit, with no sort between them: memories_created_idx for the newest,
      // memories_strength_idx for the strongest. The item_usage policy's own look at memories,
      // under each read of item_usage, is the same as before and left out.
      const walked: string[] = [];
      const check = (node: PlanNode, above: PlanNode[]) => {
        if (node['Relation Name'] === 'item_usage') return;
        if (node['Relation Name'] === 'memories') {
          expect(node['Node Type']).not.toBe('Seq Scan');
          if (!/(^|\W)id = /.test(node['Index Cond'] ?? '')) {
            expect([INDEX, STRENGTH_INDEX]).toContain(node['Index Name']);
            walked.push(node['Index Name'] ?? '');
            const limit = above.findLastIndex((up) => up['Node Type'] === 'Limit');
            expect(limit, 'a limit above the walk').toBeGreaterThanOrEqual(0);
            expect(sorts(above.slice(limit))).toEqual([]);
          }
        }
        for (const child of node.Plans ?? []) check(child, [...above, node]);
      };
      for (const plan of plans) check(plan, []);
      expect(walked.sort()).toEqual([INDEX, STRENGTH_INDEX]);
    }
  });

  /**
   * The rows the statement's scans of `relation` read, over every loop, the policies' own reads
   * included: those each scan returned and those its filter dropped (EXPLAIN ANALYZE gives both per
   * loop).
   */
  const rowsRead = (plans: PlanNode[], relation: string) =>
    plans
      .flatMap(walk)
      .filter((node) => node['Relation Name'] === relation)
      .reduce(
        (sum, node) =>
          sum +
          ((node['Actual Rows'] ?? 0) + (node['Rows Removed by Filter'] ?? 0)) *
            (node['Actual Loops'] ?? 0),
        0,
      );

  it("reads a scope's candidates from the scope's memories, not from every used memory", async () => {
    // clients/small holds 30 memories, 10 of them used; the workspace holds over 400 used ones, and
    // a large one tens of thousands. A brief scoped to a folder, or asked by a key limited to it,
    // reads that folder's memories and their uses, and so does not grow with the workspace. A
    // scope with no prefix also reads the caller's own private memories and their uses, through
    // the owner's index, and none of anyone else's (task 194, F19). b@test asks it: every memory
    // b owns is private, as every save writes it (a memory's place is a folder or an owner,
    // memories/keys.ts); the seed gives a an owner on shared memories too.
    const count = async (query: SQL) =>
      ((await fx.admin.execute<{ n: number }>(query))[0] as { n: number }).n;
    const size = await count(sql`
      select count(*)::int n from memories m join nodes n on n.id = m.folder_node_id
       where m.workspace_id = ${fx.kenso} and n.path = 'clients/small'`);
    const used = await count(sql`
      select count(*)::int n from item_usage where workspace_id = ${fx.kenso} and item_kind = 'memory'
         and (reads > 0 or cited > 0 or acted_ok > 0 or useful > 0)`);
    expect(used).toBeGreaterThan(10 * size);
    const ownedByB = await count(sql`
      select count(*)::int n from memories
       where workspace_id = ${fx.kenso} and owner_principal_id = ${fx.b}`);
    expect(MEMORIES).toBeGreaterThan(10 * ownedByB);
    // Those of b's with a use row are read once more by id: item_usage_app shows a use only of a
    // memory the caller reads. How many is up to the seed's random pick of the used, 60 to 85 in
    // practice, which put the read over a bound that left them out about one run in three.
    const usedByB = await count(sql`
      select count(*)::int n from item_usage u
        join memories m on m.workspace_id = u.workspace_id and m.id = u.item_id
       where u.workspace_id = ${fx.kenso} and u.item_kind = 'memory'
         and m.folder_node_id is null and m.owner_principal_id = ${fx.b}`);
    const cases: [Caller, string[] | null][] = [
      [fx.asB, ['clients/small']],
      [fx.asB, ['clients/none']], // a folder with no memories
      [{ ...fx.asAgent, pathPrefix: 'clients/small' }, null],
    ];
    for (const [caller, paths] of cases) {
      const plans = await withPrincipal(fx.ctx.db, caller, async (tx) => {
        await noScans(tx);
        const [row] = await tx.execute<{ 'QUERY PLAN': unknown }>(
          sql`explain (analyze, format json) ${briefMemoryReads(caller, paths).candidates}`,
        );
        return plansOf(row?.['QUERY PLAN']);
      });
      const label = `${caller.pathPrefix ?? ''} ${paths ?? ''}`;
      const mine = paths !== null && !caller.pathPrefix ? ownedByB : 0;
      expect
        .soft(rowsRead(plans, 'item_usage'), `item_usage, ${label}`)
        .toBeLessThanOrEqual(2 * size + mine);
      expect
        .soft(rowsRead(plans, 'memories'), `memories, ${label}`)
        .toBeLessThanOrEqual(4 * size + mine + (mine > 0 ? usedByB : 0));
    }
  });

  type LiveRow = {
    id: string;
    source_tier: number | null;
    verify_state: VerifyState | null;
    verifier_confidence: number | null;
    newest: number;
  };
  /**
   * Every live memory the caller reads, sorted as the brief sorted its candidates before DEV-16062
   * (the most used first, then the newest), with what its strength is made of and its place among
   * the newest. A scope keeps the private ones too (task 194, F19); a key's prefix never does.
   */
  const everyLive = (caller: Caller, paths: string[] | null) => {
    const within = (list: string[]) =>
      sql`(${sql.join(
        list.map((p) => sql`(n.path = ${p} or starts_with(n.path, ${`${p}/`}))`),
        sql` or `,
      )})`;
    return withPrincipal(fx.ctx.db, caller, (tx) =>
      tx.execute<LiveRow>(sql`
        select m.id, m.source_tier, m.verify_state, m.verifier_confidence,
               row_number() over (order by m.created_at desc, m.id desc)::int as newest
          from memories m
          left join nodes n on n.id = m.folder_node_id
          left join item_usage u
            on u.workspace_id = m.workspace_id and u.item_kind = 'memory' and u.item_id = m.id
         where m.workspace_id = ${caller.workspaceId} and ${visibleTo(caller)}
           and (m.folder_node_id is null or n.deleted_at is null)
           and m.status in ('unreviewed', 'accepted') and (m.valid_to is null or m.valid_to > now())
           and ${paths ? sql`(m.folder_node_id is null or ${within(paths)})` : sql`true`}
           and ${caller.pathPrefix ? within([caller.pathPrefix]) : sql`true`}
         order by coalesce(u.reads + u.cited + u.acted_ok + u.useful, 0) desc, m.created_at desc,
                  m.id desc`),
    );
  };
  /** The confidence confidenceOf gives a memory from its row alone: no use, source or reach. */
  const strength = (row: LiveRow) =>
    confidenceOf(
      {
        kind: 'memory',
        tier: tierOf({ sourceTier: row.source_tier }),
        corroboration: 1,
        verifyState: row.verify_state,
        verifierConfidence: row.verifier_confidence,
        uses: 0,
        lastUsedAt: null,
        createdAt: new Date(),
        reach: 0,
        wrong: 0,
        overdue: false,
        contradicted: false,
      },
      new Date(),
    ).value;
  /**
   * The candidates as the brief must read them, worked out another way: the 200 most used of
   * everyLive, and its 200 strongest by confidenceOf, then newest; the most used first.
   */
  const expected = async (caller: Caller, paths: string[] | null) => {
    const rows = await everyLive(caller, paths);
    const strongest = [...rows]
      .sort((x, y) => strength(y) - strength(x) || x.newest - y.newest)
      .slice(0, 200);
    const picked = new Set([...rows.slice(0, 200), ...strongest].map((row) => row.id));
    return rows.filter((row) => picked.has(row.id)).map((row) => row.id);
  };
  const candidates = (caller: Caller, paths: string[] | null) =>
    withPrincipal(fx.ctx.db, caller, async (tx) =>
      (await tx.execute<{ id: string }>(briefMemoryReads(caller, paths).candidates)).map(
        (row) => row.id,
      ),
    );

  it('picks the 200 most used and the 200 strongest, the most used first, as sorting every memory twice does', async () => {
    const cases: [Caller, string[] | null][] = [
      [fx.asA, null],
      [fx.asB, null],
      [fx.asAgent, null],
      [fx.asA, ['notes']],
      [fx.asA, ['clients']],
      [fx.asB, ['clients/acme', 'notes']],
      [{ ...fx.asAgent, pathPrefix: 'clients' }, null],
    ];
    for (const [caller, paths] of cases) {
      const now = await candidates(caller, paths);
      const want = await expected(caller, paths);
      // The strongest are mostly others than the most used: the sorts differ.
      expect(want.length).toBeGreaterThan(300);
      expect(now).toEqual(want);
    }
    // A prefix with fewer than 200 live memories: all of them, the used ones first. (A scope adds
    // the caller's private memories, over 200 here.)
    const key = { ...fx.asAgent, pathPrefix: 'clients/small' };
    const few = await candidates(key, null);
    expect(few.length).toBeGreaterThan(10);
    expect(few.length).toBeLessThan(200);
    expect(few).toEqual(await expected(key, null));
  });

  it('never shows a memory the caller cannot read or that is not live, however much it was used', async () => {
    const forA = await candidates(fx.asA, null);
    const forB = await candidates(fx.asB, null);
    // The most used lead: each editor's own private memory, and not the other's.
    expect(forA[0]).toBe(hidden.privateOfA);
    expect(forB[0]).toBe(hidden.privateOfB);
    for (const name of ['secret', 'privateOfB', 'retired', 'expired'] as const) {
      expect(forA, name).not.toContain(hidden[name]);
    }
    for (const name of ['secret', 'privateOfA', 'retired', 'expired'] as const) {
      expect(forB, name).not.toContain(hidden[name]);
    }
    // Narrowed to the folders that hold them, by a scope or by a key's prefix: still none of them,
    // though each would lead the list.
    const narrowed: [Caller, string[] | null][] = [
      [fx.asA, ['clients', 'notes']],
      [fx.asB, ['clients', 'notes']],
      [{ ...fx.asAgent, pathPrefix: 'clients' }, null],
      [{ ...fx.asAgent, pathPrefix: 'notes' }, ['clients', 'notes']],
    ];
    for (const [caller, paths] of narrowed) {
      const got = await candidates(caller, paths);
      expect(got.length).toBeGreaterThan(0);
      for (const name of ['secret', 'retired', 'expired'] as const) {
        expect(got, `${name}, ${caller.pathPrefix ?? ''} ${paths ?? ''}`).not.toContain(
          hidden[name],
        );
      }
    }
  });
});
