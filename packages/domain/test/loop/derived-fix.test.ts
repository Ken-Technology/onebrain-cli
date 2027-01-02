// S-tier D17 (task 13): when a memory behind a change the loop applied is forgotten, corrected or
// moved out of the file's readers' reach, the loop fixes the file through the gate.
import { randomUUID } from 'node:crypto';
import { QUEUES } from '@onebrain/core';
import { type Caller, withLoop } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { recordAudit } from '../../src/audit/record.ts';
import { getFile } from '../../src/files/get.ts';
import { putFile } from '../../src/files/put.ts';
import { restoreFile } from '../../src/files/restore.ts';
import { getImprovement } from '../../src/improvements/get.ts';
import { listImprovements } from '../../src/improvements/list.ts';
import { loopCaller } from '../../src/loop/guard.ts';
import { createLoopImprovement } from '../../src/loop/propose/create.ts';
import { applyGated } from '../../src/loop/propose/direct.ts';
import { runDraft } from '../../src/loop/propose/draft.ts';
import { applyFix, onlyRemoves, prepareFix } from '../../src/loop/propose/fix.ts';
import { thresholds } from '../../src/loop/thresholds.ts';
import { fixDerived } from '../../src/loop/tick/fix-derived.ts';
import { revertChanges } from '../../src/loop/tick/revert.ts';
import { getMemory } from '../../src/memories/get.ts';
import type { CallMeta, DraftJob } from '../../src/types.ts';
import { testCaller } from '../helpers.ts';
import { type LoopFixture, loopFixture, recordingDb, type Statement } from './helpers.ts';
import { addFile, addMemory, addRestrictedFolder } from './propose-helpers.ts';

let fx: LoopFixture;
beforeAll(async () => {
  fx = await loopFixture({ calibrated: true });
  // clients is pinned to review in the fixture (task 70) and clients/acme inherits it; this test sets its own folder to direct (interfaces 13).
  await fx.admin.execute(sql`update nodes set write_policy = 'direct' where id = ${fx.folderId}`);
}, 60_000);
afterAll(() => fx?.close());

const BEFORE = '# Acme\n\nRenewal is in March.\n\nAcme pays by invoice.\n';
const AFTER = '# Acme\n\nRenewal is in April.\n\nAcme pays by invoice.\n';
const NO_META = {
  endpoint: '',
  model: '',
  usage: { inputTokens: 0, cachedTokens: 0, outputTokens: 0 },
  batch: false,
} as CallMeta;
let serial = 0;

/**
 * A file at version 1 and a loop change to version 2 that cites two memories, applied through
 * applyGated. `second` is the second memory's text. clients/acme/fix-N.md by a@test unless `at`
 * names the path, its writer and how its body is framed; with `at.owner`, the memories and the
 * change are private to that person.
 */
async function applied(
  second?: string,
  at?: {
    path: string;
    as?: Caller;
    frame?: (body: string) => string;
    owner?: string;
    kind?: 'edit' | 'reverify';
  },
) {
  const path = at?.path ?? `clients/acme/fix-${++serial}.md`;
  const frame = at?.frame ?? ((body: string) => body);
  const nodeId = await addFile(fx, path, frame(BEFORE), at?.as);
  const place = at?.owner ? { folderId: null, owner: at.owner } : {};
  const memories = [
    await addMemory(fx, `Acme renews in April (${serial}a).`, place),
    await addMemory(fx, second ?? `The Acme renewal moved to April (${serial}b).`, place),
  ];
  const changeId = await withLoop(fx.deps.db, fx.kenso, async (tx, agentId) => {
    const made = await createLoopImprovement(tx, fx.deps, agentId, {
      nodeId,
      baseVersion: 1,
      title: 'Move the renewal to April',
      why: 'Two memories say April',
      newBody: frame(AFTER),
      memoryIds: memories,
      privateTo: at?.owner ?? null,
      edits: [
        { op: 'replace', find: 'Renewal is in March.', with: 'Renewal is in April.', memories },
      ],
      detail: { kind: at?.kind ?? 'edit' },
    });
    const result = await applyGated(tx, fx.deps, agentId, made.improvementId);
    if (!result.applied) throw new Error(`not applied: ${result.reason}`);
    return made.improvementId;
  });
  return { path, nodeId, changeId, memories };
}

/**
 * Retires `memoryId`, as a forget does; with `correction`, a new memory supersedes it, private to
 * `owner` when given. Answers the new memory's id.
 */
async function forget(
  memoryId: string,
  correction?: string,
  owner?: string,
): Promise<string | null> {
  await fx.admin.execute(sql`update memories set status = 'retired' where id = ${memoryId}`);
  if (correction === undefined) return null;
  const next = await addMemory(fx, correction, owner ? { folderId: null, owner } : {});
  await fx.admin.execute(sql`update memories set supersedes_id = ${memoryId} where id = ${next}`);
  return next;
}

/** The fix jobs sent so far for one file. */
const fixJobs = (nodeId: string) =>
  fx.sent
    .filter((job) => job.name === QUEUES.loopPropose)
    .map((job) => job.data as unknown as DraftJob)
    .filter((job) => job.kind === 'fix' && job.nodeId === nodeId);

const fixedAt = async (memoryId: string, nodeId: string) =>
  (
    await fx.one<{ fixed_at: Date | null }>(
      sql`select fixed_at from memory_targets where memory_id = ${memoryId} and node_id = ${nodeId}`,
    )
  ).fixed_at;

const latestFix = (nodeId: string) =>
  fx.one<{
    id: string;
    status: string;
    origin: string;
    citations: { kind: string; ref: string }[];
    drop_reason: string | null;
  }>(sql`
    select id, status, origin, citations, drop_reason from improvements
     where node_id = ${nodeId} and origin = 'fix' order by created_at desc limit 1`);

const tick = async () => fixDerived(fx.deps, await fx.state());

/** Moves a memory into a restricted folder nobody was granted: a@test may no longer read it. */
async function hide(memoryId: string): Promise<void> {
  const hidden = await addRestrictedFolder(fx, `hidden-${serial}`);
  await fx.admin.execute(
    sql`update memories set folder_node_id = ${hidden} where id = ${memoryId}`,
  );
  await expect(getMemory(fx.ctx, fx.asA, { id: memoryId })).rejects.toThrow();
}

/** Everything a@test is shown of a file's fix: the improvement and its row in the list. */
async function shownToA(path: string, id: string): Promise<string> {
  const listed = await listImprovements(fx.ctx, fx.asA, { status: 'all', path });
  return JSON.stringify([await getImprovement(fx.ctx, fx.asA, { id }), listed.data]);
}

const SECRET = (n: number) =>
  `Acme renews in April because CFO Zorblatt is under fraud investigation (${n}).`;
const LEAKY = {
  title: 'Remove renewal month tied to CFO Zorblatt fraud investigation',
  why: 'The memory said CFO Zorblatt is under fraud investigation',
};
const HIDDEN_WHY = 'A memory this file rested on may no longer be shown to its readers.';

describe('fixDerived', () => {
  it('sends one fix job naming the stale memory of an applied change', async () => {
    const change = await applied();
    await forget(change.memories[0] as string, `Acme renews in May (${serial}).`);
    const started = performance.now();
    expect(await tick()).toBeGreaterThanOrEqual(1);
    console.info(`fixDerived took ${Math.round(performance.now() - started)} ms`);
    expect(fixJobs(change.nodeId)).toEqual([
      {
        workspaceId: fx.kenso,
        kind: 'fix',
        nodeId: change.nodeId,
        privateTo: null,
        memoryIds: [change.memories[0]],
      },
    ]);
  });

  it('sends a job for a memory moved where the file readers cannot read it', async () => {
    const change = await applied();
    const hidden = await addRestrictedFolder(fx, `hidden-${serial}`);
    await fx.admin.execute(
      sql`update memories set folder_node_id = ${hidden} where id = ${change.memories[1] as string}`,
    );
    await tick();
    expect(fixJobs(change.nodeId).map((job) => job.memoryIds)).toEqual([[change.memories[1]]]);
  });

  it('handles a memory again once a new change cites it after a fix handled its row', async () => {
    const change = await applied();
    const memory = change.memories[0] as string;
    // A fix handled the row once; the memory is live again and a new change cites it.
    await fx.admin.execute(
      sql`update memory_targets set fixed_at = now() where memory_id = ${memory} and node_id = ${change.nodeId}`,
    );
    await withLoop(fx.deps.db, fx.kenso, async (tx, agentId) => {
      const made = await createLoopImprovement(tx, fx.deps, agentId, {
        nodeId: change.nodeId,
        baseVersion: 2,
        title: 'Acme renews in April each year',
        why: 'A memory says April',
        newBody: AFTER.replace('Renewal is in April.', 'Renewal is in April each year.'),
        memoryIds: [memory],
        privateTo: null,
        edits: [
          {
            op: 'replace',
            find: 'Renewal is in April.',
            with: 'Renewal is in April each year.',
            memories: [memory],
          },
        ],
        detail: { kind: 'edit' },
      });
      const result = await applyGated(tx, fx.deps, agentId, made.improvementId);
      if (!result.applied) throw new Error(`not applied: ${result.reason}`);
    });
    expect(await fixedAt(memory, change.nodeId)).toBeNull();
    await forget(memory);
    await tick();
    expect(fixJobs(change.nodeId).map((job) => job.memoryIds)).toEqual([[memory]]);
  });

  it('sends nothing for a change the loop reverted', async () => {
    const change = await applied();
    await forget(change.memories[0] as string);
    await fx.admin.execute(
      sql`update improvements set reverted_at = now(), revert_reason = 'feedback' where id = ${change.changeId}`,
    );
    await tick();
    expect(fixJobs(change.nodeId)).toEqual([]);
  });
});

describe('the fix job', () => {
  it('corrects the claim with the new memory, through the verifier, and marks the row handled', async () => {
    const change = await applied();
    const next = await forget(change.memories[0] as string, 'Acme renews in May.');
    await tick();
    const job = fixJobs(change.nodeId).at(-1) as DraftJob;
    fx.provider.script([
      {
        answer: {
          change: true,
          title: 'Move the renewal to May',
          why: 'The memory was corrected',
          edits: [{ find: 'Renewal is in April.', with: 'Renewal is in May.', corrections: [1] }],
        },
      },
      { answer: { supported: true, confidence: 0.9, reason: 'quoted' } },
    ]);
    await runDraft(fx.deps, job);

    const file = await getFile(fx.ctx, fx.asA, { path: change.path });
    expect(file).toMatchObject({ version: 3, changeKind: 'improvement' });
    expect(file.body).toBe('# Acme\n\nRenewal is in May.\n\nAcme pays by invoice.\n');
    const fix = await latestFix(change.nodeId);
    expect(fix).toMatchObject({ status: 'accepted', origin: 'fix' });
    expect(fix.citations).toEqual([{ kind: 'memory', ref: next }]);
    expect(await fixedAt(change.memories[0] as string, change.nodeId)).not.toBeNull();
    const [audit] = await fx.admin.execute<{ detail: Record<string, unknown> }>(sql`
      select detail from audit_events where action = 'loop.fix' and resource_id = ${fix.id}`);
    expect(audit?.detail).toEqual({
      improvementId: fix.id,
      nodeId: change.nodeId,
      memoryId: change.memories[0],
    });
    // Handled: the next tick sends no job for this file.
    const before = fixJobs(change.nodeId).length;
    await tick();
    expect(fixJobs(change.nodeId)).toHaveLength(before);
  });

  it('corrects the claim to the winner of a settle when the winner already supersedes another memory', async () => {
    const change = await applied();
    const loser = change.memories[0] as string;
    const third = await addMemory(fx, `Acme renews in June (${serial}c).`);
    const winner = await addMemory(fx, `Acme renews in May (${serial}w).`);
    await fx.admin.execute(sql`update memories set status = 'retired' where id = ${third}`);
    await fx.admin.execute(sql`update memories set supersedes_id = ${third} where id = ${winner}`);
    // As the dream's settlePair settles the pair: the loser retired, the winner's supersedes_id
    // kept (it names the third memory), and memory.settle on the loser naming both.
    await fx.admin.execute(sql`
      update memories set prior_status = status, status = 'retired', valid_to = now()
      where id = ${loser}`);
    await withLoop(fx.deps.db, fx.kenso, (tx, agentId) =>
      recordAudit(tx, loopCaller(fx.kenso, agentId), {
        action: 'memory.settle',
        resourceKind: 'memory',
        resourceId: loser,
        detail: { runId: randomUUID(), winner, loser },
      }),
    );
    await tick();
    const job = fixJobs(change.nodeId).at(-1) as DraftJob;
    expect(job.memoryIds).toEqual([loser]);
    fx.provider.script([
      {
        answer: {
          change: true,
          title: 'Move the renewal to May',
          why: 'The memory was settled',
          edits: [{ find: 'Renewal is in April.', with: 'Renewal is in May.', corrections: [1] }],
        },
      },
      { answer: { supported: true, confidence: 0.9, reason: 'quoted' } },
    ]);
    await runDraft(fx.deps, job);
    const file = await getFile(fx.ctx, fx.asA, { path: change.path });
    expect(file.body).toBe('# Acme\n\nRenewal is in May.\n\nAcme pays by invoice.\n');
    const fix = await latestFix(change.nodeId);
    expect(fix).toMatchObject({ status: 'accepted', origin: 'fix' });
    expect(fix.citations).toEqual([{ kind: 'memory', ref: winner }]);
  });

  it('takes out the claim of a forgotten memory with one call and no verifier call', async () => {
    const change = await applied();
    await forget(change.memories[0] as string);
    await tick();
    const job = fixJobs(change.nodeId).at(-1) as DraftJob;
    fx.provider.script([
      {
        answer: {
          change: true,
          title: 'Take out the renewal month',
          why: 'Its memory was forgotten',
          edits: [{ find: 'Renewal is in April.\n\n', with: '', corrections: [1] }],
        },
      },
    ]);
    const calls = fx.provider.calls.length;
    await runDraft(fx.deps, job);
    expect(fx.provider.calls.length).toBe(calls + 1);
    const file = await getFile(fx.ctx, fx.asA, { path: change.path });
    expect(file).toMatchObject({ version: 3, body: '# Acme\n\nAcme pays by invoice.\n' });
    const fix = await latestFix(change.nodeId);
    expect(fix).toMatchObject({ status: 'accepted', origin: 'fix', citations: [] });
    // A removal cites nothing, so every reader of the file sees it: its title and reason are fixed.
    expect(await getImprovement(fx.ctx, fx.asA, { id: fix.id })).toMatchObject({
      title: `Fix fix-${serial}.md`,
      why: HIDDEN_WHY,
    });
  });

  it('shows the file readers no word of a memory moved out of their reach, in a removal', async () => {
    const change = await applied(SECRET(serial + 1));
    await hide(change.memories[1] as string);
    await tick();
    const job = fixJobs(change.nodeId).at(-1) as DraftJob;
    expect(job.memoryIds).toEqual([change.memories[1]]);
    fx.provider.script([
      {
        answer: {
          change: true,
          ...LEAKY,
          edits: [{ find: 'Renewal is in April.\n\n', with: '', corrections: [1] }],
        },
      },
    ]);
    await runDraft(fx.deps, job);
    const fix = await latestFix(change.nodeId);
    expect(fix).toMatchObject({ status: 'accepted', origin: 'fix', citations: [] });
    const shown = await shownToA(change.path, fix.id);
    expect(shown).toContain(`Fix fix-${serial}.md`);
    expect(shown).toContain(HIDDEN_WHY);
    expect(shown).not.toMatch(/zorblatt|fraud|investigation/i);
  });

  it('shows the readers of a correction no word of a moved memory of the same job', async () => {
    const change = await applied(SECRET(serial + 1));
    await forget(change.memories[0] as string, `Acme renews in May (${serial}).`);
    await hide(change.memories[1] as string);
    await tick();
    const job = fixJobs(change.nodeId).at(-1) as DraftJob;
    expect([...job.memoryIds].sort()).toEqual([...change.memories].sort());
    fx.provider.script([
      {
        answer: {
          change: true,
          ...LEAKY,
          edits: [
            { find: 'Renewal is in April.', with: 'Renewal is in May.', corrections: [1, 2] },
          ],
        },
      },
      { answer: { supported: true, confidence: 0.9, reason: 'quoted' } },
    ]);
    await runDraft(fx.deps, job);
    const fix = await latestFix(change.nodeId);
    expect(fix).toMatchObject({ status: 'accepted', origin: 'fix' });
    const shown = await shownToA(change.path, fix.id);
    expect(shown).toContain(`Fix fix-${serial}.md`);
    expect(shown).not.toMatch(/zorblatt|fraud|investigation/i);
  });

  it('drops an edit for a forgotten memory that adds words, and marks the row handled', async () => {
    const change = await applied();
    await forget(change.memories[0] as string);
    await tick();
    const job = fixJobs(change.nodeId).at(-1) as DraftJob;
    fx.provider.script([
      {
        answer: {
          change: true,
          title: 'Change the month',
          why: 'Guessing',
          edits: [{ find: 'Renewal is in April.', with: 'Renewal is in June.', corrections: [1] }],
        },
      },
    ]);
    await runDraft(fx.deps, job);
    expect((await getFile(fx.ctx, fx.asA, { path: change.path })).version).toBe(2);
    expect(await fixedAt(change.memories[0] as string, change.nodeId)).not.toBeNull();
  });

  it('leaves the rows open when the call failed for good, and tries again at the next version (task 217)', async () => {
    const change = await applied();
    await forget(change.memories[0] as string);
    await tick();
    const job = fixJobs(change.nodeId).at(-1) as DraftJob;
    await applyFix(fx.deps, job, null, NO_META, 2);
    expect(await fixedAt(change.memories[0] as string, change.nodeId)).toBeNull();
    expect((await getFile(fx.ctx, fx.asA, { path: change.path })).version).toBe(2);
    const before = fixJobs(change.nodeId).length;
    await tick();
    expect(fixJobs(change.nodeId)).toHaveLength(before);
    await putFile(fx.ctx, fx.asA, {
      path: change.path,
      body: `${AFTER}Acme pays in euros.\n`,
      baseVersion: 2,
    });
    await tick();
    expect(fixJobs(change.nodeId)).toHaveLength(before + 1);
  });
});

describe('with the revert step', () => {
  /**
   * As a correction from a more trusted source leaves them: the cited memory (tier 3) retired, and
   * a tier 1 memory that supersedes it, retired too when `gone`. Answers the newer memory's id.
   */
  async function corrected(memoryId: string, gone: boolean): Promise<string> {
    await fx.admin.execute(sql`update memories set source_tier = 3 where id = ${memoryId}`);
    const next = (await forget(memoryId, `Acme renews in May (${serial}).`)) as string;
    await fx.admin.execute(sql`update memories set source_tier = 1 where id = ${next}`);
    if (gone) {
      await fx.admin.execute(
        sql`update memories set status = 'retired', valid_to = now() where id = ${next}`,
      );
    }
    return next;
  }

  const revertedAt = async (changeId: string) =>
    (
      await fx.one<{ reverted_at: Date | null }>(
        sql`select reverted_at from improvements where id = ${changeId}`,
      )
    ).reverted_at;

  it('corrects the file to a live successor and does not revert the change, nor the fix', async () => {
    const change = await applied();
    const next = await corrected(change.memories[0] as string, false);
    await revertChanges(fx.deps, await fx.state());
    expect(await revertedAt(change.changeId)).toBeNull();
    await tick();
    const job = fixJobs(change.nodeId).at(-1) as DraftJob;
    expect(job.memoryIds).toEqual([change.memories[0]]);
    fx.provider.script([
      {
        answer: {
          change: true,
          title: 'Move the renewal to May',
          why: 'A more trusted source corrected the memory',
          edits: [{ find: 'Renewal is in April.', with: 'Renewal is in May.', corrections: [1] }],
        },
      },
      { answer: { supported: true, confidence: 0.9, reason: 'quoted' } },
    ]);
    await runDraft(fx.deps, job);
    const fix = await latestFix(change.nodeId);
    expect(fix).toMatchObject({ status: 'accepted', origin: 'fix' });
    expect(fix.citations).toEqual([{ kind: 'memory', ref: next }]);
    // The next tick's revert step leaves both alone: the newer fact stays in the file.
    await revertChanges(fx.deps, await fx.state());
    expect(await revertedAt(change.changeId)).toBeNull();
    expect(await revertedAt(fix.id)).toBeNull();
    const file = await getFile(fx.ctx, fx.asA, { path: change.path });
    expect(file).toMatchObject({
      version: 3,
      body: '# Acme\n\nRenewal is in May.\n\nAcme pays by invoice.\n',
    });
  });

  it('reverts the change when its successor is gone too, and sends no fix job for it', async () => {
    const change = await applied();
    await corrected(change.memories[0] as string, true);
    await revertChanges(fx.deps, await fx.state());
    expect(await revertedAt(change.changeId)).not.toBeNull();
    const file = await getFile(fx.ctx, fx.asA, { path: change.path });
    expect(file).toMatchObject({ version: 3, body: BEFORE });
    await tick();
    expect(fixJobs(change.nodeId)).toEqual([]);
  });
});

describe('beyond shared files (task 147)', () => {
  /** A SKILL.md core accepts: frontmatter whose name is its folder's. */
  const skillFile = (name: string, text: string) =>
    `---\nname: ${name}\ndescription: How we handle ${name}.\n---\n${text}`;

  it("takes a forgotten memory's claim out of a skill through the skill check, with no verifier call", async () => {
    const name = `renewals-${++serial}`;
    const change = await applied(undefined, {
      path: `clients/acme/${name}/SKILL.md`,
      as: fx.asAdmin,
      frame: (body) => skillFile(name, body),
    });
    await forget(change.memories[0] as string);
    await tick();
    const job = fixJobs(change.nodeId).at(-1) as DraftJob;
    expect(job).toMatchObject({ privateTo: null, memoryIds: [change.memories[0]] });
    // A session that used the skill: the skill check reads the fixed text against it.
    await fx.addSource(`user: we ran the ${name} skill and Acme pays by invoice.`);
    fx.provider.script([
      {
        answer: {
          change: true,
          title: 'Take out the renewal month',
          why: 'Its memory was forgotten',
          edits: [{ find: 'Renewal is in April.\n\n', with: '', corrections: [1] }],
        },
      },
      { answer: { supported: true, confidence: 0.9, reason: 'checked' } },
    ]);
    const calls = fx.provider.calls.length;
    await runDraft(fx.deps, job);
    // The fix's call and the skill check: a removal asserts nothing for the verifier to check.
    expect(fx.provider.calls).toHaveLength(calls + 2);
    expect(JSON.stringify(fx.provider.calls.at(-1))).toContain('Acme pays by invoice.');
    const file = await getFile(fx.ctx, fx.asA, { path: change.path });
    expect(file).toMatchObject({
      version: 3,
      body: skillFile(name, '# Acme\n\nAcme pays by invoice.\n'),
    });
    expect(await latestFix(change.nodeId)).toMatchObject({
      status: 'accepted',
      origin: 'fix',
      citations: [],
    });
    expect(await fixedAt(change.memories[0] as string, change.nodeId)).not.toBeNull();
  });

  it("drops a skill's fix the skill check does not support", async () => {
    const name = `renewals-${++serial}`;
    const change = await applied(undefined, {
      path: `clients/acme/${name}/SKILL.md`,
      as: fx.asAdmin,
      frame: (body) => skillFile(name, body),
    });
    await forget(change.memories[0] as string);
    await tick();
    const job = fixJobs(change.nodeId).at(-1) as DraftJob;
    await fx.addSource(`user: the ${name} skill still says April.`);
    fx.provider.script([
      {
        answer: {
          change: true,
          title: 'Take out the renewal month',
          why: 'Its memory was forgotten',
          edits: [{ find: 'Renewal is in April.\n\n', with: '', corrections: [1] }],
        },
      },
      { answer: { supported: false, confidence: 0.9, reason: 'checked' } },
    ]);
    await runDraft(fx.deps, job);
    expect((await getFile(fx.ctx, fx.asA, { path: change.path })).version).toBe(2);
    expect(await latestFix(change.nodeId)).toMatchObject({
      status: 'dropped',
      drop_reason: 'skill_check',
    });
  });

  it("corrects a person's private file through the private gate when a cited private memory is forgotten", async () => {
    const change = await applied(undefined, {
      path: `me/fix-${++serial}.md`,
      as: fx.asA,
      owner: fx.a,
    });
    const next = await forget(
      change.memories[0] as string,
      `Acme renews in May (${serial}).`,
      fx.a,
    );
    await tick();
    const job = fixJobs(change.nodeId).at(-1) as DraftJob;
    expect(job).toMatchObject({ privateTo: fx.a, memoryIds: [change.memories[0]] });
    fx.provider.script([
      {
        answer: {
          change: true,
          title: 'Move the renewal to May',
          why: 'The memory was corrected',
          edits: [{ find: 'Renewal is in April.', with: 'Renewal is in May.', corrections: [1] }],
        },
      },
      { answer: { supported: true, confidence: 0.9, reason: 'quoted' } },
    ]);
    await runDraft(fx.deps, job);
    const file = await getFile(fx.ctx, fx.asA, { path: change.path });
    expect(file).toMatchObject({
      version: 3,
      body: '# Acme\n\nRenewal is in May.\n\nAcme pays by invoice.\n',
    });
    const fix = await latestFix(change.nodeId);
    expect(fix).toMatchObject({ status: 'accepted', origin: 'fix' });
    expect(fix.citations).toEqual([{ kind: 'memory', ref: next }]);
    const { private_to } = await fx.one<{ private_to: string | null }>(
      sql`select private_to from improvements where id = ${fix.id}`,
    );
    expect(private_to).toBe(fx.a);
    expect(await fixedAt(change.memories[0] as string, change.nodeId)).not.toBeNull();
  });

  it("takes a forgotten private memory's claim out of its owner's file, with no verifier call", async () => {
    const change = await applied(undefined, {
      path: `me/fix-${++serial}.md`,
      as: fx.asA,
      owner: fx.a,
    });
    await forget(change.memories[0] as string);
    await tick();
    const job = fixJobs(change.nodeId).at(-1) as DraftJob;
    fx.provider.script([
      {
        answer: {
          change: true,
          title: 'Take out the renewal month',
          why: 'Its memory was forgotten',
          edits: [{ find: 'Renewal is in April.\n\n', with: '', corrections: [1] }],
        },
      },
    ]);
    const calls = fx.provider.calls.length;
    await runDraft(fx.deps, job);
    expect(fx.provider.calls).toHaveLength(calls + 1);
    const file = await getFile(fx.ctx, fx.asA, { path: change.path });
    expect(file).toMatchObject({ version: 3, body: '# Acme\n\nAcme pays by invoice.\n' });
    expect(await latestFix(change.nodeId)).toMatchObject({ status: 'accepted', citations: [] });
  });

  it('takes the claims of a file the loop created out after the revert step handed it over', async () => {
    const created = '# Acme\n\nAcme renews in April.\n\nAcme pays by invoice.\n';
    const name = `created-${++serial}.md`;
    const path = `clients/acme/${name}`;
    const agent = await fx.agentId();
    const { id: nodeId } = await fx.one<{ id: string }>(sql`
      insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id, visibility, current_version)
      select workspace_id, id, 'file', ${name}, ${path}, ancestors || id, ${agent}, 'workspace', 0
      from nodes where id = ${fx.folderId}
      returning id`);
    const memories = [
      await addMemory(fx, `Acme renews in April (${serial}a).`),
      await addMemory(fx, `The Acme renewal is in April (${serial}b).`),
    ];
    const changeId = await withLoop(fx.deps.db, fx.kenso, async (tx, agentId) => {
      const made = await createLoopImprovement(tx, fx.deps, agentId, {
        nodeId,
        baseVersion: 0,
        title: `Create ${name}`,
        why: 'Two memories about Acme',
        newBody: created,
        memoryIds: memories,
        privateTo: null,
        edits: [{ op: 'insert', afterHeading: '', text: created.trim(), memories }],
        detail: { kind: 'new-file' },
      });
      const result = await applyGated(tx, fx.deps, agentId, made.improvementId);
      if (!result.applied) throw new Error(`not applied: ${result.reason}`);
      return made.improvementId;
    });
    // A person wrote the file since: the revert step leaves it, for the fix.
    const later = `${created}\nSee the handbook.\n`;
    await putFile(fx.ctx, fx.asA, { path, body: later, baseVersion: 1 });
    for (const [memoryId, who] of [
      [memories[0], fx.a],
      [memories[1], fx.b],
    ] as const) {
      await fx.admin.execute(sql`
        insert into usage_events (workspace_id, item_kind, item_id, principal_id, event)
        values (${fx.kenso}, 'memory', ${memoryId as string}, ${who}, 'feedback_wrong')`);
    }
    await revertChanges(fx.deps, await fx.state());
    expect((await getFile(fx.ctx, fx.asA, { path })).version).toBe(2);
    await tick();
    const job = fixJobs(nodeId).at(-1) as DraftJob;
    expect([...job.memoryIds].sort()).toEqual([...memories].sort());
    fx.provider.script([
      {
        answer: {
          change: true,
          title: 'Take out the renewal month',
          why: 'Two people marked it wrong',
          edits: [{ find: 'Acme renews in April.\n\n', with: '', corrections: [1, 2] }],
        },
      },
    ]);
    await runDraft(fx.deps, job);
    const file = await getFile(fx.ctx, fx.asA, { path });
    expect(file).toMatchObject({
      version: 3,
      body: '# Acme\n\nAcme pays by invoice.\n\nSee the handbook.\n',
    });
    for (const memoryId of memories) expect(await fixedAt(memoryId, nodeId)).not.toBeNull();
    // Handled: no job again, and the revert step leaves the change alone.
    const before = fixJobs(nodeId).length;
    await tick();
    expect(fixJobs(nodeId)).toHaveLength(before);
    await revertChanges(fx.deps, await fx.state());
    const { reverted_at } = await fx.one<{ reverted_at: Date | null }>(
      sql`select reverted_at from improvements where id = ${changeId}`,
    );
    expect(reverted_at).toBeNull();
    expect((await getFile(fx.ctx, fx.asA, { path })).version).toBe(3);
  });
});

describe('the evidence checks', () => {
  /** The changes whose restricted evidence one tick read, as its restricted_evidence statement names them. */
  const paged = (statements: Statement[]): string[] => {
    const read = statements.find((statement) => statement.sql.includes('restricted_evidence('));
    const ids = read?.params.find((param) => typeof param === 'string' && param.startsWith('{'));
    return typeof ids === 'string' && ids !== '{}' ? ids.slice(1, -1).split(',') : [];
  };

  /** The tick's files with a fix job, in the order sent. */
  const sentFiles = (from: number) =>
    fx.sent
      .slice(from)
      .filter((job) => job.name === QUEUES.loopPropose && job.data.kind === 'fix')
      .map((job) => job.data.nodeId as string);

  /** `count` applied changes, the only ones due (the earlier tests' rows are handled), in id order. */
  async function only(count: number) {
    await fx.admin.execute(sql`update memory_targets set fixed_at = now() where fixed_at is null`);
    const changes: Awaited<ReturnType<typeof applied>>[] = [];
    for (let n = 0; n < count; n++) changes.push(await applied());
    return changes.sort((a, b) => (a.changeId < b.changeId ? -1 : 1));
  }

  /** Moves the second memory of each change into one restricted folder: each is restricted evidence. */
  async function hideAll(changes: Awaited<ReturnType<typeof applied>>[]) {
    const hidden = await addRestrictedFolder(fx, `hidden-all-${serial}`);
    for (const change of changes) {
      await fx.admin.execute(
        sql`update memories set folder_node_id = ${hidden} where id = ${change.memories[1] as string}`,
      );
    }
  }

  it('reads restricted evidence for one page of changes a tick, and outdated evidence for all', async () => {
    const changes = await only(6);
    const last = changes[5] as Awaited<ReturnType<typeof applied>>;
    await hideAll(changes.slice(0, 5));
    await forget(last.memories[0] as string); // outdated, and on the last page
    const recorded = recordingDb(fx.deps.db);
    const deps = { ...fx.deps, db: recorded.db };
    const state = await fx.state();
    const reads: string[][] = [];
    const files: string[][] = [];
    for (let n = 0; n < 3; n++) {
      recorded.statements.length = 0;
      const from = fx.sent.length;
      await fixDerived(deps, state, 2);
      reads.push(paged(recorded.statements));
      files.push(sentFiles(from));
    }
    const ids = changes.map((change) => change.changeId);
    // Three pages of two, in id order: each change's restricted evidence read once.
    expect(reads).toEqual([ids.slice(0, 2), ids.slice(2, 4), ids.slice(4, 6)]);
    // The outdated change is caught on the first tick, two pages before its turn.
    expect(files[0]).toContain(last.nodeId);
    // Each restricted file gets its job on its page's tick, once.
    const restricted = files.map((tick) => tick.filter((id) => id !== last.nodeId).sort());
    const nodes = changes.map((change) => change.nodeId);
    expect(restricted).toEqual([
      nodes.slice(0, 2).sort(),
      nodes.slice(2, 4).sort(),
      [nodes[4] as string],
    ]);
  });

  it('reads a change again the next tick when its file already had a fix job waiting', async () => {
    const changes = await only(3);
    await hideAll(changes);
    const [first, busy, third] = changes.map((change) => change.changeId) as [
      string,
      string,
      string,
    ];
    const recorded = recordingDb(fx.deps.db);
    const state = await fx.state();
    // A queue where a fix job already waits for the second change's file: its send answers null.
    const waiting = changes[1]?.nodeId;
    const send = fx.deps.queue.send.bind(fx.deps.queue);
    const queue: typeof fx.deps.queue = {
      ...fx.deps.queue,
      send: ((name: string, data: { nodeId?: string }, options) =>
        data.nodeId === waiting
          ? Promise.resolve(null)
          : send(name, data, options)) as typeof fx.deps.queue.send,
    };
    await fixDerived({ ...fx.deps, db: recorded.db, queue }, state, 2);
    expect(paged(recorded.statements)).toEqual([first, busy]);
    recorded.statements.length = 0;
    const from = fx.sent.length;
    await fixDerived({ ...fx.deps, db: recorded.db }, state, 2);
    expect(paged(recorded.statements)).toEqual([busy, third]);
    expect(sentFiles(from)).toContain(waiting);
  });
});

// After the evidence checks: their pages assume at most a page of changes the earlier tests applied.
describe('a restore of an old version (task 167)', () => {
  /** An agent key of a@test, which may restore a file in clients/acme (set to direct above). */
  async function agentOfA(): Promise<Caller> {
    const { id } = await fx.one<{ id: string }>(sql`
      insert into principals (kind, display_name, workspace_id, owner_kind, owner_principal_id)
      values ('agent', ${`a-claude-${++serial}`}, ${fx.kenso}, 'user', ${fx.a}) returning id`);
    return testCaller({
      principalId: id,
      kind: 'agent',
      displayName: 'a-claude',
      email: null,
      workspaceId: fx.kenso,
      workspaceSlug: 'kenso',
      role: 'editor',
      ownerPrincipalId: fx.a,
      actsAs: fx.a,
    });
  }

  /** The change at version 2, its first memory forgotten, and the fix that took its claim out: version 3. */
  async function fixed() {
    const change = await applied();
    await forget(change.memories[0] as string);
    await tick();
    fx.provider.script([
      {
        answer: {
          change: true,
          title: 'Take out the renewal month',
          why: 'Its memory was forgotten',
          edits: [{ find: 'Renewal is in April.\n\n', with: '', corrections: [1] }],
        },
      },
    ]);
    await runDraft(fx.deps, fixJobs(change.nodeId).at(-1) as DraftJob);
    expect(await getFile(fx.ctx, fx.asA, { path: change.path })).toMatchObject({
      version: 3,
      body: '# Acme\n\nAcme pays by invoice.\n',
    });
    await tick();
    expect(fixJobs(change.nodeId)).toHaveLength(1);
    return change;
  }

  it("refuses an agent's restore that would bring the claim of a forgotten memory back, with nothing written (task 191)", async () => {
    const change = await fixed();
    const agent = await agentOfA();
    await expect(
      restoreFile(fx.ctx, agent, { path: change.path, version: 2 }),
    ).rejects.toMatchObject({ code: 'outdated', extra: { path: change.path } });
    expect((await getFile(fx.ctx, fx.asA, { path: change.path })).version).toBe(3);
    expect(await fixedAt(change.memories[0] as string, change.nodeId)).not.toBeNull();
    await tick();
    expect(fixJobs(change.nodeId)).toHaveLength(1);
    // A version from before the change holds none of its claims: the agent may restore it.
    expect(await restoreFile(fx.ctx, agent, { path: change.path, version: 1 })).toMatchObject({
      version: 4,
      body: BEFORE,
    });
  });

  it("brings the claim of a forgotten memory back in a person's restore, and the next tick sends a fix job for it again", async () => {
    const change = await fixed();
    const restored = await restoreFile(fx.ctx, fx.asA, { path: change.path, version: 2 });
    expect(restored).toMatchObject({ version: 4, body: AFTER });
    expect(await fixedAt(change.memories[0] as string, change.nodeId)).toBeNull();
    // The live memory's row was never handled, and stays as it was.
    expect(await fixedAt(change.memories[1] as string, change.nodeId)).toBeNull();
    await tick();
    expect(fixJobs(change.nodeId)).toHaveLength(2);
    expect(fixJobs(change.nodeId).at(-1)?.memoryIds).toEqual([change.memories[0]]);
  });

  it('leaves the rows handled when the restored version is older than the change', async () => {
    const change = await fixed();
    const restored = await restoreFile(fx.ctx, fx.asA, { path: change.path, version: 1 });
    expect(restored).toMatchObject({ version: 4, body: BEFORE });
    expect(await fixedAt(change.memories[0] as string, change.nodeId)).not.toBeNull();
    await tick();
    expect(fixJobs(change.nodeId)).toHaveLength(1);
  });
});

// After the evidence checks too: restricted evidence is read one page of changes a tick.
describe('a restore that brings back the claim of a memory moved out of reach (task 175)', () => {
  it("opens its row again and the next tick sends a fix job for it, not for a memory back in the readers' reach", async () => {
    const change = await applied();
    const [moved, back] = change.memories as [string, string];
    const hidden = await addRestrictedFolder(fx, `moved-${serial}`);
    await fx.admin.execute(
      sql`update memories set folder_node_id = ${hidden} where id = any (${`{${moved},${back}}`}::uuid[])`,
    );
    await tick();
    expect(fixJobs(change.nodeId).map((job) => [...job.memoryIds].sort())).toEqual([
      [moved, back].sort(),
    ]);
    fx.provider.script([
      {
        answer: {
          change: true,
          title: 'Take out the renewal month',
          why: 'Its memories moved',
          edits: [{ find: 'Renewal is in April.\n\n', with: '', corrections: [1, 2] }],
        },
      },
    ]);
    await runDraft(fx.deps, fixJobs(change.nodeId).at(-1) as DraftJob);
    expect(await getFile(fx.ctx, fx.asA, { path: change.path })).toMatchObject({
      version: 3,
      body: '# Acme\n\nAcme pays by invoice.\n',
    });
    await tick();
    expect(fixJobs(change.nodeId)).toHaveLength(1);
    // The second goes back to clients/acme: live and in the readers' reach again.
    await fx.admin.execute(
      sql`update memories set folder_node_id = ${fx.folderId} where id = ${back}`,
    );

    const restored = await restoreFile(fx.ctx, fx.asA, { path: change.path, version: 2 });
    expect(restored).toMatchObject({ version: 4, body: AFTER });
    expect(await fixedAt(moved, change.nodeId)).toBeNull();
    expect(await fixedAt(back, change.nodeId)).not.toBeNull();
    await tick();
    expect(fixJobs(change.nodeId)).toHaveLength(2);
    expect(fixJobs(change.nodeId).at(-1)?.memoryIds).toEqual([moved]);
  });
});

describe('a memory that falls back to tier 6', () => {
  it('takes out the claim of a memory that fell back to tier 6 after its change applied (D7)', async () => {
    const change = await applied();
    const [untrusted] = change.memories as [string, string];
    // Still live: a source delete can leave a memory at tier 6 (236-stier-source-delete.sql).
    await fx.admin.execute(sql`update memories set source_tier = 6 where id = ${untrusted}`);
    await tick();
    const job = fixJobs(change.nodeId).at(-1) as DraftJob;
    expect(job).toMatchObject({ kind: 'fix', memoryIds: [untrusted] });
    fx.provider.script([
      {
        answer: {
          change: true,
          title: 'Take out the renewal month',
          why: 'Its memory is untrusted now',
          edits: [{ find: 'Renewal is in April.\n\n', with: '', corrections: [1] }],
        },
      },
    ]);
    await runDraft(fx.deps, job);
    const file = await getFile(fx.ctx, fx.asA, { path: change.path });
    expect(file).toMatchObject({ version: 3, body: '# Acme\n\nAcme pays by invoice.\n' });
    expect(await latestFix(change.nodeId)).toMatchObject({ status: 'accepted', citations: [] });
    expect(await fixedAt(untrusted, change.nodeId)).not.toBeNull();
  });
});

// Task 211: the re-check writes cited changes into files longer than one window (task 205), and the
// fix gave every such file up for good, its rows marked handled, so a forgotten claim stayed in it.
describe('a file too long for one call', () => {
  // Three windows of at most 40 characters (windowTokens 10): "# Acme EU" with its renewal line,
  // "# Acme" with the line the loop wrote, and the invoice line. The renewal line is there twice.
  const EU = (body: string) => `# Acme EU\n\nRenewal is in April.\n\n${body}`;
  const small = (over: Record<string, number> = {}) => ({
    ...fx.deps,
    env: {
      ...fx.deps.env,
      LOOP_THRESHOLDS: { ...fx.deps.env.LOOP_THRESHOLDS, windowTokens: 10, ...over },
    },
  });
  const HOLDS = { answer: { change: false, title: '', why: '', edits: [] } };
  /** A re-check's change to a long file, its first memory forgotten (with `correction`, superseded). */
  async function long(correction?: string) {
    const change = await applied(undefined, {
      path: `clients/acme/long-${++serial}.md`,
      frame: EU,
      kind: 'reverify',
    });
    const next = await forget(change.memories[0] as string, correction);
    await tick();
    const job = fixJobs(change.nodeId).at(-1) as DraftJob;
    expect(job.memoryIds).toEqual([change.memories[0]]);
    return { ...change, next, job };
  }
  const tooLarge = (nodeId: string) =>
    fx.admin.execute<{ detail: Record<string, unknown> }>(sql`
      select detail from audit_events
      where action = 'loop.fix' and resource_kind = 'file' and resource_id = ${nodeId}`);

  it("takes a forgotten memory's claim out in its window, one call per window", async () => {
    const change = await long();
    fx.provider.script([
      HOLDS,
      {
        answer: {
          change: true,
          title: 'Take out the renewal month',
          why: 'Its memory was forgotten',
          // In the whole file this passage is there twice; in its window, once.
          edits: [{ find: 'Renewal is in April.\n\n', with: '', corrections: [1] }],
        },
      },
      HOLDS,
    ]);
    const calls = fx.provider.calls.length;
    await runDraft(small(), change.job);
    const sent = fx.provider.calls.slice(calls).map((call) => call.messages[0]?.content ?? '');
    expect(sent).toHaveLength(3);
    expect(sent[1]).toContain('# Acme\n\nRenewal is in April.');
    expect(sent[1]).not.toContain('Acme EU');
    expect(sent[1]).not.toContain('invoice');
    expect(await getFile(fx.ctx, fx.asA, { path: change.path })).toMatchObject({
      version: 3,
      body: '# Acme EU\n\nRenewal is in April.\n\n# Acme\n\nAcme pays by invoice.\n',
    });
    expect(await latestFix(change.nodeId)).toMatchObject({ status: 'accepted', citations: [] });
    expect(await fixedAt(change.memories[0] as string, change.nodeId)).not.toBeNull();
  });

  it('corrects the claim in its window to the new memory, through the verifier', async () => {
    const change = await long(`Acme renews in May (${serial}).`);
    fx.provider.script([
      HOLDS,
      {
        answer: {
          change: true,
          title: 'Move the renewal to May',
          why: 'The memory was corrected',
          edits: [{ find: 'Renewal is in April.', with: 'Renewal is in May.', corrections: [1] }],
        },
      },
      HOLDS,
      { answer: { supported: true, confidence: 0.9, reason: 'quoted' } },
    ]);
    await runDraft(small(), change.job);
    expect((await getFile(fx.ctx, fx.asA, { path: change.path })).body).toBe(
      '# Acme EU\n\nRenewal is in April.\n\n# Acme\n\nRenewal is in May.\n\nAcme pays by invoice.\n',
    );
    const fix = await latestFix(change.nodeId);
    expect(fix).toMatchObject({ status: 'accepted', origin: 'fix' });
    expect(fix.citations).toEqual([{ kind: 'memory', ref: change.next }]);
  });

  it('keeps nothing of answers that are not one per window, and leaves the row open', async () => {
    const change = await long();
    const prepared = await prepareFix(small(), change.job);
    expect(prepared).toMatchObject({ fileVersion: 2, windows: [{}, {}, {}] });
    const removal = {
      change: true,
      title: 'Take out the renewal month',
      why: 'Its memory was forgotten',
      edits: [{ find: 'Renewal is in April.\n\n', with: '', corrections: [1] }],
    };
    await applyFix(small(), change.job, [HOLDS.answer, removal], NO_META, 2);
    expect((await getFile(fx.ctx, fx.asA, { path: change.path })).version).toBe(2);
    expect(await fixedAt(change.memories[0] as string, change.nodeId)).toBeNull();
  });

  it('leaves the row open past more windows than one job has time for, and tries again at the next version', async () => {
    const change = await long();
    // Three calls of 300 seconds fill loop-propose's 900 seconds: no time for three windows.
    const calls = fx.provider.calls.length;
    await runDraft(small({ callTimeoutMs: 300_000 }), change.job);
    expect(fx.provider.calls.length).toBe(calls);
    expect((await getFile(fx.ctx, fx.asA, { path: change.path })).version).toBe(2);
    expect(await fixedAt(change.memories[0] as string, change.nodeId)).toBeNull();
    expect((await tooLarge(change.nodeId)).map((row) => row.detail)).toEqual([
      { nodeId: change.nodeId, memoryId: change.memories[0], outcome: 'too_large' },
    ]);
    // Held at this version: the next tick sends no job for the file, nor one two days on: a file
    // too long stays too long, unlike an unusable answer (task 220).
    const before = fixJobs(change.nodeId).length;
    await tick();
    expect(fixJobs(change.nodeId)).toHaveLength(before);
    const twoDays = new Date(fx.deps.now().getTime() + 2 * 86_400_000);
    await fixDerived({ ...fx.deps, now: () => twoDays }, await fx.state());
    expect(fixJobs(change.nodeId)).toHaveLength(before);
    // A person writes the file: the row is sent again.
    const file = await getFile(fx.ctx, fx.asA, { path: change.path });
    await putFile(fx.ctx, fx.asA, {
      path: change.path,
      body: `${file.body}Acme pays in euros.\n`,
      baseVersion: 2,
    });
    await tick();
    expect(fixJobs(change.nodeId)).toHaveLength(before + 1);
    expect(fixJobs(change.nodeId).at(-1)?.memoryIds).toEqual([change.memories[0]]);
  });

  // Task 217: one unusable answer of up to 13 marked the rows handled, and the claim stayed for good.
  it('leaves the row open when one window answers unusably, and tries again after reverifyDays', async () => {
    const change = await long();
    fx.provider.script([
      HOLDS,
      {
        answer: {
          change: true,
          title: 'Take out the renewal month',
          why: 'Its memory was forgotten',
          edits: [{ find: 'Renewal is in April.\n\n', with: '', corrections: [1] }],
        },
      },
      { answer: { nothing: 'useful' } }, // the wrong shape: a BadAnswer
    ]);
    await runDraft(small(), change.job);
    expect(await getFile(fx.ctx, fx.asA, { path: change.path })).toMatchObject({
      version: 2,
      body: EU(AFTER),
    });
    expect(await fixedAt(change.memories[0] as string, change.nodeId)).toBeNull();
    // Held at this version: the next tick sends no job for the file.
    const before = fixJobs(change.nodeId).length;
    await tick();
    expect(fixJobs(change.nodeId)).toHaveLength(before);
    // reverifyDays later it is sent again.
    const days = thresholds(fx.deps.env).reverifyDays + 1;
    const later = new Date(fx.deps.now().getTime() + days * 86_400_000);
    await fixDerived({ ...fx.deps, now: () => later }, await fx.state());
    expect(fixJobs(change.nodeId)).toHaveLength(before + 1);
    expect(fixJobs(change.nodeId).at(-1)?.memoryIds).toEqual([change.memories[0]]);
  });
});

// After the evidence checks too: its ticks days on take earlier tests' rows out of their holds.
describe('an answer a fix cannot use (task 220)', () => {
  it('tries again a day after one, and after three in a row on one version waits for the next version or reverifyDays', async () => {
    const change = await applied();
    await forget(change.memories[0] as string);
    await tick();
    const start = fx.deps.now().getTime();
    const at = (hours: number) => ({ ...fx.deps, now: () => new Date(start + hours * 3_600_000) });
    const sent = () => fixJobs(change.nodeId).length;
    for (const [n, hours] of [0, 25, 50].entries()) {
      // An answer cut off at max_tokens (not_json), or empty: a BadAnswer, so no answer.
      await applyFix(at(hours), fixJobs(change.nodeId).at(-1) as DraftJob, null, NO_META, 2);
      expect(await fixedAt(change.memories[0] as string, change.nodeId)).toBeNull();
      const before = sent();
      await fixDerived(at(hours + 23), await fx.state());
      expect(sent(), `answer ${n + 1}, within a day`).toBe(before);
      await fixDerived(at(hours + 25), await fx.state());
      expect(sent(), `answer ${n + 1}, a day later`).toBe(n < 2 ? before + 1 : before);
    }
    // The third in a row holds it for reverifyDays.
    const days = thresholds(fx.deps.env).reverifyDays;
    const before = sent();
    await fixDerived(at(50 + days * 24 - 1), await fx.state());
    expect(sent()).toBe(before);
    await fixDerived(at(50 + days * 24 + 1), await fx.state());
    expect(sent()).toBe(before + 1);
  });
});

describe('onlyRemoves', () => {
  it('keeps an edit that only takes words out, in order', () => {
    expect(onlyRemoves('Renewal is in April.\n\n', '')).toBe(true);
    expect(onlyRemoves('Renewal is in April, per the CFO.', 'Renewal is in April.')).toBe(true);
    // A whole passage that goes asserts nothing, negation or not.
    expect(onlyRemoves('Acme will not renew.', '')).toBe(true);
  });

  it('refuses an edit that adds a word', () => {
    expect(onlyRemoves('Renewal is in April.', 'Renewal is in June.')).toBe(false);
  });

  it('refuses an edit that drops a negation and keeps the claim', () => {
    expect(onlyRemoves('Acme will not renew.', 'Acme will renew.')).toBe(false);
    expect(onlyRemoves("Acme won't renew.", 'Acme renew.')).toBe(false);
    expect(onlyRemoves('Acme won\u2019t renew.', 'Acme renew.')).toBe(false);
    expect(onlyRemoves('Acme will never renew.', 'Acme will renew.')).toBe(false);
    expect(onlyRemoves('No discount for Acme.', 'Discount for Acme.')).toBe(false);
  });

  it('refuses an edit that reorders words', () => {
    expect(onlyRemoves('Bob pays Alice.', 'Alice pays Bob.')).toBe(false);
  });
});
