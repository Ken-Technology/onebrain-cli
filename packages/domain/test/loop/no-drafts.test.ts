// DEV-32643: the loop reads sessions and looks after memories, and changes no file. A draft would
// also write what an access rule hides into a file everyone reads. Real steps on a real database,
// with everything the loop once acted on waiting for it: memories due on a file, a new memory next
// to one, a private one on its owner's file, a deferred change its verifier would support, a
// change whose memories readers marked wrong, and one whose memory was forgotten.
import { QUEUES } from '@onebrain/core';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { runBatches } from '../../src/loop/batches.ts';
import { runLoopJob } from '../../src/loop/run.ts';
import { settleEverywhere } from '../../src/loop/settle-everywhere.ts';
import { thresholds } from '../../src/loop/thresholds.ts';
import { loopTick } from '../../src/loop/tick.ts';
import { forget } from '../../src/memories/forget.ts';
import { axisVector, type LoopFixture, loopFixture } from './helpers.ts';
import { addFile, addMemory, addTarget } from './propose-helpers.ts';
import { storeLoopChange } from './stored-change.ts';
import { fileAt, memoryAt } from './vectors.ts';

let fx: LoopFixture;
let due: string; // the file three memories have waited on for a month

/** A file, and the loop's change of it that cites two new memories: deferred, or applied. */
async function change(name: string, applied: boolean): Promise<string[]> {
  const path = `clients/acme/${name}.md`;
  await addFile(fx, path, '# Acme\n\nRenewal is in March.\n');
  const memoryIds = [
    await addMemory(fx, `Acme renews in April (${name}).`),
    await addMemory(fx, `The Acme renewal moved to April (${name}).`),
  ];
  const edit = { find: 'Renewal is in March.', with: 'Renewal is in April.' };
  await storeLoopChange(fx.deps, fx.kenso, { path, ...edit, memoryIds, applied });
  return memoryIds;
}

/** Every row of the three tables a draft writes, as text. */
const written = async () => {
  const rows = (table: string) =>
    fx.sql
      .unsafe(`select t::text as row from ${table} t order by t.id`)
      .then((found) => [...found]);
  return {
    improvements: await rows('improvements'),
    memory_targets: await rows('memory_targets'),
    file_versions: await rows('file_versions'),
  };
};
const drafts = () => fx.sent.filter((job) => job.name === QUEUES.loopPropose);
const loop = (set: { enabled?: boolean; mode?: 'direct' | 'batch' }) =>
  fx.sql`update loop_settings set ${fx.sql(set)} where workspace_id = ${fx.kenso}`;

beforeAll(async () => {
  fx = await loopFixture({ calibrated: true });
  await fx.sql`update nodes set write_policy = 'direct' where id = ${fx.folderId}`;
  due = await addFile(fx, 'clients/acme/pricing.md', '# Pricing\nThe plan costs 30 dollars.\n');
  for (const n of [1, 2, 3]) {
    const memoryId = await addMemory(fx, `The plan costs 25 dollars from June (${n}).`);
    await addTarget(fx, memoryId, due, { daysAgo: 30 });
  }
  const own = await addFile(fx, 'me/plan.md', '# Plan\nCall Acme.\n');
  const mine = await addMemory(fx, 'My plan is to call Globex.', { folderId: null });
  await addTarget(fx, mine, own, { daysAgo: 30 });
  await fileAt(fx, 'clients/acme/renewal.md', axisVector(10));
  await memoryAt(fx, { folderNodeId: fx.folderId }, 'Acme renews in May.', axisVector(10, 0.2));
  await change('deferred', false);
  await fx.sql`update improvements set created_at = created_at - interval '1 hour'`;
  const wrong = await change('wrong', true);
  for (const [i, reader] of [fx.a, fx.b].entries()) {
    await fx.sql`
      insert into usage_events (workspace_id, item_kind, item_id, principal_id, event)
      values (${fx.kenso}, 'memory', ${wrong[i] as string}, ${reader}, 'feedback_wrong')`;
  }
  const [gone] = await change('forgotten', true);
  await forget(fx.ctx, fx.asAdmin, { id: gone as string, reason: 'Acme stayed in March' });
  // The sessions those memories came from are read already: no extraction is due either.
  await fx.sql`
    insert into extractions (workspace_id, source_item_id, ordinal, state)
    select workspace_id, id, 0, 'done' from source_items where kind = 'session'`;
  // Never reviewed, and a year old: the file check would read it again.
  await fx.sql`update nodes set created_at = now() - interval '1 year' where id = ${due}`;
}, 60_000);
afterAll(() => fx?.close());
beforeEach(async () => {
  await loop({ enabled: true, mode: 'direct' });
  fx.sent.length = 0;
  // What the verifier or a draft would be answered, had either been asked.
  fx.provider.script([{ answer: { supported: true, confidence: 0.9, reason: 'quoted' } }]);
});

it('a tick drafts, gates, settles and reverts nothing, and calls no model', async () => {
  const before = await written();
  const calls = fx.provider.calls.length;
  expect(await loopTick(fx.deps)).toMatchObject({ workspaces: 1, failed: 0 });
  expect(await written()).toEqual(before);
  expect(drafts()).toEqual([]);
  expect(fx.provider.calls).toHaveLength(calls);
});

it('nor does the settle job where the loop is off', async () => {
  await loop({ enabled: false });
  const before = await written();
  const calls = fx.provider.calls.length;
  expect(await settleEverywhere(fx.deps)).toMatchObject({ workspaces: 1, failed: 0 });
  expect(await written()).toEqual(before);
  expect(drafts()).toEqual([]);
  expect(fx.provider.calls).toHaveLength(calls);
});

it('nor does a run without a date', async () => {
  // The first pass took the memories from before the last switch-on.
  await fx.sql`update loop_settings set enabled_at = now() where workspace_id = ${fx.kenso}`;
  const before = await written();
  await runLoopJob(fx.deps, { workspaceId: fx.kenso });
  expect(await written()).toEqual(before);
  expect(fx.sent).toEqual([]);
});

it('nor does the batch job, which submits none', async () => {
  await loop({ mode: 'batch' });
  const before = await written();
  const calls = fx.provider.calls.length;
  expect(await runBatches(fx.deps)).toEqual({ submitted: 0, applied: 0 });
  expect(await written()).toEqual(before);
  expect(fx.provider.calls).toHaveLength(calls);
});

it('a draft batch open at the deploy closes and is paid for, and what it answers is dropped', async () => {
  await loop({ mode: 'batch' });
  const draft = {
    workspaceId: fx.kenso,
    kind: 'edit',
    nodeId: due,
    privateTo: null,
    memoryIds: [],
  };
  const customIds = ['draft-answered', 'draft-failed'];
  const providerId = await fx.provider.submitBatch(
    customIds.map((customId) => ({
      customId,
      request: {
        messages: [{ role: 'user', content: 'Draft it.' }],
        schemaName: 'draft',
        jsonSchema: {},
      },
    })),
  );
  const items = customIds.map((customId) => ({ customId, kind: 'draft', draft, charsRead: 9 }));
  const { id } = await fx.one<{ id: string }>(sql`
    insert into loop_batches (workspace_id, provider_batch_id, endpoint, kind, items, estimate_microusd, cleanup)
    values (${fx.kenso}, ${providerId}, 'fake', 'draft', ${JSON.stringify(items)}::jsonb, 500,
            '{"key":"server","left":3}'::jsonb)
    returning id`);
  const edits = [{ find: '30 dollars', with: '25 dollars', memories: [1] }];
  fx.provider.script([
    { answer: { change: true, title: 'Change the price', why: '3 memories say so', edits } },
    { fail: 'server' },
  ]);
  fx.provider.finishBatches();
  const before = await written();

  expect((await runBatches(fx.deps)).submitted).toBe(0);
  expect(await fx.one(sql`select state, cleanup from loop_batches where id = ${id}`)).toEqual({
    state: 'finished',
    cleanup: null, // nothing is left at the provider
  });
  expect(fx.provider.held()).toEqual([]);
  expect([
    ...(await fx.sql`select batch, chars_read from model_usage where job_kind = 'draft'`),
  ]).toEqual([{ batch: true, chars_read: 9 }]);
  expect(await written()).toEqual(before);
  expect(fx.sent).toEqual([]);
});

it('a server that sets a drafting threshold still starts', () => {
  const LOOP_THRESHOLDS = { draftMinWaiting: 5, newFileMin: 9, newSkillMin: 6, firstPassGroups: 2 };
  expect(thresholds({ LOOP_THRESHOLDS })).toMatchObject(LOOP_THRESHOLDS);
});
