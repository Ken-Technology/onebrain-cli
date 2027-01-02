// The gate (S-tier D1, D8, D9): a loop change to a shared file in a direct folder is created
// deferred, then applied or dropped by one verifier call. Nothing is pending.

import { withLoop } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { getFile } from '../../src/files/get.ts';
import { putFile } from '../../src/files/put.ts';
import { gateImprovement } from '../../src/loop/gate.ts';
import { gatePrivate } from '../../src/loop/gates/private.ts';
import { createLoopImprovement } from '../../src/loop/propose/create.ts';
import { applyGated } from '../../src/loop/propose/direct.ts';
import { dueTargets } from '../../src/loop/propose/select.ts';
import { settleProposals } from '../../src/loop/tick/lifecycle.ts';
import { forget } from '../../src/memories/forget.ts';
import type { LoopDeps } from '../../src/types.ts';
import { storeProposal } from '../improvements/fixture.ts';
import { type LoopFixture, loopFixture } from './helpers.ts';
import { addFile, addMemory, addTarget } from './propose-helpers.ts';

// The private gate is task 08's stub. One test has it pass a row on, as task 08's may, to show
// that a row applyGated then refuses is dropped and never gated again.
vi.mock('../../src/loop/gates/private.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/loop/gates/private.ts')>()),
  gatePrivate: vi.fn(async () => 'skipped'),
}));
// applyGated as it is; one test has it refuse with a reason that is not a drop.
vi.mock('../../src/loop/propose/direct.ts', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/loop/propose/direct.ts')>();
  return { ...real, applyGated: vi.fn(real.applyGated) };
});

const BODY = '# Pricing\nThe plan costs 30 dollars a month.';
const NEW_BODY = '# Pricing\nThe plan costs 25 dollars a month.';
const answer = (supported: boolean, confidence = 0.9) => ({
  answer: { supported, confidence, reason: 'The quotes say 25 dollars.' },
});

let fx: LoopFixture;
beforeAll(async () => {
  // notes/ is made by the first file put there and has no policy: direct by default.
  fx = await loopFixture({ calibrated: true });
});
afterAll(() => fx?.close());

let serial = 0;
/** A file in `folder` at version 1 and a loop proposal on it that cites two memories. */
const draft = async (folder = 'notes') => {
  const n = ++serial;
  const path = `${folder}/pricing-${n}.md`;
  const nodeId = await addFile(fx, path, BODY);
  const memoryIds = [
    await addMemory(fx, `The plan now costs 25 dollars a month (call ${n}).`),
    await addMemory(fx, `Pricing moved to 25 dollars monthly (mail ${n}).`),
  ];
  const made = await withLoop(fx.deps.db, fx.kenso, (tx, agent) =>
    createLoopImprovement(tx, fx.deps, agent, {
      nodeId,
      baseVersion: 1,
      title: 'Change the price to 25 dollars',
      why: '2 memories say 25 dollars',
      newBody: NEW_BODY,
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
  return { path, nodeId, memoryIds, id: made.improvementId, status: made.status };
};
const row = (id: string) =>
  fx.one<{
    status: string;
    origin: string | null;
    drop_reason: string | null;
    deferred_reason: string | null;
    gate_attempts: number;
    applied_version: number | null;
    verifier_confidence: number | null;
  }>(sql`
    select status, origin, drop_reason, deferred_reason, gate_attempts, applied_version, verifier_confidence
    from improvements where id = ${id}`);
const fileOf = async (path: string) => {
  const read = await getFile(fx.ctx, fx.asAdmin, { path });
  return { version: read.version, body: read.body };
};
const events = async (id: string) =>
  (
    await fx.admin.execute<{ action: string; detail: Record<string, unknown> }>(sql`
      select action, detail from audit_events where resource_id = ${id} order by seq`)
  ).map((event) => ({ action: event.action, detail: event.detail }));
const targets = async (nodeId: string, memoryIds: string[]) =>
  (
    await fx.admin.execute<{ state: string }>(sql`
      select state from memory_targets
      where node_id = ${nodeId} and memory_id = any (${`{${memoryIds.join(',')}}`}::uuid[])`)
  ).map((target) => target.state);
const gate = (id: string, offered?: string[]) =>
  gateImprovement(fx.deps, fx.kenso, id, offered ? { offered } : {});

describe('createLoopImprovement', () => {
  it('creates a shared proposal deferred, for the gate, where no folder sets a policy', async () => {
    const made = await draft();
    expect(made.status).toBe('deferred');
    expect(await row(made.id)).toMatchObject({
      status: 'deferred',
      deferred_reason: 'gate',
      origin: 'draft',
      applied_version: null,
    });
    expect(await fileOf(made.path)).toEqual({ version: 1, body: BODY }); // nothing is applied here
    const [propose] = await events(made.id);
    expect(propose?.action).toBe('loop.propose');
    expect(propose?.detail).not.toHaveProperty('heldFor');
  });

  it('creates it deferred where a folder is set to review too, and the gate applies it (S-tier D1)', async () => {
    const made = await draft('clients/acme'); // loopFixture pins clients to review
    expect(made.status).toBe('deferred');
    expect(await row(made.id)).toMatchObject({
      status: 'deferred',
      deferred_reason: 'gate',
      origin: 'draft',
    });
    fx.provider.script([answer(true)]);
    expect(await gate(made.id, made.memoryIds)).toBe('applied');
    expect(await row(made.id)).toMatchObject({ status: 'accepted', applied_version: 2 });
    expect(await fileOf(made.path)).toEqual({ version: 2, body: NEW_BODY });
  });

  it('a new proposal replaces a deferred one on the same file', async () => {
    const first = await draft();
    const again = await withLoop(fx.deps.db, fx.kenso, (tx, agent) =>
      createLoopImprovement(tx, fx.deps, agent, {
        nodeId: first.nodeId,
        baseVersion: 1,
        title: 'Change the price to 25 dollars',
        why: '2 memories say 25 dollars',
        newBody: NEW_BODY,
        memoryIds: first.memoryIds,
        privateTo: null,
      }),
    );
    expect((await row(first.id)).status).toBe('superseded');
    expect((await row(again.improvementId)).status).toBe('deferred');
  });
});

describe('a deferred proposal counts like a pending one', () => {
  it('keeps its file out of the next draft, and is superseded, never rebased, when the file moves on', async () => {
    const made = await draft();
    for (const n of [1, 2, 3]) {
      await addTarget(
        fx,
        await addMemory(fx, `A later note about the price, ${n}, ${made.id}.`),
        made.nodeId,
      );
    }
    const state = await fx.state();
    const due = () => withLoop(fx.deps.db, fx.kenso, (tx) => dueTargets(tx, fx.deps, state));
    expect((await due()).map((job) => job.nodeId)).not.toContain(made.nodeId);

    await putFile(fx.ctx, fx.asA, { path: made.path, body: `${BODY}\nMore.`, baseVersion: 1 });
    await settleProposals(fx.deps, state);
    expect((await row(made.id)).status).toBe('superseded');
    const [left] = await fx.admin.execute<{ n: number }>(sql`
      select count(*)::int as n from improvements
      where node_id = ${made.nodeId} and status in ('pending', 'deferred')`);
    expect(left?.n).toBe(0); // its edits still fit, and it was not rebuilt
    expect((await due()).map((job) => job.nodeId)).toContain(made.nodeId);
  });
});

describe('applyGated', () => {
  it('applies a deferred proposal, records the version it wrote, and reads no folder policy', async () => {
    const made = await draft();
    await fx.admin.execute(sql`update nodes set write_policy = 'review' where path = 'notes'`);
    try {
      const result = await withLoop(fx.deps.db, fx.kenso, (tx, agent) =>
        applyGated(tx, fx.deps, agent, made.id),
      );
      expect(result).toEqual({ applied: true, version: 2 });
    } finally {
      await fx.admin.execute(sql`update nodes set write_policy = 'inherit' where path = 'notes'`);
    }
    expect(await row(made.id)).toMatchObject({
      status: 'accepted',
      applied_version: 2,
      deferred_reason: null,
    });
    expect(await fileOf(made.path)).toEqual({ version: 2, body: NEW_BODY });
  });

  it('says why it refuses, as a code', async () => {
    const made = await draft();
    await putFile(fx.ctx, fx.asA, { path: made.path, body: `${BODY}\nMore.`, baseVersion: 1 });
    const result = await withLoop(fx.deps.db, fx.kenso, (tx, agent) =>
      applyGated(tx, fx.deps, agent, made.id),
    );
    expect(result).toEqual({ applied: false, reason: 'moved' });
    expect((await row(made.id)).status).toBe('deferred');
  });
});

describe('gateImprovement', () => {
  it('applies a change the verifier supports at 0.7 or more', async () => {
    const made = await draft();
    const calls = fx.provider.calls.length;
    fx.provider.script([answer(true, 0.9)]);
    expect(await gate(made.id, made.memoryIds)).toBe('applied');
    expect(await row(made.id)).toMatchObject({
      status: 'accepted',
      applied_version: 2,
      drop_reason: null,
    });
    expect((await row(made.id)).verifier_confidence).toBeCloseTo(0.9);
    expect(await fileOf(made.path)).toEqual({ version: 2, body: NEW_BODY });
    expect(await targets(made.nodeId, made.memoryIds)).toEqual(['cited', 'cited']);

    // One call, and it was given the edit and what the memories and their quotes say.
    expect(fx.provider.calls).toHaveLength(calls + 1);
    const sent = JSON.stringify(fx.provider.calls.at(-1));
    expect(sent).toContain('The plan costs 25 dollars a month.');
    expect(sent).toContain('The plan now costs 25 dollars a month');
    expect(sent).toContain('quote ');

    // The events, in order, with ids and numbers only.
    const all = await events(made.id);
    expect(all.map((event) => event.action)).toEqual(['loop.propose', 'loop.apply', 'loop.verify']);
    expect(all[2]?.detail).toEqual({ improvementId: made.id, supported: true, confidence: 0.9 });
    expect(JSON.stringify(all)).not.toMatch(/dollars|quotes say/);
  });

  it('drops a change the verifier does not support, and rests its memories', async () => {
    const made = await draft();
    fx.provider.script([answer(false, 0.95)]);
    expect(await gate(made.id, made.memoryIds)).toBe('dropped');
    expect(await row(made.id)).toMatchObject({
      status: 'dropped',
      drop_reason: 'unsupported',
      applied_version: null,
    });
    expect(await fileOf(made.path)).toEqual({ version: 1, body: BODY });
    expect(await targets(made.nodeId, made.memoryIds)).toEqual(['considered', 'considered']);
    const all = await events(made.id);
    expect(all.map((event) => event.action)).toEqual(['loop.propose', 'loop.drop', 'loop.verify']);
    expect(all[1]?.detail).toEqual({
      improvementId: made.id,
      nodeId: made.nodeId,
      reason: 'unsupported',
    });
  });

  it('drops a supported change under 0.7 as low_confidence', async () => {
    const made = await draft();
    fx.provider.script([answer(true, 0.69)]);
    expect(await gate(made.id, made.memoryIds)).toBe('dropped');
    expect(await row(made.id)).toMatchObject({ status: 'dropped', drop_reason: 'low_confidence' });
  });

  it('keeps it deferred after an answer it cannot use, and drops it as verifier_error at the third', async () => {
    const made = await draft();
    const bad = { answer: { verdict: 'yes' } };
    fx.provider.script([bad, bad, bad]);
    expect(await gate(made.id, made.memoryIds)).toBe('deferred');
    expect(await row(made.id)).toMatchObject({
      status: 'deferred',
      gate_attempts: 1,
      deferred_reason: 'gate',
    });
    expect(await gate(made.id, made.memoryIds)).toBe('deferred');
    expect(await gate(made.id, made.memoryIds)).toBe('dropped');
    expect(await row(made.id)).toMatchObject({
      status: 'dropped',
      drop_reason: 'verifier_error',
      gate_attempts: 3,
    });
  });

  it('with no calibration it stays deferred as uncalibrated, calls nothing, and says so once', async () => {
    const made = await draft();
    const uncalibrated = {
      ...fx.deps,
      env: {
        ...fx.deps.env,
        MODEL_ENDPOINTS: fx.deps.env.MODEL_ENDPOINTS.map(({ verifier: _old, ...entry }) => entry),
      },
    };
    const calls = fx.provider.calls.length;
    expect(await gateImprovement(uncalibrated, fx.kenso, made.id)).toBe('deferred');
    expect(await gateImprovement(uncalibrated, fx.kenso, made.id)).toBe('deferred');
    expect(await row(made.id)).toMatchObject({
      status: 'deferred',
      deferred_reason: 'uncalibrated',
      gate_attempts: 0,
    });
    expect(fx.provider.calls).toHaveLength(calls);
    expect((await events(made.id)).map((event) => event.action)).toEqual([
      'loop.propose',
      'loop.defer',
    ]);
    // Once a calibration exists the same row is applied.
    fx.provider.script([answer(true)]);
    expect(await gate(made.id, made.memoryIds)).toBe('applied');
  });

  it('at the spend cap nothing applies: deferred as cap (D9)', async () => {
    const made = await draft();
    await fx.admin.execute(
      sql`update loop_settings set monthly_cap_cents = 0 where workspace_id = ${fx.kenso}`,
    );
    try {
      expect(await gate(made.id, made.memoryIds)).toBe('deferred');
    } finally {
      await fx.admin.execute(
        sql`update loop_settings set monthly_cap_cents = 500, paused_reason = null where workspace_id = ${fx.kenso}`,
      );
    }
    expect(await row(made.id)).toMatchObject({ status: 'deferred', deferred_reason: 'cap' });
    expect(await fileOf(made.path)).toEqual({ version: 1, body: BODY });
  });

  it('drops a change whose file moved on before any call, and sets its memories waiting again', async () => {
    const made = await draft();
    await putFile(fx.ctx, fx.asA, { path: made.path, body: `${BODY}\nMore.`, baseVersion: 1 });
    const calls = fx.provider.calls.length;
    expect(await gate(made.id, made.memoryIds)).toBe('dropped');
    expect(await row(made.id)).toMatchObject({ status: 'dropped', drop_reason: 'moved' });
    expect(fx.provider.calls).toHaveLength(calls);
    expect(await targets(made.nodeId, made.memoryIds)).toEqual(['waiting', 'waiting']);
  });

  it('with no `offered`, the writers rule covers the memories the draft rested at this version', async () => {
    // vault/: restricted, only a@test may write it. A memory from clients/acme, which every
    // editor writes, was read by the draft and not cited: its row rests at the proposal's version.
    await fx.admin.execute(sql`
      insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id, visibility, access, write_policy)
      values (${fx.kenso}, null, 'folder', 'vault', 'vault', '{}'::uuid[], ${fx.adminId}, 'workspace', 'restricted', 'inherit')`);
    const vault = await fx.one<{ id: string }>(sql`select id from nodes where path = 'vault'`);
    await fx.admin.execute(sql`
      insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role)
      values (${fx.kenso}, ${vault.id}, 'principal', ${fx.a}, 'edit')`);
    const nodeId = await addFile(fx, 'vault/terms.md', BODY);
    const inVault = await addMemory(fx, 'The vault plan costs 25 dollars a month.', {
      folderId: vault.id,
    });
    const fromAcme = await addMemory(fx, 'Someone said the plan is free now.');
    await addTarget(fx, fromAcme, nodeId, { state: 'considered', consideredVersion: 1 });
    const made = await withLoop(fx.deps.db, fx.kenso, (tx, agent) =>
      createLoopImprovement(tx, fx.deps, agent, {
        nodeId,
        baseVersion: 1,
        title: 'Change the price to 25 dollars',
        why: '1 memory says 25 dollars',
        newBody: NEW_BODY,
        memoryIds: [inVault],
        privateTo: null,
      }),
    );
    const calls = fx.provider.calls.length;
    expect(await gate(made.improvementId)).toBe('dropped');
    expect(await row(made.improvementId)).toMatchObject({
      status: 'dropped',
      drop_reason: 'writers',
    });
    expect(fx.provider.calls).toHaveLength(calls);
  });

  it('is safe to run twice, and skips what is not its to settle', async () => {
    const made = await draft();
    fx.provider.script([answer(true)]);
    expect(await gate(made.id, made.memoryIds)).toBe('applied');
    const calls = fx.provider.calls.length;
    expect(await gate(made.id, made.memoryIds)).toBe('skipped');
    expect(await fileOf(made.path)).toEqual({ version: 2, body: NEW_BODY });

    // An agent's write in a folder set to review waits for a reviewer: not the loop's to settle.
    const path = `clients/acme/agent-${++serial}.md`;
    await addFile(fx, path, BODY);
    const written = await storeProposal(
      fx.ctx,
      { ...fx.asAdmin, via: 'mcp' },
      { path, body: NEW_BODY, baseVersion: 1 },
    );
    const waiting = written.improvement.id;
    expect(await gate(waiting)).toBe('skipped');
    expect((await row(waiting)).status).toBe('pending');
    expect(await gate('00000000-0000-4000-8000-000000000000')).toBe('skipped');
    expect(await gate('not-a-uuid')).toBe('skipped');
    expect(fx.provider.calls).toHaveLength(calls);
  });

  it("skips a person's ask for review: it is theirs to decide", async () => {
    const path = `notes/asked-${++serial}.md`;
    await addFile(fx, path, BODY);
    const asked = await storeProposal(fx.ctx, fx.asA, {
      path,
      body: NEW_BODY,
      baseVersion: 1,
      propose: true,
    });
    const id = asked.improvement.id;
    const calls = fx.provider.calls.length;
    expect(await gate(id)).toBe('skipped');
    expect((await row(id)).status).toBe('pending');
    expect(fx.provider.calls).toHaveLength(calls);
  });

  it('drops a row a later gate passes on when the apply refuses it, so it is never gated again', async () => {
    // A private proposal on a shared file, as a later gate may pass one on. Its apply hook
    // (gates/private-apply.ts) answers false for it, so applyGated refuses it as private: one drop,
    // not a row gated every tick.
    const nodeId = await addFile(fx, `notes/private-${++serial}.md`, BODY);
    const memoryId = await addMemory(
      fx,
      `The plan now costs 25 dollars a month (private ${serial}).`,
      {
        folderId: null,
        owner: fx.a,
      },
    );
    const made = await withLoop(fx.deps.db, fx.kenso, (tx, agent) =>
      createLoopImprovement(tx, fx.deps, agent, {
        nodeId,
        baseVersion: 1,
        title: 'Change the price to 25 dollars',
        why: '1 memory says 25 dollars',
        newBody: NEW_BODY,
        memoryIds: [memoryId],
        privateTo: fx.a,
      }),
    );
    expect(made.status).toBe('deferred'); // privateStatus() answers deferred (task 08)
    await fx.admin.execute(
      sql`update improvements set status = 'deferred', deferred_reason = 'gate' where id = ${made.improvementId}`,
    );
    vi.mocked(gatePrivate).mockResolvedValueOnce('continue');
    const calls = fx.provider.calls.length;
    expect(await gate(made.improvementId)).toBe('dropped');
    expect(await row(made.improvementId)).toMatchObject({
      status: 'dropped',
      drop_reason: 'writers',
    });
    expect(fx.provider.calls).toHaveLength(calls);
    expect(await gate(made.improvementId)).toBe('skipped');
  });

  it('drops as evidence a change whose cited memory was forgotten while the verifier read it', async () => {
    const made = await draft();
    // The verifier answers supported; before the gate's second transaction a person forgets one
    // of the memories the change cites.
    fx.provider.script([answer(true)]);
    const forgetting: LoopDeps = {
      ...fx.deps,
      provider: (...args) => {
        const real = fx.deps.provider(...args);
        return {
          ...real,
          complete: async (request, schema) => {
            const said = await real.complete(request, schema);
            await forget(fx.ctx, fx.asA, { id: made.memoryIds[0] as string, reason: 'Not true' });
            return said;
          },
        };
      },
    };
    expect(await gateImprovement(forgetting, fx.kenso, made.id, { offered: made.memoryIds })).toBe(
      'dropped',
    );
    expect(await row(made.id)).toMatchObject({
      status: 'dropped',
      drop_reason: 'evidence',
      applied_version: null,
    });
    expect(await fileOf(made.path)).toEqual({ version: 1, body: BODY });
    expect((await events(made.id)).map((event) => event.action)).toEqual([
      'loop.propose',
      'loop.drop',
      'loop.verify',
    ]);
  });

  it('records loop.verify on the one path that answers skipped after the verdict was written', async () => {
    const made = await draft();
    fx.provider.script([answer(true)]);
    vi.mocked(applyGated).mockResolvedValueOnce({ applied: false, reason: 'not_open' });
    expect(await gate(made.id, made.memoryIds)).toBe('skipped');
    const [gated] = await fx.admin.execute<{ gated: boolean }>(
      sql`select gated_at is not null as gated from improvements where id = ${made.id}`,
    );
    expect(gated?.gated).toBe(true);
    const verified = (await events(made.id)).filter((event) => event.action === 'loop.verify');
    expect(verified.map((event) => event.detail)).toEqual([
      { improvementId: made.id, supported: true, confidence: 0.9, outcome: 'skipped' },
    ]);
  });

  // Task 09's skill gate decides it. No session names the skill and the write cites no memory, so
  // nothing could support it: dropped as skill_check, before any call.
  it("sends an AI client's write to a skill to the skill gate, which drops it with no quote and no call", async () => {
    const skillMd =
      '---\nname: quoting\ndescription: Use when quoting a price.\nlicense: MIT\n---\n# quoting\nQuote the Growth tier.\n';
    const wrote = await storeProposal(
      fx.ctx,
      { ...fx.asA, via: 'mcp' },
      { path: `notes/skill-${++serial}/quoting/SKILL.md`, body: skillMd, baseVersion: 0 },
    );
    const id = wrote.improvement.id;
    expect(await row(id)).toMatchObject({ status: 'deferred', deferred_reason: 'skill' });
    const calls = fx.provider.calls.length;
    expect(await gate(id)).toBe('dropped');
    expect(await gate(id)).toBe('skipped'); // no longer open
    expect(await row(id)).toMatchObject({ status: 'dropped', drop_reason: 'skill_check' });
    expect(fx.provider.calls).toHaveLength(calls);
    expect((await events(id)).map((event) => event.action)).toEqual([
      'improvement.create',
      'loop.drop',
    ]);
  });
});
