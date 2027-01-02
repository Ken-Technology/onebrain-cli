// DEV-20831: the summary step (queueSummaries) looks, every 5 minutes, for the sessions that wait for
// their summary. With no index of its own it read every session the workspace ever captured, also when
// none waited. Here it goes down source_items_summary_due_idx (368-summary-due-index.sql) to the
// waiting ones alone, as the loop's role under its access rules, with the planner settings of a server
// with much memory and nothing switched off: the planner picks the index by itself. What the step
// sends, and in which order, is the job of queue-summaries.test.ts; here it answers the same rows with
// the index and without.
import { createMemoryObjectClient, createObjectFileStore } from '@onebrain/core';
import { withLoop } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { queueSummaries } from '../../src/loop/tick/queue-summaries.ts';
import { summarizeSource } from '../../src/transcripts/summarize.ts';
import { type LoopFixture, loopFixture, recordingDb, type Statement } from './helpers.ts';

type PlanNode = {
  'Node Type': string;
  'Relation Name'?: string;
  'Index Name'?: string;
  'Shared Hit Blocks': number;
  'Shared Read Blocks': number;
  Plans?: PlanNode[];
};

const INDEX = 'source_items_summary_due_idx';
const SESSIONS = 20_000;
/** About the share that waits in a large workspace: one session in eleven. */
const WAITING = 1_800;
const PLANNER = {
  random_page_cost: '1.1',
  effective_cache_size: '44GB',
  work_mem: '32MB',
  jit: 'off',
};
/** Postgres plans a statement for its values at first and may keep one plan for any values later. */
const MODES = ['force_custom_plan', 'force_generic_plan'];

let fx: LoopFixture;
let pick: Statement;

beforeAll(async () => {
  fx = await loopFixture({ env: { TRANSCRIPT_RETENTION: 'on' } });
  // One every 2 minutes back from now, 28 days of them. The newest wait, as on a server in use.
  await fx.admin.execute(sql`
    insert into source_items (workspace_id, kind, folder_node_id, content_enc, content_hash,
                              occurred_at, created_at, summary_at)
    select ${fx.kenso}, 'session', ${fx.folderId}, decode(repeat(md5(i::text), 20), 'hex'),
           md5('bulk-' || i), at, at, case when i > ${WAITING} then at + interval '20 minutes' end
      from generate_series(1, ${SESSIONS}) as i,
           lateral (select now() - make_interval(mins => 2 * i) as at) as t`);
  // Every kind of row the step passes over, and those it takes back, among the waiting ones.
  const some = (nth: number, set: SQL) =>
    fx.admin.execute(sql`
      update source_items set ${set} where id in (
        select id from source_items where summary_at is null and kind = 'session'
         order by created_at desc offset ${nth * 10} limit 10)`);
  const [gone] = await fx.sql`
    insert into nodes (workspace_id, kind, name, path, ancestors, owner_principal_id, visibility,
                       access, write_policy, deleted_at)
    values (${fx.kenso}, 'folder', 'gone', 'gone', '{}', ${fx.asAdmin.principalId}, 'workspace',
            'open', 'inherit', now()) returning id`;
  await some(0, sql`content_removed_at = now(), content_enc = null`);
  await some(1, sql`summary_tried_at = now()`);
  await some(2, sql`summary_tried_at = now() - interval '3 days', summary_tries = 1`);
  await some(3, sql`summary_tried_at = now() - interval '3 days', summary_tries = 2`);
  await some(4, sql`folder_node_id = ${gone?.id}`);
  await some(5, sql`folder_node_id = null, owner_principal_id = ${fx.asA.principalId}`);
  await some(6, sql`kind = 'upload'`);
  await some(
    7,
    sql`workspace_id = ${fx.other}, folder_node_id = null, owner_principal_id = ${fx.asA.principalId}`,
  );
  await fx.admin.execute(sql`vacuum analyze source_items`);

  // With a transcripts store, as a server with an object store has: the step then takes sessions
  // from either place.
  const transcripts = createObjectFileStore(createMemoryObjectClient(), 'transcripts');
  const { db, statements } = recordingDb(fx.deps.db);
  await queueSummaries({ ...fx.deps, db, transcripts }, await fx.state());
  const picks = statements.filter((s) => /s\.summary_at is null/.test(s.sql));
  expect(picks).toHaveLength(1);
  pick = picks[0] as Statement;
});
afterAll(() => fx?.close());

const walk = (node: PlanNode): PlanNode[] => [node, ...(node.Plans ?? []).flatMap(walk)];
const literal = (value: unknown) => `'${String(value).replaceAll("'", "''")}'`;
const call = (of = pick) => `execute pick(${of.params.map(literal).join(', ')})`;

/** Runs `text` as the step does: the loop's role, its workspace, a read-only transaction. */
const asLoop = <T extends Record<string, unknown>>(text: () => string, set = {}, of = pick) =>
  withLoop(
    fx.deps.db,
    fx.kenso,
    async (tx) => {
      for (const [name, value] of Object.entries({ ...PLANNER, ...set })) {
        await tx.execute(sql`select set_config(${name}, ${value}, true)`);
      }
      await tx.execute(sql.raw(`prepare pick as ${of.sql}`));
      const rows = await tx.execute<T>(sql.raw(text()));
      await tx.execute(sql`deallocate pick`);
      return [...rows];
    },
    { readOnly: true },
  );

const pages = (node: PlanNode) => node['Shared Hit Blocks'] + node['Shared Read Blocks'];

/** How a statement finds its sessions, with each way of planning: the index, and the pages read. */
async function scans(of = pick) {
  const found: { index: string; pages: number }[] = [];
  for (const mode of MODES) {
    const [row] = await asLoop<{ 'QUERY PLAN': unknown }>(
      () => `explain (analyze, buffers, format json) ${call(of)}`,
      { plan_cache_mode: mode },
      of,
    );
    const raw = row?.['QUERY PLAN'];
    const [plan] = (typeof raw === 'string' ? JSON.parse(raw) : raw) as { Plan: PlanNode }[];
    // The scan of source_items, without the folder lookup it makes for each row (a SubPlan in it).
    const [scan, ...more] = walk((plan as { Plan: PlanNode }).Plan).filter(
      (node) => node['Relation Name'] === 'source_items',
    );
    expect(more).toEqual([]);
    const { Plans: inside = [], ...read } = scan as PlanNode;
    const bitmap = inside.find((node) => node['Node Type'] === 'Bitmap Index Scan');
    const lookups = inside.filter((node) => node !== bitmap);
    found.push({
      index: (bitmap ?? read)['Index Name'] ?? read['Node Type'],
      pages: pages(read) - lookups.reduce((sum, node) => sum + pages(node), 0),
    });
  }
  return found;
}

/** The table's own pages: what a scan of every session reads at the least. */
const tablePages = async () =>
  Number((await fx.sql`select pg_relation_size('source_items') / 8192 as n`)[0]?.n);

/** The step's answer, and the answer of a read of the whole table. */
async function answers() {
  const ids = async (set = {}) => await asLoop<{ id: string; fresh: boolean }>(() => call(), set);
  return {
    indexed: await ids(),
    whole: await ids({
      enable_indexscan: 'off',
      enable_bitmapscan: 'off',
      enable_indexonlyscan: 'off',
    }),
  };
}

it('reads the waiting sessions alone, and answers the same rows in the same order', async () => {
  const all = await tablePages();
  for (const scan of await scans()) {
    expect(scan.index).toBe(INDEX);
    expect(scan.pages).toBeLessThan(all / 5); // the waiting ones are 9% of the sessions
  }
  const { indexed, whole } = await answers();
  expect(indexed).toHaveLength(200); // tickSources
  expect(indexed).toEqual(whole);
});

/** Every session has its summary, and the statistics know it. */
async function noneWaits() {
  await fx.admin.execute(
    sql`update source_items set summary_at = now() where summary_at is null and kind = 'session'`,
  );
  await fx.admin.execute(sql`vacuum analyze source_items`);
}

it('reads next to nothing once no session waits', async () => {
  // Again until the vacuum could clear the index: a transaction open elsewhere in this database at
  // that moment, such as the analyze of another table, makes it keep the entries of the old rows.
  await expect
    .poll(
      async () => {
        await noneWaits();
        return Math.max(...(await scans()).map((scan) => scan.pages));
      },
      { timeout: 20_000, interval: 500 },
    )
    .toBeLessThanOrEqual(3);
  for (const scan of await scans()) expect(scan.index).toBe(INDEX);
  const { indexed, whole } = await answers();
  expect(indexed).toEqual([]);
  expect(whole).toEqual([]);
});

// The statistics know no row without a summary, and 1,000 sessions arrive. Then the check of one
// session looks as cheap to the planner through the index of the waiting ones as through its id, and
// that way it reads them all.
it('finds the one session of a job by its id, however many wait that the statistics do not know', async () => {
  await fx.sql`alter table source_items set (autovacuum_enabled = false)`;
  await fx.sql`update source_items set summary_at = now() where summary_at is null`;
  await fx.sql`vacuum analyze source_items`;
  await fx.sql`
    update source_items set summary_at = null where id in (
      select id from source_items where kind = 'session' and workspace_id = ${fx.kenso}
        and content_removed_at is null order by md5(id::text) limit 1000)`;
  const [done] = await fx.sql`
    select id from source_items where kind = 'session' and summary_at is not null
       and workspace_id = ${fx.kenso} limit 1`;
  const { db, statements } = recordingDb(fx.deps.db);
  await summarizeSource({ ...fx.deps, db }, { workspaceId: fx.kenso, sourceId: done?.id });
  const checks = statements.filter((s) => /loop_erasure_open/.test(s.sql));
  expect(checks).toHaveLength(1);
  for (const scan of await scans(checks[0] as Statement)) {
    // Either key holds the id; the planner is free to take the one with the workspace.
    expect(['source_items_pkey', 'source_items_workspace_id_unique']).toContain(scan.index);
    expect(scan.pages).toBeLessThan(20);
  }
});
