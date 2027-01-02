// The dream pass's archive step (S-tier D10): unconfirmed, 90 days old, unused for 90 days.
import { withLoop } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getDigest } from '../../src/digest/digest.ts';
import { archiveUnused } from '../../src/dream/steps/archive.ts';
import type { DreamRun } from '../../src/dream/steps.ts';
import { dreamTick } from '../../src/dream/tick.ts';
import { addEvidence } from '../../src/loop/save.ts';
import { restoreMemory } from '../../src/memories/restore.ts';
import { acceptMemory } from '../../src/memories/review.ts';
import { type LoopFixture, loopFixture } from '../loop/helpers.ts';
import { addFile, addMemory, addRestrictedFolder, addTarget } from '../loop/propose-helpers.ts';

let fx: LoopFixture;
const ids: Record<string, string> = {};
let acmeRun: DreamRun;
let archivedInAcme = 0;

/** A dream_runs row for a place, as task 37's check inserts it. */
const newRun = async (folderNodeId: string | null, ownerPrincipalId: string | null) => {
  const { id } = await fx.one<{ id: string }>(sql`
    insert into dream_runs (workspace_id, folder_node_id, owner_principal_id, state)
    values (${fx.kenso}, ${folderNodeId}, ${ownerPrincipalId}, 'running') returning id`);
  return { id, workspaceId: fx.kenso, folderNodeId, ownerPrincipalId };
};

/** A memory in clients/acme (or private to a@test), with a tier and an age in days. */
const memory = async (
  name: string,
  tier: number | null,
  days: number,
  opts: { privateTo?: string } = {},
) => {
  const id = await addMemory(
    fx,
    `Memory ${name}.`,
    opts.privateTo ? { folderId: null, owner: opts.privateTo } : {},
  );
  await fx.admin.execute(sql`
    update memories set source_tier = ${tier}, created_at = now() - make_interval(days => ${days})
     where id = ${id}`);
  ids[name] = id;
  return id;
};

const useEvent = (memoryId: string, event: string, daysAgo: number) =>
  fx.admin.execute(sql`
    insert into usage_events (workspace_id, item_kind, item_id, principal_id, event, at)
    values (${fx.kenso}, 'memory', ${memoryId}, ${fx.a}, ${event}, now() - make_interval(days => ${daysAgo}))`);

const statusOf = async (name: string) =>
  (await fx.one<{ status: string }>(sql`select status from memories where id = ${ids[name]}`))
    .status;

beforeAll(async () => {
  fx = await loopFixture();
  await memory('agent save 91 days', 4, 91);
  await memory('no tier 91 days', null, 91);
  await memory('conversation 91 days', 3, 91);
  await memory('tool output 91 days', 2, 91);
  await memory('agent save 89 days', 4, 89);
  // A person accepted it: only an unreviewed memory is archived, whatever its tier.
  await acceptMemory(fx.ctx, fx.asA, { id: await memory('accepted 91 days', 4, 91) });
  await useEvent(await memory('read 10 days ago', 4, 91), 'read', 10);
  await useEvent(await memory('read 100 days ago', 4, 120), 'read', 100);
  await useEvent(await memory('shown yesterday', 4, 91), 'shown', 1);
  await fx.admin.execute(sql`
    insert into item_usage (workspace_id, item_kind, item_id, reads, last_used_at)
    values (${fx.kenso}, 'memory', ${await memory('rolled up use', 4, 91)}, 1, now() - interval '5 days')`);
  await fx.admin.execute(sql`
    insert into item_usage (workspace_id, item_kind, item_id, cited, last_used_at)
    values (${fx.kenso}, 'memory', ${await memory('cited long ago', 4, 300)}, 1, now() - interval '200 days')`);
  const file = await addFile(fx, 'clients/acme/notes.md', '# Notes\n');
  await addTarget(fx, await memory('cited by a change', 4, 91), file, { state: 'cited' });
  const second = await memory('two sources', 4, 91);
  const source = await fx.addSource('user: a second quote');
  await withLoop(fx.deps.db, fx.kenso, (tx) =>
    addEvidence(tx, fx.deps, second, source, 'a second quote'),
  );
  await memory('private 91 days', 4, 91, { privateTo: fx.a });
  const retired = await memory('retired 91 days', 4, 91);
  await fx.admin.execute(
    sql`update memories set status = 'retired', valid_to = now() where id = ${retired}`,
  );

  acmeRun = await newRun(fx.folderId, null);
  archivedInAcme = await archiveUnused(fx.deps, acmeRun);
});
afterAll(() => fx?.close());

describe('archiveUnused', () => {
  it('archives the unconfirmed, old, unused memories of the run place and counts them', async () => {
    expect(archivedInAcme).toBe(5);
    for (const name of [
      'agent save 91 days',
      'no tier 91 days',
      'conversation 91 days',
      'read 100 days ago',
      'shown yesterday', // shown is not use
    ]) {
      expect(await statusOf(name), name).toBe('archived');
    }
  });

  it('keeps every other memory as it was', async () => {
    for (const name of [
      'tool output 91 days',
      'agent save 89 days',
      'read 10 days ago',
      'rolled up use',
      'cited long ago',
      'cited by a change',
      'two sources',
      'private 91 days',
    ]) {
      expect(await statusOf(name), name).toBe('unreviewed');
    }
    expect(await statusOf('accepted 91 days')).toBe('accepted');
    expect(await statusOf('retired 91 days')).toBe('retired');
  });

  it('writes archived_at and prior_status, keeps valid_to null, and records memory.archive', async () => {
    const row = await fx.one<{
      archived_at: Date | null;
      prior_status: string | null;
      valid_to: Date | null;
    }>(sql`select archived_at, prior_status, valid_to from memories
           where id = ${ids['agent save 91 days']}`);
    expect(row.archived_at).not.toBeNull();
    expect(row.prior_status).toBe('unreviewed');
    expect(row.valid_to).toBeNull();
    const events = await fx.admin.execute<{
      actor_principal_id: string;
      resource_kind: string;
      detail: unknown;
    }>(sql`select actor_principal_id, resource_kind, detail from audit_events
           where action = 'memory.archive' order by seq`);
    expect(events).toHaveLength(5);
    for (const event of events) {
      expect(event).toEqual({
        actor_principal_id: await fx.agentId(),
        resource_kind: 'memory',
        detail: { runId: acmeRun.id },
      });
    }
  });

  it('archives a private place only in a run of that place', async () => {
    const run = await newRun(null, fx.a);
    expect(await archiveUnused(fx.deps, run)).toBe(1);
    expect(await statusOf('private 91 days')).toBe('archived');
    expect(await archiveUnused(fx.deps, run)).toBe(0); // nothing left to archive
  });

  it('keeps a memory a person restored: a restore counts as a use', async () => {
    expect(await statusOf('no tier 91 days')).toBe('archived');
    await restoreMemory(fx.ctx, fx.asA, ids['no tier 91 days'] as string);
    expect(await archiveUnused(fx.deps, await newRun(fx.folderId, null))).toBe(0);
    expect(await statusOf('no tier 91 days')).toBe('unreviewed');
  });
});

describe('where the loop is off (task 184)', () => {
  const loopOn = (enabled: boolean) =>
    fx.admin.execute(
      sql`update loop_settings set enabled = ${enabled} where workspace_id = ${fx.kenso}`,
    );
  const runs = async () =>
    (await fx.one<{ n: number }>(sql`select count(*)::int as n from dream_runs`)).n;

  it('archives the unused memories of every place with no dream pass and no model call', async () => {
    await memory('off 91 days', 4, 91);
    await memory('private off 91 days', 4, 91, { privateTo: fx.b });
    // A deleted folder is no place a pass visits: its memories stay as they were.
    const gone = await addRestrictedFolder(fx, 'gone');
    const kept = await addMemory(fx, 'Memory in a deleted folder.', { folderId: gone });
    await fx.admin.execute(sql`
      update memories set source_tier = 4, created_at = now() - interval '91 days' where id = ${kept}`);
    await fx.admin.execute(sql`update nodes set deleted_at = now() where id = ${gone}`);
    const before = await runs();
    await loopOn(false);
    try {
      const calls = fx.provider.calls.length;
      expect(await dreamTick(fx.deps)).toEqual({ queued: 0, archived: 2 });
      expect(await statusOf('off 91 days')).toBe('archived');
      expect(await statusOf('private off 91 days')).toBe('archived');
      expect(
        (await fx.one<{ status: string }>(sql`select status from memories where id = ${kept}`))
          .status,
      ).toBe('unreviewed');
      expect(fx.provider.calls).toHaveLength(calls);
      expect(await runs()).toBe(before);
      const events = await fx.admin.execute<{ actor_principal_id: string; detail: unknown }>(sql`
        select actor_principal_id, detail from audit_events
         where action = 'memory.archive' and resource_id in (${ids['off 91 days']}, ${ids['private off 91 days']})`);
      expect(events).toEqual([
        { actor_principal_id: await fx.agentId(), detail: {} },
        { actor_principal_id: await fx.agentId(), detail: {} },
      ]);
    } finally {
      await loopOn(true);
    }
  });

  it('leaves a workspace whose loop is on to the dream pass', async () => {
    await memory('on 91 days', 4, 91);
    expect(await dreamTick(fx.deps)).toMatchObject({ archived: 0 });
    expect(await statusOf('on 91 days')).toBe('unreviewed');
    expect(await archiveUnused(fx.deps, await newRun(fx.folderId, null))).toBe(1);
    expect(await statusOf('on 91 days')).toBe('archived');
  });

  /** `shown` events of a memory by each of `who` on each of the days `from` to `to` days ago. */
  const shownBy = (memoryId: string, who: string[], from: number, to: number) =>
    fx.admin.execute(sql`
      insert into usage_events (workspace_id, item_kind, item_id, principal_id, event, at)
      select ${fx.kenso}, 'memory', ${memoryId}, p, 'shown', now() - make_interval(days => d)
        from unnest(${`{${who.join(',')}}`}::uuid[]) p, generate_series(${from}::int, ${to}::int) d`);

  it('keeps a memory search and recall show to two people or agents: with the loop off that is its use', async () => {
    // Shown to a@test and b@test every day for 30 days: with the loop off nothing is cited.
    await shownBy(await memory('shown to two 120 days', 4, 120), [fx.a, fx.b], 1, 30);
    await shownBy(await memory('shown to one 120 days', 4, 120), [fx.a], 1, 30);
    // One event of each is enough, so recordUse writes no more than one a day.
    await shownBy(await memory('shown to two once', 4, 120), [fx.a, fx.b], 60, 60);
    await shownBy(await memory('shown to two 100 days ago', 4, 120), [fx.a, fx.b], 100, 100);
    await memory('never shown 120 days', 4, 120);
    await loopOn(false);
    try {
      expect(await dreamTick(fx.deps)).toEqual({ queued: 0, archived: 3 });
    } finally {
      await loopOn(true);
    }
    expect(await statusOf('shown to two 120 days')).toBe('unreviewed');
    expect(await statusOf('shown to two once')).toBe('unreviewed');
    expect(await statusOf('shown to one 120 days')).toBe('archived');
    expect(await statusOf('shown to two 100 days ago')).toBe('archived');
    expect(await statusOf('never shown 120 days')).toBe('archived');
    // With the loop on, a dream pass counts no show: shown alone is no use.
    expect(await archiveUnused(fx.deps, await newRun(fx.folderId, null))).toBe(2);
    expect(await statusOf('shown to two 120 days')).toBe('archived');
  });

  it('counts an archive made with the loop off in the digest, shared and private, as one a dream pass made', async () => {
    const seen = async () => {
      const digest = await getDigest(fx.ctx, fx.asA, {});
      return { shared: digest.archives?.count ?? -1, own: digest.private?.archived ?? -1 };
    };
    /** A dream pass of one place that archives, finished as dream/run.ts finishes it. */
    const pass = async (folderNodeId: string | null, ownerPrincipalId: string | null) => {
      const run = await newRun(folderNodeId, ownerPrincipalId);
      const archived = await archiveUnused(fx.deps, run);
      await fx.admin.execute(sql`
        update dream_runs set state = 'done', finished_at = now(), archived = ${archived}
         where id = ${run.id}`);
      return archived;
    };
    const before = await seen();
    await memory('pass shared 91 days', 4, 91);
    await memory('pass private 91 days', 4, 91, { privateTo: fx.a });
    expect(await pass(fx.folderId, null)).toBe(1);
    expect(await pass(null, fx.a)).toBe(1);
    const afterPass = await seen();
    expect(afterPass).toEqual({ shared: before.shared + 1, own: before.own + 1 });

    await memory('off shared 91 days', 4, 91);
    await memory('off private 91 days', 4, 91, { privateTo: fx.a });
    await loopOn(false);
    try {
      expect(await dreamTick(fx.deps)).toEqual({ queued: 0, archived: 2 });
    } finally {
      await loopOn(true);
    }
    expect(await seen()).toEqual({ shared: afterPass.shared + 1, own: afterPass.own + 1 });
  });
});
