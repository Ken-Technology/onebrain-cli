import { randomBytes } from 'node:crypto';
import { withLoop } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { getFile } from '../../src/files/get.ts';
import { putFile } from '../../src/files/put.ts';
import { acceptImprovement } from '../../src/improvements/accept.ts';
import { dismissImprovement } from '../../src/improvements/dismiss.ts';
import { getImprovement } from '../../src/improvements/get.ts';
import { listImprovements } from '../../src/improvements/list.ts';
import { runDraft } from '../../src/loop/propose/draft.ts';
import { queuePrivateDrafts } from '../../src/loop/tick/draft-private.ts';
import { supersede } from '../../src/loop/tick/lifecycle.ts';
import { forget } from '../../src/memories/forget.ts';
import { getMemory } from '../../src/memories/get.ts';
import { recordingDb } from './helpers.ts';
import { OVERVIEW, type PrivateFixture, privateFixture } from './private-fixture.ts';

const A_TEXTS = [
  'Acme renews in April, their CFO told me.',
  'Acme pays by invoice only.',
  'Dana handles renewals at Acme.',
];
const B_TEXTS = [
  'Acme asked me for a discount.',
  'Acme may churn next year.',
  'Acme dislikes long calls.',
];
const SHARED_TEXTS = [
  'The Acme kickoff was in January.',
  'Acme has 40 seats.',
  'Acme uses the EU region.',
];

let fx: PrivateFixture;
let mine: string[];
let theirs: string[];
let shared: string[];
/** A's and B's own private files, me/acme.md: the only files their private memories fold into (S-tier D4). */
let aFile: string;
let bFile: string;
/** A file in the private space (me/) of `caller`, at version 1. Answers its node id. */
const ownFile = async (caller: PrivateFixture['asA'], path: string) => {
  await putFile(fx.ctx, caller, { path, body: '# Acme\nRenewal is in March.', baseVersion: 0 });
  return (
    await fx.one<{ id: string }>(sql`
      select id from nodes where path = ${path} and owner_principal_id = ${caller.actsAs} and deleted_at is null`)
  ).id;
};
beforeAll(async () => {
  fx = await privateFixture();
  mine = await Promise.all(A_TEXTS.map((text) => fx.memory(text, fx.a)));
  theirs = await Promise.all(B_TEXTS.map((text) => fx.memory(text, fx.b)));
  shared = await Promise.all(SHARED_TEXTS.map((text) => fx.memory(text, null)));
  aFile = await ownFile(fx.asA, 'me/acme.md');
  bFile = await ownFile(fx.asB, 'me/acme.md');
});
afterAll(() => fx?.close());
beforeEach(() => fx.reset());

type Sent = { name: string; data: Record<string, unknown>; options?: { singletonKey?: string } };
const jobs = () => (fx.sent as Sent[]).filter((job) => job.name === 'loop-propose');
const tick = async () => queuePrivateDrafts(fx.deps, await fx.state());
const waitAll = async (ids: string[], node = fx.overview) => {
  for (const [i, id] of ids.entries()) await fx.wait(id, node, { score: 0.9 - i * 0.1 });
};

describe('queuePrivateDrafts', () => {
  it("never drafts a private memory into a shared file, only into its owner's me/", async () => {
    await waitAll(mine); // on fx.overview, a shared file A reads
    expect(await tick()).toBe(0);
    await waitAll(mine, aFile);
    expect(await tick()).toBe(1);
    expect(jobs().at(-1)?.data).toMatchObject({ nodeId: aFile, privateTo: fx.a });
  });

  it("queues one draft per file and owner from that owner's private memories only", async () => {
    await waitAll(mine, aFile);
    await waitAll(theirs, bFile);
    await waitAll(shared);
    expect(await tick()).toBe(2);
    const byOwner = new Map(jobs().map((job) => [job.data.privateTo, job]));
    expect(byOwner.get(fx.a)).toMatchObject({
      data: {
        workspaceId: fx.kenso,
        kind: 'edit',
        nodeId: aFile,
        privateTo: fx.a,
        memoryIds: mine,
      },
      options: { singletonKey: `edit:${aFile}:${fx.a}` },
    });
    expect(byOwner.get(fx.b)?.data).toMatchObject({ nodeId: bFile, memoryIds: theirs });
    expect(
      jobs()
        .flatMap((job) => job.data.memoryIds as string[])
        .filter((id) => shared.includes(id)),
    ).toEqual([]);
  });

  it('waits for three, or for one that has waited seven days since its row was made', async () => {
    await waitAll(mine.slice(0, 2), aFile);
    expect(await tick()).toBe(0);
    // Old by updated_at only: the seven days run from created_at, as in task 12's selection.
    await fx.admin.execute(
      sql`update memory_targets set updated_at = now() - interval '8 days' where node_id = ${aFile}`,
    );
    expect(await tick()).toBe(0);
    await fx.wait(mine[0] as string, aFile, { ageDays: 8 });
    await fx.admin.execute(
      sql`update memory_targets set updated_at = now() where node_id = ${aFile}`,
    );
    expect(await tick()).toBe(1);
    expect(jobs()[0]?.data.memoryIds).toHaveLength(2);
  });

  it('measures the seven days from deps.now', async () => {
    await fx.wait(mine[0] as string, aFile);
    expect(await tick()).toBe(0);
    const now = fx.clock.now;
    fx.clock.now = new Date(now.getTime() + 8 * 86_400_000);
    expect(await tick()).toBe(1);
    fx.clock.now = now;
  });

  it("skips a file that is not the owner's private file, a file with no version and a deleted one", async () => {
    await waitAll(mine); // fx.overview: a shared file A reads
    await waitAll(mine, bFile); // B's private file
    expect(await tick()).toBe(0);
    await waitAll(mine, aFile);
    await fx.admin.execute(sql`update nodes set current_version = 0 where id = ${aFile}`);
    expect(await tick()).toBe(0);
    await fx.admin.execute(
      sql`update nodes set current_version = 1, deleted_at = now() where id = ${aFile}`,
    );
    expect(await tick()).toBe(0);
    await fx.admin.execute(sql`update nodes set deleted_at = null where id = ${aFile}`);
    expect(await tick()).toBe(1);
    expect(jobs()[0]?.data.nodeId).toBe(aFile);
  });

  it('keeps one live private proposal per file and owner, shared ones included', async () => {
    await waitAll(mine, aFile);
    const pending = await fx.propose(fx.other, [], { privateTo: fx.a });
    expect(await tick()).toBe(1); // a pending one on another file does not block this file
    fx.sent.length = 0;
    await fx.admin.execute(sql`update improvements set node_id = ${aFile} where id = ${pending}`);
    expect(await tick()).toBe(0);
    // Deferred, as the loop creates one now: in flight until the gate settles it.
    await fx.admin.execute(
      sql`update improvements set status = 'deferred', deferred_reason = 'gate' where id = ${pending}`,
    );
    expect(await tick()).toBe(0);
    await fx.admin.execute(
      sql`update improvements set status = 'pending', deferred_reason = null where id = ${pending}`,
    );
    await fx.admin.execute(
      sql`update improvements set private_to = null, shared_by = ${fx.a} where id = ${pending}`,
    );
    expect(await tick()).toBe(0); // shared by them and still pending
    await fx.admin.execute(sql`update improvements set shared_by = ${fx.b} where id = ${pending}`);
    expect(await tick()).toBe(1); // someone else's does not block
  });

  it("sends a job for each of the owner's due files, however many of their proposals are open (S-tier D1)", async () => {
    const aOther = await ownFile(fx.asA, 'me/contacts.md');
    await waitAll(mine, aFile);
    for (const id of mine) await fx.wait(id, aOther, { score: 0.2 });
    // More open private proposals than the old limit of 10, on clients/acme/contacts.md (from
    // before S-tier D4): no limit holds a draft back, and me/acme.md, the stronger, goes first.
    for (let i = 0; i < 11; i += 1) await fx.propose(fx.other, [], { privateTo: fx.a });
    expect(await tick()).toBe(2);
    expect(jobs().map((job) => job.data.nodeId)).toEqual([aFile, aOther]);
  });

  it('counts live memories with no folder, saved since the switch-on, and nothing else', async () => {
    await putFile(fx.ctx, fx.asA, { path: 'me/notes.md', body: 'x', baseVersion: 0 });
    const me = await fx.one<{ id: string }>(
      sql`select id from nodes where path = 'me' and owner_principal_id = ${fx.a}`,
    );
    await waitAll(mine, aFile);
    const third = mine[2] as string;
    // In a folder under me/: private too, but not a shape task 12's draft takes.
    await fx.admin.execute(
      sql`update memories set folder_node_id = ${me.id}, owner_principal_id = null where id = ${third}`,
    );
    expect(await tick()).toBe(0);
    await fx.admin.execute(
      sql`update memories set folder_node_id = null, owner_principal_id = ${fx.a} where id = ${third}`,
    );
    await fx.admin.execute(sql`update memories set valid_to = now() where id = ${third}`); // retired
    expect(await tick()).toBe(0);
    await fx.admin.execute(
      sql`update memories set valid_to = null, created_at = now() - interval '1 day' where id = ${third}`,
    ); // before the switch-on
    expect(await tick()).toBe(0);
    await fx.admin.execute(sql`update memories set created_at = now() where id = ${third}`);
    expect(await tick()).toBe(1);
    expect(jobs()[0]?.data.memoryIds).toEqual(mine);
  });

  it('is due by waiting rows only, and then carries the rows considered before the file changed', async () => {
    const [first, second, third] = mine as [string, string, string];
    await waitAll(mine, aFile);
    await fx.admin.execute(
      sql`update memory_targets set state = 'considered', considered_version = 1 where node_id = ${aFile}`,
    );
    expect(await tick()).toBe(0); // all three held at the file's version
    await fx.admin.execute(
      sql`update memory_targets set considered_version = 0 where node_id = ${aFile}`,
    );
    expect(await tick()).toBe(0); // the file has changed since, but nothing new waits
    await fx.wait(first, aFile, { ageDays: 8 });
    await fx.admin.execute(
      sql`update memory_targets set considered_version = 1 where memory_id = ${third}`,
    );
    expect(await tick()).toBe(1); // one waiting row, old enough
    // The waiting row first, then the row from before the change. The row held at this version stays out.
    expect(jobs()[0]?.data.memoryIds).toEqual([first, second]);
  });

  it('takes up rows that were set back to waiting when a stale private proposal was superseded', async () => {
    // What task 19 does to a private proposal whose file moved on: superseded, its rows waiting again.
    const stale = await fx.propose(aFile, mine, { privateTo: fx.a });
    expect(await tick()).toBe(0); // cited rows are not waiting, and the pending proposal blocks
    await fx.admin.execute(sql`update improvements set status = 'superseded' where id = ${stale}`);
    await fx.admin.execute(
      sql`update memory_targets set state = 'waiting', improvement_id = null where improvement_id = ${stale}`,
    );
    expect(await tick()).toBe(1);
    expect([...((jobs()[0]?.data.memoryIds ?? []) as string[])].sort()).toEqual([...mine].sort());
  });

  it('sends a direct job in batch mode too, and the batch never takes a private memory', async () => {
    await waitAll(mine, aFile);
    await waitAll(shared);
    await fx.admin.execute(
      sql`update loop_settings set mode = 'batch' where workspace_id = ${fx.kenso}`,
    );
    expect((await fx.state()).mode).toBe('batch');
    expect(await tick()).toBe(1);
    const { BATCH_KINDS } = await import('../../src/loop/batch-kinds.ts');
    const due = await BATCH_KINDS.draft.due(fx.deps, await fx.state());
    expect(
      due.flatMap((item) => item.draft?.memoryIds ?? []).filter((id) => mine.includes(id)),
    ).toEqual([]);
    await fx.admin.execute(
      sql`update loop_settings set mode = 'direct' where workspace_id = ${fx.kenso}`,
    );
  });

  it('takes up a superseded private proposal that cites two memories, whatever the count', async () => {
    const cited = mine.slice(0, 2);
    const stale = await fx.propose(aFile, cited, { privateTo: fx.a });
    expect(await tick()).toBe(0);
    const citations = cited.map((ref) => ({ kind: 'memory' as const, ref }));
    const done = await withLoop(fx.deps.db, fx.kenso, (tx) =>
      supersede(tx, fx.kenso, { id: stale, node_id: aFile, citations }),
    );
    expect(done).toBe(true);
    expect(await tick()).toBe(1);
    expect([...((jobs()[0]?.data.memoryIds ?? []) as string[])].sort()).toEqual([...cited].sort());
  });

  it('takes up rows that waited from before the loop was switched off and on again', async () => {
    await waitAll(mine, aFile);
    // A later switch-on: enabled_at moves past the memories, the first switch-on stays where it was.
    const state = { ...(await fx.state()), enabledAt: new Date(Date.now() + 60_000) };
    expect(await queuePrivateDrafts(fx.deps, state)).toBe(1);
    expect(jobs()[0]?.data.memoryIds).toEqual(mine);
  });

  it('takes memories from before the first switch-on once they are checked since, and not one never checked (DEV-17070)', async () => {
    const { firstEnabledAt } = await fx.state();
    const before = new Date(firstEnabledAt.getTime() - 30 * 86_400_000).toISOString();
    // A's agent's saves from 30 days before the first switch-on: tier 4, waiting for their check.
    const old: string[] = [];
    for (const text of ['Acme renews in May.', 'Acme pays yearly.', 'Acme has a new CFO.']) {
      old.push(await fx.memory(text, fx.a));
    }
    const unchecked = await fx.memory('Acme prefers email.', fx.a); // as old, and never checked
    await fx.admin.execute(sql`
      update memories set source_tier = 4, verify_state = 'waiting', created_at = ${before}::timestamptz
      where id = any (${`{${old.join(',')}}`}::uuid[])`);
    await fx.admin.execute(
      sql`update memories set created_at = ${before}::timestamptz where id = ${unchecked}`,
    );
    await waitAll(old, aFile);
    await fx.wait(unchecked, aFile, { score: 0.1 });
    expect(await tick()).toBe(0);
    await fx.admin.execute(sql`
      update memories set verify_state = 'supported', verified_at = now()
      where id = any (${`{${old.join(',')}}`}::uuid[])`);
    expect(await tick()).toBe(1);
    expect(jobs()[0]?.data).toMatchObject({ nodeId: aFile, privateTo: fx.a, memoryIds: old });
  });
});

const audit = (action: string, id: string) =>
  fx.sql`select actor_principal_id, detail from audit_events where action = ${action} and resource_id = ${id} order by seq`;
const version = async (path = OVERVIEW) =>
  Number(
    (
      await fx.one<{ v: number }>(
        sql`select current_version as v from nodes where path = ${path} and deleted_at is null`,
      )
    ).v,
  );
const listed = async (caller: typeof fx.asA) =>
  (await listImprovements(fx.ctx, caller, {})).data.map((item) => item.id);
const setPolicy = (policy: 'direct' | 'inherit') =>
  fx.admin.execute(sql`update nodes set write_policy = ${policy} where path = 'clients/acme'`);

describe('accepting a private proposal', () => {
  it('in a review folder: it becomes an ordinary pending proposal, and the memories stay private', async () => {
    const id = await fx.propose(fx.overview, mine, { privateTo: fx.a });
    const result = await acceptImprovement(fx.ctx, fx.asA, { id });
    expect(result.file).toBeNull();
    expect(result.improvement).toMatchObject({ id, status: 'pending', decidedBy: null });
    expect(await fx.row(id)).toMatchObject({
      status: 'pending',
      private_to: null,
      shared_by: fx.a,
    });
    expect(await version()).toBe(1);
    // Now the file's reviewers see it, with the ids of memories they cannot read.
    for (const caller of [fx.asAdmin, fx.asB]) {
      expect(await listed(caller)).toContain(id);
      const detail = await getImprovement(fx.ctx, caller, { id });
      expect(detail.citations.map((c) => c.ref).sort()).toEqual([...mine].sort());
      for (const memoryId of mine) {
        await expect(getMemory(fx.ctx, caller, { id: memoryId })).rejects.toMatchObject({
          code: 'not_found',
        });
      }
    }
    expect((await getMemory(fx.ctx, fx.asA, { id: mine[0] as string })).text).toBe(A_TEXTS[0]);
    expect((await audit('improvement.share', id)).map((row) => ({ ...row }))).toEqual([
      { actor_principal_id: fx.a, detail: { nodeId: fx.overview, memories: 3 } },
    ]);
    expect(await audit('improvement.accept', id)).toHaveLength(0);
  });

  it("once shared it is core's to accept: a reviewer accepts it and still cannot read the memory", async () => {
    const own = [await fx.memory('Acme named v a second contact.', fx.v)];
    const id = await fx.propose(fx.other, own, { privateTo: fx.v });
    const before = await version('clients/acme/contacts.md');
    expect((await acceptImprovement(fx.ctx, fx.asV, { id })).file).toBeNull();
    const result = await acceptImprovement(fx.ctx, fx.asA, { id });
    expect(result.file).toMatchObject({ path: 'clients/acme/contacts.md', version: before + 1 });
    expect(result.improvement).toMatchObject({ status: 'accepted', decidedBy: { id: fx.a } });
    expect(await fx.row(id)).toMatchObject({
      status: 'accepted',
      private_to: null,
      shared_by: fx.v,
    });
    await expect(getMemory(fx.ctx, fx.asA, { id: own[0] as string })).rejects.toMatchObject({
      code: 'not_found',
    });
  });

  it('in a direct folder the owner may write: shared and applied in one transaction', async () => {
    await setPolicy('direct');
    const id = await fx.propose(fx.other, mine, { privateTo: fx.a });
    const before = await version('clients/acme/contacts.md');
    const result = await acceptImprovement(fx.ctx, fx.asA, { id });
    expect(result.file).toMatchObject({
      version: before + 1,
      body: '# Acme\nRenewal is in April.',
    });
    expect(result.improvement).toMatchObject({ status: 'accepted', decidedBy: { id: fx.a } });
    expect(await fx.row(id)).toMatchObject({
      status: 'accepted',
      private_to: null,
      shared_by: fx.a,
    });
    expect(await audit('improvement.share', id)).toHaveLength(1);
    expect(await audit('improvement.accept', id)).toHaveLength(1);
  });

  // Loop task 50, from the third review: the hook recorded improvement.share (the audit lock)
  // before core's accept locked the cited memories in settle_improvement, while merge, forget and
  // a source's delete take memories first and the audit lock last.
  it('in a direct folder the owner may write: the cited memories are locked in id order before the first audit event', async () => {
    await setPolicy('direct');
    const own = [
      await fx.memory('Acme moved the renewal call to Monday.', fx.a),
      await fx.memory('Acme wants the renewal quote by Friday.', fx.a),
    ];
    const id = await fx.propose(fx.other, own, { privateTo: fx.a });
    const { db, statements } = recordingDb(fx.ctx.db);
    const result = await acceptImprovement({ ...fx.ctx, db }, fx.asA, { id });
    expect(result.improvement).toMatchObject({ status: 'accepted' });
    const locked = statements.findIndex(
      (st) =>
        /from memories .* order by id for update$/.test(st.sql) &&
        own.every((memoryId) => String(st.params[1]).includes(memoryId)),
    );
    const audited = statements.findIndex((st) => st.sql === 'insert into audit_events');
    expect(locked).toBeGreaterThanOrEqual(0);
    expect(audited).toBeGreaterThan(locked);
    // After the file and the proposal, as before.
    expect(locked).toBeGreaterThan(
      statements.findIndex((st) => /from improvements where id = .* for update$/.test(st.sql)),
    );
  });

  it('in a direct folder the owner only reads: it stays pending for the reviewers', async () => {
    await setPolicy('direct');
    const own = [await fx.memory('Acme asked v for a new contact.', fx.v)];
    const id = await fx.propose(fx.other, own, { privateTo: fx.v });
    const before = await version('clients/acme/contacts.md');
    const result = await acceptImprovement(fx.ctx, fx.asV, { id });
    expect(result).toMatchObject({ file: null, improvement: { status: 'pending' } });
    expect(await fx.row(id)).toMatchObject({
      status: 'pending',
      private_to: null,
      shared_by: fx.v,
    });
    expect(await version('clients/acme/contacts.md')).toBe(before);
    expect(await listed(fx.asAdmin)).toContain(id);
  });

  it("is private again when core's accept fails after the share", async () => {
    await setPolicy('direct');
    const id = await fx.propose(fx.other, mine, { privateTo: fx.a });
    const at = await version('clients/acme/contacts.md');
    await putFile(fx.ctx, fx.asA, {
      path: 'clients/acme/contacts.md',
      body: '# Contacts\nSomeone.',
      baseVersion: at,
    });
    await expect(acceptImprovement(fx.ctx, fx.asA, { id })).rejects.toMatchObject({
      code: 'conflict',
    });
    expect(await fx.row(id)).toMatchObject({
      status: 'pending',
      private_to: fx.a,
      shared_by: null,
    });
    expect(await audit('improvement.share', id)).toHaveLength(0);
  });

  it("is nobody else's to accept: 404 for an admin, 403 for the owner's agent, 400 once decided", async () => {
    const id = await fx.propose(fx.overview, mine, { privateTo: fx.a });
    await expect(acceptImprovement(fx.ctx, fx.asAdmin, { id })).rejects.toMatchObject({
      code: 'not_found',
    });
    await expect(acceptImprovement(fx.ctx, fx.asB, { id })).rejects.toMatchObject({
      code: 'not_found',
    });
    await expect(acceptImprovement(fx.ctx, fx.asAgentOfA, { id })).rejects.toMatchObject({
      code: 'forbidden',
    });
    expect(await fx.row(id)).toMatchObject({
      status: 'pending',
      private_to: fx.a,
      shared_by: null,
    });
    await fx.admin.execute(sql`update improvements set status = 'superseded' where id = ${id}`);
    await expect(acceptImprovement(fx.ctx, fx.asA, { id })).rejects.toMatchObject({
      code: 'invalid_request',
      message: 'The improvement is superseded',
    });
  });
});

describe('a private proposal its owner may no longer share', () => {
  // Loop task 46, from the second review of the fix wave: the hook shared the proposal before
  // core's accept checked its evidence, so its file's reviewers could read a proposal built on a
  // memory its owner had forgotten until the next tick superseded it.
  it('rests on a memory its owner forgot: 409 outdated, nothing is shared, and the reviewers never see it', async () => {
    const own = [
      await fx.memory('Acme moved the renewal to May.', fx.a),
      await fx.memory('Acme wants the May renewal invoiced early.', fx.a),
    ];
    const id = await fx.propose(fx.overview, own, { privateTo: fx.a });
    await forget(fx.ctx, fx.asA, { id: own[0] as string, reason: 'The client changed it again' });
    await expect(acceptImprovement(fx.ctx, fx.asA, { id })).rejects.toMatchObject({
      code: 'outdated',
    });
    expect(await fx.row(id)).toMatchObject({
      status: 'pending',
      private_to: fx.a,
      shared_by: null,
    });
    expect(await audit('improvement.share', id)).toHaveLength(0);
    for (const caller of [fx.asAdmin, fx.asB]) expect(await listed(caller)).not.toContain(id);
    // The same in a direct folder the owner may write: nothing shared, nothing applied.
    await setPolicy('direct');
    await expect(acceptImprovement(fx.ctx, fx.asA, { id })).rejects.toMatchObject({
      code: 'outdated',
    });
    expect(await fx.row(id)).toMatchObject({ status: 'pending', shared_by: null });
    expect(await version()).toBe(1);
  });
});

describe('the tick deciding a private proposal while its owner does', () => {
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

  // Loop task 46, from the second review of the fix wave: the accept updated the proposal and
  // took the audit lock before core locked the file, and the tick's supersede takes the file and
  // then the proposal, so the two could deadlock. And a proposal the tick superseded first was
  // refused as if the caller were not its owner (OB403, 403), where every other proposal answers
  // 409 (task 38).
  for (const [kind, policy] of [
    ['accept', 'inherit'],
    ['accept', 'direct'], // core's accept goes on after the share: it locked the file last
    ['dismiss', 'inherit'],
  ] as const) {
    it(`a ${kind} in a ${policy === 'direct' ? 'direct' : 'review'} folder that read it pending waits for the file the tick holds, then answers 409 and changes nothing`, async () => {
      await setPolicy(policy);
      const id = await fx.propose(fx.overview, mine, { privateTo: fx.a });
      let locked!: () => void;
      let go!: () => void;
      const fileLocked = new Promise<void>((resolve) => (locked = resolve));
      const proceed = new Promise<void>((resolve) => (go = resolve));
      // The tick's supersede (loop/tick/lifecycle.ts): the file, then, once the owner waits, the proposal.
      const tick = fx.admin.transaction(async (tx) => {
        await tx.execute(sql`select id from nodes where id = ${fx.overview} for update`);
        locked();
        await proceed;
        await tx.execute(
          sql`update improvements set status = 'superseded' where id = ${id} and status = 'pending'`,
        );
      });
      await fileLocked;
      const deciding = (
        kind === 'accept'
          ? acceptImprovement(fx.ctx, fx.asA, { id })
          : dismissImprovement(fx.ctx, fx.asA, { id })
      ).then(
        (value) => ({ value }),
        (error: { code?: string }) => ({ error: error.code }),
      );
      await untilWaiting(1); // the owner's request waits for the file, holding nothing of the proposal
      go();
      await tick;
      expect(await deciding).toEqual({ error: 'conflict' });
      expect(await fx.row(id)).toMatchObject({
        status: 'superseded',
        private_to: fx.a,
        shared_by: null,
        decided_by: null,
      });
      expect(await audit(`improvement.${kind === 'accept' ? 'share' : 'dismiss'}`, id)).toEqual([]);
      expect(await audit('improvement.accept', id)).toEqual([]);
      expect(await version()).toBe(1);
      // Anyone else gets what they got before: 404 for an admin, 403 for the owner's agent.
      await expect(acceptImprovement(fx.ctx, fx.asAdmin, { id })).rejects.toMatchObject({
        code: 'not_found',
      });
      await expect(dismissImprovement(fx.ctx, fx.asAgentOfA, { id })).rejects.toMatchObject({
        code: 'forbidden',
      });
    });
  }
});

describe('dismissing a private proposal', () => {
  it("is the owner's alone, also when they only read the file, and sets its memories' rows to considered", async () => {
    const own = [await fx.memory('Acme told v about a merger.', fx.v)];
    const id = await fx.propose(fx.overview, own, { privateTo: fx.v });
    await expect(dismissImprovement(fx.ctx, fx.asAdmin, { id })).rejects.toMatchObject({
      code: 'not_found',
    });
    const dismissed = await dismissImprovement(fx.ctx, fx.asV, { id });
    expect(dismissed).toMatchObject({ id, status: 'dismissed', decidedBy: { id: fx.v } });
    expect(await fx.row(id)).toMatchObject({
      status: 'dismissed',
      private_to: fx.v,
      shared_by: null,
    });
    const rows =
      await fx.sql`select state, considered_version, improvement_id from memory_targets where memory_id = ${own[0] as string}`;
    expect(rows.map((row) => ({ ...row }))).toEqual([
      { state: 'considered', considered_version: 1, improvement_id: null },
    ]);
    expect((await audit('improvement.dismiss', id)).map((row) => ({ ...row }))).toEqual([
      { actor_principal_id: fx.v, detail: { nodeId: fx.overview, private: true, memories: 1 } },
    ]);
    // Still nobody else's, and the next tick does not draft it again.
    await expect(getImprovement(fx.ctx, fx.asAdmin, { id })).rejects.toMatchObject({
      code: 'not_found',
    });
    expect((await getImprovement(fx.ctx, fx.asV, { id })).status).toBe('dismissed');
    expect(await tick()).toBe(0);
    await expect(dismissImprovement(fx.ctx, fx.asV, { id })).rejects.toMatchObject({
      code: 'invalid_request',
    });
  });

  it('leaves an ordinary proposal to core', async () => {
    const id = await fx.propose(fx.overview, shared);
    await expect(dismissImprovement(fx.ctx, fx.asV, { id })).rejects.toMatchObject({
      code: 'forbidden',
    });
    expect(await dismissImprovement(fx.ctx, fx.asA, { id })).toMatchObject({
      status: 'dismissed',
    });
    expect((await audit('improvement.dismiss', id))[0]?.detail).not.toHaveProperty('private');
  });
});

describe("a private draft through task 12's code", () => {
  // Built at run time, as apps/api/test/acceptance/02-kenso.test.ts builds its SECRET: never a literal.
  const SECRET = ['sk_live_', randomBytes(12).toString('hex')].join('');
  const DRAFT = {
    change: true,
    title: `Change the renewal month to April ${SECRET}`,
    why: '3 notes say April, see [the call](http://calls.test/1)',
    edits: [
      {
        op: 'replace',
        find: 'Renewal is in March.',
        with: 'Renewal is in April.',
        memories: [1, 2, 3],
      },
      {
        op: 'insert',
        afterHeading: '# Acme',
        text: '![chart](http://files.test/chart.png)',
        memories: [1, 2, 3],
      },
    ],
  };
  const yes = { answer: { supported: true, confidence: 0.9, reason: 'quoted' } };
  // privateFixture's endpoint carries no verifier calibration, so the gate would wait as
  // uncalibrated. These tests give it one, as loopFixture({ calibrated: true }) does.
  const calibrated = () => ({
    ...fx.deps,
    env: {
      ...fx.deps.env,
      MODEL_ENDPOINTS: fx.deps.env.MODEL_ENDPOINTS.map((entry) =>
        entry.name === 'fake'
          ? { ...entry, verifier: { precision: 0.95, items: 100, measuredAt: '2026-11-22' } }
          : entry,
      ),
    },
  });
  type Job = Parameters<typeof runDraft>[1];

  it("drafts from the owner's memories alone for their own file, and the gate applies it there", async () => {
    await waitAll(mine, aFile);
    await waitAll(theirs, bFile);
    await waitAll(shared);
    await tick();
    const job = jobs().find((sent) => sent.data.privateTo === fx.a)?.data as Job;
    expect(job.nodeId).toBe(aFile);
    fx.provider.calls.length = 0;
    fx.provider.script([{ answer: DRAFT }, yes]);
    await runDraft(calibrated(), job);

    const [row] = await fx.sql`
      select id, status, applied_version, citations from improvements
      where node_id = ${aFile} and private_to = ${fx.a} and status <> 'superseded'`;
    // Created deferred, gated by one verifier call and applied: nothing waited for the owner.
    expect(row).toMatchObject({ status: 'accepted', applied_version: 2 });
    expect(fx.provider.calls).toHaveLength(2); // the draft and the verifier
    // Task 12 cites the memories the draft used: some or all of this owner's, never anyone else's.
    const refs = ((row?.citations ?? []) as { ref: string }[]).map((c) => c.ref);
    expect(refs.length).toBeGreaterThan(0);
    expect(refs.filter((ref) => !mine.includes(ref))).toEqual([]);

    // The model was given this owner's memories and nobody else's.
    const prompt = JSON.stringify(fx.provider.calls);
    for (const text of A_TEXTS) expect(prompt).toContain(text);
    for (const text of [...B_TEXTS, ...SHARED_TEXTS]) expect(prompt).not.toContain(text);

    // What came back went through task 12's checks: no secret, no link, no image, in the
    // proposal or in the version it wrote.
    const detail = await getImprovement(fx.ctx, fx.asA, { id: row?.id as string });
    expect(detail.newBody).toContain('Renewal is in April.');
    expect(`${detail.title} ${detail.why} ${detail.newBody}`).not.toMatch(/http|sk_live_/);
    const file = await getFile(fx.ctx, fx.asA, { path: 'me/acme.md' });
    expect(file.version).toBe(2);
    expect(file.body).toContain('Renewal is in April.');
    expect(file.body).not.toMatch(/http|sk_live_/);
    await expect(
      getImprovement(fx.ctx, fx.asAdmin, { id: row?.id as string }),
    ).rejects.toMatchObject({ code: 'not_found' });
    await expect(getImprovement(fx.ctx, fx.asB, { id: row?.id as string })).rejects.toMatchObject({
      code: 'not_found',
    });
    expect((await getFile(fx.ctx, fx.asB, { path: 'me/acme.md' })).version).toBe(1); // B's own

    // The audit event holds ids and counts, and says it is private.
    const [event] =
      await fx.sql`select detail from audit_events where action = 'loop.propose' and resource_id = ${row?.id as string}`;
    expect(event?.detail).toMatchObject({ nodeId: aFile, private: true });
    expect(JSON.stringify(event?.detail)).not.toMatch(/April|Acme/);

    // The rows are settled, so the next tick queues nothing for this owner and file.
    fx.sent.length = 0;
    await tick();
    expect(jobs().filter((sent) => sent.data.privateTo === fx.a)).toEqual([]);
  });

  it('drops a private draft for a shared file as writers, even in a direct folder, with no verifier call', async () => {
    await setPolicy('direct');
    await waitAll(mine);
    // The tick sends no such job (S-tier D4); one queued before this change still comes here.
    const job: Job = {
      workspaceId: fx.kenso,
      kind: 'edit',
      nodeId: fx.overview,
      privateTo: fx.a,
      memoryIds: mine,
    };
    fx.provider.calls.length = 0;
    fx.provider.script([{ answer: DRAFT }]);
    await runDraft(calibrated(), job);

    const [row] = await fx.sql`
      select status, drop_reason from improvements
      where node_id = ${fx.overview} and private_to = ${fx.a} and status = 'dropped'`;
    expect(row).toMatchObject({ status: 'dropped', drop_reason: 'writers' });
    expect(fx.provider.calls).toHaveLength(1); // the draft alone
    expect(await version()).toBe(1);
  });
});
