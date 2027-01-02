// The self-revert step (S-tier D23) where a revert would bring back the text of a claim that may no
// longer stand in the file: a memory no longer live, at tier 6, or out of the readers' reach. Task
// 216: it waits while the derived fix cannot run: the month at its cap, no endpoint. Task 220: or an
// endpoint that fails, and a held change does not keep the scan on the whole window. Task 221: nor
// do as many held changes as a tick reverts. Task 222: a tick reads at most as many held changes
// again as it reverts, and reverts at most that many due since besides them. No job runs the step
// any more (DEV-32643): these call it.
import { withLoop } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { getFile } from '../../src/files/get.ts';
import { createLoopImprovement } from '../../src/loop/propose/create.ts';
import { applyGated } from '../../src/loop/propose/direct.ts';
import { runDraft } from '../../src/loop/propose/draft.ts';
import { fixDerived } from '../../src/loop/tick/fix-derived.ts';
import { revertChanges } from '../../src/loop/tick/revert.ts';
import { forget } from '../../src/memories/forget.ts';
import type { DraftJob } from '../../src/types.ts';
import { type LoopFixture, loopFixture } from './helpers.ts';
import { addFile, addMemory } from './propose-helpers.ts';

let fx: LoopFixture;
beforeAll(async () => {
  fx = await loopFixture({ calibrated: true });
  // clients is pinned to review in the fixture (task 70); a revert test sets its own folder to direct (interfaces 13).
  await fx.admin.execute(sql`update nodes set write_policy = 'direct' where id = ${fx.folderId}`);
}, 60_000);
afterAll(() => fx?.close());

const BEFORE = '# Acme\n\nRenewal is in March.\n';
const AFTER = '# Acme\n\nRenewal is in April.\n';
let serial = 0;

/** A file at version 1 and the loop's change to version 2 citing two memories, applied by the loop. */
async function applied() {
  const path = `clients/acme/revert-off-${++serial}.md`;
  const nodeId = await addFile(fx, path, BEFORE);
  const memories = [
    await addMemory(fx, `Acme renews in April (${serial}a).`),
    await addMemory(fx, `The Acme renewal moved to April (${serial}b).`),
  ];
  const changeId = await withLoop(fx.deps.db, fx.kenso, async (tx, agentId) => {
    const made = await createLoopImprovement(tx, fx.deps, agentId, {
      nodeId,
      baseVersion: 1,
      title: 'Move the renewal to April',
      why: 'Two memories say April',
      newBody: AFTER,
      memoryIds: memories,
      privateTo: null,
      edits: [
        { op: 'replace', find: 'Renewal is in March.', with: 'Renewal is in April.', memories },
      ],
      detail: { kind: 'edit' },
    });
    const result = await applyGated(tx, fx.deps, agentId, made.improvementId);
    if (!result.applied) throw new Error(`not applied: ${result.reason}`);
    return made.improvementId;
  });
  return { path, nodeId, changeId, memories };
}

/** a@test and b@test each mark one of the change's two memories wrong, `minutesAgo` before now. */
const twoReaders = async (memories: string[], minutesAgo = 0) => {
  for (const [memoryId, principal] of [
    [memories[0], fx.a],
    [memories[1], fx.b],
  ]) {
    await fx.admin.execute(sql`
      insert into usage_events (workspace_id, item_kind, item_id, principal_id, event, at)
      values (${fx.kenso}, 'memory', ${memoryId}, ${principal}, 'feedback_wrong',
              now() - make_interval(mins => ${minutesAgo}))`);
  }
};

const row = (id: string) =>
  fx.one<{ reverted_at: Date | null; revert_reason: string | null }>(sql`
    select reverted_at, revert_reason from improvements where id = ${id}`);

describe('a revert that would bring back the claim of a memory no longer live or in reach (task 187)', () => {
  /** A loop change from `from` to `to` on version `base`, citing `memories`, applied by the loop. */
  const change = (nodeId: string, base: number, from: string, to: string, memories: string[]) =>
    withLoop(fx.deps.db, fx.kenso, async (tx, agentId) => {
      const made = await createLoopImprovement(tx, fx.deps, agentId, {
        nodeId,
        baseVersion: base,
        title: `Move the renewal to ${to}`,
        why: `The memories say ${to}`,
        newBody: `# Acme\n\nRenewal is in ${to}.\n\nAcme pays by invoice.\n`,
        memoryIds: memories,
        privateTo: null,
        edits: [
          { op: 'replace', find: `Renewal is ${from}.`, with: `Renewal is in ${to}.`, memories },
        ],
        detail: { kind: 'edit' },
      });
      const result = await applyGated(tx, fx.deps, agentId, made.improvementId);
      if (!result.applied) throw new Error(`not applied: ${result.reason}`);
      return made.improvementId;
    });

  /**
   * C1 wrote "Renewal is in March." (memory M1), C2 changed it to April (two memories). `gone`
   * takes M1 out of the file's readers' reach; the derived fix then found nothing to take out of
   * the April text and marked M1's row handled. An admin switches the loop off.
   */
  async function marchThenApril(gone: (march: string) => Promise<void>) {
    const path = `clients/acme/revert-gone-${++serial}.md`;
    const nodeId = await addFile(fx, path, '# Acme\n\nRenewal is TBD.\n\nAcme pays by invoice.\n');
    const march = await addMemory(fx, `Acme renews in March (${serial}).`);
    const april = [
      await addMemory(fx, `Acme renews in April (${serial}a).`),
      await addMemory(fx, `The Acme renewal moved to April (${serial}b).`),
    ];
    await change(nodeId, 1, 'TBD', 'March', [march]);
    const later = await change(nodeId, 2, 'in March', 'April', april);
    await gone(march);
    await fx.admin.execute(sql`
      update memory_targets set fixed_at = now() where memory_id = ${march} and node_id = ${nodeId}`);
    return { path, nodeId, march, april, later };
  }

  const body = async (path: string) => (await getFile(fx.ctx, fx.asA, { path })).body;
  const MARCH = '# Acme\n\nRenewal is in March.\n\nAcme pays by invoice.\n';
  const APRIL = '# Acme\n\nRenewal is in April.\n\nAcme pays by invoice.\n';
  const forgotten = (march: string) =>
    forget(fx.ctx, fx.asA, { id: march, reason: 'Not true any more' }).then(() => undefined);

  it('runs the revert and then the derived fix as before once the loop is on', async () => {
    const file = await marchThenApril(forgotten);
    // Only this test's row is due: the derived fix reads one page of changes a tick.
    await fx.admin.execute(sql`
      update memory_targets set fixed_at = now() where workspace_id = ${fx.kenso} and fixed_at is null`);
    await twoReaders(file.april);
    expect(await revertChanges(fx.deps, await fx.state())).toBe(1);
    expect(await body(file.path)).toBe(MARCH);
    await fixDerived(fx.deps, await fx.state());
    const fix = fx.sent
      .map((job) => job.data as unknown as DraftJob)
      .find((job) => job.kind === 'fix' && job.nodeId === file.nodeId);
    expect(fix?.memoryIds).toEqual([file.march]);
    fx.provider.script([
      {
        answer: {
          change: true,
          title: 'Take out the renewal month',
          why: 'The memory behind it was forgotten',
          edits: [{ find: 'Renewal is in March.\n\n', with: '', corrections: [1] }],
        },
      },
    ]);
    await runDraft(fx.deps, fix as DraftJob);
    expect(await body(file.path)).toBe('# Acme\n\nAcme pays by invoice.\n');
  });

  const capAt = (cents: number) =>
    fx.admin.execute(
      sql`update loop_settings set monthly_cap_cents = ${cents} where workspace_id = ${fx.kenso}`,
    );

  it('leaves the change due while the loop is on but at its spend cap, and reverts one that brings nothing back (task 216)', async () => {
    const file = await marchThenApril(forgotten);
    const plain = await applied();
    await twoReaders(file.april);
    await twoReaders(plain.memories);
    await capAt(0);
    try {
      // The derived fix cannot run at the cap: only the undo that brings no claim back is made.
      expect(await revertChanges(fx.deps, await fx.state())).toBe(1);
      expect(await row(plain.changeId)).toMatchObject({ revert_reason: 'feedback' });
      expect(await body(file.path)).toBe(APRIL);
      expect(await row(file.later)).toMatchObject({ reverted_at: null, revert_reason: null });
    } finally {
      await capAt(500);
    }
    expect(await revertChanges(fx.deps, await fx.state())).toBe(1);
    expect(await body(file.path)).toBe(MARCH);
  });

  it('leaves the change due while the loop is on with no endpoint to call (task 216)', async () => {
    const file = await marchThenApril(forgotten);
    await twoReaders(file.april);
    // The workspace's endpoint is off the server's list, or rests after failures: no call goes.
    const env = {
      ...fx.deps.env,
      MODEL_ENDPOINTS: fx.deps.env.MODEL_ENDPOINTS.filter((one) => one.name !== 'fake'),
    };
    expect(await revertChanges({ ...fx.deps, env }, await fx.state())).toBe(0);
    // An entry of the verifier's own (MODEL_BY_KIND) is none the fix may call.
    const verifier = { ...env, MODEL_BY_KIND: { verify: 'fake-two' } };
    const onChain = { ...(await fx.state()), endpoint: null };
    expect(await revertChanges({ ...fx.deps, env: verifier }, onChain)).toBe(0);
    expect(await body(file.path)).toBe(APRIL);
    expect(await row(file.later)).toMatchObject({ reverted_at: null, revert_reason: null });
    expect(await revertChanges(fx.deps, await fx.state())).toBe(1);
    expect(await body(file.path)).toBe(MARCH);
  });

  const pausedFor = (reason: string | null) =>
    fx.admin.execute(
      sql`update loop_settings set paused_reason = ${reason} where workspace_id = ${fx.kenso}`,
    );

  it('leaves the change due while the endpoint is set up but failing (task 220)', async () => {
    const file = await marchThenApril(forgotten);
    await twoReaders(file.april);
    // A provider outage: the fix's calls end with LoopWait('endpoint'), which pauses the loop.
    await pausedFor('endpoint');
    try {
      expect(await revertChanges(fx.deps, await fx.state())).toBe(0);
      expect(await body(file.path)).toBe(APRIL);
      expect(await row(file.later)).toMatchObject({ reverted_at: null, revert_reason: null });
    } finally {
      await pausedFor(null);
    }
    expect(await revertChanges(fx.deps, await fx.state())).toBe(1);
    expect(await body(file.path)).toBe(MARCH);
  });

  it('moves its scan on while it holds a change at the cap, and reads the held change again (task 220)', async () => {
    // A worker that has not scanned the workspace yet: its first scan reads the whole window.
    vi.resetModules();
    const { revertChanges: fresh } = await import('../../src/loop/tick/revert.ts');
    const scan = async (deps = fx.deps) => fresh(deps, await fx.state());
    const decidedHoursAgo = (id: string, hours: number) =>
      fx.admin.execute(sql`
        update improvements set decided_at = now() - make_interval(hours => ${hours}) where id = ${id}`);
    const file = await marchThenApril(forgotten);
    await decidedHoursAgo(file.later, 3);
    // Two hours ago: before the scan below and its hour of overlap.
    await twoReaders(file.april, 120);
    const plain = await applied();
    await capAt(0);
    try {
      await scan(); // the April change is held; whatever else was due goes
      expect(await row(file.later)).toMatchObject({ reverted_at: null, revert_reason: null });
      // Marks of two hours ago on another change: the scan above read the window up to its start.
      await decidedHoursAgo(plain.changeId, 3);
      await twoReaders(plain.memories, 120);
      // The held change did not keep the scan on the whole window: only the held one is read again.
      expect(await scan()).toBe(0);
      expect(await row(plain.changeId)).toMatchObject({ reverted_at: null, revert_reason: null });
    } finally {
      await capAt(500);
    }
    // The fix can run: the held change is read again, though its marks are older than the scan.
    expect(await scan()).toBe(1);
    expect(await body(file.path)).toBe(MARCH);
    // A day on, the scan reads the whole window again.
    const later = fx.deps.now().getTime() + 86_400_000 + 60_000;
    expect(await scan({ ...fx.deps, now: () => new Date(later) })).toBe(1);
    expect(await row(plain.changeId)).toMatchObject({ revert_reason: 'feedback' });
  });

  it('moves its scan on while it holds as many changes as a tick reverts (task 221)', async () => {
    vi.resetModules();
    const { revertChanges: fresh } = await import('../../src/loop/tick/revert.ts');
    const scan = async (deps = fx.deps) => fresh(deps, await fx.state());
    const decidedHoursAgo = (id: string, hours: number) =>
      fx.admin.execute(sql`
        update improvements set decided_at = now() - make_interval(hours => ${hours}) where id = ${id}`);
    // REVERTS_PER_TICK changes the fix must run for, each held at the cap.
    const held: Awaited<ReturnType<typeof marchThenApril>>[] = [];
    for (let n = 0; n < 10; n++) {
      const file = await marchThenApril(forgotten);
      await decidedHoursAgo(file.later, 3);
      await twoReaders(file.april, 120);
      held.push(file);
    }
    const plain = await applied();
    await capAt(0);
    try {
      await scan(); // all ten are held: a selection cut at REVERTS_PER_TICK
      await scan(); // they come back by id, and nothing else is due: the scan moves on
      for (const file of held) {
        expect(await row(file.later)).toMatchObject({ reverted_at: null, revert_reason: null });
      }
      // Marks of two hours ago on another change: the scan above read the window up to its start.
      await decidedHoursAgo(plain.changeId, 3);
      await twoReaders(plain.memories, 120);
      // The held changes did not keep the scan on the whole window: only they are read again.
      expect(await scan()).toBe(0);
      expect(await row(plain.changeId)).toMatchObject({ reverted_at: null, revert_reason: null });
    } finally {
      await capAt(500);
    }
    // The fix can run: every held change is read again and reverted.
    expect(await scan()).toBe(10);
    for (const file of held) expect(await body(file.path)).toBe(MARCH);
    // A day on, the scan reads the whole window again.
    const later = fx.deps.now().getTime() + 86_400_000 + 60_000;
    expect(await scan({ ...fx.deps, now: () => new Date(later) })).toBe(1);
    expect(await row(plain.changeId)).toMatchObject({ revert_reason: 'feedback' });
  });

  it('reads at most as many held changes again as a tick reverts, and reverts the rest on later ticks (task 222)', async () => {
    vi.resetModules();
    const { revertChanges: fresh } = await import('../../src/loop/tick/revert.ts');
    const scan = async () => fresh(fx.deps, await fx.state());
    // Two more than REVERTS_PER_TICK, each held at the cap.
    const held: Awaited<ReturnType<typeof marchThenApril>>[] = [];
    for (let n = 0; n < 12; n++) {
      const file = await marchThenApril(forgotten);
      await twoReaders(file.april);
      held.push(file);
    }
    await capAt(0);
    try {
      await scan(); // ten are held: a selection cut at REVERTS_PER_TICK
      await scan(); // they come back by id, and the other two with them: all twelve held
      expect(await scan()).toBe(0); // ten are read again by id, two wait their turn
    } finally {
      await capAt(500);
    }
    // The fix can run: ten held changes a tick, not every one at once.
    expect(await scan()).toBe(10);
    expect(await scan()).toBe(2);
    for (const file of held) expect(await body(file.path)).toBe(MARCH);
  }, 90_000);

  it('reverts no more than REVERTS_PER_TICK new changes when a held change is due no more (task 222)', async () => {
    vi.resetModules();
    const { revertChanges: fresh } = await import('../../src/loop/tick/revert.ts');
    const scan = async () => fresh(fx.deps, await fx.state());
    const file = await marchThenApril(forgotten);
    await twoReaders(file.april);
    await capAt(0);
    try {
      expect(await scan()).toBe(0); // held, and read again by id next tick
    } finally {
      await capAt(500);
    }
    // The marks are gone: the held change is due no more, and its slot is not a new change's.
    await fx.admin.execute(
      sql`delete from usage_events where item_id in (${file.april[0]}, ${file.april[1]})`,
    );
    const plain: Awaited<ReturnType<typeof applied>>[] = [];
    for (let n = 0; n < 11; n++) {
      const change = await applied();
      await twoReaders(change.memories);
      plain.push(change);
    }
    expect(await scan()).toBe(10);
    expect(await scan()).toBe(1);
    for (const change of plain) {
      expect(await row(change.changeId)).toMatchObject({ revert_reason: 'feedback' });
    }
    expect(await row(file.later)).toMatchObject({ reverted_at: null, revert_reason: null });
  });
});
