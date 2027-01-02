// D2 (S-tier task 09): a skill change passes the skill check and the verifier, or is dropped; a
// script is never applied. gateSkill is called directly here on proposals to plain files: what it
// does does not depend on the file being in a skill (the gate's route decides that).

import { randomUUID } from 'node:crypto';
import { withLoop } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createAgent } from '../../src/agents/agents.ts';
import { authenticateAgentKey, createKey } from '../../src/agents/keys.ts';
import { getFile } from '../../src/files/get.ts';
import { putFile } from '../../src/files/put.ts';
import { gateImprovement } from '../../src/loop/gate.ts';
import { loadGated } from '../../src/loop/gate-write.ts';
import { gateSkill, sessionRows } from '../../src/loop/gates/skill.ts';
import { isScriptChange, isScriptPath, mayApplySkill } from '../../src/loop/gates/skill-apply.ts';
import { skillCheckInput } from '../../src/loop/prompts/skill-check.ts';
import { createLoopImprovement } from '../../src/loop/propose/create.ts';
import { refusalOf } from '../../src/loop/propose/direct.ts';
import { storeProposal } from '../improvements/fixture.ts';
import { type LoopFixture, loopFixture } from './helpers.ts';
import { addFile, addMemory } from './propose-helpers.ts';

const answer = (supported: boolean, confidence = 0.9) => ({
  answer: { supported, confidence, reason: 'checked' },
});

// 06's gateLegacy, which may not be merged yet: a spy, so these tests do not depend on it.
const legacy = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => 'skipped' as const));
vi.mock('../../src/loop/gates/legacy.ts', () => ({ gateLegacy: legacy }));

let fx: LoopFixture;
beforeAll(async () => {
  fx = await loopFixture({ calibrated: true });
});
afterAll(() => fx?.close());

let serial = 0;
/** A SKILL.md core accepts: frontmatter whose name is its folder's. */
const skillFile = (name: string, text: string) =>
  `---\nname: ${name}\ndescription: How we handle ${name}.\n---\n${text}`;
/**
 * A loop proposal on notes/<name> (no policy: direct), or on `at` when given, citing one memory of
 * clients/acme.
 */
const proposal = async (name: string, body: string, newBody: string, at?: string) => {
  const path = at ?? `notes/${++serial}-${name}`;
  const nodeId = await addFile(fx, path, body);
  const memoryId = await addMemory(fx, `Use the renewals runbook for Acme (${serial}).`);
  const made = await withLoop(fx.deps.db, fx.kenso, (tx, agent) =>
    createLoopImprovement(tx, fx.deps, agent, {
      nodeId,
      baseVersion: 1,
      title: 'Update the runbook',
      why: '1 memory',
      newBody,
      memoryIds: [memoryId],
      privateTo: null,
    }),
  );
  const loaded = await withLoop(fx.deps.db, fx.kenso, (tx) =>
    loadGated(tx, fx.deps, made.improvementId),
  );
  if (!loaded) throw new Error('not loaded');
  return { id: made.improvementId, loaded, path };
};
const row = (id: string) =>
  fx.one<{
    status: string;
    drop_reason: string | null;
    deferred_reason: string | null;
    verifier_confidence: number | null;
  }>(sql`
    select status, drop_reason, deferred_reason, verifier_confidence
    from improvements where id = ${id}`);
const events = async (id: string) =>
  (
    await fx.admin.execute<{ action: string; detail: Record<string, unknown> }>(sql`
      select action, detail from audit_events where resource_id = ${id} order by seq`)
  ).map((event) => ({ action: event.action, detail: event.detail }));
/** What mayApplySkill answers for the improvement now. */
const hook = (id: string) => withLoop(fx.deps.db, fx.kenso, (tx) => mayApplySkill(tx, fx.deps, id));
/** Leave nothing deferred for a later test. */
const close = (id: string) =>
  fx.sql`update improvements set status = 'superseded' where id = ${id}`;

describe('the script rule', () => {
  it('knows a script by its folder, its name or its first line', () => {
    const skill = 'ops/skills/renewals';
    expect(isScriptPath('ops/skills/renewals/scripts/run.md', skill)).toBe(true);
    expect(isScriptPath('ops/skills/renewals/fill_form.py', skill)).toBe(true);
    expect(isScriptPath('ops/skills/renewals/SKILL.md', skill)).toBe(false);
    expect(isScriptPath('ops/skills/renewals/scripts.md', skill)).toBe(false);
    expect(isScriptChange('ops/skills/renewals/notes.md', '#!/bin/sh\necho hi\n', skill)).toBe(
      true,
    );
    expect(isScriptChange('ops/skills/renewals/notes.md', '# Notes\n', skill)).toBe(false);
  });

  it('counts only the scripts/ folders inside the skill, not one above it', () => {
    const skill = 'eng/scripts/deploy';
    expect(isScriptPath('eng/scripts/deploy/SKILL.md', skill)).toBe(false);
    expect(isScriptPath('eng/scripts/deploy/guide.md', skill)).toBe(false);
    expect(isScriptPath('eng/scripts/deploy/scripts/run.md', skill)).toBe(true);
    expect(isScriptPath('eng/scripts/deploy/run.sh', skill)).toBe(true);
    expect(isScriptChange('eng/scripts/deploy/SKILL.md', '# Deploy\n', skill)).toBe(false);
  });

  it('checks a skill kept under a scripts/ folder, and does not drop it as script', async () => {
    const name = `${++serial}-deploy`;
    const at = `notes/scripts/${name}/SKILL.md`;
    const made = await proposal(
      'SKILL.md',
      skillFile(name, '# Deploy\nTag first.\n'),
      skillFile(name, '# Deploy\nTag, then build.\n'),
      at,
    );
    expect(made.loaded.inSkill).toBe(true);
    const calls = fx.provider.calls.length;
    fx.provider.script([answer(true)]);
    expect(await gateSkill(fx.deps, fx.kenso, made.loaded)).toBe('continue');
    expect(fx.provider.calls).toHaveLength(calls + 1);
    expect(await hook(made.id)).toBe(true);
    await close(made.id);
  });

  it('drops a change to a script with reason script, before any model call', async () => {
    const made = await proposal('run.sh', 'echo one\n', 'echo two\n');
    const calls = fx.provider.calls.length;
    expect(await gateSkill(fx.deps, fx.kenso, made.loaded)).toBe('dropped');
    expect(fx.provider.calls).toHaveLength(calls);
    expect(await row(made.id)).toMatchObject({ status: 'dropped', drop_reason: 'script' });
    expect((await events(made.id)).map((event) => event.action)).toContain('loop.drop');
  });
});

describe('the skill check', () => {
  it('builds a skill input with the body, the memories and at most five sessions', () => {
    const input = skillCheckInput({
      path: 'ops/skills/renewals/SKILL.md',
      body: '# Renewals\nQuote the Growth tier first.\n',
      sessions: ['s1', 's2', 's3', 's4', 's5', 's6'],
      memories: ['Quote Growth first.'],
    });
    expect(input.subject).toBe('skill');
    expect(input.path).toBe('ops/skills/renewals/SKILL.md');
    expect(input.context).toHaveLength(5);
    expect(input.claims[0]?.claim).toContain('Quote the Growth tier first.');
    expect(input.claims[0]?.quotes).toEqual(['Quote Growth first.']);
  });

  it('reads the sessions as the quotes when the change cites no memory', () => {
    const input = skillCheckInput({
      path: 'ops/skills/renewals/SKILL.md',
      body: '# Renewals\n',
      sessions: ['s1', 's2'],
      memories: [],
    });
    expect(input.claims[0]?.quotes).toEqual(['s1', 's2']);
  });

  it('goes on when the check supports it, and records loop.verify', async () => {
    const made = await proposal(
      'runbook.md',
      '# Runbook\nCall first.\n',
      '# Runbook\nEmail first.\n',
    );
    const calls = fx.provider.calls.length;
    fx.provider.script([answer(true)]);
    expect(await gateSkill(fx.deps, fx.kenso, made.loaded)).toBe('continue');
    expect(fx.provider.calls).toHaveLength(calls + 1);
    const sent = JSON.stringify(fx.provider.calls.at(-1));
    expect(sent).toContain('A skill at'); // verifyPrompt's subject line for a skill
    expect(sent).toContain('Email first.'); // the new body
    expect(sent).toContain('Use the renewals runbook for Acme'); // the cited memory
    const verified = (await events(made.id)).filter((event) => event.action === 'loop.verify');
    expect(verified.at(-1)?.detail).toEqual({
      improvementId: made.id,
      supported: true,
      confidence: 0.9,
    });
    const after = await row(made.id);
    expect(after).toMatchObject({ status: 'deferred' }); // the gate's own call decides
    expect(after.verifier_confidence).toBeCloseTo(0.9, 5);
    await close(made.id);
  });

  it('drops it as skill_check when the check does not support it, or supports it weakly', async () => {
    for (const verdict of [answer(false), answer(true, 0.5)]) {
      const made = await proposal(
        'runbook.md',
        '# Runbook\nCall first.\n',
        '# Runbook\nEmail first.\n',
      );
      fx.provider.script([verdict]);
      expect(await gateSkill(fx.deps, fx.kenso, made.loaded)).toBe('dropped');
      expect(await row(made.id)).toMatchObject({ status: 'dropped', drop_reason: 'skill_check' });
      expect((await events(made.id)).map((event) => event.action)).toEqual([
        'loop.propose',
        'loop.drop',
        'loop.verify',
      ]);
    }
  });

  it('keeps it deferred on an answer it cannot use, and drops it as verifier_error at gateAttempts', async () => {
    const made = await proposal(
      'runbook.md',
      '# Runbook\nCall first.\n',
      '# Runbook\nEmail first.\n',
    );
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      fx.provider.script([{ answer: { nonsense: true } }]);
      const loaded = await withLoop(fx.deps.db, fx.kenso, (tx) => loadGated(tx, fx.deps, made.id));
      const result = await gateSkill(fx.deps, fx.kenso, loaded as NonNullable<typeof loaded>);
      expect(result).toBe(attempt < 3 ? 'deferred' : 'dropped');
      if (attempt < 3) {
        expect(await row(made.id)).toMatchObject({ status: 'deferred', deferred_reason: 'gate' });
      }
    }
    expect(await row(made.id)).toMatchObject({ status: 'dropped', drop_reason: 'verifier_error' });
  });
});

describe("an agent's or an AI client's write to a skill (04 keeps it deferred, reason skill)", () => {
  const client = () => ({ ...fx.asAdmin, via: 'mcp' as const }); // an AI client signed in as a person
  const deferred = async (path: string, body: string, baseVersion: number) => {
    const out = await storeProposal(fx.ctx, client(), { path, body, baseVersion });
    const loaded = await withLoop(fx.deps.db, fx.kenso, (tx) =>
      loadGated(tx, fx.deps, out.improvement.id),
    );
    if (!loaded) throw new Error('not loaded');
    return loaded;
  };

  it('drops a script with no model call, and hands a change the check supports to gateLegacy', async () => {
    const name = `${++serial}-renewals`;
    const dir = `notes/${name}`;
    // A person's write: the folder becomes a skill.
    await addFile(fx, `${dir}/SKILL.md`, skillFile(name, '# Renewals\nCall first.\n'), fx.asAdmin);
    // A captured session that used the skill: the check reads it, as the quote of a change that
    // cites no memory.
    await fx.addSource(`user: we ran the ${name} skill today and emailed the client first.`);

    const script = await deferred(`${dir}/scripts/run.md`, 'echo hi\n', 0);
    expect(script).toMatchObject({
      status: 'deferred',
      deferredReason: 'skill',
      byLoop: false,
      inSkill: true,
    });
    const calls = fx.provider.calls.length;
    expect(await gateSkill(fx.deps, fx.kenso, script)).toBe('dropped');
    expect(fx.provider.calls).toHaveLength(calls);
    expect(await row(script.improvementId)).toMatchObject({
      status: 'dropped',
      drop_reason: 'script',
    });

    const edit = await deferred(
      `${dir}/SKILL.md`,
      skillFile(name, '# Renewals\nEmail first.\n'),
      1,
    );
    const handed = legacy.mock.calls.length;
    fx.provider.script([answer(true)]);
    expect(await gateSkill(fx.deps, fx.kenso, edit)).toBe('skipped'); // the spy's answer: 06 decides
    expect(fx.provider.calls).toHaveLength(calls + 1);
    expect(JSON.stringify(fx.provider.calls.at(-1))).toContain('emailed the client first');
    expect(legacy.mock.calls).toHaveLength(handed + 1);
    expect(legacy.mock.calls.at(-1)?.[2]).toMatchObject({ improvementId: edit.improvementId });
    await close(edit.improvementId);
  });

  it("drops one with no session that used the skill, shared or its writer's own, and no memory as skill_check, with no model call", async () => {
    const name = `${++serial}-onboarding`;
    const dir = `notes/${name}`;
    await addFile(
      fx,
      `${dir}/SKILL.md`,
      skillFile(name, '# Onboarding\nSend the pack.\n'),
      fx.asAdmin,
    );
    // B's private session used the skill. B did not write the change: the check never reads it.
    await fx.addSource(`user: I ran the ${name} skill and called the client.`, {
      folderId: null,
      owner: fx.b,
    });
    const edit = await deferred(`${dir}/SKILL.md`, skillFile(name, '# Onboarding\nCall.\n'), 1);
    const calls = fx.provider.calls.length;
    const handed = legacy.mock.calls.length;
    expect(await gateSkill(fx.deps, fx.kenso, edit)).toBe('dropped');
    expect(fx.provider.calls).toHaveLength(calls);
    expect(await row(edit.improvementId)).toMatchObject({
      status: 'dropped',
      drop_reason: 'skill_check',
    });
    expect(legacy.mock.calls).toHaveLength(handed); // not handed on
  });

  it("reads a private session of the person whose AI client wrote it, and drops it on the model's no", async () => {
    const name = `${++serial}-pricing`;
    const dir = `notes/${name}`;
    await addFile(fx, `${dir}/SKILL.md`, skillFile(name, '# Pricing\nQuote list.\n'), fx.asAdmin);
    await fx.addSource(`user: I used the ${name} skill and quoted the Growth tier first.`, {
      folderId: null,
      owner: fx.adminId, // the writer's own, private
    });
    const edit = await deferred(
      `${dir}/SKILL.md`,
      skillFile(name, '# Pricing\nQuote Growth.\n'),
      1,
    );
    const calls = fx.provider.calls.length;
    fx.provider.script([answer(false)]);
    expect(await gateSkill(fx.deps, fx.kenso, edit)).toBe('dropped');
    expect(fx.provider.calls).toHaveLength(calls + 1);
    expect(JSON.stringify(fx.provider.calls.at(-1))).toContain('quoted the Growth tier first');
    expect(await row(edit.improvementId)).toMatchObject({
      status: 'dropped',
      drop_reason: 'skill_check',
    });
    expect((await events(edit.improvementId)).map((event) => event.action)).toContain(
      'loop.verify',
    );
  });

  it("gates an agent's edit with only private sessions of the person it acts for by the model, not dropped", async () => {
    const agent = await createAgent(fx.ctx, fx.asA, { name: `bot-${++serial}`, owner: 'a@test' });
    const key = await createKey(fx.ctx, fx.asA, { agentId: agent.id });
    const bot = await authenticateAgentKey(fx.ctx, key.key, null, 'mcp');
    const name = `${++serial}-renewals`;
    const path = `notes/${name}/SKILL.md`;
    await addFile(fx, path, skillFile(name, '# Renewals\nCall first.\n'), fx.asAdmin);
    // The agent's captures are private to A, the person it acts for. None is in a shared folder.
    await fx.addSource(`user: ran the ${name} skill and sent the renewal quote by email.`, {
      folderId: null,
      owner: fx.a,
    });
    const out = await storeProposal(fx.ctx, bot, {
      path,
      body: skillFile(name, '# Renewals\nEmail first.\n'),
      baseVersion: 1,
    });
    const edit = await withLoop(fx.deps.db, fx.kenso, (tx) =>
      loadGated(tx, fx.deps, out.improvement.id),
    );
    expect(edit).toMatchObject({ status: 'deferred', deferredReason: 'skill', byLoop: false });
    const calls = fx.provider.calls.length;
    const handed = legacy.mock.calls.length;
    fx.provider.script([answer(true)]);
    expect(await gateSkill(fx.deps, fx.kenso, edit as NonNullable<typeof edit>)).toBe('skipped'); // the spy: 06 decides
    expect(fx.provider.calls).toHaveLength(calls + 1);
    expect(JSON.stringify(fx.provider.calls.at(-1))).toContain('sent the renewal quote by email');
    expect(legacy.mock.calls).toHaveLength(handed + 1);
    await close(out.improvement.id);
  });
});

describe('mayApplySkill', () => {
  it('lets an open proposal through unless its file is a script', async () => {
    const plain = await proposal('guide.md', '# Guide\n', '# Guide\nMore.\n');
    expect(await hook(plain.id)).toBe(true);
    const script = await proposal('fill_form.py', 'print(1)\n', 'print(2)\n');
    expect(await hook(script.id)).toBe(false);
    await close(plain.id);
    expect(await hook(plain.id)).toBe(false); // no longer open
    await close(script.id);
  });

  it('refuses a #! body on a file whose folder became a skill while the gate waited', async () => {
    const name = `${++serial}-tools`;
    const dir = `notes/${name}`;
    // A plain file when proposed: the gate's own route, with no skill check.
    const made = await proposal('notes.md', '# Notes\n', '#!/bin/sh\necho hi\n', `${dir}/notes.md`);
    expect(made.loaded.inSkill).toBe(false);
    // During its verifier call a person makes the folder a skill.
    await addFile(fx, `${dir}/SKILL.md`, skillFile(name, '# Tools\nUse them.\n'), fx.asAdmin);
    expect(await hook(made.id)).toBe(false);
    expect(
      await withLoop(fx.deps.db, fx.kenso, (tx, agent) => refusalOf(tx, fx.deps, agent, made.id)),
    ).toBe('skill');
    await close(made.id);
  });
});

describe("a loop change to a person's private skill (D4 with D2)", () => {
  /** A's private skill me/<name>/SKILL.md at version 1, and a loop proposal to it from one of A's private memories. */
  const privateSkill = async () => {
    const name = `${++serial}-mine`;
    const path = `me/${name}/SKILL.md`;
    await putFile(fx.ctx, fx.asA, {
      path,
      body: skillFile(name, '# Mine\nCall first.\n'),
      baseVersion: 0,
    });
    const { id: nodeId } = await fx.one<{ id: string }>(sql`
      select id from nodes where path = ${path} and owner_principal_id = ${fx.a} and deleted_at is null`);
    const memoryId = await addMemory(fx, `I email Acme first now (${serial}).`, {
      folderId: null,
      owner: fx.a,
    });
    const newBody = skillFile(name, '# Mine\nEmail first.\n');
    const made = await withLoop(fx.deps.db, fx.kenso, (tx, agent) =>
      createLoopImprovement(tx, fx.deps, agent, {
        nodeId,
        baseVersion: 1,
        title: 'Email first',
        why: '1 note says email first',
        newBody,
        memoryIds: [memoryId],
        privateTo: fx.a,
      }),
    );
    return { id: made.improvementId, path, newBody };
  };

  it('gets its skill check, then the gate call, and applies', async () => {
    const skill = await privateSkill();
    const calls = fx.provider.calls.length;
    fx.provider.script([answer(true), answer(true)]);
    expect(await gateImprovement(fx.deps, fx.kenso, skill.id)).toBe('applied');
    expect(fx.provider.calls).toHaveLength(calls + 2);
    expect(JSON.stringify(fx.provider.calls.at(-2))).toContain('A skill at'); // the skill check
    expect(await row(skill.id)).toMatchObject({ status: 'accepted' });
    const verified = (await events(skill.id)).filter((event) => event.action === 'loop.verify');
    expect(verified).toHaveLength(2);
    const read = await getFile(fx.ctx, fx.asA, { path: skill.path });
    expect({ version: read.version, body: read.body }).toEqual({ version: 2, body: skill.newBody });
  });

  it("is dropped with the check's own reason when the skill check does not support it", async () => {
    const skill = await privateSkill();
    const calls = fx.provider.calls.length;
    fx.provider.script([answer(false)]);
    expect(await gateImprovement(fx.deps, fx.kenso, skill.id)).toBe('dropped');
    expect(fx.provider.calls).toHaveLength(calls + 1);
    expect(await row(skill.id)).toMatchObject({ status: 'dropped', drop_reason: 'skill_check' });
    expect((await getFile(fx.ctx, fx.asA, { path: skill.path })).version).toBe(1);
  });
});

describe("the skill check's sessions (DEV-16986)", () => {
  it('asks may_feed once per session folder, not once per session', async () => {
    // Pushed down into the scan of source_items, may_feed ran once per session: about 6 minutes
    // for 150,000 sessions in one folder, past the loop's 2-minute statement limit.
    const nodeId = await addFile(fx, `notes/${++serial}-plan`, 'The renewals runbook.');
    const filters: { relation: unknown; filter: string }[] = [];
    await withLoop(fx.deps.db, fx.kenso, async (tx) => {
      const rows = await tx.execute(
        sql`explain (format json) ${sessionRows(fx.kenso, nodeId, randomUUID(), [], 5)}`,
      );
      const cell = Object.values(rows[0] as Record<string, unknown>)[0];
      const plan = (typeof cell === 'string' ? JSON.parse(cell) : cell) as {
        Plan: Record<string, unknown>;
      }[];
      const walk = (node: Record<string, unknown>) => {
        if (typeof node.Filter === 'string') {
          filters.push({
            relation: node['Relation Name'] ?? node['CTE Name'],
            filter: node.Filter,
          });
        }
        for (const child of (node.Plans as Record<string, unknown>[] | undefined) ?? [])
          walk(child);
      };
      walk(plan[0]?.Plan ?? {});
    });
    const feeding = filters.filter((f) => f.filter.includes('may_feed'));
    expect(feeding).toEqual([expect.objectContaining({ relation: 'folders' })]);
  });
});
