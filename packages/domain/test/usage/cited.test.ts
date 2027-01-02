import { randomUUID } from 'node:crypto';
import { withLoop } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createLoopImprovement } from '../../src/loop/propose/create.ts';
import { applyGated } from '../../src/loop/propose/direct.ts';
import { recordCited } from '../../src/usage/loop.ts';
import { type LoopFixture, loopFixture } from '../loop/helpers.ts';
import { addFile, addMemory } from '../loop/propose-helpers.ts';

let fx: LoopFixture;
beforeAll(async () => {
  fx = await loopFixture({ calibrated: true });
});
afterAll(() => fx?.close());

type Row = {
  workspace_id: string;
  item_kind: string;
  item_id: string;
  principal_id: string;
  event: string;
};
const cited = async () =>
  (
    await fx.admin.execute<Row>(
      sql`select workspace_id, item_kind, item_id, principal_id, event from usage_events
           where event = 'cited'`,
    )
  )
    .map((row) => ({ ...row }))
    .sort((x, y) => x.item_id.localeCompare(y.item_id));
const expected = (ids: string[], agent: string) =>
  [...ids].sort().map((id) => ({
    workspace_id: fx.kenso,
    item_kind: 'memory',
    item_id: id,
    principal_id: agent,
    event: 'cited',
  }));

it('records one cited event per memory, as the agent, in the loop workspace', async () => {
  await fx.admin.execute(sql`delete from usage_events`);
  const [first, second] = [randomUUID(), randomUUID()];
  const agent = await withLoop(fx.deps.db, fx.kenso, async (tx, agentId) => {
    await recordCited(tx, fx.deps, agentId, [first, second, first]);
    return agentId;
  });
  expect(await cited()).toEqual(expected([first, second], agent));
});

it('records nothing for no memory', async () => {
  await fx.admin.execute(sql`delete from usage_events`);
  await withLoop(fx.deps.db, fx.kenso, (tx, agentId) => recordCited(tx, fx.deps, agentId, []));
  expect(await fx.admin.execute(sql`select 1 from usage_events`)).toHaveLength(0);
});

it('an applied loop change records a cited event for each memory it cites', async () => {
  const body = '# Pricing\nThe plan costs 30 dollars a month.';
  const nodeId = await addFile(fx, 'notes/pricing.md', body);
  const memoryIds = [
    await addMemory(fx, 'The plan now costs 25 dollars a month (call).'),
    await addMemory(fx, 'Pricing moved to 25 dollars monthly (mail).'),
  ];
  const made = await withLoop(fx.deps.db, fx.kenso, (tx, agent) =>
    createLoopImprovement(tx, fx.deps, agent, {
      nodeId,
      baseVersion: 1,
      title: 'Change the price to 25 dollars',
      why: '2 memories say 25 dollars',
      newBody: '# Pricing\nThe plan costs 25 dollars a month.',
      memoryIds,
      privateTo: null,
      edits: [
        {
          op: 'replace',
          find: 'The plan costs 30 dollars a month.',
          with: 'The plan costs 25 dollars a month.',
          memories: memoryIds,
        },
      ],
      detail: { kind: 'edit', editsApplied: 1 },
    }),
  );
  await fx.admin.execute(sql`delete from usage_events`);
  const { result, agent } = await withLoop(fx.deps.db, fx.kenso, async (tx, agentId) => ({
    result: await applyGated(tx, fx.deps, agentId, made.improvementId),
    agent: agentId,
  }));
  expect(result).toEqual({ applied: true, version: 2 });
  expect(await cited()).toEqual(expected(memoryIds, agent));
  const [one] = await fx.admin.execute<{ kind: string; name: string }>(
    sql`select kind, display_name as name from principals where id = ${agent}`,
  );
  expect(one).toMatchObject({ kind: 'agent', name: 'one-brain' });
});
