// S-tier D23 (task 12): the loop undoes a change it applied when the memories behind it turn out
// wrong: two readers who marked them wrong, or actions on them that failed (events a release before
// 0.4.0 recorded), after the change, or a more trusted source that superseded one of them and is
// gone too (task 121: a live successor is the derived fix's to write into the file). Task 147: a
// skill's file and a person's private file too, each through its own gate, and a file the loop
// created, which goes as a person's delete. Task 209: one session counts once however many cited
// memories it failed on, and a revert needs two distinct readers or sessions. Task 216: a reader's
// mark and that reader's own failed session are one source. Task 220: the judge's label is never
// collapsed with a session. Task 221: an agent counts as the person it acts for.
import { randomUUID } from 'node:crypto';
import { type Caller, type Db, withLoop } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getDigest } from '../../src/digest/digest.ts';
import { getFile } from '../../src/files/get.ts';
import { putFile } from '../../src/files/put.ts';
import { restoreFile } from '../../src/files/restore.ts';
import { getImprovement } from '../../src/improvements/get.ts';
import { gateImprovement } from '../../src/loop/gate.ts';
import { createLoopImprovement } from '../../src/loop/propose/create.ts';
import { applyGated } from '../../src/loop/propose/direct.ts';
import { runDraft } from '../../src/loop/propose/draft.ts';
import { fixDerived } from '../../src/loop/tick/fix-derived.ts';
import { revertChanges } from '../../src/loop/tick/revert.ts';
import { listDeleted } from '../../src/tree/deleted.ts';
import { restoreNode } from '../../src/tree/restore.ts';
import type { DraftJob } from '../../src/types.ts';
import { testCaller } from '../helpers.ts';
import { type LoopFixture, loopFixture } from './helpers.ts';
import { addFile, addMemory } from './propose-helpers.ts';

let fx: LoopFixture;
/**
 * a@test's agent, as Claude Code is over MCP (task 221): its marks are recorded under its own id,
 * its sessions under a@test's.
 */
let asAgentOfA: Caller;
beforeAll(async () => {
  // Calibrated: the revert of a skill takes the skill check (gateSkill).
  fx = await loopFixture({ calibrated: true });
  // clients is pinned to review in the fixture (task 70); a revert test sets its own folder to direct (interfaces 13).
  await fx.admin.execute(sql`update nodes set write_policy = 'direct' where id = ${fx.folderId}`);
  const { id } = await fx.one<{ id: string }>(sql`
    insert into principals (kind, display_name, workspace_id, owner_kind, owner_principal_id)
    values ('agent', 'a-claude', ${fx.kenso}, 'user', ${fx.a}) returning id`);
  asAgentOfA = testCaller({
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
}, 60_000);
afterAll(() => fx?.close());

const BEFORE = '# Acme\n\nRenewal is in March.\n';
const AFTER = '# Acme\n\nRenewal is in April.\n';
let serial = 0;

type Applied = { path: string; nodeId: string; changeId: string; memories: string[] };

/**
 * A file at version 1 and a loop change to version 2 that cites two memories, applied through
 * applyGated: clients/acme/revert-N.md by a@test unless `at` names the path, its writer and how
 * its body is framed; with `owner`, the memories and the change are private to that person.
 * `texts` gives the two memories' texts, each followed by the file's number.
 */
async function applied(
  at: { path: string; as?: Caller; frame?: (body: string) => string } | null = null,
  owner: string | null = null,
  texts: [string, string] = ['Acme renews in April', 'The Acme renewal moved to April'],
): Promise<Applied> {
  const path = at?.path ?? `clients/acme/revert-${++serial}.md`;
  const frame = at?.frame ?? ((body: string) => body);
  const nodeId = await addFile(fx, path, frame(BEFORE), at?.as);
  const place = owner ? { folderId: null, owner } : {};
  const memories = [
    await addMemory(fx, `${texts[0]} (${serial}a).`, place),
    await addMemory(fx, `${texts[1]} (${serial}b).`, place),
  ];
  const changeId = await withLoop(fx.deps.db, fx.kenso, async (tx, agentId) => {
    const made = await createLoopImprovement(tx, fx.deps, agentId, {
      nodeId,
      baseVersion: 1,
      title: 'Move the renewal to April',
      why: 'Two memories say April',
      newBody: frame(AFTER),
      memoryIds: memories,
      privateTo: owner,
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

const CREATED = '# Acme\n\nAcme renews in April.\n\nAcme pays by invoice.\n';

/**
 * A file the loop created, as applyNewFile makes one: a node at version 0 under clients/acme owned
 * by one-brain, and the loop's change (origin new_file) that wrote version 1 from two memories.
 */
async function created(): Promise<Applied> {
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
    await addMemory(fx, `Acme pays by invoice (${serial}b).`),
  ];
  const changeId = await withLoop(fx.deps.db, fx.kenso, async (tx, agentId) => {
    const made = await createLoopImprovement(tx, fx.deps, agentId, {
      nodeId,
      baseVersion: 0,
      title: `Create ${name}`,
      why: 'Two memories about Acme',
      newBody: CREATED,
      memoryIds: memories,
      privateTo: null,
      edits: [{ op: 'insert', afterHeading: '', text: CREATED.trim(), memories }],
      detail: { kind: 'new-file' },
    });
    const result = await applyGated(tx, fx.deps, agentId, made.improvementId);
    if (!result.applied) throw new Error(`not applied: ${result.reason}`);
    return made.improvementId;
  });
  return { path, nodeId, changeId, memories };
}

/**
 * One use event on a memory by `principal` (default b@test), `minutesAgo` before now (0: now), in
 * the request `request`: a new one unless given. An acted_failed event's request is its session's,
 * as recordOutcomes writes it (one per source).
 */
const signal = (
  memoryId: string,
  event: string,
  minutesAgo = 0,
  principal?: string,
  request: string = randomUUID(),
) =>
  fx.admin.execute(sql`
    insert into usage_events (workspace_id, item_kind, item_id, principal_id, event, at, request_id)
    values (${fx.kenso}, 'memory', ${memoryId}, ${principal ?? fx.b}, ${event}, now() - make_interval(mins => ${minutesAgo}), ${request})`);

/** Two readers, a@test and b@test, each mark one of the change's two memories wrong. */
async function twoReaders(change: { memories: string[] }, minutesAgo = 0): Promise<void> {
  await signal(change.memories[0] as string, 'feedback_wrong', minutesAgo, fx.a);
  await signal(change.memories[1] as string, 'feedback_wrong', minutesAgo, fx.b);
}

const row = (id: string) =>
  fx.one<{
    status: string;
    origin: string | null;
    applied_version: number | null;
    reverted_at: Date | null;
    revert_reason: string | null;
    reverted_by: string | null;
    drop_reason: string | null;
    citations: unknown[];
  }>(sql`
    select status, origin, applied_version, reverted_at, revert_reason, reverted_by, drop_reason, citations
      from improvements where id = ${id}`);

const tick = async () => revertChanges(fx.deps, await fx.state());

/**
 * A tick whose `nth` transaction (1: the selection, 2: the oldest change's revert) fails with a real
 * Postgres error of SQLSTATE `code`, raised inside it before its work runs. Answers what the tick
 * answers; throws when no transaction failed.
 */
async function tickFailing(nth: number, code: string): Promise<number> {
  const real = fx.deps.db;
  let calls = 0;
  const db = new Proxy(real, {
    get(target, prop, receiver) {
      if (prop !== 'transaction') return Reflect.get(target, prop, receiver);
      const run: Db['transaction'] = (fn, config) =>
        target.transaction(async (tx) => {
          if (++calls === nth) {
            await tx.execute(
              sql.raw(`do $$ begin raise exception 'injected' using errcode = '${code}'; end $$`),
            );
          }
          return fn(tx);
        }, config);
      return run;
    },
  });
  const reverted = await revertChanges({ ...fx.deps, db }, await fx.state());
  if (calls < nth) throw new Error(`only ${calls} transactions: none failed`);
  return reverted;
}

/** The change as the revert step leaves one it hands to the derived fix (handToFix). */
const handed = (change: { changeId: string }, reason = 'feedback') => ({
  status: 'accepted',
  reverted_by: change.changeId,
  reverted_at: null,
  revert_reason: reason,
});

/**
 * The memories of the fix job the next fixDerived tick sends for the change's file, sorted, or
 * undefined when it sends none. Every other test's rows are marked handled first, so the tick's
 * FIXES_PER_TICK files are not taken by them.
 */
async function fixJobFor(change: { nodeId: string }): Promise<string[] | undefined> {
  await fx.admin.execute(sql`
    update memory_targets set fixed_at = now()
     where workspace_id = ${fx.kenso} and fixed_at is null and node_id <> ${change.nodeId}`);
  const sent = fx.sent.length;
  await fixDerived(fx.deps, await fx.state());
  const job = fx.sent
    .slice(sent)
    .map((one) => one.data as unknown as DraftJob)
    .find((one) => one.kind === 'fix' && one.nodeId === change.nodeId);
  return job ? [...job.memoryIds].sort() : undefined;
}

/** An applied change two readers marked wrong, made the oldest due: the tick reverts it first. */
async function dueFirst() {
  const change = await applied();
  await twoReaders(change);
  await fx.admin.execute(sql`
    update improvements set decided_at = decided_at - interval '2 hours' where id = ${change.changeId}`);
  return change;
}

/**
 * The digest of the week a change was applied in, whatever week it is now. GET digest with no week
 * reads the week of the clock, and dueFirst applies its change two hours back: from Monday 00:00 to
 * 02:00 UTC that is the week before, and the digest of this week does not list it (DEV-35565).
 */
async function digestOf(change: { changeId: string }) {
  const { week } = await fx.one<{ week: string }>(sql`
    select to_char(decided_at at time zone 'UTC', 'IYYY-"W"IW') as week
      from improvements where id = ${change.changeId}`);
  return getDigest(fx.ctx, fx.asA, { week });
}

describe('revertChanges', () => {
  it('undoes a change after two readers marked its memories wrong, as a new version by one-brain, and audits it', async () => {
    const change = await applied();
    await twoReaders(change);
    expect(await tick()).toBe(1);

    const file = await getFile(fx.ctx, fx.asA, { path: change.path });
    expect(file).toMatchObject({ version: 3, body: BEFORE, changeKind: 'improvement' });
    expect(file.author?.displayName).toBe('one-brain');
    const original = await row(change.changeId);
    expect(original).toMatchObject({ status: 'accepted', revert_reason: 'feedback' });
    expect(original.reverted_at).not.toBeNull();
    const revert = await row(original.reverted_by as string);
    expect(revert).toMatchObject({
      status: 'accepted',
      origin: 'revert',
      applied_version: 3,
      citations: [],
    });
    // A fixed title: the change's own may carry words of a memory the revert's reader cannot read.
    const shown = await getImprovement(fx.ctx, fx.asA, { id: original.reverted_by as string });
    expect(shown.title).toBe(`Undo an earlier change to revert-${serial}.md`);
    expect(shown.title).not.toContain('Move the renewal to April');
    const [audit] = await fx.admin.execute<{ detail: Record<string, unknown> }>(sql`
      select detail from audit_events where action = 'loop.revert' and resource_id = ${change.changeId}`);
    expect(audit?.detail).toEqual({
      improvementId: change.changeId,
      nodeId: change.nodeId,
      version: 3,
      reason: 'feedback',
    });
    // Nothing is left to revert.
    expect(await tick()).toBe(0);
    expect((await getFile(fx.ctx, fx.asA, { path: change.path })).version).toBe(3);
  });

  it('reverts with outcome after acted_failed from two sessions, and not after one', async () => {
    const change = await applied();
    await signal(change.memories[0] as string, 'acted_failed');
    expect(await tick()).toBe(0);
    await signal(change.memories[0] as string, 'acted_failed');
    expect(await tick()).toBe(1);
    expect(await row(change.changeId)).toMatchObject({ revert_reason: 'outcome' });
  });

  it('counts one session whose action failed on two cited memories once (task 209)', async () => {
    const change = await applied();
    const session = randomUUID();
    await signal(change.memories[0] as string, 'acted_failed', 0, undefined, session);
    await signal(change.memories[1] as string, 'acted_failed', 0, undefined, session);
    expect(await tick()).toBe(0);
    expect((await row(change.changeId)).reverted_by).toBeNull();
    // A second session that failed on one of them: two sessions.
    await signal(change.memories[1] as string, 'acted_failed');
    expect(await tick()).toBe(1);
    expect(await row(change.changeId)).toMatchObject({ revert_reason: 'outcome' });
  });

  it("counts a reader's wrong mark and that reader's own failed session as one source (task 216)", async () => {
    const change = await applied();
    // One incident: a@test's agent failed on a cited memory, and marked it wrong in that session.
    // The mark is the agent's own, the session a@test's, as production records them (task 221).
    await signal(change.memories[0] as string, 'feedback_wrong', 0, asAgentOfA.principalId);
    await signal(change.memories[0] as string, 'acted_failed', 0, fx.a);
    expect(await tick()).toBe(0);
    expect((await row(change.changeId)).reverted_by).toBeNull();
    // A session of b@test's that failed on one of them: two principals.
    await signal(change.memories[1] as string, 'acted_failed', 0, fx.b);
    expect(await tick()).toBe(1);
    expect(await row(change.changeId)).toMatchObject({ revert_reason: 'outcome' });
  });

  it("counts a reader's two failed sessions as two sources, with or without the reader's mark (task 216)", async () => {
    const change = await applied();
    await signal(change.memories[0] as string, 'feedback_wrong', 0, fx.a);
    await signal(change.memories[0] as string, 'acted_failed', 0, fx.a);
    expect(await tick()).toBe(0);
    // A second session of a@test's: two sessions, as two sessions alone are.
    await signal(change.memories[1] as string, 'acted_failed', 0, fx.a);
    expect(await tick()).toBe(1);
  });

  it("counts the judge's wrong label and a failed session one-brain recorded as two sources (task 220)", async () => {
    const agent = await fx.agentId();
    const change = await applied();
    // quality/judge.ts labels one memory wrong as one-brain, and a shared session stored before
    // task 220 (no capturer) recorded its failure on the other as one-brain too: two incidents.
    await signal(change.memories[0] as string, 'feedback_wrong', 0, agent);
    await signal(change.memories[1] as string, 'acted_failed', 0, agent);
    expect(await tick()).toBe(1);
    expect(await row(change.changeId)).toMatchObject({ revert_reason: 'feedback' });
    // As the judge's label and a private session of another person's are.
    const other = await applied();
    await signal(other.memories[0] as string, 'feedback_wrong', 0, agent);
    await signal(other.memories[1] as string, 'acted_failed', 0, fx.b);
    expect(await tick()).toBe(1);
  });

  it('counts a person and their agent who both marked it wrong as one reader (task 221)', async () => {
    const change = await applied();
    await signal(change.memories[0] as string, 'feedback_wrong', 0, fx.a);
    await signal(change.memories[1] as string, 'feedback_wrong', 0, asAgentOfA.principalId);
    expect(await tick()).toBe(0);
    expect((await row(change.changeId)).reverted_by).toBeNull();
    // b@test marks one wrong too: two people.
    await signal(change.memories[1] as string, 'feedback_wrong', 0, fx.b);
    expect(await tick()).toBe(1);
    expect(await row(change.changeId)).toMatchObject({ revert_reason: 'feedback' });
  });

  it('needs two distinct readers or sessions however low revertSignals is set (task 209)', async () => {
    const change = await applied();
    const env = { ...fx.deps.env, LOOP_THRESHOLDS: { revertSignals: 1 } };
    const lowered = async () => revertChanges({ ...fx.deps, env }, await fx.state());
    await signal(change.memories[0] as string, 'feedback_wrong', 0, fx.a);
    await signal(change.memories[1] as string, 'feedback_wrong', 0, fx.a);
    expect(await lowered()).toBe(0);
    expect((await row(change.changeId)).reverted_by).toBeNull();
    // A session of b@test's that failed on one of them: a reader and a session.
    await signal(change.memories[0] as string, 'acted_failed');
    expect(await lowered()).toBe(1);
  });

  it('counts a reader who marked a cited memory wrong twice once', async () => {
    const change = await applied();
    await signal(change.memories[0] as string, 'feedback_wrong', 0, fx.a);
    await signal(change.memories[0] as string, 'feedback_wrong', 0, fx.a);
    expect(await tick()).toBe(0);
    expect((await row(change.changeId)).reverted_by).toBeNull();
  });

  it('counts a reader who marked two cited memories wrong once', async () => {
    const change = await applied();
    await signal(change.memories[0] as string, 'feedback_wrong', 0, fx.a);
    await signal(change.memories[1] as string, 'feedback_wrong', 0, fx.a);
    expect(await tick()).toBe(0);
    expect((await row(change.changeId)).reverted_by).toBeNull();
  });

  it("counts the judge's wrong labels as one reader: two do not revert alone, one with a person does", async () => {
    const agent = await fx.agentId();
    const change = await applied();
    // quality/judge.ts records each wrong label as a feedback_wrong event by one-brain.
    await signal(change.memories[0] as string, 'feedback_wrong', 0, agent);
    await signal(change.memories[1] as string, 'feedback_wrong', 0, agent);
    expect(await tick()).toBe(0);
    expect((await row(change.changeId)).reverted_by).toBeNull();
    await signal(change.memories[0] as string, 'feedback_wrong', 0, fx.a);
    expect(await tick()).toBe(1);
    expect(await row(change.changeId)).toMatchObject({ revert_reason: 'feedback' });
  });

  it.each(['fix', 'reverify'])(
    'hands a correction the loop derived itself (origin %s) to the derived fix, never reverts it (task 191)',
    async (origin) => {
      const change = await applied();
      await fx.admin.execute(
        sql`update improvements set origin = ${origin} where id = ${change.changeId}`,
      );
      await twoReaders(change);
      expect(await tick()).toBe(0);
      expect(await row(change.changeId)).toMatchObject(handed(change));
      expect((await getFile(fx.ctx, fx.asA, { path: change.path })).version).toBe(2);
      expect(await fixJobFor(change)).toEqual([...change.memories].sort());
    },
  );

  it('counts only events after the change was applied', async () => {
    const change = await applied();
    // decided_at is the fixture clock's time; these two are two days before it.
    await twoReaders(change, 2 * 1440);
    expect(await tick()).toBe(0);
    expect((await row(change.changeId)).reverted_by).toBeNull();
  });

  /**
   * A memory of `tier` that superseded the change's first memory (tier 3), as a correction leaves
   * them: the cited memory retired, the newer one superseding it, with `status`.
   */
  async function supersede(change: { memories: string[] }, tier: number, status: string) {
    const cited = change.memories[0] as string;
    const newer = await addMemory(fx, `Acme renews in May (${++serial}).`);
    await fx.admin.execute(sql`
      update memories set source_tier = 3, prior_status = status, status = 'retired', valid_to = now()
       where id = ${cited}`);
    await fx.admin.execute(sql`
      update memories set supersedes_id = ${cited}, source_tier = ${tier}, status = ${status},
             valid_to = case when ${status} in ('unreviewed', 'accepted') then null else now() end
       where id = ${newer}`);
  }

  it('reverts with superseded when a memory from a lower tier number superseded a cited one and is gone too, and not on the same tier', async () => {
    const same = await applied();
    const lower = await applied();
    await supersede(same, 3, 'retired');
    await supersede(lower, 1, 'retired');
    expect(await tick()).toBe(1);
    expect(await row(lower.changeId)).toMatchObject({ revert_reason: 'superseded' });
    expect((await row(same.changeId)).reverted_by).toBeNull();
  });

  it("gives superseded as the reason when one reader's mark and their own failed session add up to one source (task 220)", async () => {
    const change = await applied();
    await supersede(change, 1, 'retired');
    await signal(change.memories[1] as string, 'feedback_wrong', 0, fx.a);
    await signal(change.memories[1] as string, 'acted_failed', 0, fx.a);
    expect(await tick()).toBe(1);
    expect(await row(change.changeId)).toMatchObject({ revert_reason: 'superseded' });
  });

  it.each(['unreviewed', 'accepted'])(
    'leaves a change alone when a live (%s) memory from a lower tier number superseded a cited one: the derived fix writes it in',
    async (status) => {
      const change = await applied();
      await supersede(change, 1, status);
      expect(await tick()).toBe(0);
      expect((await row(change.changeId)).reverted_by).toBeNull();
    },
  );

  it('leaves a change alone when a live memory supersedes the retired one that superseded a cited one: the chain is followed (task 191)', async () => {
    const change = await applied();
    await supersede(change, 1, 'retired');
    // A newer memory superseded the retired successor and is live: the newest fact is in reach.
    const [first] = await fx.admin.execute<{ id: string }>(sql`
      select id from memories where supersedes_id = ${change.memories[0]}`);
    const newest = await addMemory(fx, `Acme renews in June (${++serial}).`);
    await fx.admin.execute(sql`
      update memories set supersedes_id = ${first?.id}, source_tier = 1 where id = ${newest}`);
    expect(await tick()).toBe(0);
    expect((await row(change.changeId)).reverted_by).toBeNull();
    // Gone too: nothing down the chain is live, so the change is reverted.
    await fx.admin.execute(sql`
      update memories set status = 'retired', valid_to = now() where id = ${newest}`);
    expect(await tick()).toBe(1);
    expect(await row(change.changeId)).toMatchObject({ revert_reason: 'superseded' });
  });

  it("undoes the change's edits on a later version and keeps a person's edit", async () => {
    const change = await applied();
    const later = `${AFTER}\nSee the handbook.\n`;
    await putFile(fx.ctx, fx.asA, { path: change.path, body: later, baseVersion: 2 });
    await twoReaders(change);
    expect(await tick()).toBe(1);
    const file = await getFile(fx.ctx, fx.asA, { path: change.path });
    expect(file).toMatchObject({ version: 4, body: `${BEFORE}\nSee the handbook.\n` });
  });

  it('hands a change it cannot undo, because a person edited around it, to the derived fix, which takes the claim out (task 170)', async () => {
    const change = await applied();
    // A person reworded the changed line: the change's "Renewal is in April." is not there to undo.
    const edited = '# Acme\n\nRenewal is in April, per Jane.\n\nAcme pays by invoice.\n';
    await putFile(fx.ctx, fx.asA, { path: change.path, body: edited, baseVersion: 2 });
    await twoReaders(change);
    expect(await tick()).toBe(0);
    expect(await row(change.changeId)).toMatchObject({
      status: 'accepted',
      reverted_by: change.changeId,
      reverted_at: null,
      revert_reason: 'feedback',
    });
    const reverts = () =>
      fx.one<{ n: number }>(sql`
        select count(*)::int as n from improvements where node_id = ${change.nodeId} and origin = 'revert'`);
    expect((await reverts()).n).toBe(0);
    expect((await getFile(fx.ctx, fx.asA, { path: change.path })).version).toBe(3);
    // In the digest as a change the loop handed on: its reason, and not undone.
    const digest = await digestOf(change);
    expect(digest.applied.find((item) => item.improvementId === change.changeId)).toMatchObject({
      revertedAt: null,
      revertReason: 'feedback',
    });
    // Not tried again.
    expect(await tick()).toBe(0);
    expect((await reverts()).n).toBe(0);
    expect((await row(change.changeId)).reverted_by).toBe(change.changeId);

    // The next fixDerived tick sends the file's fix for both memories, and the fix takes it out.
    await fixDerived(fx.deps, await fx.state());
    const jobs = fx.sent
      .map((job) => job.data as unknown as DraftJob)
      .filter((job) => job.kind === 'fix' && job.nodeId === change.nodeId);
    expect(jobs).toHaveLength(1);
    expect([...(jobs[0]?.memoryIds ?? [])].sort()).toEqual([...change.memories].sort());
    fx.provider.script([
      {
        answer: {
          change: true,
          title: 'Take out the renewal month',
          why: 'Readers marked the memories behind it wrong',
          edits: [{ find: 'Renewal is in April, per Jane.\n\n', with: '', corrections: [1, 2] }],
        },
      },
    ]);
    await runDraft(fx.deps, jobs[0] as DraftJob);
    expect((await getFile(fx.ctx, fx.asA, { path: change.path })).body).toBe(
      '# Acme\n\nAcme pays by invoice.\n',
    );
  });

  it('hands a change whose revert is refused as a large deletion to the derived fix, not dropped for good (task 191)', async () => {
    // A 22-byte file, and a loop change that adds a section of more than 1,000 bytes: its revert
    // would keep under a fifth of the file, which applyGated refuses for a loop write.
    const path = `clients/acme/revert-large-${++serial}.md`;
    const small = '# Acme\n\nAcme pays.\n';
    const nodeId = await addFile(fx, path, small);
    const memories = [
      await addMemory(fx, `Acme renews in April (${serial}a).`),
      await addMemory(fx, `The Acme renewal moved to April (${serial}b).`),
    ];
    const section = `## Renewal\n\n${'Acme renews in April, with a ninety day notice. '.repeat(25).trim()}`;
    const changeId = await withLoop(fx.deps.db, fx.kenso, async (tx, agentId) => {
      const made = await createLoopImprovement(tx, fx.deps, agentId, {
        nodeId,
        baseVersion: 1,
        title: 'Add the renewal',
        why: 'Two memories say April',
        newBody: `${small}\n${section}\n`,
        memoryIds: memories,
        privateTo: null,
        edits: [{ op: 'insert', afterHeading: 'Acme', text: section, memories }],
        detail: { kind: 'edit' },
      });
      const result = await applyGated(tx, fx.deps, agentId, made.improvementId);
      if (!result.applied) throw new Error(`not applied: ${result.reason}`);
      return made.improvementId;
    });
    const change = { path, nodeId, changeId, memories };
    await twoReaders(change);
    expect(await tick()).toBe(0);
    const [revert] = await fx.admin.execute<{ status: string; drop_reason: string | null }>(sql`
      select status, drop_reason from improvements where node_id = ${nodeId} and origin = 'revert'`);
    expect(revert).toEqual({ status: 'dropped', drop_reason: 'large_deletion' });
    expect(await row(changeId)).toMatchObject(handed(change));
    expect((await getFile(fx.ctx, fx.asA, { path })).version).toBe(2);
    expect(await tick()).toBe(0);
    expect(await fixJobFor(change)).toEqual([...memories].sort());
  });

  /** Moves the change's decided_at `days` days back. */
  const appliedDaysAgo = (change: { changeId: string }, days: number) =>
    fx.admin.execute(sql`
      update improvements set decided_at = now() - make_interval(days => ${days})
       where id = ${change.changeId}`);

  it('reverts a change applied 100 days ago when two readers mark its memories wrong now (task 170)', async () => {
    const change = await applied();
    await appliedDaysAgo(change, 100);
    await twoReaders(change);
    expect(await tick()).toBe(1);
    expect(await row(change.changeId)).toMatchObject({ revert_reason: 'feedback' });
    expect((await getFile(fx.ctx, fx.asA, { path: change.path })).body).toBe(BEFORE);
  });

  it('counts no mark older than 90 days, on a change of any age (task 170)', async () => {
    const change = await applied();
    await appliedDaysAgo(change, 100);
    // Both readers' marks are 91 days old: outside the window.
    await twoReaders(change, 91 * 1440);
    expect(await tick()).toBe(0);
    // a@test marks it again now: one reader inside the window, the old marks still not counted.
    await signal(change.memories[0] as string, 'feedback_wrong', 0, fx.a);
    expect(await tick()).toBe(0);
    expect((await row(change.changeId)).reverted_by).toBeNull();
    await signal(change.memories[1] as string, 'feedback_wrong', 0, fx.b);
    expect(await tick()).toBe(1);
  });

  it('sets a revert that fails aside, so ten that always fail do not stop an eleventh', async () => {
    const failing = [];
    for (let i = 0; i < 10; i++) failing.push(await applied());
    const good = await applied();
    for (const change of [...failing, good]) {
      await twoReaders(change);
    }
    // Applied an hour earlier, so they are the oldest and fill the tick's ten slots; a version
    // before the change that no longer decrypts makes each revert throw, every time.
    for (const change of failing) {
      await fx.admin.execute(sql`
        update improvements set decided_at = decided_at - interval '1 hour' where id = ${change.changeId}`);
      await fx.admin.execute(sql`
        update file_versions set body_enc = '\\x00'::bytea where node_id = ${change.nodeId} and version = 1`);
    }
    expect(await tick()).toBe(0);
    expect(await tick()).toBe(1);
    expect(await row(good.changeId)).toMatchObject({ revert_reason: 'feedback' });
    for (const change of failing) {
      // Out of the batch, still applied (no revert row, no reverted_at), and handed to the derived
      // fix with its reason (task 191).
      expect(await row(change.changeId)).toMatchObject(handed(change));
      expect((await getFile(fx.ctx, fx.asA, { path: change.path })).version).toBe(2);
    }
    expect(await tick()).toBe(0);
  });

  it.each(['40P01', '40001', '55P03', '57014', '08006'])(
    'tries a revert that failed with %s (it may pass next time) again next tick',
    async (code) => {
      const change = await dueFirst();
      expect(await tickFailing(2, code)).toBe(0);
      expect(await row(change.changeId)).toMatchObject({ reverted_by: null, reverted_at: null });
      expect(await tick()).toBe(1);
      expect(await row(change.changeId)).toMatchObject({ revert_reason: 'feedback' });
      expect((await getFile(fx.ctx, fx.asA, { path: change.path })).version).toBe(3);
    },
  );

  it('sets aside a revert that failed with any other error, and hands it to the derived fix (task 191)', async () => {
    const change = await dueFirst();
    expect(await tickFailing(2, '23514')).toBe(0);
    expect(await row(change.changeId)).toMatchObject(handed(change));
    expect(await tick()).toBe(0);
    expect((await getFile(fx.ctx, fx.asA, { path: change.path })).version).toBe(2);
    // In the digest with its reason, not undone; and the next fixDerived tick takes its claims out.
    const digest = await digestOf(change);
    expect(digest.applied.find((item) => item.improvementId === change.changeId)).toMatchObject({
      revertedAt: null,
      revertReason: 'feedback',
    });
    expect(await fixJobFor(change)).toEqual([...change.memories].sort());
  });
});

describe('revertChanges beyond shared files (task 147)', () => {
  /** A SKILL.md core accepts: frontmatter whose name is its folder's. */
  const skillFile = (name: string, text: string) =>
    `---\nname: ${name}\ndescription: How we handle ${name}.\n---\n${text}`;

  /** A loop change to a SKILL.md the admin wrote, so its folder is a skill. Answers it with the skill's name. */
  async function skillChange(): Promise<Applied & { name: string }> {
    const name = `deploy-${++serial}`;
    const change = await applied({
      path: `clients/acme/${name}/SKILL.md`,
      as: fx.asAdmin,
      frame: (body) => skillFile(name, body),
    });
    return { ...change, name };
  }

  const yes = { answer: { supported: true, confidence: 0.9, reason: 'checked' } };

  it('reverts a loop change to a SKILL.md through the skill gate after two readers marked its memories wrong', async () => {
    const change = await skillChange();
    await twoReaders(change);
    // The revert waits as a row for the gate (settleDeferred): a skill change takes the skill check.
    expect(await tick()).toBe(0);
    const original = await row(change.changeId);
    expect(original.reverted_at).toBeNull();
    const revertId = original.reverted_by as string;
    expect(await row(revertId)).toMatchObject({ status: 'deferred', origin: 'revert' });
    expect((await getFile(fx.ctx, fx.asA, { path: change.path })).version).toBe(2);
    // Nothing is tried twice while it waits.
    expect(await tick()).toBe(0);
    expect((await row(change.changeId)).reverted_by).toBe(revertId);

    // A session that used the skill: the skill check reads the earlier text against it.
    await fx.addSource(`user: we followed the ${change.name} skill and the renewal was in March.`);
    const calls = fx.provider.calls.length;
    fx.provider.script([yes]);
    expect(await gateImprovement(fx.deps, fx.kenso, revertId)).toBe('applied');
    // One call, the skill check: a revert asserts nothing new, so the gate's verifier is not asked.
    expect(fx.provider.calls).toHaveLength(calls + 1);
    expect(JSON.stringify(fx.provider.calls.at(-1))).toContain('the renewal was in March');
    const file = await getFile(fx.ctx, fx.asA, { path: change.path });
    expect(file).toMatchObject({ version: 3, body: skillFile(change.name, BEFORE) });
    expect(file.author?.displayName).toBe('one-brain');
    const reverted = await row(change.changeId);
    expect(reverted).toMatchObject({ reverted_by: revertId, revert_reason: 'feedback' });
    expect(reverted.reverted_at).not.toBeNull();
    expect(await row(revertId)).toMatchObject({ status: 'accepted', applied_version: 3 });
    const [audit] = await fx.admin.execute<{ detail: Record<string, unknown> }>(sql`
      select detail from audit_events where action = 'loop.revert' and resource_id = ${change.changeId}`);
    expect(audit?.detail).toEqual({
      improvementId: change.changeId,
      nodeId: change.nodeId,
      version: 3,
      reason: 'feedback',
    });
    expect(await tick()).toBe(0);
  });

  it('drops the revert of a skill the skill check does not support, and hands the change to the derived fix (task 191)', async () => {
    const change = await skillChange();
    await twoReaders(change);
    await tick();
    const revertId = (await row(change.changeId)).reverted_by as string;
    await fx.addSource(`user: the ${change.name} skill says April now.`);
    fx.provider.script([{ answer: { supported: false, confidence: 0.9, reason: 'checked' } }]);
    expect(await gateImprovement(fx.deps, fx.kenso, revertId)).toBe('dropped');
    expect(await row(revertId)).toMatchObject({ status: 'dropped', drop_reason: 'skill_check' });
    expect(await row(change.changeId)).toMatchObject(handed(change));
    expect((await getFile(fx.ctx, fx.asA, { path: change.path })).version).toBe(2);
    // Not reverted again; the derived fix takes its claims out.
    expect(await tick()).toBe(0);
    expect((await row(change.changeId)).reverted_by).toBe(change.changeId);
    expect(await fixJobFor(change)).toEqual([...change.memories].sort());
  });

  it('makes the revert again when a newer loop proposal superseded it while it waited', async () => {
    const change = await skillChange();
    await twoReaders(change);
    await tick();
    const first = (await row(change.changeId)).reverted_by as string;
    // As createLoopImprovement replaces the loop's open proposal on the node.
    await fx.admin.execute(sql`update improvements set status = 'superseded' where id = ${first}`);
    expect(await tick()).toBe(0);
    const second = (await row(change.changeId)).reverted_by as string;
    expect(second).not.toBe(first);
    expect(await row(second)).toMatchObject({ status: 'deferred', origin: 'revert' });
    await fx.admin.execute(sql`update improvements set status = 'superseded' where id = ${second}`);
    // Not while an admin keeps the loop off the file: settleProposals would supersede it each tick.
    await fx.admin.execute(sql`
      insert into loop_locks (workspace_id, node_id, locked_by)
      values (${fx.kenso}, ${change.nodeId}, ${fx.adminId})`);
    expect(await tick()).toBe(0);
    expect((await row(change.changeId)).reverted_by).toBe(second);
    await fx.admin.execute(sql`delete from loop_locks where node_id = ${change.nodeId}`);
  });

  it('makes a waiting revert again from the new version when someone wrote the file meanwhile', async () => {
    const change = await applied({ path: `me/revert-${++serial}.md`, as: fx.asA }, fx.a);
    await twoReaders(change);
    await tick();
    const first = (await row(change.changeId)).reverted_by as string;
    await putFile(fx.ctx, fx.asA, {
      path: change.path,
      body: `${AFTER}\nSee the handbook.\n`,
      baseVersion: 2,
    });
    expect(await gateImprovement(fx.deps, fx.kenso, first)).toBe('skipped');
    expect(await row(first)).toMatchObject({ status: 'superseded' });
    expect(await tick()).toBe(0);
    const second = (await row(change.changeId)).reverted_by as string;
    expect(second).not.toBe(first);
    expect(await gateImprovement(fx.deps, fx.kenso, second)).toBe('applied');
    const file = await getFile(fx.ctx, fx.asA, { path: change.path });
    expect(file).toMatchObject({ version: 4, body: `${BEFORE}\nSee the handbook.\n` });
    expect((await row(change.changeId)).reverted_at).not.toBeNull();
  });

  it("reverts the loop's change to a person's private file through the private gate", async () => {
    const change = await applied({ path: `me/revert-${++serial}.md`, as: fx.asA }, fx.a);
    expect(await row(change.changeId)).toMatchObject({ status: 'accepted', applied_version: 2 });
    await twoReaders(change);
    expect(await tick()).toBe(0);
    const revertId = (await row(change.changeId)).reverted_by as string;
    const revert = await fx.one<{ status: string; private_to: string | null }>(
      sql`select status, private_to from improvements where id = ${revertId}`,
    );
    expect(revert).toEqual({ status: 'deferred', private_to: fx.a });
    const calls = fx.provider.calls.length;
    expect(await gateImprovement(fx.deps, fx.kenso, revertId)).toBe('applied');
    expect(fx.provider.calls).toHaveLength(calls); // the private gate calls no model
    const file = await getFile(fx.ctx, fx.asA, { path: change.path });
    expect(file).toMatchObject({ version: 3, body: BEFORE });
    expect(await row(change.changeId)).toMatchObject({ revert_reason: 'feedback' });
    expect((await row(change.changeId)).reverted_at).not.toBeNull();
  });

  it("drops the revert of a private change once its file is no longer in its owner's space", async () => {
    const change = await applied({ path: `me/revert-${++serial}.md`, as: fx.asA }, fx.a);
    await twoReaders(change);
    await tick();
    const revertId = (await row(change.changeId)).reverted_by as string;
    // Its owner is someone else now: a private memory folds only into its owner's own file.
    await fx.admin.execute(
      sql`update nodes set owner_principal_id = ${fx.b} where id = ${change.nodeId}`,
    );
    expect(await gateImprovement(fx.deps, fx.kenso, revertId)).toBe('dropped');
    expect(await row(revertId)).toMatchObject({ status: 'dropped', drop_reason: 'writers' });
    // Handed to the derived fix (task 191), whose own gate decides what it may write there.
    expect(await row(change.changeId)).toMatchObject(handed(change));
  });

  it('deletes a file the loop created when nobody wrote it since, as a person deletes one, and a person can bring it back', async () => {
    const change = await created();
    await twoReaders(change);
    const sent = fx.sent.length;
    expect(await tick()).toBe(1);
    await expect(getFile(fx.ctx, fx.asA, { path: change.path })).rejects.toThrow();
    const original = await row(change.changeId);
    expect(original).toMatchObject({ reverted_by: change.changeId, revert_reason: 'feedback' });
    expect(original.reverted_at).not.toBeNull();
    const [audit] = await fx.admin.execute<{ detail: Record<string, unknown> }>(sql`
      select detail from audit_events where action = 'loop.revert' and resource_id = ${change.changeId}`);
    expect(audit?.detail).toEqual({
      improvementId: change.changeId,
      nodeId: change.nodeId,
      deleted: true,
      reason: 'feedback',
    });
    // Its chunks go: the job for the version it held, which the worker finds deleted.
    const version = await fx.one<{ id: string }>(
      sql`select id from file_versions where node_id = ${change.nodeId} and version = 1`,
    );
    expect(fx.sent.slice(sent).map((job) => job.data.ownerId)).toContain(version.id);
    // In the deleted items, with its history: a@test brings it back.
    const listed = await listDeleted(fx.ctx, fx.asA, { under: 'clients/acme' });
    expect(listed.data.map((item) => item.id)).toContain(change.nodeId);
    await restoreNode(fx.ctx, fx.asA, { id: change.nodeId });
    expect(await getFile(fx.ctx, fx.asA, { path: change.path })).toMatchObject({
      version: 1,
      body: CREATED,
    });
    expect(await tick()).toBe(0);
  });

  it('deletes a SKILL.md the loop created, and its folder is a plain folder again', async () => {
    const name = `onboard-${++serial}`;
    const agent = await fx.agentId();
    // As applyNewSkill makes a skill: a folder, and its SKILL.md at version 0, both one-brain's.
    const { id: folderId } = await fx.one<{ id: string }>(sql`
      insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id, visibility, access, write_policy)
      select workspace_id, id, 'folder', ${name}, ${`clients/acme/${name}`}, ancestors || id, ${agent}, 'workspace', 'open', 'inherit'
      from nodes where id = ${fx.folderId}
      returning id`);
    const { id: nodeId } = await fx.one<{ id: string }>(sql`
      insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id, visibility, current_version)
      select workspace_id, id, 'file', 'SKILL.md', ${`clients/acme/${name}/SKILL.md`}, ancestors || id, ${agent}, 'workspace', 0
      from nodes where id = ${folderId}
      returning id`);
    const memories = [
      await addMemory(fx, `Onboarding starts with a call (${serial}a).`),
      await addMemory(fx, `Send the onboarding pack after the call (${serial}b).`),
    ];
    const body = skillFile(name, '# Onboarding\n\nCall first, then send the pack.\n');
    const changeId = await withLoop(fx.deps.db, fx.kenso, async (tx, agentId) => {
      const made = await createLoopImprovement(tx, fx.deps, agentId, {
        nodeId,
        baseVersion: 0,
        title: `Create the ${name} skill`,
        why: 'Two memories about onboarding',
        newBody: body,
        memoryIds: memories,
        privateTo: null,
        edits: [{ op: 'insert', afterHeading: '', text: body.trim(), memories }],
        detail: { kind: 'new-skill' },
      });
      const result = await applyGated(tx, fx.deps, agentId, made.improvementId);
      if (!result.applied) throw new Error(`not applied: ${result.reason}`);
      return made.improvementId;
    });
    const kind = async () =>
      (await fx.one<{ kind: string }>(sql`select kind::text from nodes where id = ${folderId}`))
        .kind;
    expect(await kind()).toBe('skill');
    await twoReaders({ memories });
    expect(await tick()).toBe(1);
    const gone = await fx.one<{ deleted: boolean }>(
      sql`select deleted_at is not null as deleted from nodes where id = ${nodeId}`,
    );
    expect(gone.deleted).toBe(true);
    expect(await kind()).toBe('folder');
    expect(await row(changeId)).toMatchObject({ reverted_by: changeId, revert_reason: 'feedback' });
  });

  it('leaves a file the loop created that someone wrote since, and hands its claims to the derived fix', async () => {
    const change = await created();
    await putFile(fx.ctx, fx.asA, {
      path: change.path,
      body: `${CREATED}\nSee the handbook.\n`,
      baseVersion: 1,
    });
    await twoReaders(change);
    expect(await tick()).toBe(0);
    expect((await getFile(fx.ctx, fx.asA, { path: change.path })).version).toBe(2);
    expect(await row(change.changeId)).toMatchObject({
      reverted_by: change.changeId,
      reverted_at: null,
      revert_reason: 'feedback',
    });
    expect(await tick()).toBe(0);
    await fixDerived(fx.deps, await fx.state());
    const jobs = fx.sent
      .map((job) => job.data as unknown as DraftJob)
      .filter((job) => job.kind === 'fix' && job.nodeId === change.nodeId);
    expect(jobs).toHaveLength(1);
    expect([...(jobs[0]?.memoryIds ?? [])].sort()).toEqual([...change.memories].sort());
  });
});

describe('a revert that restores a claim the derived fix took out (tasks 162, 175)', () => {
  /** A loop change from `from` to `to` on version `base`, citing `memories`, applied through applyGated. */
  const change = (nodeId: string, base: number, from: string, to: string, memories: string[]) =>
    withLoop(fx.deps.db, fx.kenso, async (tx, agentId) => {
      const made = await createLoopImprovement(tx, fx.deps, agentId, {
        nodeId,
        baseVersion: base,
        title: `Move the renewal to ${to}`,
        why: `Two memories say ${to}`,
        newBody: `# Acme\n\nRenewal is in ${to}.\n\nAcme pays by invoice.\n`,
        memoryIds: memories,
        privateTo: null,
        edits: [
          {
            op: 'replace',
            find: `Renewal is in ${from}.`,
            with: `Renewal is in ${to}.`,
            memories,
          },
        ],
        detail: { kind: 'edit' },
      });
      const result = await applyGated(tx, fx.deps, agentId, made.improvementId);
      if (!result.applied) throw new Error(`not applied: ${result.reason}`);
      return made.improvementId;
    });

  it('sends the derived fix for the file again, which takes the forgotten claim out', async () => {
    const path = `clients/acme/restored-${++serial}.md`;
    const nodeId = await addFile(
      fx,
      path,
      '# Acme\n\nRenewal is in May.\n\nAcme pays by invoice.\n',
    );
    const march = [
      await addMemory(fx, `Acme renews in March (${serial}a).`),
      await addMemory(fx, `The Acme renewal moved to March (${serial}b).`),
    ];
    const april = [
      await addMemory(fx, `Acme renews in April (${serial}c).`),
      await addMemory(fx, `The Acme renewal moved to April (${serial}d).`),
    ];
    await change(nodeId, 1, 'May', 'March', march);
    const later = await change(nodeId, 2, 'March', 'April', april);
    const body = async () => (await getFile(fx.ctx, fx.asA, { path })).body;
    const fixJobs = () =>
      fx.sent
        .map((job) => job.data as unknown as DraftJob)
        .filter((job) => job.kind === 'fix' && job.nodeId === nodeId);
    const fixTick = async () => fixDerived(fx.deps, await fx.state());

    // A person forgot both March memories. The file says April now: the fix finds nothing to take
    // out, and the March rows are handled.
    for (const id of march) {
      await fx.admin.execute(sql`update memories set status = 'retired' where id = ${id}`);
    }
    await fixTick();
    expect(fixJobs()).toHaveLength(1);
    expect([...(fixJobs()[0]?.memoryIds ?? [])].sort()).toEqual([...march].sort());
    fx.provider.script([{ answer: { change: false, edits: [] } }]);
    await runDraft(fx.deps, fixJobs()[0] as DraftJob);
    expect(await body()).toBe('# Acme\n\nRenewal is in April.\n\nAcme pays by invoice.\n');
    await fixTick();
    expect(fixJobs()).toHaveLength(1);

    // Two readers mark the April memories wrong: the revert brings the March text back.
    await twoReaders({ memories: april });
    await tick();
    expect((await row(later)).reverted_at).not.toBeNull();
    expect(await body()).toBe('# Acme\n\nRenewal is in March.\n\nAcme pays by invoice.\n');

    // The derived fix checks the restored text again and takes the claim out.
    await fixTick();
    expect(fixJobs()).toHaveLength(2);
    const again = fixJobs()[1] as DraftJob;
    expect([...again.memoryIds].sort()).toEqual([...march].sort());
    fx.provider.script([
      {
        answer: {
          change: true,
          title: 'Take out the renewal month',
          why: 'The memories behind it were forgotten',
          edits: [{ find: 'Renewal is in March.\n\n', with: '', corrections: [1, 2] }],
        },
      },
    ]);
    await runDraft(fx.deps, again);
    expect(await body()).toBe('# Acme\n\nAcme pays by invoice.\n');
    await fixTick();
    expect(fixJobs()).toHaveLength(2);
  });

  it("sends the derived fix again for a memory made private, not for one back in the readers' reach", async () => {
    // Only this test's changes are due: restricted evidence is read one page of changes a tick.
    await fx.admin.execute(sql`
      update memory_targets set fixed_at = now() where workspace_id = ${fx.kenso} and fixed_at is null`);
    const path = `clients/acme/moved-${++serial}.md`;
    const nodeId = await addFile(
      fx,
      path,
      '# Acme\n\nRenewal is in May.\n\nAcme pays by invoice.\n',
    );
    const march = [
      await addMemory(fx, `Acme renews in March (${serial}a).`),
      await addMemory(fx, `The Acme renewal moved to March (${serial}b).`),
    ];
    const april = [
      await addMemory(fx, `Acme renews in April (${serial}c).`),
      await addMemory(fx, `The Acme renewal moved to April (${serial}d).`),
    ];
    await change(nodeId, 1, 'May', 'March', march);
    const later = await change(nodeId, 2, 'March', 'April', april);
    const body = async () => (await getFile(fx.ctx, fx.asA, { path })).body;
    const fixJobs = () =>
      fx.sent
        .map((job) => job.data as unknown as DraftJob)
        .filter((job) => job.kind === 'fix' && job.nodeId === nodeId);
    const fixTick = async () => fixDerived(fx.deps, await fx.state());
    const fixedAt = async (memoryId: string) =>
      (
        await fx.one<{ fixed_at: Date | null }>(
          sql`select fixed_at from memory_targets where memory_id = ${memoryId} and node_id = ${nodeId}`,
        )
      ).fixed_at;
    const [secret, back] = march as [string, string];
    await fixTick();
    expect(fixJobs()).toHaveLength(0);

    // a@test makes both March memories private: the file's readers may no longer read them. The
    // file says April now: the fix finds nothing to take out, and the March rows are handled.
    for (const id of march) {
      await fx.admin.execute(
        sql`update memories set folder_node_id = null, owner_principal_id = ${fx.a} where id = ${id}`,
      );
    }
    await fixTick();
    expect(fixJobs()).toHaveLength(1);
    expect([...(fixJobs()[0]?.memoryIds ?? [])].sort()).toEqual([...march].sort());
    fx.provider.script([{ answer: { change: false, edits: [] } }]);
    await runDraft(fx.deps, fixJobs()[0] as DraftJob);
    await fixTick();
    expect(fixJobs()).toHaveLength(1);
    // The second goes back to clients/acme: live and in the readers' reach again.
    await fx.admin.execute(
      sql`update memories set folder_node_id = ${fx.folderId}, owner_principal_id = null where id = ${back}`,
    );

    // Two readers mark the April memories wrong: the revert brings the March text back.
    await twoReaders({ memories: april });
    await tick();
    expect((await row(later)).reverted_at).not.toBeNull();
    expect(await body()).toBe('# Acme\n\nRenewal is in March.\n\nAcme pays by invoice.\n');

    // The private memory's row is open again and the derived fix checks the restored text for it;
    // the memory back in reach stays handled.
    expect(await fixedAt(secret)).toBeNull();
    expect(await fixedAt(back)).not.toBeNull();
    await fixTick();
    expect(fixJobs()).toHaveLength(2);
    expect(fixJobs()[1]?.memoryIds).toEqual([secret]);
  });
});

describe('the scan (task 187)', () => {
  it('reads only the marks since its last scan of the workspace, and the whole 90 days once a day', async () => {
    await tick(); // the last scan, with nothing left due behind
    const change = await applied();
    await fx.admin.execute(sql`
      update improvements set decided_at = now() - interval '3 hours' where id = ${change.changeId}`);
    // Two readers' marks from two hours ago: after the change, and before the last scan and its
    // hour of overlap (an event is written with its transaction's start time). That scan read
    // them, so the next one does not read them again.
    await twoReaders(change, 120);
    expect(await tick()).toBe(0);
    expect((await row(change.changeId)).reverted_by).toBeNull();
    // A day on, the scan reads the whole window again.
    const later = fx.deps.now().getTime() + 86_400_000 + 60_000;
    expect(await revertChanges({ ...fx.deps, now: () => new Date(later) }, await fx.state())).toBe(
      1,
    );
    expect(await row(change.changeId)).toMatchObject({ revert_reason: 'feedback' });
  });

  it('reads a mark made after its last scan, then counts every mark of the window on that change', async () => {
    await tick();
    const change = await applied();
    await fx.admin.execute(sql`
      update improvements set decided_at = now() - interval '100 days' where id = ${change.changeId}`);
    await signal(change.memories[0] as string, 'feedback_wrong', 30 * 1440, fx.a);
    expect(await tick()).toBe(0);
    // b@test marks the other one now: the change is read again, with a@test's mark of 30 days ago.
    await signal(change.memories[1] as string, 'feedback_wrong', 0, fx.b);
    expect(await tick()).toBe(1);
  });
});

describe('a memory at tier 6 (D7, task 209)', () => {
  const MAY = '# Acme\n\nRenewal is in May.\n\nAcme pays by invoice.\n';
  const APRIL = '# Acme\n\nRenewal is in April.\n\nAcme pays by invoice.\n';

  /** A file at version 1 and the loop's change from May to April citing two memories, deferred. */
  async function proposed() {
    const path = `clients/acme/tier6-${++serial}.md`;
    const nodeId = await addFile(fx, path, MAY);
    const memories = [
      await addMemory(fx, `Acme renews in April (${serial}a).`),
      await addMemory(fx, `The Acme renewal moved to April (${serial}b).`),
    ];
    const made = await withLoop(fx.deps.db, fx.kenso, (tx, agentId) =>
      createLoopImprovement(tx, fx.deps, agentId, {
        nodeId,
        baseVersion: 1,
        title: 'Move the renewal to April',
        why: 'Two memories say April',
        newBody: APRIL,
        memoryIds: memories,
        privateTo: null,
        edits: [
          { op: 'replace', find: 'Renewal is in May.', with: 'Renewal is in April.', memories },
        ],
        detail: { kind: 'edit' },
      }),
    );
    return { path, nodeId, memories, changeId: made.improvementId };
  }
  const apply = (id: string) =>
    withLoop(fx.deps.db, fx.kenso, (tx, agentId) => applyGated(tx, fx.deps, agentId, id));
  /** Still live: the instruction scan, or a source delete, can leave a memory at tier 6. */
  const untrusted = (id: string) =>
    fx.admin.execute(sql`update memories set source_tier = 6 where id = ${id}`);
  const fixedAt = async (memoryId: string, nodeId: string) =>
    (
      await fx.one<{ fixed_at: Date | null }>(
        sql`select fixed_at from memory_targets where memory_id = ${memoryId} and node_id = ${nodeId}`,
      )
    ).fixed_at;

  it("is never applied: the gate's apply refuses a change whose memory fell to tier 6 after its gate read it", async () => {
    const change = await proposed();
    // It falls to tier 6 while the verifier reads the change.
    await untrusted(change.memories[0] as string);
    expect(await apply(change.changeId)).toMatchObject({ applied: false, reason: 'evidence' });
    expect(await getFile(fx.ctx, fx.asA, { path: change.path })).toMatchObject({
      version: 1,
      body: MAY,
    });
  });

  it("does not come back through a restore once the derived fix took it out: an agent's restore is refused, a person's opens its row again", async () => {
    const change = await proposed();
    const [untrustedId] = change.memories as [string, string];
    expect(await apply(change.changeId)).toMatchObject({ applied: true, version: 2 });
    await untrusted(untrustedId);
    expect(await fixJobFor(change)).toEqual([untrustedId]);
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
    const job: DraftJob = {
      workspaceId: fx.kenso,
      kind: 'fix',
      nodeId: change.nodeId,
      privateTo: null,
      memoryIds: [untrustedId],
    };
    await runDraft(fx.deps, job);
    expect(await getFile(fx.ctx, fx.asA, { path: change.path })).toMatchObject({
      version: 3,
      body: '# Acme\n\nAcme pays by invoice.\n',
    });
    expect(await fixedAt(untrustedId, change.nodeId)).not.toBeNull();
    expect(await fixJobFor(change)).toBeUndefined();

    // An agent key of a@test, which may restore a file in clients/acme (set to direct above).
    const { id: agentId } = await fx.one<{ id: string }>(sql`
      insert into principals (kind, display_name, workspace_id, owner_kind, owner_principal_id)
      values ('agent', ${`a-claude-${++serial}`}, ${fx.kenso}, 'user', ${fx.a}) returning id`);
    const agent = testCaller({
      principalId: agentId,
      kind: 'agent',
      displayName: 'a-claude',
      email: null,
      workspaceId: fx.kenso,
      workspaceSlug: 'kenso',
      role: 'editor',
      ownerPrincipalId: fx.a,
      actsAs: fx.a,
    });
    await expect(
      restoreFile(fx.ctx, agent, { path: change.path, version: 2 }),
    ).rejects.toMatchObject({ code: 'outdated', extra: { path: change.path } });
    expect((await getFile(fx.ctx, fx.asA, { path: change.path })).version).toBe(3);
    expect(await fixedAt(untrustedId, change.nodeId)).not.toBeNull();

    // A person's restore in the web app brings the claim back, and the derived fix checks it again.
    expect(await restoreFile(fx.ctx, fx.asA, { path: change.path, version: 2 })).toMatchObject({
      version: 4,
      body: APRIL,
    });
    expect(await fixedAt(untrustedId, change.nodeId)).toBeNull();
    expect(await fixJobFor(change)).toEqual([untrustedId]);
  });
});
