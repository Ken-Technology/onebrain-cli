// Task 173: a derived fix marks a file's rows handled only when the model saw the version it is
// applied to. A revert that lands while a fix job waits for its model leaves the rows open, and
// the next fixDerived tick sends a job for the version the file has now.
import type { ModelProvider } from '@onebrain/core';
import { withLoop } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { getFile } from '../../src/files/get.ts';
import { createLoopImprovement } from '../../src/loop/propose/create.ts';
import { applyGated } from '../../src/loop/propose/direct.ts';
import { runDraft } from '../../src/loop/propose/draft.ts';
import { fixDerived } from '../../src/loop/tick/fix-derived.ts';
import { revertChanges } from '../../src/loop/tick/revert.ts';
import type { DraftJob, LoopDeps } from '../../src/types.ts';
import { type LoopFixture, loopFixture } from './helpers.ts';
import { addFile, addMemory } from './propose-helpers.ts';

let fx: LoopFixture;
beforeAll(async () => {
  fx = await loopFixture({ calibrated: true });
  // clients is pinned to review in the fixture (task 70); this test sets its own folder to direct (interfaces 13).
  await fx.admin.execute(sql`update nodes set write_policy = 'direct' where id = ${fx.folderId}`);
}, 60_000);
afterAll(() => fx?.close());

const body = (month: string | null) =>
  `# Acme\n\n${month ? `Renewal is in ${month}.\n\n` : ''}Acme pays by invoice.\n`;
const TAKE_OUT = {
  change: true,
  title: 'Take out the renewal month',
  why: 'The memories behind it were forgotten',
  edits: [{ find: 'Renewal is in March.\n\n', with: '', corrections: [1, 2] }],
};
let serial = 0;

/** A loop change from `from` to `to` on version `base`, citing `memories`, applied through applyGated. */
const change = (nodeId: string, base: number, from: string, to: string, memories: string[]) =>
  withLoop(fx.deps.db, fx.kenso, async (tx, agentId) => {
    const made = await createLoopImprovement(tx, fx.deps, agentId, {
      nodeId,
      baseVersion: base,
      title: `Move the renewal to ${to}`,
      why: `Two memories say ${to}`,
      newBody: body(to),
      memoryIds: memories,
      privateTo: null,
      edits: [
        { op: 'replace', find: `Renewal is in ${from}.`, with: `Renewal is in ${to}.`, memories },
      ],
      detail: { kind: 'edit' },
    });
    const result = await applyGated(tx, fx.deps, agentId, made.improvementId);
    if (!result.applied) throw new Error(`not applied: ${result.reason}`);
    return made.improvementId;
  });

const fixJobs = (nodeId: string) =>
  fx.sent
    .map((job) => job.data as unknown as DraftJob)
    .filter((job) => job.kind === 'fix' && job.nodeId === nodeId);
const fixTick = async () => fixDerived(fx.deps, await fx.state());
const handled = async (nodeId: string, memoryIds: string[]) =>
  (
    await fx.admin.execute<{ fixed_at: Date | null }>(sql`
      select fixed_at from memory_targets
      where node_id = ${nodeId} and memory_id = any (${`{${memoryIds.join(',')}}`}::uuid[])`)
  ).map((row) => row.fixed_at !== null);

/**
 * The file May (version 1), then a loop change to March (2) and, unless `april` is false, one to
 * April (3), each citing two memories. Both March memories are forgotten, and the tick sends one
 * fix job naming them.
 */
async function forgottenMarch(april = true) {
  const path = `clients/acme/read-version-${++serial}.md`;
  const nodeId = await addFile(fx, path, body('May'));
  const march = [
    await addMemory(fx, `Acme renews in March (${serial}a).`),
    await addMemory(fx, `The Acme renewal moved to March (${serial}b).`),
  ];
  const aprilIds = [
    await addMemory(fx, `Acme renews in April (${serial}c).`),
    await addMemory(fx, `The Acme renewal moved to April (${serial}d).`),
  ];
  await change(nodeId, 1, 'May', 'March', march);
  const later = april ? await change(nodeId, 2, 'March', 'April', aprilIds) : '';
  for (const id of march) {
    await fx.admin.execute(sql`update memories set status = 'retired' where id = ${id}`);
  }
  await fixTick();
  expect(fixJobs(nodeId)).toHaveLength(1);
  const job = fixJobs(nodeId)[0] as DraftJob;
  expect([...job.memoryIds].sort()).toEqual([...march].sort());
  const read = async () => (await getFile(fx.ctx, fx.asA, { path })).body;
  return { nodeId, march, april: aprilIds, later, job, read };
}

/**
 * The loop's deps, whose model runs `meanwhile` once before it answers: after prepareFix read the
 * file, before applyFix reads it again.
 */
function whileCalling(meanwhile: () => Promise<void>): LoopDeps {
  let ran = false;
  return {
    ...fx.deps,
    provider: (endpoint, key) => {
      const model = fx.deps.provider(endpoint, key);
      const wrapped: ModelProvider = {
        ...model,
        async complete(request, schema) {
          if (!ran) {
            ran = true;
            await meanwhile();
          }
          return model.complete(request, schema);
        },
      };
      return wrapped;
    },
  };
}

/** Two readers mark the April memories wrong and the revert step brings March back as version 4. */
async function revertApril(april: string[]): Promise<void> {
  for (const [memoryId, principal] of [
    [april[0], fx.a],
    [april[1], fx.b],
  ] as const) {
    await fx.admin.execute(sql`
      insert into usage_events (workspace_id, item_kind, item_id, principal_id, event, at)
      values (${fx.kenso}, 'memory', ${memoryId as string}, ${principal}, 'feedback_wrong', now())`);
  }
  await revertChanges(fx.deps, await fx.state());
}

const revertedAt = async (changeId: string) =>
  (
    await fx.admin.execute<{ reverted_at: Date | null }>(
      sql`select reverted_at from improvements where id = ${changeId}`,
    )
  )[0]?.reverted_at;

it('makes no edit and marks nothing handled when a revert wrote the file while the model read it', async () => {
  const fix = await forgottenMarch();
  // The model reads version 3, which says April: nothing of March to take out. While it answers,
  // the revert writes version 4 with March back.
  fx.provider.script([{ answer: { change: false, title: '', why: '', edits: [] } }]);
  await runDraft(
    whileCalling(() => revertApril(fix.april)),
    fix.job,
  );
  expect(await revertedAt(fix.later)).not.toBeNull();
  expect(await fix.read()).toBe(body('March'));
  expect(await handled(fix.nodeId, fix.march)).toEqual([false, false]);

  // The next tick sends a job for version 4, which takes the claim out.
  await fixTick();
  expect(fixJobs(fix.nodeId)).toHaveLength(2);
  fx.provider.script([{ answer: TAKE_OUT }]);
  await runDraft(fx.deps, fixJobs(fix.nodeId)[1] as DraftJob);
  expect(await fix.read()).toBe(body(null));
  expect(await handled(fix.nodeId, fix.march)).toEqual([true, true]);
  await fixTick();
  expect(fixJobs(fix.nodeId)).toHaveLength(2);
});

it('gives up on a failed call without marking the rows handled when the file moved meanwhile', async () => {
  const fix = await forgottenMarch();
  // A wrong-shaped answer fails the call for good; the revert wrote version 4 while it was out.
  fx.provider.script([{ answer: { nothing: true } }]);
  await runDraft(
    whileCalling(() => revertApril(fix.april)),
    fix.job,
  );
  expect(await fix.read()).toBe(body('March'));
  expect(await handled(fix.nodeId, fix.march)).toEqual([false, false]);
  await fixTick();
  expect(fixJobs(fix.nodeId)).toHaveLength(2);
});

it('still makes a fix on the version the model read, and marks its rows handled', async () => {
  const fix = await forgottenMarch(false);
  // Nothing wrote the file while the model read version 2: the removal applies, as before.
  fx.provider.script([{ answer: TAKE_OUT }]);
  await runDraft(
    whileCalling(async () => {}),
    fix.job,
  );
  expect(await fix.read()).toBe(body(null));
  expect(await handled(fix.nodeId, fix.march)).toEqual([true, true]);
  await fixTick();
  expect(fixJobs(fix.nodeId)).toHaveLength(1);
});
