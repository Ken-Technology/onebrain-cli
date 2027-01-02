// DEV-38781: at every tick, so every 5 minutes, queueExtractions looks for the sessions and the uploads
// that have no extraction row. The scan it made for them once an hour before read every source since
// the switch-on, and all of extractions. Here each look goes down an index to the few sources it is
// about, as the loop's role under its access rules, with a server's planner settings and nothing
// switched off, however many old sessions the outcomes index holds. What the step makes of them is the
// job of extract.test.ts.
import { withLoop } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { queueExtractions } from '../../src/loop/tick/queue-extractions.ts';
import { type LoopFixture, loopFixture, recordingDb, type Statement } from './helpers.ts';

type PlanNode = {
  'Node Type': string;
  'Relation Name'?: string;
  'Index Name'?: string;
  'Shared Hit Blocks': number;
  'Shared Read Blocks': number;
  Plans?: PlanNode[];
};

/** 28 days of sessions. About a third are old ones never marked. */
const SESSIONS = 20_000;
const OLD_UNMARKED = 6_800;
const IMPORTS = 8_000;
const PLANNER = {
  random_page_cost: '1.1',
  effective_cache_size: '44GB',
  work_mem: '32MB',
  jit: 'off',
};

let fx: LoopFixture;
let looks: Statement[];
let missed: string;

beforeAll(async () => {
  fx = await loopFixture();
  await fx.admin.execute(sql`
    update loop_settings set enabled_at = now() - interval '60 days' where workspace_id = ${fx.kenso}`);
  // One every 2 minutes back from now. The oldest have no outcomes mark, as from before there was one.
  await fx.admin.execute(sql`
    insert into source_items (workspace_id, kind, folder_node_id, content_enc, content_hash,
                              created_at, outcomes_at)
    select ${fx.kenso}, 'session', ${fx.folderId}, decode(repeat(md5(i::text), 20), 'hex'),
           md5('bulk-' || i), now() - make_interval(mins => 2 * i),
           case when i <= ${SESSIONS - OLD_UNMARKED} then now() end
      from generate_series(1, ${SESSIONS}) as i`);
  await fx.admin.execute(sql`
    insert into source_items (workspace_id, kind, folder_node_id, content_enc, content_hash, created_at)
    select ${fx.kenso}, 'import', ${fx.folderId}, decode(repeat(md5(i::text), 20), 'hex'),
           md5('import-' || i), now() - make_interval(mins => 5 * i)
      from generate_series(1, ${IMPORTS}) as i`);
  // Five of the newest wait to be read: a row, and no mark yet.
  await fx.admin.execute(sql`
    update source_items set outcomes_at = null
     where content_hash in (select md5('bulk-' || i) from generate_series(1, 5) as i)`);
  await fx.admin.execute(sql`
    insert into extractions (workspace_id, source_item_id, ordinal, state)
    select workspace_id, id, 0, case when outcomes_at is null and created_at > now() - interval '1 day'
                                     then 'queued' else 'done' end
      from source_items where kind = 'session'`);
  await fx.admin.execute(sql`vacuum analyze source_items`);
  await fx.admin.execute(sql`vacuum analyze extractions`);

  const { db, statements } = recordingDb(fx.deps.db);
  const extractionScans = new Map([[fx.kenso, fx.deps.now().getTime()]]); // no full scan is due
  await queueExtractions({ ...fx.deps, db, extractionScans }, await fx.state());
  looks = statements.filter((s) => /insert into extractions/.test(s.sql));
  missed = await fx.addSource('user: a session nobody queued');
});
afterAll(() => fx?.close());

const walk = (node: PlanNode): PlanNode[] => [node, ...(node.Plans ?? []).flatMap(walk)];

/** How a look finds its sources in one way of planning, the pages it reads, and what it picked. */
async function run(look: Statement, mode: string) {
  const args = look.params.map((value) => `'${String(value).replaceAll("'", "''")}'`).join(', ');
  return withLoop(fx.deps.db, fx.kenso, async (tx) => {
    for (const [name, value] of Object.entries({ ...PLANNER, plan_cache_mode: mode })) {
      await tx.execute(sql`select set_config(${name}, ${value}, true)`);
    }
    await tx.execute(sql.raw(`prepare look as ${look.sql}`));
    await tx.execute(sql`savepoint before`);
    const [row] = await tx.execute<{ 'QUERY PLAN': unknown }>(
      sql.raw(`explain (analyze, buffers, format json) execute look(${args})`),
    );
    await tx.execute(sql`rollback to before`);
    const [answer] = await tx.execute<{ picked: number }>(sql.raw(`execute look(${args})`));
    const made = await tx.execute<{ source_item_id: string }>(
      sql`select source_item_id from extractions where source_item_id = ${missed}`,
    );
    await tx.execute(sql`rollback to before`); // the row it made is for the next way of planning
    await tx.execute(sql`deallocate look`);
    const raw = row?.['QUERY PLAN'];
    const [plan] = (typeof raw === 'string' ? JSON.parse(raw) : raw) as { Plan: PlanNode }[];
    const { Plan } = plan as { Plan: PlanNode };
    const scan = (table: string) =>
      walk(Plan)
        .filter((n) => n['Relation Name'] === table && n['Node Type'] !== 'ModifyTable')
        .map((n) => n['Index Name'] ?? n['Node Type']);
    return {
      sources: scan('source_items'),
      extractions: scan('extractions'),
      pages: Plan['Shared Hit Blocks'] + Plan['Shared Read Blocks'],
      picked: answer?.picked,
      made: made.length,
    };
  });
}

// Postgres plans a statement for its values at first and may keep one plan for any values later.
it.each(['force_custom_plan', 'force_generic_plan'])(
  'each look reads the few sources it is about, down an index (%s)',
  async (mode) => {
    expect(looks).toHaveLength(2);
    const [sessions, uploads] = [
      await run(looks[0] as Statement, mode),
      await run(looks[1] as Statement, mode),
    ];
    expect(sessions).toMatchObject({
      sources: ['source_items_outcomes_due_idx'],
      extractions: ['extractions_source_ordinal_idx'],
      picked: 1,
      made: 1,
    });
    expect(uploads).toMatchObject({
      sources: ['source_items_hash_unique'],
      extractions: ['extractions_source_ordinal_idx'],
      picked: 0,
      made: 0,
    });
    // Six sessions of the week have no mark, 6,800 older ones have none either.
    expect(sessions.pages).toBeLessThan(120);
    expect(uploads.pages).toBeLessThan(20);
  },
);
