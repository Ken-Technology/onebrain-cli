// S-tier task 123: only a person's restore in the web app keeps the dream pass's time step from
// rewriting a memory again (loop_time_restored, packages/db/sql/284-stier-dream-time.sql). A
// memory an agent restored after the step rewrote it is read and rewritten again.
import type { Caller } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { rewriteTimeBound } from '../../src/dream/steps/time.ts';
import type { DreamRun } from '../../src/dream/steps.ts';
import { restoreMemory } from '../../src/memories/restore.ts';
import { testCaller } from '../helpers.ts';
import { type LoopFixture, loopFixture } from '../loop/helpers.ts';
import { addMemory } from '../loop/propose-helpers.ts';

let fx: LoopFixture;
let asAgent: Caller; // an agent of a@test, as packages/domain/test/memories/restore.test.ts makes it

beforeAll(async () => {
  fx = await loopFixture();
  const [agent] = await fx.sql`
    insert into principals (kind, display_name, workspace_id, owner_kind, owner_principal_id)
    values ('agent', 'a-claude', ${fx.kenso}, 'user', ${fx.a}) returning id`;
  asAgent = testCaller({
    principalId: agent?.id as string,
    kind: 'agent',
    displayName: 'a-claude',
    email: null,
    workspaceId: fx.kenso,
    workspaceSlug: 'kenso',
    role: 'editor',
    ownerPrincipalId: fx.a,
    actsAs: fx.a,
  });
});
afterAll(() => fx?.close());

const setDay = (day: string) => {
  fx.clock.now = new Date(`${day}T10:00:00Z`);
};
const statusOf = async (id: string) =>
  (await fx.one<{ status: string }>(sql`select status from memories where id = ${id}`)).status;

it('reads again a memory an agent restored after its rewrite, and not one a person restored in the web app', async () => {
  const { id } = await fx.one<{ id: string }>(sql`
    insert into dream_runs (workspace_id, folder_node_id, state)
    values (${fx.kenso}, ${fx.folderId}, 'running') returning id`);
  const run: DreamRun = {
    id,
    workspaceId: fx.kenso,
    folderNodeId: fx.folderId,
    ownerPrincipalId: null,
  };
  setDay('2025-11-10');
  const kickoff = await addMemory(fx, 'The Acme kickoff is planned for Friday 14 Nov 2025.');
  const review = await addMemory(fx, 'The Acme review is planned for Monday 17 Nov 2025.');
  const kickoffWas = {
    rewrite: true,
    confirmedBy: null,
    text: 'The Acme kickoff was planned for 14 Nov 2025.',
  };
  const reviewWas = {
    rewrite: true,
    confirmedBy: null,
    text: 'The Acme review was planned for 17 Nov 2025.',
  };
  setDay('2025-11-20');
  fx.provider.script([{ answer: kickoffWas }, { answer: reviewWas }]);
  expect(await rewriteTimeBound(fx.deps, run)).toBe(2);
  await restoreMemory(fx.ctx, asAgent, kickoff);
  await restoreMemory(fx.ctx, fx.asA, review);

  // A week on: the agent's restore is read and rewritten into the same words, so it is retired
  // again, by a new rewrite: each restore retired its memory's rewrite (task 200), so neither old
  // rewrite is read. The person's restore gets no call and stays.
  setDay('2025-11-28');
  const calls = fx.provider.calls.length;
  fx.provider.script([{ answer: kickoffWas }]);
  const rewritten = await rewriteTimeBound(fx.deps, run);
  const read = fx.provider.calls.slice(calls).map((call) => String(call.messages[0]?.content));
  expect(read.some((text) => text.includes('Friday 14 Nov'))).toBe(true);
  expect(read.some((text) => text.includes('Monday 17 Nov'))).toBe(false);
  expect(read).toHaveLength(1);
  expect(rewritten).toBe(1);
  expect(await statusOf(kickoff)).toBe('retired');
  expect(await statusOf(review)).toBe('unreviewed');
  const rewrites = await fx.sql`
    select supersedes_id as of, status from memories
     where supersedes_id in (${kickoff}, ${review}) order by created_at`;
  expect(rewrites).toEqual([
    { of: kickoff, status: 'retired' },
    { of: review, status: 'retired' },
    { of: kickoff, status: 'unreviewed' },
  ]);
});

it('a restore of a memory the step rewrote retires the rewrite, so only the original is live, whoever restores it (task 200)', async () => {
  // a@test's private place: the run above reads clients/acme only.
  const [row] = await fx.sql`
    insert into dream_runs (workspace_id, folder_node_id, owner_principal_id, state, started_at)
    values (${fx.kenso}, null, ${fx.a}, 'running', now()) returning id`;
  const run: DreamRun = {
    id: String(row?.id),
    workspaceId: fx.kenso,
    folderNodeId: null,
    ownerPrincipalId: fx.a,
  };
  const mine = { folderId: null, owner: fx.a };
  setDay('2026-03-02');
  const launch = await addMemory(fx, 'The Hooli launch is planned for Friday 13 Mar 2026.', mine);
  const audit = await addMemory(fx, 'The Hooli audit is planned for Monday 16 Mar 2026.', mine);
  const demo = await addMemory(fx, 'The Hooli demo is planned for Tuesday 17 Mar 2026.', mine);
  setDay('2026-03-20');
  const was = (text: string) => ({ answer: { rewrite: true, confirmedBy: null, text } });
  fx.provider.script([
    was('The Hooli launch was planned for 13 Mar 2026.'),
    was('The Hooli audit was planned for 16 Mar 2026.'),
    was('The Hooli demo was planned for 17 Mar 2026.'),
  ]);
  expect(await rewriteTimeBound(fx.deps, run)).toBe(3);
  const rewriteOf = async (id: string) =>
    fx.one<{ id: string; status: string; prior_status: string | null; valid_to: string | null }>(
      sql`select id, status, prior_status, valid_to from memories where supersedes_id = ${id}`,
    );
  const launchWas = await rewriteOf(launch);
  const auditWas = await rewriteOf(audit);
  expect(launchWas).toMatchObject({ status: 'unreviewed', valid_to: null });
  expect(auditWas).toMatchObject({ status: 'unreviewed', valid_to: null });

  fx.sent.length = 0;
  await restoreMemory(fx.ctx, fx.asA, launch); // a person in the web app
  await restoreMemory(fx.ctx, asAgent, audit); // an agent: what the step retired has no forget
  for (const [original, rewrite] of [
    [launch, launchWas],
    [audit, auditWas],
  ] as const) {
    expect(await statusOf(original)).toBe('unreviewed');
    const now = await rewriteOf(original);
    expect(now).toMatchObject({ id: rewrite.id, status: 'retired', prior_status: 'unreviewed' });
    expect(now.valid_to).not.toBeNull();
    // Undone, not forgotten: its words stay free to say again.
    expect(await fx.sql`select 1 from forgotten_memories where memory_id = ${rewrite.id}`).toEqual(
      [],
    );
    // The chunk job drops the rewrite's chunks, as after a forget.
    expect(fx.sent.some((job) => job.name === 'chunk' && job.data.ownerId === rewrite.id)).toBe(
      true,
    );
  }

  // A rewrite a person accepted: an agent's restore leaves it, no agent undoes a person's review.
  const demoWas = await rewriteOf(demo);
  await fx.sql`update memories set status = 'accepted' where id = ${demoWas.id}`;
  await restoreMemory(fx.ctx, asAgent, demo);
  expect(await statusOf(demo)).toBe('unreviewed');
  expect(await rewriteOf(demo)).toMatchObject({ status: 'accepted', valid_to: null });
});
