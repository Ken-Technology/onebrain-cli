// Loop task 38: a pending loop proposal does not outlive the memories it cites, a superseded
// proposal on a file with no version yet frees its memories, the tick and a person cannot both
// decide one proposal, and the rebase keeps off a locked file.
import { randomUUID } from 'node:crypto';
import { withLoop } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { encryptField } from '../../src/crypto/index.ts';
import { localModelId } from '../../src/embeddings/settings.ts';
import { putFile } from '../../src/files/put.ts';
import { acceptImprovement } from '../../src/improvements/accept.ts';
import { dismissImprovement } from '../../src/improvements/dismiss.ts';
import { untargetedMemories } from '../../src/loop/cluster.ts';
import { settleProposals } from '../../src/loop/tick/lifecycle.ts';
import { forgetOrphans } from '../../src/loop/tick/orphans.ts';
import { rebaseProposal } from '../../src/loop/tick/rebase.ts';
import { forget } from '../../src/memories/forget.ts';
import { remember } from '../../src/memories/remember.ts';
import { deleteNode } from '../../src/tree/delete.ts';
import { type Fixture, lifecycleFixture } from './lifecycle-fixture.ts';

const ACME = { folder: 'clients/acme' };
const OUTDATED = {
  code: 'outdated',
  message: 'A memory this proposal rests on was corrected or forgotten',
};
let fx: Fixture;
beforeAll(async () => {
  fx = await lifecycleFixture();
}, 60_000);
afterAll(() => fx?.close());

const tick = () => settleProposals(fx.deps, fx.state);
/** What a merge that answers `corrects` does to the older memory (merge.ts), and core's forget. */
const retire = (memoryId: string) =>
  fx.seed`update memories set status = 'retired', valid_to = now() where id = ${memoryId}`;
const lock = async (path: string) => {
  await fx.seed`insert into loop_locks (workspace_id, node_id, locked_by)
                values (${fx.ws}, ${await fx.nodeId(path)}, ${fx.asAdmin.principalId})`;
};
const failure = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (error) {
    return error as { code: string; message: string };
  }
  throw new Error('Expected the call to fail');
};
const reasons = async (improvementId: string) =>
  (await fx.audits(improvementId, 'loop.supersede')).map((event) => event.detail.reason);
const decided = async (improvementId: string) =>
  (await fx.seed`select decided_by, decided_at from improvements where id = ${improvementId}`)[0];

describe('outdated: a cited memory that is no longer live', () => {
  it('supersedes a proposal whose memory a merge corrected; that row goes, the others wait again', async () => {
    const path = 'clients/acme/outdated-merge.md';
    const node = await fx.file(path);
    const cited = await fx.memories(3, ACME);
    const id = await fx.propose(path, cited);
    expect(await tick()).toBe(0);
    await retire(cited[0] as string);
    expect(await tick()).toBe(1);
    expect(await fx.statusOf(id)).toBe('superseded');
    expect(await decided(id)).toMatchObject({ decided_by: null, decided_at: null });
    expect(await fx.audits(id, 'loop.supersede')).toEqual([
      { actor_principal_id: fx.agentId, detail: { reason: 'outdated' } },
    ]);
    expect(await fx.row(cited[0] as string, node)).toBeUndefined(); // never drafted again
    for (const memoryId of cited.slice(1)) {
      expect(await fx.row(memoryId, node)).toMatchObject({
        state: 'waiting',
        improvement_id: null,
      });
    }
    expect(await tick()).toBe(0);
  });

  it("does the same after a person's forget", async () => {
    const path = 'clients/acme/outdated-forget.md';
    const node = await fx.file(path);
    const cited: string[] = [];
    for (const text of [
      'Renewal moved to April',
      'Acme confirmed April',
      'April is in the contract',
    ]) {
      cited.push((await remember(fx.ctx, fx.asA, { text, folder: 'clients/acme' })).memory.id);
    }
    const id = await fx.propose(path, cited);
    expect(await tick()).toBe(0);
    await forget(fx.ctx, fx.asA, { id: cited[1] as string, reason: 'It is May now' });
    expect(await fx.memoryStatus(cited[1] as string)).toBe('retired');
    expect(await tick()).toBe(1);
    expect(await fx.statusOf(id)).toBe('superseded');
    expect(await reasons(id)).toEqual(['outdated']);
    expect(await fx.row(cited[1] as string, node)).toBeUndefined();
    for (const memoryId of [cited[0], cited[2]] as string[]) {
      expect(await fx.row(memoryId, node)).toMatchObject({
        state: 'waiting',
        improvement_id: null,
      });
    }
  });

  it('counts a rejected memory and a cited memory that no longer exists as not live', async () => {
    for (const [name, spoil] of [
      [
        'rejected',
        (ids: string[]) =>
          fx.seed`update memories set status = 'rejected' where id = ${ids[0] as string}`,
      ],
      [
        'missing',
        (ids: string[], id: string) => {
          const citations = [...ids, randomUUID()].map((ref) => ({ kind: 'memory', ref }));
          return fx.seed`update improvements set citations = ${JSON.stringify(citations)}::jsonb where id = ${id}`;
        },
      ],
    ] as const) {
      const path = `clients/acme/outdated-${name}.md`;
      await fx.file(path);
      const cited = await fx.memories(2, ACME);
      const id = await fx.propose(path, cited);
      await spoil(cited, id);
      expect(await tick(), name).toBe(1);
      expect(await reasons(id), name).toEqual(['outdated']);
    }
  });

  it('counts a memory at tier 6 as one that may not stand in a file (D7, task 209)', async () => {
    const path = 'clients/acme/outdated-tier6.md';
    const node = await fx.file(path);
    const cited = await fx.memories(2, ACME);
    const id = await fx.propose(path, cited);
    expect(await tick()).toBe(0);
    // Still live: the instruction scan, or a source delete, can leave a memory at tier 6.
    await fx.seed`update memories set source_tier = 6 where id = ${cited[0] as string}`;
    expect(await tick()).toBe(1);
    expect(await reasons(id)).toEqual(['outdated']);
    expect(await fx.row(cited[0] as string, node)).toBeUndefined(); // never drafted again
    expect(await fx.row(cited[1] as string, node)).toMatchObject({
      state: 'waiting',
      improvement_id: null,
    });
  });

  it('a memory whose valid_to is still ahead is live', async () => {
    const path = 'clients/acme/outdated-ahead.md';
    await fx.file(path);
    const cited = await fx.memories(2, ACME);
    const id = await fx.propose(path, cited);
    await fx.seed`update memories set valid_to = now() + interval '1 day' where id = ${cited[0] as string}`;
    expect(await tick()).toBe(0);
    expect(await fx.statusOf(id)).toBe('pending');
    await fx.seed`update improvements set status = 'dismissed' where id = ${id}`; // leaves the workspace quiet
  });

  it('comes before stale, so a proposal with a dead memory is never rebased; locked still comes first', async () => {
    const stalePath = 'clients/acme/outdated-stale.md';
    await fx.file(stalePath);
    const staleCited = await fx.memories(2, ACME);
    const stale = await fx.propose(stalePath, staleCited);
    await putFile(fx.ctx, fx.asA, { path: stalePath, body: 'A person edited it.', baseVersion: 1 });
    await retire(staleCited[0] as string);

    const lockedPath = 'clients/acme/outdated-locked.md';
    await fx.file(lockedPath);
    const lockedCited = await fx.memories(2, ACME);
    const locked = await fx.propose(lockedPath, lockedCited);
    await retire(lockedCited[0] as string);
    await lock(lockedPath);

    expect(await tick()).toBe(2);
    expect(await reasons(stale)).toEqual(['outdated']);
    expect(await reasons(locked)).toEqual(['locked']);
  });

  it('accept answers 409 outdated before the tick ran, and writes nothing', async () => {
    const path = 'clients/acme/outdated-accept.md';
    const node = await fx.file(path);
    const cited = await fx.memories(3, ACME);
    const id = await fx.propose(path, cited);
    await retire(cited[2] as string);
    expect(await failure(acceptImprovement(fx.ctx, fx.asA, { id }))).toMatchObject(OUTDATED);
    expect(await fx.statusOf(id)).toBe('pending');
    expect(await fx.version(path)).toBe(1);
    expect(await fx.memoryStatus(cited[0] as string)).toBe('unreviewed');
    expect(await fx.row(cited[0] as string, node)).toMatchObject({
      state: 'cited',
      improvement_id: id,
    });
    expect(await fx.audits(id, 'improvement.accept')).toHaveLength(0);
    // A reviewer's edited body is refused the same way.
    expect(
      await failure(acceptImprovement(fx.ctx, fx.asA, { id, body: '# Acme\nRenewal is in May.' })),
    ).toMatchObject(OUTDATED);
    // Then the tick supersedes it.
    expect(await tick()).toBe(1);
    expect(await reasons(id)).toEqual(['outdated']);
  });
});

/** Gives a memory what untargetedMemories needs besides having no row: targeted_at, a chunk and its vector. */
async function placeForGrouping(memoryIds: string[], folder: string): Promise<void> {
  const model = localModelId(fx.deps.env);
  const vector = `[${Array.from({ length: 1024 }, (_, i) => (i === 0 ? 1 : 0)).join(',')}]`;
  for (const id of memoryIds) {
    await fx.seed`update memories set targeted_at = now() where id = ${id}`;
    const [chunk] = await fx.seed`
      insert into chunks (workspace_id, owner_kind, owner_id, node_id, ordinal, text_enc, search)
      values (${fx.ws}, 'memory', ${id}, ${folder}, 0, ${Buffer.from([0])}, ''::tsvector) returning id`;
    await fx.seed`
      insert into chunk_embeddings (workspace_id, chunk_id, node_id, model_id, embedding)
      values (${fx.ws}, ${chunk?.id}, ${folder}, ${model}, ${vector}::halfvec(1024))`;
  }
}
const untargeted = async () =>
  (await withLoop(fx.loop, fx.ws, (tx) => untargetedMemories(tx, fx.deps, {}))).map((m) => m.id);
/** The file node a new-file proposal makes: version 0, owned by the one-brain agent. */
async function emptyFile(name: string): Promise<string> {
  const notes = await fx.nodeId('notes');
  const [row] = await fx.seed`
    insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id, visibility, current_version)
    values (${fx.ws}, ${notes}, 'file', ${name}, ${`notes/${name}`}, ${[notes]}::uuid[], ${fx.agentId}, 'workspace', 0)
    returning id`;
  return row?.id;
}
const rowsOn = async (node: string) =>
  Number(
    (await fx.seed`select count(*)::int as n from memory_targets where node_id = ${node}`)[0]?.n,
  );
const deletedAt = async (node: string) =>
  (await fx.seed`select deleted_at from nodes where id = ${node}`)[0]?.deleted_at;

describe('version 0: a superseded proposal on a file with no version frees its memories', () => {
  it('a new-file proposal superseded as orphaned: its other memories group again, and the empty file goes', async () => {
    const node = await emptyFile('orphan-new.md');
    const notes = await fx.nodeId('notes');
    const others = await fx.memories(8, { folder: 'notes' });
    // An extracted memory whose only source is about to be deleted.
    const [orphan] = await fx.seed`
      insert into memories (workspace_id, folder_node_id, text_enc, author_principal_id, dedupe_key, kind)
      values (${fx.ws}, ${notes}, ${Buffer.from([0])}, ${fx.agentId}, ${randomUUID()}, 'fact') returning id`;
    await placeForGrouping([...others, orphan?.id], notes);
    const id = await fx.propose('notes/orphan-new.md', [orphan?.id, ...others]);
    expect(await untargeted()).not.toEqual(expect.arrayContaining([others[0]]));
    // What the delete of its source leaves since task 40 (delete_source, 83-loop-orphans.sql): the
    // memory and its chunks are gone, and its id waits on the list the step reads.
    await fx.seed`delete from chunks where owner_kind = 'memory' and owner_id = ${orphan?.id}`;
    await fx.seed`insert into loop_orphans (workspace_id, memory_id) values (${fx.ws}, ${orphan?.id})`;
    await fx.seed`delete from memories where id = ${orphan?.id}`;

    expect(await forgetOrphans(fx.deps, fx.state)).toBe(1);
    expect(await fx.statusOf(id)).toBe('superseded');
    expect(await reasons(id)).toEqual(['orphaned']);
    expect(await rowsOn(node)).toBe(0);
    const free = await untargeted();
    expect(free).toEqual(expect.arrayContaining(others));
    expect(free).not.toContain(orphan?.id); // deleted: never grouped again
    expect(await deletedAt(node)).not.toBeNull(); // as a dismissed new-file proposal leaves it
  });

  it('a folder lock does the same, and so does an outdated memory', async () => {
    const notes = await fx.nodeId('notes');
    const lockedNode = await emptyFile('locked-new.md');
    const lockedCited = await fx.memories(3, { folder: 'notes' });
    await placeForGrouping(lockedCited, notes);
    const locked = await fx.propose('notes/locked-new.md', lockedCited);
    await lock('notes/locked-new.md');

    const outdatedNode = await emptyFile('outdated-new.md');
    const outdatedCited = await fx.memories(3, { folder: 'notes' });
    await placeForGrouping(outdatedCited, notes);
    const outdated = await fx.propose('notes/outdated-new.md', outdatedCited);
    await retire(outdatedCited[0] as string);

    expect(await tick()).toBe(2);
    expect(await reasons(locked)).toEqual(['locked']);
    expect(await reasons(outdated)).toEqual(['outdated']);
    for (const node of [lockedNode, outdatedNode]) {
      expect(await rowsOn(node)).toBe(0);
      expect(await deletedAt(node)).not.toBeNull();
    }
    const free = await untargeted();
    expect(free).toEqual(expect.arrayContaining([...lockedCited, ...outdatedCited.slice(1)]));
    expect(free).not.toContain(outdatedCited[0]);
  });

  it('keeps the empty file while another proposal on it is pending', async () => {
    const node = await emptyFile('shared-new.md');
    const cited = await fx.memories(2, { folder: 'notes' });
    const id = await fx.propose('notes/shared-new.md', cited);
    const other = await fx.propose('notes/shared-new.md', [], { by: fx.asAgent });
    await retire(cited[0] as string);
    expect(await tick()).toBe(1);
    expect(await reasons(id)).toEqual(['outdated']);
    expect(await rowsOn(node)).toBe(0);
    expect(await deletedAt(node)).toBeNull();
    expect(await fx.statusOf(other)).toBe('pending');
    await fx.seed`update improvements set status = 'dismissed' where id = ${other}`;
  });

  it('keeps the empty file while another proposal on it is deferred, for the gate', async () => {
    const node = await emptyFile('deferred-new.md');
    const cited = await fx.memories(2, { folder: 'notes' });
    const id = await fx.propose('notes/deferred-new.md', cited);
    const other = await fx.propose('notes/deferred-new.md', [], { by: fx.asAgent });
    await fx.seed`update improvements set status = 'deferred', deferred_reason = 'gate' where id = ${other}`;
    await retire(cited[0] as string);
    expect(await tick()).toBe(1);
    expect(await reasons(id)).toEqual(['outdated']);
    expect(await deletedAt(node)).toBeNull();
    expect(await fx.statusOf(other)).toBe('deferred');
    await fx.seed`update improvements set status = 'dismissed', deferred_reason = null where id = ${other}`;
  });
});

describe('a deleted file: a superseded proposal on a file a person deleted frees its memories', () => {
  it('a pending proposal on a file a person then deletes is superseded and its memories are untargeted again', async () => {
    const path = 'notes/deleted-later.md';
    const node = await fx.file(path);
    const notes = await fx.nodeId('notes');
    const cited = await fx.memories(3, { folder: 'notes' });
    await placeForGrouping(cited, notes);
    const id = await fx.propose(path, cited);
    expect(await untargeted()).not.toEqual(expect.arrayContaining([cited[0]]));
    await deleteNode(fx.ctx, fx.asAdmin, { path });

    expect(await tick()).toBe(1);
    expect(await fx.statusOf(id)).toBe('superseded');
    expect(await reasons(id)).toEqual(['stale']);
    expect(await rowsOn(node)).toBe(0);
    expect(await untargeted()).toEqual(expect.arrayContaining(cited));
    expect(await tick()).toBe(0);
  });

  it('so does a proposal its owner shared, whose private memories may feed any file it is shared on', async () => {
    const path = 'notes/shared-then-deleted.md';
    const node = await fx.file(path);
    const owner = fx.asA.principalId;
    const cited = await fx.memories(2, { owner });
    const id = await fx.propose(path, cited, { sharedBy: owner });
    await deleteNode(fx.ctx, fx.asAdmin, { path });

    expect(await tick()).toBe(1);
    expect(await fx.statusOf(id)).toBe('superseded');
    expect(await reasons(id)).toEqual(['stale']);
    // drop_restricted_targets keeps them (the sharer's own memories), so this file's rule frees them.
    expect(await rowsOn(node)).toBe(0);
    expect(await tick()).toBe(0);
  });
});

describe('rebase', () => {
  const BODY = '# Acme\nRenewal is in March.\n\nPricing tier: Growth.';
  /** A stale loop proposal whose stored edit still fits the file's new version. */
  async function staleWithEdits(path: string) {
    const node = await fx.file(path, BODY);
    const cited = await fx.memories(2, ACME);
    const id = await fx.propose(path, cited);
    // As a draft stores it: the ids of the memories the edit rests on (loop task 30).
    const edits = [
      {
        op: 'replace',
        find: 'Renewal is in March.',
        with: 'Renewal is in April.',
        memories: cited,
      },
    ];
    // The column is not in schema.ts (85-improvement-edits.sql), so it is written by name.
    await withLoop(fx.loop, fx.ws, async (tx) => {
      const bytes = Buffer.from(
        await encryptField(tx, fx.deps, fx.ws, 'improvements.edits_enc', id, JSON.stringify(edits)),
      );
      await tx.execute(sql`update improvements set edits_enc = ${bytes} where id = ${id}`);
    });
    await putFile(fx.ctx, fx.asA, {
      path,
      body: BODY.replace('Growth', 'Scale'),
      baseVersion: 1,
    });
    return { node, id };
  }
  const rebase = (proposal: { id: string; node: string }) =>
    withLoop(fx.loop, fx.ws, (tx, agentId) =>
      rebaseProposal(tx, fx.deps, agentId, { id: proposal.id, node_id: proposal.node }),
    );
  const pendingOn = async (node: string) =>
    (await fx.seed`select id from improvements where node_id = ${node} and status = 'pending'`).map(
      (row) => row.id,
    );

  it('does not rebase onto a file locked after the settle read it', async () => {
    const open = await staleWithEdits('clients/acme/rebase-open.md');
    expect(await rebase(open)).toBe(true); // the control: the same proposal on an open file moves
    expect(await fx.statusOf(open.id)).toBe('superseded');

    const shut = await staleWithEdits('clients/acme/rebase-locked.md');
    await lock('clients/acme/rebase-locked.md'); // between the settle transaction and this one
    expect(await rebase(shut)).toBe(false);
    expect(await pendingOn(shut.node)).toEqual([shut.id]); // untouched: the old way supersedes it
    expect(await tick()).toBeGreaterThanOrEqual(1);
    expect(await fx.statusOf(shut.id)).toBe('superseded');
    expect(await pendingOn(shut.node)).toEqual([]);
    for (const id of await pendingOn(open.node)) {
      await fx.seed`update improvements set status = 'dismissed' where id = ${id}`;
    }
  });
});

describe('the tick and a person deciding the same proposal', () => {
  /** Resolves once `count` sessions on this test database wait on a lock. Polls; never sleeps. */
  const waitingOnLocks = async (count: number) => {
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      const [row] = await fx.seed`
        select count(*)::int as n from pg_stat_activity
         where datname = current_database() and wait_event_type = 'Lock'`;
      if (Number(row?.n) >= count) return;
    }
    throw new Error(`fewer than ${count} sessions waited on a lock`);
  };

  for (const kind of ['accept', 'dismiss'] as const) {
    it(`a ${kind} that read the proposal pending loses to the supersede: 409, and the rows stay as the tick set them`, async () => {
      const path = `clients/acme/race-${kind}.md`;
      const node = await fx.file(path);
      const cited = await fx.memories(3, ACME);
      const id = await fx.propose(path, cited);
      await lock(path); // the tick supersedes it as locked: nothing a person's accept checks

      // The tick is held at its first audit event, after its writes and before its commit: a
      // third session holds the workspace's audit lock (03-audit.sql).
      let held!: () => void;
      let release!: () => void;
      const holding = new Promise<void>((resolve) => (held = resolve));
      const gate = new Promise<void>((resolve) => (release = resolve));
      const holder = fx.seed.begin(async (h) => {
        await h`select pg_advisory_xact_lock(hashtextextended(${`audit:${fx.ws}`}, 0))`;
        held();
        await gate;
      });
      await holding;
      const ticking = tick();
      await waitingOnLocks(1);
      // The person read the proposal pending: the tick has not committed. Then they wait.
      const deciding =
        kind === 'accept'
          ? acceptImprovement(fx.ctx, fx.asA, { id })
          : dismissImprovement(fx.ctx, fx.asA, { id });
      await waitingOnLocks(2);
      release();
      await holder;
      expect(await ticking).toBeGreaterThanOrEqual(1);

      expect(await failure(deciding)).toMatchObject({ code: 'conflict' });
      expect(await fx.statusOf(id)).toBe('superseded');
      expect(await decided(id)).toMatchObject({ decided_by: null, decided_at: null });
      expect(await reasons(id)).toEqual(['locked']);
      expect(await fx.audits(id, `improvement.${kind}`)).toHaveLength(0);
      expect(await fx.version(path)).toBe(1); // the accept wrote no version
      for (const memoryId of cited) {
        expect(await fx.row(memoryId, node)).toMatchObject({
          state: 'waiting',
          improvement_id: null,
        });
        expect(await fx.memoryStatus(memoryId)).toBe('unreviewed');
      }
    });
  }

  /**
   * Holds the proposal's row in a third session, runs `first` until it waits on it, then `second`
   * until it waits too, and lets both go. Answers what each came to: a value, or the error.
   */
  async function inTurn(id: string, first: () => Promise<unknown>, second: () => Promise<unknown>) {
    let held!: () => void;
    let release!: () => void;
    const holding = new Promise<void>((resolve) => (held = resolve));
    const gate = new Promise<void>((resolve) => (release = resolve));
    const holder = fx.seed.begin(async (h) => {
      await h`select id from improvements where id = ${id} for update`;
      held();
      await gate;
    });
    await holding;
    const settled = (promise: Promise<unknown>) =>
      promise.then(
        (value) => ({ value }),
        (error: { code?: string; cause?: { code?: string } }) => ({
          error: error.code ?? error.cause?.code,
        }),
      );
    const one = settled(first());
    await waitingOnLocks(1);
    const two = settled(second());
    await waitingOnLocks(2);
    release();
    await holder;
    return [await one, await two];
  }

  it('on a file with no version, the supersede and an accept that came later end in one order, never in a deadlock', async () => {
    const node = await emptyFile('race-accept-new.md');
    const cited = await fx.memories(3, { folder: 'notes' });
    const id = await fx.propose('notes/race-accept-new.md', cited);
    await lock('notes/race-accept-new.md');
    const [ticked, accepted] = await inTurn(id, tick, () =>
      acceptImprovement(fx.ctx, fx.asA, { id }),
    );
    expect(ticked).toEqual({ value: expect.any(Number) });
    // The tick removed the empty file while the accept waited for it: gone, so 404.
    expect(accepted).toEqual({ error: 'not_found' });
    expect(await reasons(id)).toEqual(['locked']);
    expect(await rowsOn(node)).toBe(0);
    expect(await deletedAt(node)).not.toBeNull();
    expect(
      Number(
        (await fx.seed`select count(*)::int as n from file_versions where node_id = ${node}`)[0]?.n,
      ),
    ).toBe(0);
  });

  it('on a file with no version, a dismiss that came first wins, and the supersede leaves the proposal alone', async () => {
    const node = await emptyFile('race-dismiss-new.md');
    const cited = await fx.memories(3, { folder: 'notes' });
    const id = await fx.propose('notes/race-dismiss-new.md', cited);
    await lock('notes/race-dismiss-new.md');
    const [dismissed, ticked] = await inTurn(
      id,
      () => dismissImprovement(fx.ctx, fx.asA, { id }),
      tick,
    );
    expect(dismissed).toEqual({ value: expect.objectContaining({ id, status: 'dismissed' }) });
    expect(ticked).toEqual({ value: expect.any(Number) });
    expect(await fx.statusOf(id)).toBe('dismissed');
    expect(await reasons(id)).toEqual([]);
    expect(await deletedAt(node)).not.toBeNull(); // the dismiss removed the empty file
    for (const memoryId of cited) {
      expect(await fx.row(memoryId, node)).toMatchObject({ state: 'considered' });
    }
  });
});
