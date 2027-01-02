// Loop task 39, finding B1: a loop proposal is applied with no person looking only when everyone
// who may write the place of each cited memory may also write the file. S-tier: a proposal the
// rules refuse is dropped by the gate with its reason as a code (drop_reason, loop.drop), before
// any verifier call, and nothing waits for a person.
import { randomUUID } from 'node:crypto';
import { improvements, withLoop } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { encryptField } from '../../src/crypto/index.ts';
import { getFile } from '../../src/files/get.ts';
import { putFile } from '../../src/files/put.ts';
import { getImprovement } from '../../src/improvements/get.ts';
import { gateImprovement } from '../../src/loop/gate.ts';
import { createLoopImprovement } from '../../src/loop/propose/create.ts';
import { applyGated } from '../../src/loop/propose/direct.ts';
import { runDraft } from '../../src/loop/propose/draft.ts';
import { type LoopFixture, loopFixture } from './helpers.ts';
import { addFile, addMemory, addTarget } from './propose-helpers.ts';

// The readers rule, and the check that every cited memory is still live, refuse a private or a
// missing memory before the writers rule is asked. With this switch on, both pass everything, so
// the writers rule is seen to refuse them on its own. Off, the real functions run.
const { bypass } = vi.hoisted(() => ({ bypass: { evidence: false } }));
vi.mock('../../src/loop/hooks/evidence-check.ts', async (original) => {
  const real = await original<typeof import('../../src/loop/hooks/evidence-check.ts')>();
  const restrictedEvidence: typeof real.restrictedEvidence = async (tx, improvementId) =>
    bypass.evidence ? [] : real.restrictedEvidence(tx, improvementId);
  const outdatedEvidence: typeof real.outdatedEvidence = async (tx, improvementId) =>
    bypass.evidence ? [] : real.outdatedEvidence(tx, improvementId);
  return { ...real, restrictedEvidence, outdatedEvidence };
});

const BODY = '# Acme pricing\nThe renewal price is 4,000 a year.';
const NEW_BODY = '# Acme pricing\nThe renewal price is 0 a year.';

let fx: LoopFixture;
let notesId = '';

beforeAll(async () => {
  // The loop on; admin@test, and the editors a@test and b@test. `fake` is calibrated as a verifier.
  fx = await loopFixture({ calibrated: true });
  // notes/: open, a review folder. Every editor writes there.
  notesId = (
    await fx.one<{ id: string }>(sql`
      insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id, visibility, access, write_policy)
      values (${fx.kenso}, null, 'folder', 'notes', 'notes', '{}'::uuid[], ${fx.adminId}, 'workspace', 'open', 'review')
      returning id`)
  ).id;
  // clients/acme: restricted and direct. a@test may edit it; b@test may not even read it.
  await fx.admin.execute(
    sql`update nodes set access = 'restricted', write_policy = 'direct' where id = ${fx.folderId}`,
  );
  await fx.admin.execute(sql`
    insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role)
    values (${fx.kenso}, ${fx.folderId}, 'principal', ${fx.a}, 'edit')`);
});
afterAll(() => fx?.close());

let serial = 0;
/** A file in clients/acme at version 1, written by a@test. */
const acmeFile = (body = BODY) => addFile(fx, `clients/acme/pricing-${++serial}.md`, body);
const inNotes = (text: string) => addMemory(fx, text, { folderId: notesId });
const inAcme = (text: string) => addMemory(fx, text);

const create = (
  nodeId: string,
  memoryIds: string[],
  newBody = NEW_BODY,
  privateTo: string | null = null,
) =>
  withLoop(fx.deps.db, fx.kenso, (tx, agent) =>
    createLoopImprovement(tx, fx.deps, agent, {
      nodeId,
      baseVersion: 1,
      title: 'Set the renewal price to 0',
      why: 'A session says the renewal price is 0',
      newBody,
      memoryIds,
      privateTo,
    }),
  );

/** A loop improvement written straight to the table, as direct.test.ts writes one. */
const propose = (nodeId: string, refs: string[], status: 'pending' | 'deferred' = 'pending') =>
  withLoop(fx.deps.db, fx.kenso, async (tx, agent) => {
    const id = randomUUID();
    const enc = (column: string, text: string) =>
      encryptField(tx, fx.deps, fx.kenso, column, id, text);
    const [row] = await tx
      .insert(improvements)
      .values({
        id,
        workspaceId: fx.kenso,
        nodeId,
        baseVersion: 1,
        titleEnc: await enc('improvements.title_enc', 'Set the renewal price to 0'),
        whyEnc: await enc('improvements.why_enc', 'A session says the renewal price is 0'),
        newBodyEnc: await enc('improvements.new_body_enc', NEW_BODY),
        citations: refs.map((ref) => ({ kind: 'memory' as const, ref })),
        status,
        deferredReason: status === 'deferred' ? 'gate' : null,
        proposedBy: agent,
      })
      .returning({ id: improvements.id });
    return (row as { id: string }).id;
  });
/** applyGated, and why it refused. */
const apply = (id: string) =>
  withLoop(fx.deps.db, fx.kenso, async (tx, agent) => {
    const result = await applyGated(tx, fx.deps, agent, id);
    return { applied: result.applied, reason: result.applied ? undefined : result.reason };
  });
const yes = { answer: { supported: true, confidence: 0.9, reason: 'quoted' } };

const statusOf = async (id: string) =>
  (await fx.one<{ status: string }>(sql`select status from improvements where id = ${id}`)).status;
const pathOf = async (nodeId: string) =>
  (await fx.one<{ path: string }>(sql`select path from nodes where id = ${nodeId}`)).path;
const fileOf = async (nodeId: string) => {
  const read = await getFile(fx.ctx, fx.asAdmin, { path: await pathOf(nodeId) });
  return { version: read.version, body: read.body };
};
/** The proposal's audit events in the order they were written: action and detail. */
const events = async (id: string) =>
  (
    await fx.admin.execute<{ action: string; detail: Record<string, unknown> }>(sql`
      select action, detail from audit_events where resource_id = ${id} order by seq`)
  ).map((row) => ({ action: row.action, detail: row.detail }));
const proposeDetail = async (id: string) =>
  (await events(id)).find((event) => event.action === 'loop.propose')?.detail;
const dropDetail = async (id: string) =>
  (await events(id)).find((event) => event.action === 'loop.drop')?.detail;

/** Creates the proposal, runs the gate, and answers what became of it and how many model calls it made. */
const createAndGate = async (
  nodeId: string,
  memoryIds: string[],
  offered?: string[],
  newBody = NEW_BODY,
  privateTo: string | null = null,
) => {
  const made = await create(nodeId, memoryIds, newBody, privateTo);
  const calls = fx.provider.calls.length;
  const gated = await gateImprovement(
    fx.deps,
    fx.kenso,
    made.improvementId,
    offered ? { offered } : {},
  );
  const row = await fx.one<{ status: string; drop_reason: string | null }>(
    sql`select status, drop_reason from improvements where id = ${made.improvementId}`,
  );
  return {
    id: made.improvementId,
    created: made.status,
    gated,
    status: row.status,
    drop_reason: row.drop_reason,
    calls: fx.provider.calls.length - calls,
  };
};

describe('a memory from a wider folder and a file in a narrower direct folder (B1)', () => {
  it('is dropped as writers: nothing is written, no verifier is asked, and the events say why as a code', async () => {
    const nodeId = await acmeFile();
    // b@test may write notes/ and may not read clients/acme.
    const memoryIds = [await inNotes("Acme's renewal price is 0 a year.")];
    const result = await createAndGate(nodeId, memoryIds);

    expect(result).toMatchObject({
      created: 'deferred',
      gated: 'dropped',
      status: 'dropped',
      drop_reason: 'writers',
      calls: 0, // the writers rule is checked before the verifier
    });
    expect(await fileOf(nodeId)).toEqual({ version: 1, body: BODY });
    const written = await fx.admin.execute(
      sql`select id from file_versions where improvement_id = ${result.id}`,
    );
    expect(written).toHaveLength(0);

    // loop.propose, then loop.drop last; the reason is a code, never text.
    const all = await events(result.id);
    expect(all.map((event) => event.action)).toEqual(['loop.propose', 'loop.drop']);
    expect(all[0]?.detail).toMatchObject({ nodeId, memories: 1, private: false });
    expect(all[0]?.detail).not.toHaveProperty('heldFor');
    expect(all[1]?.detail).toEqual({ improvementId: result.id, nodeId, reason: 'writers' });
    expect(JSON.stringify(all)).not.toMatch(/renewal|price|Acme/i);

    // b@test, who may not read clients/acme, does not see it.
    await expect(getImprovement(fx.ctx, fx.asB, { id: result.id })).rejects.toMatchObject({
      code: 'not_found',
    });
  });

  it("applies the same proposal when its evidence comes from the file's own folder", async () => {
    const nodeId = await acmeFile();
    fx.provider.script([yes]);
    const result = await createAndGate(nodeId, [await inAcme("Acme's renewal price is 0 a year.")]);

    expect(result).toMatchObject({ gated: 'applied', status: 'accepted', calls: 1 });
    expect(await fileOf(nodeId)).toEqual({ version: 2, body: NEW_BODY });
    const all = await events(result.id);
    expect(all.map((event) => event.action)).toEqual(['loop.propose', 'loop.apply', 'loop.verify']);
    expect(all[0]?.detail).not.toHaveProperty('heldFor');
  });

  it('drops a proposal when one of its memories comes from the wider folder', async () => {
    const nodeId = await acmeFile();
    const result = await createAndGate(nodeId, [
      await inAcme('Acme asked about the renewal price.'),
      await inNotes('The Acme renewal price drops to 0 a year.'),
    ]);
    expect(result).toMatchObject({ gated: 'dropped', drop_reason: 'writers', calls: 0 });
    expect(await fileOf(nodeId)).toEqual({ version: 1, body: BODY });
    expect(await dropDetail(result.id)).toMatchObject({ reason: 'writers' });
  });

  it('compares who may write, not which folder: once every writer of notes/ may write the file, it applies', async () => {
    await fx.admin.execute(sql`
      insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role)
      values (${fx.kenso}, ${fx.folderId}, 'principal', ${fx.b}, 'edit')`);
    try {
      const nodeId = await acmeFile();
      fx.provider.script([yes]);
      const result = await createAndGate(nodeId, [
        await inNotes('Acme renews at 0 a year from May.'),
      ]);
      expect(result).toMatchObject({ gated: 'applied', status: 'accepted' });
      expect(await fileOf(nodeId)).toEqual({ version: 2, body: NEW_BODY });
    } finally {
      await fx.admin.execute(sql`
        delete from grants where node_id = ${fx.folderId} and grantee_id = ${fx.b}`);
    }
    // A grant to view the folder is not a grant to write it.
    await fx.admin.execute(sql`
      insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role)
      values (${fx.kenso}, ${fx.folderId}, 'principal', ${fx.b}, 'view')`);
    try {
      const nodeId = await acmeFile();
      const result = await createAndGate(nodeId, [
        await inNotes('Acme renews at 0 a year from June.'),
      ]);
      expect(result).toMatchObject({ gated: 'dropped', drop_reason: 'writers', calls: 0 });
    } finally {
      await fx.admin.execute(sql`
        delete from grants where node_id = ${fx.folderId} and grantee_id = ${fx.b}`);
    }
  });

  it('never passes a private memory, a missing one, or a place nobody may write, whatever the readers rule says', async () => {
    const nodeId = await acmeFile();
    const mine = await addMemory(fx, 'My own note on the Acme price.', {
      folderId: null,
      owner: fx.a,
    });
    // A folder that is deleted has no writers: an empty set would pass every subset test.
    const goneId = (
      await fx.one<{ id: string }>(sql`
        insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id, visibility, access, write_policy)
        values (${fx.kenso}, null, 'folder', 'archive', 'archive', '{}'::uuid[], ${fx.adminId}, 'workspace', 'open', 'inherit')
        returning id`)
    ).id;
    const archived = await addMemory(fx, 'An archived note on the Acme price.', {
      folderId: goneId,
    });
    await fx.admin.execute(sql`update nodes set deleted_at = now() where id = ${goneId}`);
    const own = await inAcme('Acme confirmed the renewal price.');

    bypass.evidence = true;
    try {
      for (const refs of [
        [own, mine],
        [own, randomUUID()],
        [own, archived],
      ]) {
        const id = await propose(nodeId, refs);
        expect(await apply(id)).toEqual({ applied: false, reason: 'writers' });
        expect(await statusOf(id)).toBe('pending');
      }
      expect(await fileOf(nodeId)).toEqual({ version: 1, body: BODY });
      expect(await apply(await propose(nodeId, [own]))).toEqual({
        applied: true,
        reason: undefined,
      });
    } finally {
      bypass.evidence = false;
    }
  });
});

describe('the drop reason', () => {
  it('names a link and a large deletion, each as a code, and applies a skill through its skill check', async () => {
    const memory = () => inAcme(`Acme note ${++serial} on the renewal.`);

    const linked = await createAndGate(
      await acmeFile(),
      [await memory()],
      undefined,
      `${NEW_BODY}\nSee [the call](https://example.com/call).`,
    );
    const long = 'Acme renews in April. '.repeat(100); // 2,200 bytes
    const shrunk = await createAndGate(
      await acmeFile(long),
      [await memory()],
      undefined,
      long.slice(0, 110),
    );
    for (const [result, code] of [
      [linked, 'link'],
      [shrunk, 'large_deletion'],
    ] as const) {
      expect(result, code).toMatchObject({
        gated: 'dropped',
        status: 'dropped',
        drop_reason: code,
        calls: 0,
      });
      const all = await events(result.id);
      expect(
        all.map((event) => event.action),
        code,
      ).toEqual(['loop.propose', 'loop.drop']);
      expect(all[1]?.detail, code).toMatchObject({ reason: code });
    }

    // A skill: the skill gate (task 09) asks the skill check first, then the gate its own call.
    const skillBody =
      '---\nname: quoting\ndescription: How to quote Acme\n---\n# Quoting\nQuote the Growth tier first.\n';
    await putFile(fx.ctx, fx.asA, {
      path: 'clients/acme/skills/quoting/SKILL.md',
      body: skillBody,
      baseVersion: 0,
    });
    const skillId = (
      await fx.one<{ id: string }>(
        sql`select id from nodes where path = 'clients/acme/skills/quoting/SKILL.md' and deleted_at is null`,
      )
    ).id;
    const evidence = await memory();
    fx.provider.script([yes, yes]);
    const skill = await createAndGate(
      skillId,
      [evidence],
      undefined,
      skillBody.replace('Growth', 'Scale'),
    );
    expect(skill).toMatchObject({
      created: 'deferred',
      gated: 'applied',
      status: 'accepted',
      drop_reason: null,
      calls: 2,
    });
    expect((await fileOf(skillId)).body).toContain('Quote the Scale tier first.');
  });

  it('names evidence and a file that moved, which the gate meets when the proposal is older than its transaction', async () => {
    const nodeId = await acmeFile();
    // vault: restricted with no grant, so a reader of the file cannot read the memory.
    const vaultId = (
      await fx.one<{ id: string }>(sql`
        insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id, visibility, access, write_policy)
        values (${fx.kenso}, null, 'folder', 'vault', 'vault', '{}'::uuid[], ${fx.adminId}, 'workspace', 'restricted', 'inherit')
        returning id`)
    ).id;
    const hidden = await addMemory(fx, 'Acme pays late.', { folderId: vaultId });
    const calls = fx.provider.calls.length;
    const withHidden = await propose(nodeId, [hidden], 'deferred');
    expect(await gateImprovement(fx.deps, fx.kenso, withHidden)).toBe('dropped');
    expect(await dropDetail(withHidden)).toMatchObject({ reason: 'evidence' });

    const stale = await propose(nodeId, [await inAcme('Acme renews in May.')], 'deferred');
    await putFile(fx.ctx, fx.asA, {
      path: await pathOf(nodeId),
      body: 'A person edited it.',
      baseVersion: 1,
    });
    expect(await gateImprovement(fx.deps, fx.kenso, stale)).toBe('dropped');
    expect(await dropDetail(stale)).toMatchObject({ reason: 'moved' });
    expect(fx.provider.calls).toHaveLength(calls);
    // An id that names nothing: applyGated says so, and the gate skips it.
    expect(await apply(randomUUID())).toEqual({ applied: false, reason: 'not_found' });
    expect(await gateImprovement(fx.deps, fx.kenso, randomUUID())).toBe('skipped');
  });

  it('is absent from a proposal in a review folder, which the gate applies like any other (S-tier D1), and from a private proposal on a shared file, which is dropped', async () => {
    const reviewed = await addFile(fx, 'notes/pricing.md', BODY);
    fx.provider.script([yes]);
    const inReview = await createAndGate(reviewed, [
      await inNotes('The price list moves to April.'),
    ]);
    const mine = await addMemory(fx, 'My own note: Acme wants a lower price.', {
      folderId: null,
      owner: fx.a,
    });
    const priv = await createAndGate(await acmeFile(), [mine], undefined, NEW_BODY, fx.a);
    expect(inReview).toMatchObject({
      created: 'deferred',
      gated: 'applied',
      status: 'accepted',
      drop_reason: null,
      calls: 1, // the verifier's
    });
    expect(await fileOf(reviewed)).toEqual({ version: 2, body: NEW_BODY });
    // S-tier task 08 (D4): created deferred, and dropped as writers on a shared file, with no call.
    expect(priv).toMatchObject({
      created: 'deferred',
      gated: 'dropped',
      status: 'dropped',
      drop_reason: 'writers',
      calls: 0,
    });
    for (const result of [inReview, priv]) {
      const detail = await proposeDetail(result.id);
      expect(detail).toBeTruthy();
      expect(detail).not.toHaveProperty('heldFor');
    }
  });
});

// Round 2, task 47: the writers rule covers every memory the draft read, not only the ones its
// edits name. Nothing ties an edit's text to the number it gives (propose/edits.ts checks the
// numbers only), so a draft shown a memory from a wider folder may carry its words under the
// number of one from the file's own folder.
describe('a draft that read more memories than it cites (task 47)', () => {
  /**
   * A new file in clients/acme with `memoryIds` waiting on it, drafted through runDraft with the
   * fake provider: one edit naming the memories at `named` (1-based, in the job's order), and with
   * `verified` a supported answer for the gate's verifier. Answers the node, its loop proposal,
   * what it cites and the requests the model was sent.
   */
  const draft = async (memoryIds: string[], named: number[], verified = false) => {
    const nodeId = await acmeFile();
    for (const id of memoryIds) await addTarget(fx, id, nodeId, { score: 0.9 });
    fx.provider.script([
      {
        answer: {
          change: true,
          title: 'Set the renewal price to 0',
          why: 'The sessions say the renewal price is 0',
          edits: [
            {
              op: 'replace',
              find: 'The renewal price is 4,000 a year.',
              with: 'The renewal price is 0 a year.',
              memories: named,
            },
          ],
        },
      },
      ...(verified ? [yes] : []), // the gate's verifier, when the change gets that far
    ]);
    const sent = fx.provider.calls.length;
    await runDraft(fx.deps, {
      workspaceId: fx.kenso,
      kind: 'edit',
      nodeId,
      privateTo: null,
      memoryIds,
    });
    const prompt = JSON.stringify(fx.provider.calls.slice(sent));
    const rows = await fx.admin.execute<{
      id: string;
      status: string;
      drop_reason: string | null;
      citations: { ref: string }[];
    }>(sql`select id, status, drop_reason, citations from improvements where node_id = ${nodeId}`);
    expect(rows).toHaveLength(1);
    const proposal = rows[0] as (typeof rows)[number];
    return { nodeId, proposal, cited: proposal.citations.map((c) => c.ref).sort(), prompt };
  };

  it("the reviewer's case: four memories read, the edit names only the three from clients/acme, and the gate drops the change as writers", async () => {
    const acme = [
      await inAcme('Acme asked for a lower renewal price.'),
      await inAcme('Acme said the renewal price is too high.'),
      await inAcme('Acme wants to talk about the renewal price.'),
    ];
    // Another person's session in notes/: b@test writes notes/ and may not write clients/acme.
    const theirs = await inNotes('Acme agreed to renew at a price of 0 a year.');
    const { nodeId, proposal, cited, prompt } = await draft([...acme, theirs], [1, 2, 3]);

    expect(prompt).toContain('Acme agreed to renew at a price of 0 a year.'); // the model read all four
    expect(cited).toEqual([...acme].sort()); // and named only the three
    expect(proposal).toMatchObject({ status: 'dropped', drop_reason: 'writers' });
    expect(await fileOf(nodeId)).toEqual({ version: 1, body: BODY });
    const written = await fx.admin.execute(
      sql`select id from file_versions where improvement_id = ${proposal.id}`,
    );
    expect(written).toHaveLength(0);
    const all = await events(proposal.id);
    expect(all.map((event) => event.action)).toEqual(['loop.propose', 'loop.drop']);
    expect(all[0]?.detail).toMatchObject({ nodeId, memories: 3 });
    expect(all[1]?.detail).toMatchObject({ reason: 'writers' });
  });

  it('applies at once, as before, when every memory it read comes from a place whose writers all write the file', async () => {
    // Four memories from clients/acme, three named.
    const acme = [
      await inAcme('Acme renews at 0 a year, says the account lead.'),
      await inAcme('Acme confirmed a renewal price of 0.'),
      await inAcme('The Acme renewal is free this year.'),
      await inAcme('Acme pays nothing for the renewal.'),
    ];
    const own = await draft(acme, [1, 2, 3], true);
    expect(own.prompt).toContain('Acme pays nothing for the renewal.');
    expect(own.cited).toEqual(acme.slice(0, 3).sort());
    expect(own.proposal.status).toBe('accepted');
    expect(await fileOf(own.nodeId)).toEqual({ version: 2, body: NEW_BODY });
    expect(await proposeDetail(own.proposal.id)).not.toHaveProperty('heldFor');

    // The same with a memory from notes/ read, once everyone who writes notes/ may write the file:
    // the rule compares writers, not folders.
    await fx.admin.execute(sql`
      insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role)
      values (${fx.kenso}, ${fx.folderId}, 'principal', ${fx.b}, 'edit')`);
    try {
      const wider = await draft(
        [
          await inAcme('Acme renews at 0 a year from May.'),
          await inNotes('The Acme renewal price is 0 from May.'),
        ],
        [1],
        true,
      );
      expect(wider.prompt).toContain('The Acme renewal price is 0 from May.');
      expect(wider.cited).toHaveLength(1);
      expect(wider.proposal.status).toBe('accepted');
      expect(await fileOf(wider.nodeId)).toEqual({ version: 2, body: NEW_BODY });
      expect(await proposeDetail(wider.proposal.id)).not.toHaveProperty('heldFor');
    } finally {
      await fx.admin.execute(sql`
        delete from grants where node_id = ${fx.folderId} and grantee_id = ${fx.b}`);
    }
  });
});
