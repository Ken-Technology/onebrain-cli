// The random sample of a rule's look (sample, access-rules/look.ts) asks about up to 80,000 memories
// whether the rule has a verdict on them. It has to look the verdicts up by the memory, whatever Postgres
// has counted in access_rule_hits by then. It once read every verdict of the rule for each memory, and the
// test of the walk (reach.test.ts) ran out of time in CI.
import { withLoop } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { FIRST_LOOK, type Rule, sample } from '../../src/access-rules/look.ts';
import { axisVector } from '../loop/helpers.ts';
import { type ApplyFixture, applyFixture, recording } from './apply-fixture.ts';

type PlanNode = {
  'Relation Name'?: string;
  'Index Name'?: string;
  'Index Cond'?: string;
  Plans?: PlanNode[];
};

/** About as many as the test of the walk judges. */
const JUDGED = 6_000;
const LEFT = 10;
const PAY = 'Only Ana may know what people earn, their salary';

let fx: ApplyFixture;
beforeAll(async () => {
  fx = await applyFixture();
}, 120_000);
afterAll(() => fx?.close());

const nodes = (node: PlanNode): PlanNode[] => [node, ...(node.Plans ?? []).flatMap(nodes)];

it('looks up the verdicts on each memory by its key, whatever Postgres has counted', async () => {
  // Counted here alone: autovacuum would do it at a time of its own.
  await fx.sql`alter table access_rule_hits set (autovacuum_enabled = false)`;
  await fx.sql`
    insert into memories (workspace_id, folder_node_id, text_enc, author_principal_id, dedupe_key)
    select ${fx.kenso}, ${fx.folderId}, '\\x00', ${fx.adminId}, 'judged-' || i
      from generate_series(1, ${JUDGED}) as i`;
  const left = await fx.seed(fx.other(LEFT));
  await fx.sql`analyze nodes, memories`;
  const { id } = await fx.draft(PAY);
  const judge = () => fx.sql`
    insert into access_rule_hits (rule_id, memory_id, workspace_id, rule_version, covered)
    select ${id}, id, ${fx.kenso}, 1, false from memories where dedupe_key like 'judged-%'`;
  await judge();
  const rule: Rule = {
    ...{ id, version: 1, sentence: PAY, workspaceId: fx.kenso, state: 'draft', replacesId: null },
    ...{
      distance: FIRST_LOOK,
      looked: false,
      walkAfter: null,
      walked: true,
      embedderFailed: false,
    },
  };
  const { deps, seen } = recording(fx.deps, /cross join lateral/);
  const sight = { vector: `[${axisVector(0).join(',')}]`, modelId: 'fake', words: null };
  const { found, all } = await sample(deps, rule, sight);
  expect(found.map((one) => one.id).sort()).toEqual([...left].sort());
  expect(all).toBe(true);
  expect(seen).toHaveLength(1);

  /** How the statement finds the verdicts on a memory, as Postgres plans it now. */
  const how = () =>
    withLoop(fx.deps.db, fx.kenso, async (tx) => {
      await tx.execute(sql`select set_config('enable_sort', 'off', true)`); // as sample does
      const [row] = await tx.execute<{ 'QUERY PLAN': { Plan: PlanNode }[] }>(
        sql`explain (format json) ${seen[0] as SQL}`,
      );
      return nodes(row?.['QUERY PLAN'][0]?.Plan as PlanNode)
        .filter((node) => node['Relation Name'] === 'access_rule_hits')
        .map((node) => /\bmemory_id >?= /.test(node['Index Cond'] ?? '') || node['Index Name']);
    });
  const plans: Record<string, unknown> = { never: await how() };
  await fx.sql`analyze access_rule_hits`;
  plans.now = await how();
  await fx.sql`delete from access_rule_hits`;
  await fx.sql`analyze access_rule_hits`; // its pages are still there, with nothing in them
  await judge();
  plans['when all were deleted'] = await how();
  await fx.sql`truncate access_rule_hits`;
  await fx.sql`analyze access_rule_hits`;
  await judge();
  plans['when it was empty'] = await how();
  const byKey = [true];
  expect(plans).toEqual({
    never: byKey,
    now: byKey,
    'when all were deleted': byKey,
    'when it was empty': byKey,
  });
});
