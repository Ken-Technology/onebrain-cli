import { randomUUID } from 'node:crypto';
import { improvements, withLoop, withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { encryptField } from '../../src/crypto/index.ts';
import { getFile } from '../../src/files/get.ts';
import { putFile } from '../../src/files/put.ts';
import { restoreFile } from '../../src/files/restore.ts';
import { listVersions } from '../../src/files/versions.ts';
import { getImprovement } from '../../src/improvements/get.ts';
import { gateImprovement } from '../../src/loop/gate.ts';
import { createLoopImprovement } from '../../src/loop/propose/create.ts';
import { applyDirect } from '../../src/loop/propose/direct.ts';
import { saveLoopMemory } from '../../src/loop/save.ts';
import { ensureFolder, insertNode } from '../../src/tree/nodes.ts';
import { type LoopFixture, loopFixture } from './helpers.ts';

const BODY = '# Acme\nRenewal is in March.';
const NEW_BODY = '# Acme\nRenewal is in April.';
const skill = (name: string, description: string) =>
  `---\nname: ${name}\ndescription: ${description}\n---\n# ${name}\n\n1. Read the client's pricing file.\n2. Answer with the current tier.\n`;

let fx: LoopFixture;
let agentId = '';
let secretId = '';

beforeAll(async () => {
  // The loop on, the one-brain agent, clients/acme (open), a@test and b@test editors. `fake` is
  // calibrated as a verifier, so the gate may apply.
  fx = await loopFixture({ calibrated: true });
  agentId = await fx.agentId();
  await fx.admin.execute(sql`update nodes set write_policy = 'direct' where id = ${fx.folderId}`);
  const clients = await fx.one<{ id: string }>(
    sql`select id from nodes where path = 'clients' and workspace_id = ${fx.kenso}`,
  );
  // clients/secret: restricted and direct, no grants. Only the admin reads it.
  secretId = (
    await fx.one<{ id: string }>(sql`
      insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id, visibility, access, write_policy)
      values (${fx.kenso}, ${clients.id}, 'folder', 'secret', 'clients/secret', ${`{${clients.id}}`}::uuid[],
              ${fx.adminId}, 'workspace', 'restricted', 'direct')
      returning id`)
  ).id;
});
afterAll(() => fx?.close());

const nodeIdOf = async (path: string) =>
  (
    await fx.one<{ id: string }>(
      sql`select id from nodes where path = ${path} and workspace_id = ${fx.kenso} and deleted_at is null`,
    )
  ).id;

/** A file at version 1, written by a person (a@test unless another caller is given). */
const file = async (path: string, body = BODY, caller = fx.asA) => {
  await putFile(fx.ctx, caller, { path, body, baseVersion: 0 });
  return nodeIdOf(path);
};

/** A file node at version 0, as a proposal for a new file or a new skill leaves it. */
const emptyFile = (path: string) =>
  withPrincipal(fx.ctx.db, fx.asAdmin, async (tx) => {
    const slash = path.lastIndexOf('/');
    const parent = await ensureFolder(tx, fx.asAdmin, path.slice(0, slash));
    const node = await insertNode(tx, fx.asAdmin, {
      parentId: parent.id,
      kind: 'file',
      name: path.slice(slash + 1),
      path,
      ancestors: [...parent.ancestors, parent.id],
      currentVersion: 0,
    });
    return node.id;
  });

/** A loop memory with its evidence, in clients/acme unless another folder is given. */
const memory = async (text: string, folderNodeId = fx.folderId) => {
  const sourceItemId = await fx.addSource(`user: ${text}`, { folderId: folderNodeId });
  const saved = await withLoop(fx.deps.db, fx.kenso, (tx, agent) =>
    saveLoopMemory(tx, fx.deps, agent, {
      text,
      kind: 'fact',
      folderNodeId,
      ownerPrincipalId: null,
      sourceItemId,
      quote: text,
    }),
  );
  return saved.memoryId;
};

/** A pending improvement as createLoopImprovement leaves it right before it calls applyDirect. */
const propose = (
  nodeId: string,
  baseVersion: number,
  newBody: string,
  opts: {
    memoryIds?: string[];
    refs?: string[]; // citations as written, for a malformed one
    privateTo?: string;
    sharedBy?: string;
    proposedBy?: string;
    askedBy?: string;
  } = {},
) =>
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
        baseVersion,
        titleEnc: await enc('improvements.title_enc', 'Change the renewal month to April'),
        whyEnc: await enc('improvements.why_enc', '3 sessions since 3 November say April'),
        newBodyEnc: await enc('improvements.new_body_enc', newBody),
        citations: (opts.refs ?? opts.memoryIds ?? []).map((ref) => ({
          kind: 'memory' as const,
          ref,
        })),
        status: 'pending',
        proposedBy: opts.proposedBy ?? agent,
        privateTo: opts.privateTo ?? null,
        sharedBy: opts.sharedBy ?? null,
        askedBy: opts.askedBy ?? null,
      })
      .returning({ id: improvements.id });
    return (row as { id: string }).id;
  });

const apply = (id: string) =>
  withLoop(fx.deps.db, fx.kenso, (tx, agent) => applyDirect(tx, fx.deps, agent, id));
const statusOf = async (id: string) =>
  (await fx.one<{ status: string }>(sql`select status from improvements where id = ${id}`)).status;
const currentVersion = async (nodeId: string) =>
  Number(
    (await fx.one<{ v: number }>(sql`select current_version as v from nodes where id = ${nodeId}`))
      .v,
  );
const versionsOf = async (id: string) =>
  (await fx.admin.execute(sql`select id from file_versions where improvement_id = ${id}`)).length;
const releases = async () =>
  (await fx.admin.execute(sql`select id from skill_versions where workspace_id = ${fx.kenso}`))
    .length;
const applyEvents = async (id: string) =>
  (
    await fx.admin.execute(sql`
      select actor_principal_id, resource_kind, detail from audit_events
      where action = 'loop.apply' and resource_id = ${id}`)
  ).map((row) => ({ ...row }));

describe('applyDirect in a direct folder', () => {
  it('writes the new version by one-brain, accepts the improvement as one-brain, records loop.apply, and sends nothing', async () => {
    const nodeId = await file('clients/acme/t1.md');
    const id = await propose(nodeId, 1, NEW_BODY, {
      memoryIds: [await memory('The Acme renewal moved to April.')],
    });

    fx.sent.length = 0;
    expect(await apply(id)).toBe(true);
    expect(fx.sent).toEqual([]); // the chunk job is the caller's, after its commit

    const [version] = await fx.admin.execute(sql`
      select version, change_kind, improvement_id, author_principal_id, on_behalf_of, via
      from file_versions where node_id = ${nodeId} order by version desc limit 1`);
    expect({ ...version }).toEqual({
      version: 2,
      change_kind: 'improvement',
      improvement_id: id,
      author_principal_id: agentId,
      on_behalf_of: null,
      via: 'worker',
    });
    expect(await currentVersion(nodeId)).toBe(2);
    expect(await getFile(fx.ctx, fx.asA, { path: 'clients/acme/t1.md' })).toMatchObject({
      version: 2,
      body: NEW_BODY,
      changeKind: 'improvement',
      author: { id: agentId },
    });
    expect(await getImprovement(fx.ctx, fx.asA, { id })).toMatchObject({
      status: 'accepted',
      proposedBy: { id: agentId },
      decidedBy: { id: agentId },
      decidedAt: fx.clock.now.toISOString(),
    });
    expect(await applyEvents(id)).toEqual([
      { actor_principal_id: agentId, resource_kind: 'improvement', detail: { nodeId, version: 2 } },
    ]);
  });

  it('returns false and writes nothing when the file moved since the draft, or is gone', async () => {
    const moved = await file('clients/acme/t2.md');
    const stale = await propose(moved, 1, NEW_BODY);
    await putFile(fx.ctx, fx.asA, {
      path: 'clients/acme/t2.md',
      body: 'A person edited it.',
      baseVersion: 1,
    });
    expect(await apply(stale)).toBe(false);
    expect(await statusOf(stale)).toBe('pending');
    expect(await currentVersion(moved)).toBe(2);
    expect(await versionsOf(stale)).toBe(0);
    expect(await applyEvents(stale)).toEqual([]);

    const gone = await file('clients/acme/t2-gone.md');
    const orphan = await propose(gone, 1, NEW_BODY);
    await fx.admin.execute(sql`update nodes set deleted_at = now() where id = ${gone}`);
    expect(await apply(orphan)).toBe(false);
    expect(await statusOf(orphan)).toBe('pending');

    // Against the version the file is at now, the same change applies.
    expect(await apply(await propose(moved, 2, NEW_BODY))).toBe(true);
  });

  it("never applies a private or shared proposal, or a person's ask the loop did not propose", async () => {
    const nodeId = await file('clients/acme/t3.md');
    const mine = await propose(nodeId, 1, NEW_BODY, { privateTo: fx.a });
    const shared = await propose(nodeId, 1, NEW_BODY, { sharedBy: fx.a });
    // A person's ask stays theirs to decide; one with no ask is settled by task 06's hook
    // (gates/legacy-apply.ts, test/loop/settle-deferred.test.ts).
    const theirs = await propose(nodeId, 1, NEW_BODY, { proposedBy: fx.a, askedBy: fx.a });
    for (const id of [mine, shared, theirs]) {
      expect(await apply(id)).toBe(false);
      expect(await statusOf(id)).toBe('pending');
    }
    expect(await currentVersion(nodeId)).toBe(1);
    expect(await apply('not-a-uuid')).toBe(false);
    expect(await apply('00000000-0000-4000-8000-000000000000')).toBe(false);

    expect(await apply(await propose(nodeId, 1, NEW_BODY))).toBe(true);
  });

  it('returns false when a cited memory sits where a reader of the file cannot read, is missing, or is no id', async () => {
    const nodeId = await file('clients/acme/t4.md');
    const open = await memory('Acme renews in April.');
    const hidden = await memory('Acme pays its invoices late.', secretId);
    for (const refs of [
      [open, hidden],
      [open, '00000000-0000-4000-8000-000000000000'],
      [open, 'not-a-uuid'],
    ]) {
      const id = await propose(nodeId, 1, NEW_BODY, { refs });
      expect(await apply(id)).toBe(false);
      expect(await statusOf(id)).toBe('pending');
    }

    expect(await apply(await propose(nodeId, 1, NEW_BODY, { memoryIds: [open] }))).toBe(true);
  });

  it('adds no link mark the file did not hold, and redacts what it writes', async () => {
    const linked = await propose(
      await file('clients/acme/t5.md'),
      1,
      `${NEW_BODY}\nSee [the notes](https://example.com/notes).`,
    );
    expect(await apply(linked)).toBe(false);
    expect(await statusOf(linked)).toBe('pending');

    // A file a person already linked: adding another link waits, keeping the one there applies.
    const withLink = `${BODY}\nSee [the plan](https://example.com/plan).`;
    const held = await file('clients/acme/t5-held.md', withLink);
    const another = await propose(
      held,
      1,
      `${withLink}\nAnd [the call](https://example.com/call).`,
    );
    expect(await apply(another)).toBe(false);
    expect(await statusOf(another)).toBe('pending');
    expect(await apply(await propose(held, 1, withLink.replace('March', 'April')))).toBe(true);

    const email = ['jane', 'acme.com'].join('@'); // built at run time
    const nodeId = await file('clients/acme/t5-contact.md');
    const masked = await propose(nodeId, 1, `${NEW_BODY}\nContact: ${email}`);
    expect(await apply(masked)).toBe(true);
    const read = await getFile(fx.ctx, fx.asA, { path: 'clients/acme/t5-contact.md' });
    expect(read.body).not.toContain(email);
    expect(read.body).toContain('[redacted:email]');
    expect((await applyEvents(masked))[0]?.detail).toEqual({
      nodeId,
      version: 2,
      redacted: { email: 1 },
    });
  });

  it('applies a new file (baseVersion 0)', async () => {
    const created = await emptyFile('clients/acme/onboarding.md');
    expect(
      await apply(await propose(created, 0, '# Onboarding\nAcme starts with a kickoff call.')),
    ).toBe(true);
    expect(await getFile(fx.ctx, fx.asA, { path: 'clients/acme/onboarding.md' })).toMatchObject({
      version: 1,
      changeKind: 'improvement',
      author: { id: agentId },
    });
  });

  // gateImprovement reaches an apply of a skill's file only through the skill gate (task 09), which
  // runs the script rule and the skill check first. Its hook, mayApplySkill, then refuses a script
  // by its path, and lets the rest through: applied, with a new release.
  it('never applies a script of a skill, and applies its other files with a new release', async () => {
    const pricing = await file(
      'clients/acme/skills/pricing/SKILL.md',
      skill('pricing', 'Answers pricing questions'),
    );
    const run = await file('clients/acme/skills/pricing/scripts/run.md');
    const fill = await file('clients/acme/skills/pricing/fill_form.py');
    const before = await releases();
    for (const id of [await propose(run, 1, NEW_BODY), await propose(fill, 1, NEW_BODY)]) {
      expect(await apply(id)).toBe(false);
      expect(await statusOf(id)).toBe('pending');
      expect(await versionsOf(id)).toBe(0);
      expect(await applyEvents(id)).toEqual([]);
    }
    expect(await releases()).toBe(before);

    const edit = await propose(pricing, 1, skill('pricing', 'Answers pricing questions for Acme'));
    expect(await apply(edit)).toBe(true);
    expect(await currentVersion(pricing)).toBe(2);
    expect(await releases()).toBe(before + 1);
    const fresh = await emptyFile('clients/acme/skills/renewals/SKILL.md');
    expect(
      await apply(await propose(fresh, 0, skill('renewals', 'Answers renewal questions'))),
    ).toBe(true);
    const renewals = await fx.one<{ kind: string }>(
      sql`select kind from nodes where path = 'clients/acme/skills/renewals' and workspace_id = ${fx.kenso}`,
    );
    expect(renewals.kind).toBe('skill'); // its first SKILL.md made it a skill

    // The same change to a file under a folder named skills that is not a skill applies.
    expect(await apply(await propose(await file('clients/acme/skills/t7.md'), 1, NEW_BODY))).toBe(
      true,
    );
  });

  it('is safe to run twice: the second run finds the improvement accepted and writes nothing', async () => {
    const nodeId = await file('clients/acme/t8.md');
    const id = await propose(nodeId, 1, NEW_BODY);
    expect(await apply(id)).toBe(true);
    expect(await apply(id)).toBe(false);
    expect(await versionsOf(id)).toBe(1);
    expect(await currentVersion(nodeId)).toBe(2);
    expect(await applyEvents(id)).toHaveLength(1);
  });
});

describe('undo', () => {
  it("an admin restores the previous version, and the history shows the loop's version between", async () => {
    const path = 'clients/acme/t10.md';
    expect(await apply(await propose(await file(path), 1, NEW_BODY))).toBe(true);
    expect(await restoreFile(fx.ctx, fx.asAdmin, { path, version: 1 })).toMatchObject({
      version: 3,
      body: BODY,
      changeKind: 'restore',
      author: { id: fx.adminId },
    });
    const { data } = await listVersions(fx.ctx, fx.asAdmin, { path });
    expect(data.map((v) => [v.version, v.changeKind, v.author.id])).toEqual([
      [3, 'restore', fx.adminId],
      [2, 'improvement', agentId],
      [1, 'create', fx.a],
    ]);
  });
});

describe('who sees a direct apply', () => {
  it('a member who cannot read the folder gets 404 for the file, its versions and the improvement', async () => {
    const path = 'clients/secret/plan.md';
    const nodeId = await file(path, BODY, fx.asAdmin);
    const id = await propose(nodeId, 1, NEW_BODY, {
      memoryIds: [await memory('Acme plans a price rise.', secretId)],
    });
    expect(await apply(id)).toBe(true);
    expect(await getFile(fx.ctx, fx.asAdmin, { path })).toMatchObject({
      version: 2,
      body: NEW_BODY,
    });
    for (const read of [
      () => getFile(fx.ctx, fx.asA, { path }),
      () => listVersions(fx.ctx, fx.asA, { path }),
      () => getImprovement(fx.ctx, fx.asA, { id }),
    ]) {
      await expect(read()).rejects.toMatchObject({ code: 'not_found' });
    }
  });
});

describe('the cited memories', () => {
  it('become accepted, and their targets on the file cited', async ({ skip }) => {
    // Switched on by task 19: its packages/db/sql/77-settle-improvement.sql creates the function,
    // grants it to onebrain_loop, and fills hooks/settle.ts. Until that file is on the branch,
    // settleImprovement is the stub.
    const [fn] = await fx.admin.execute<{ ready: boolean }>(
      sql`select to_regprocedure('settle_improvement(uuid, text)') is not null as ready`,
    );
    if (!fn?.ready) skip();
    const nodeId = await file('clients/acme/t12.md');
    const memoryId = await memory('Acme renews in April, not March.');
    await fx.admin.execute(sql`
      insert into memory_targets (workspace_id, memory_id, node_id, state, score)
      values (${fx.kenso}, ${memoryId}, ${nodeId}, 'waiting', 0.9)`);
    expect(await apply(await propose(nodeId, 1, NEW_BODY, { memoryIds: [memoryId] }))).toBe(true);
    const settled = await fx.one<{ status: string; state: string }>(sql`
      select m.status, t.state from memories m
      join memory_targets t on t.memory_id = m.id and t.node_id = ${nodeId}
      where m.id = ${memoryId}`);
    expect({ ...settled }).toEqual({ status: 'accepted', state: 'cited' });
  });
});

describe('a draft and a source delete at once', () => {
  /** Resolves when `n` backends of this test's database wait for a lock. Polls; never sleeps on a guess. */
  async function untilWaiting(n: number): Promise<void> {
    for (let tries = 0; tries < 400; tries++) {
      const [row] = await fx.admin.execute<{ n: number }>(sql`
        select count(*)::int as n from pg_stat_activity
        where datname = current_database() and wait_event_type = 'Lock'`);
      if ((row?.n ?? 0) >= n) return;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error(`Fewer than ${n} backends waited for a lock`);
  }

  // Loop task 46, from the second review of the fix wave: the draft took the memory_targets rows
  // of its cited memories and then, applying in a direct folder, the memories; a source delete
  // (delete_source, 83-loop-orphans.sql) takes the memories and then removes their rows. The draft
  // now takes the memories first.
  it('waits for the memories the delete holds before it touches their rows, then applies', async () => {
    const nodeId = await file('clients/acme/lock-order.md');
    const memoryId = await memory('Acme moved the kickoff to Tuesday.');
    await fx.admin.execute(sql`
      insert into memory_targets (workspace_id, memory_id, node_id, state, score)
      values (${fx.kenso}, ${memoryId}, ${nodeId}, 'waiting', 0.9)`);
    let held!: () => void;
    let go!: () => void;
    const holding = new Promise<void>((resolve) => (held = resolve));
    const proceed = new Promise<void>((resolve) => (go = resolve));
    // The source delete: the memory, then, once the draft waits, its rows (the delete's cascade).
    const deleting = fx.admin.transaction(async (tx) => {
      await tx.execute(sql`select id from memories where id = ${memoryId} for update`);
      held();
      await proceed;
      await tx.execute(sql`delete from memory_targets where memory_id = ${memoryId}`);
    });
    await holding;
    const drafting = withLoop(fx.deps.db, fx.kenso, (tx, agent) =>
      createLoopImprovement(tx, fx.deps, agent, {
        nodeId,
        baseVersion: 1,
        title: 'Move the kickoff to Tuesday',
        why: '1 session says Tuesday',
        newBody: NEW_BODY,
        memoryIds: [memoryId],
        privateTo: null,
      }),
    );
    await untilWaiting(1); // the draft waits for the memory, holding none of its rows
    go();
    await deleting;
    const { improvementId, status } = await drafting;
    expect(status).toBe('deferred'); // created for the gate, which applies it after the commit
    fx.provider.script([{ answer: { supported: true, confidence: 0.9, reason: 'quoted' } }]);
    expect(await gateImprovement(fx.deps, fx.kenso, improvementId, { offered: [memoryId] })).toBe(
      'applied',
    );
    expect(await statusOf(improvementId)).toBe('accepted');
    const settled = await fx.one<{ status: string; state: string }>(sql`
      select m.status, t.state from memories m
      join memory_targets t on t.memory_id = m.id and t.node_id = ${nodeId}
      where m.id = ${memoryId}`);
    expect({ ...settled }).toEqual({ status: 'accepted', state: 'cited' });
  });
});

// Loop task 50, from the third review: rebaseProposal reads the folder's policy a few statements
// before createLoopImprovement does. The rebase sets neverApply, and its proposal is created
// pending (S-tier: a draft's is deferred, for the gate). Neither is applied at create.
describe('a proposal made with neverApply', () => {
  it("a rebase's proposal is created pending and a draft's deferred, and neither is applied at create", async () => {
    const nodeId = await file('clients/acme/rebased.md');
    const memoryId = await memory('Acme moved the renewal to April, for the rebase.');
    const create = (neverApply: boolean) =>
      withLoop(fx.deps.db, fx.kenso, (tx, agent) =>
        createLoopImprovement(tx, fx.deps, agent, {
          nodeId,
          baseVersion: 1,
          title: 'Change the renewal month to April',
          why: '1 session says April',
          newBody: NEW_BODY,
          memoryIds: [memoryId],
          privateTo: null,
          neverApply,
        }),
      );
    const rebased = await create(true);
    expect(rebased.status).toBe('pending');
    expect(await statusOf(rebased.improvementId)).toBe('pending');
    expect(await currentVersion(nodeId)).toBe(1);
    const [event] = await fx.admin.execute<{ detail: Record<string, unknown> }>(sql`
      select detail from audit_events where action = 'loop.propose' and resource_id = ${rebased.improvementId}`);
    expect(event?.detail).not.toHaveProperty('heldFor');

    const drafted = await create(false);
    expect(drafted.status).toBe('deferred');
    expect(await statusOf(drafted.improvementId)).toBe('deferred');
    expect(await currentVersion(nodeId)).toBe(1);
  });
});
