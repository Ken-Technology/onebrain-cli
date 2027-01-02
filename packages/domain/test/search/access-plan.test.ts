// 102-readable-once.sql, 3.: the policies a search passes look a row's node up in the caller's sorted
// readable nodes by halves. Never with a scan of the whole array for every row (32-access-fast.sql: 121 s),
// nor with a hash of all of them for each table (DEV-35179).
import { type Tx, withPrincipal } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { filters, fullText } from '../../src/search/query.ts';
import { type Fixture, setup } from './fixture.ts';

type PlanNode = {
  'Node Type': string;
  'Relation Name'?: string;
  Filter?: string;
  Plans?: PlanNode[];
};

let fx: Fixture;
beforeAll(async () => {
  fx = await setup();
  for (let i = 0; i < 3; i++) await fx.file(`clients/c${i}.md`, `Client onboarding ${i}`);
});
afterAll(() => fx?.close());

/** Every plan node under `node`, itself first. */
const walk = (node: PlanNode): PlanNode[] => [node, ...(node.Plans ?? []).flatMap(walk)];

it('plans the chunks policy of the full-text statement as a look-up in the sorted set', async () => {
  const plans: PlanNode[] = [];
  await withPrincipal(fx.ctx.db, fx.asA, async (tx) => {
    // Runs search's own statement under explain: fullText only calls tx.execute.
    const explaining = {
      execute: async (query: SQL) => {
        const [row] = await tx.execute<{ 'QUERY PLAN': { Plan: PlanNode }[] }>(
          sql`explain (format json) ${query}`,
        );
        plans.push(...(row?.['QUERY PLAN'] ?? []).map((entry) => entry.Plan));
        return [];
      },
    } as unknown as Tx;
    await fullText(
      explaining,
      'how do we handle client onboarding emails',
      filters(['file', 'skill', 'memory'], null, null),
    );
  });
  const scans = plans.flatMap(walk).filter((node) => node['Relation Name'] === 'chunks');
  expect(scans.length).toBeGreaterThan(0);
  for (const scan of scans) {
    expect(scan.Filter).toMatch(/width_bucket\(node_id, \(InitPlan \d+\)\.col1\)\] = node_id/);
    expect(scan.Filter).not.toMatch(/SubPlan/);
    expect(scan.Filter).not.toMatch(/= ANY/);
  }
});
