// Task 32: an admin locks a file or a folder for the learning loop (packages/db/sql/87-loop-lock.sql,
// packages/domain/src/loop/lock.ts) and the loop keeps away from it.
import { randomUUID } from 'node:crypto';
import { QUEUES } from '@onebrain/core';
import { type Caller, withLoop, withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { encryptField } from '../../src/crypto/index.ts';
import { DomainError, pgErrorCode } from '../../src/errors.ts';
import { putFile } from '../../src/files/put.ts';
import { lockForLoop, unlockForLoop } from '../../src/loop/lock.ts';
import { createLoopImprovement } from '../../src/loop/propose/create.ts';
import { applyDraft, prepareDraft, runDraft } from '../../src/loop/propose/draft.ts';
import { newFileFolders } from '../../src/loop/propose/new-file.ts';
import { dueTargets } from '../../src/loop/propose/select.ts';
import { putLoopSettings } from '../../src/loop/settings.ts';
import { queuePrivateDrafts } from '../../src/loop/tick/draft-private.ts';
import { findTargets } from '../../src/loop/tick/find-targets.ts';
import { settleProposals } from '../../src/loop/tick/lifecycle.ts';
import type { DraftJob } from '../../src/types.ts';
import { testCaller } from '../helpers.ts';
import { axisVector, type LoopFixture, loopFixture } from './helpers.ts';
import { addMemory, addTarget } from './propose-helpers.ts';
import { fileAt, memoryAt } from './vectors.ts';

const OVERVIEW = 'clients/acme/overview.md';
const BODY = '# Acme\nRenewal is in March.\n';
/**
 * The edit names the three memories of the drafts test, numbers 1 to 3 of the prompt's list (loop
 * task 30): without them it would be dropped for evidence, and "writes nothing" would hold unlocked.
 */
const ANSWER = {
  change: true,
  title: 'Change the renewal month to April',
  why: 'Three sessions say April.',
  edits: [
    {
      op: 'replace',
      find: 'Renewal is in March.',
      with: 'Renewal is in April.',
      memories: [1, 2, 3],
    },
  ],
};
const META = {
  endpoint: 'fake',
  model: 'fake-model',
  usage: { inputTokens: 0, cachedTokens: 0, outputTokens: 0 },
  batch: false,
};

let fx: LoopFixture;
let overview = ''; // clients/acme/overview.md, on axis 10
let pricing = ''; // clients/acme/pricing.md, near axis 10 (cosine about 0.9 to a memory there)
let handbook = ''; // handbook/acme.md, far away on axis 50

const lock = (path: string) => lockForLoop(fx.ctx, fx.asAdmin, { path });
const unlock = (path: string) => unlockForLoop(fx.ctx, fx.asAdmin, { path });
const look = async () => findTargets(fx.deps, await fx.state());
const nodeAt = async (path: string) =>
  (
    await fx.one<{ id: string }>(
      sql`select id from nodes where path = ${path} and deleted_at is null`,
    )
  ).id;
/** A DomainError's code, a SQLSTATE, or 'ok'. pgErrorCode answers undefined for a DomainError. */
const codeOf = async (run: () => Promise<unknown>): Promise<string> => {
  try {
    await run();
    return 'ok';
  } catch (error) {
    if (error instanceof DomainError) return error.code;
    return pgErrorCode(error) ?? 'error';
  }
};
/** A memory's rows as { file: state }, by the files' short names. */
async function targetsOf(memoryId: string): Promise<Record<string, string>> {
  const names: Record<string, string> = {
    [overview]: 'overview',
    [pricing]: 'pricing',
    [handbook]: 'handbook',
  };
  const rows =
    await fx.sql`select node_id, state from memory_targets where memory_id = ${memoryId}`;
  return Object.fromEntries(
    rows.map((row) => [names[row.node_id as string] ?? row.node_id, row.state]),
  );
}
const targetedAt = async (memoryId: string) =>
  (await fx.sql`select targeted_at from memories where id = ${memoryId}`)[0]?.targeted_at ?? null;

beforeAll(async () => {
  fx = await loopFixture();
  overview = (await fileAt(fx, OVERVIEW, axisVector(10), { body: BODY })).nodeId;
  pricing = (await fileAt(fx, 'clients/acme/pricing.md', axisVector(10, 0.6))).nodeId;
  handbook = (await fileAt(fx, 'handbook/acme.md', axisVector(50))).nodeId;
  // handbook is a review folder too, said here and not left to the default.
  await fx.admin.execute(
    sql`update nodes set write_policy = 'review' where workspace_id = ${fx.kenso} and path = 'handbook'`,
  );
});
afterAll(() => fx?.close());
beforeEach(async () => {
  await fx.admin.execute(sql`delete from loop_locks`);
  await fx.admin.execute(sql`delete from memory_targets`);
  await fx.admin.execute(sql`delete from improvements`);
  fx.provider.script([]);
  fx.provider.calls.length = 0;
  fx.clock.now = new Date();
});

// First in the file: its reopened: 0 holds only while no memory exists yet.
describe('lockForLoop and unlockForLoop', () => {
  it('lock a file or a folder once: locking again answers the same lock, and each call records loop.lock with the node id', async () => {
    const first = await lock('handbook/acme.md');
    expect(first).toMatchObject({ path: 'handbook/acme.md', nodeId: handbook });
    expect(new Date(first.lockedAt).toISOString()).toBe(first.lockedAt);
    expect(await lock('/handbook/acme.md/')).toEqual(first);
    const rows = await fx.sql`select node_id, locked_by from loop_locks`;
    expect(rows.map((row) => ({ ...row }))).toEqual([{ node_id: handbook, locked_by: fx.adminId }]);
    const events = await fx.sql`
      select actor_principal_id, resource_kind, detail from audit_events
      where action = 'loop.lock' and resource_id = ${handbook} order by seq`;
    expect(events.map((event) => ({ ...event }))).toEqual([
      {
        actor_principal_id: fx.adminId,
        resource_kind: 'node',
        detail: { nodeId: handbook, changed: true },
      },
      {
        actor_principal_id: fx.adminId,
        resource_kind: 'node',
        detail: { nodeId: handbook, changed: false },
      },
    ]);
  });

  it('refuse an editor and an agent (forbidden), a path the admin cannot see or that is not there (not_found), and the root (invalid_request)', async () => {
    const agent = testCaller({
      kind: 'agent',
      role: 'admin',
      ownerPrincipalId: fx.adminId,
      workspaceId: fx.kenso,
    });
    await fileAt(fx, 'me/a-notes.md', axisVector(60), { caller: fx.asA });
    const cases: [Caller, string, string][] = [
      [fx.asA, 'clients/acme', 'forbidden'],
      [agent, 'clients/acme', 'forbidden'],
      [fx.asAdmin, 'me/a-notes.md', 'not_found'],
      [fx.asAdmin, 'clients/nowhere', 'not_found'],
      [fx.asAdmin, '/', 'invalid_request'],
    ];
    for (const [caller, path, code] of cases) {
      expect(await codeOf(() => lockForLoop(fx.ctx, caller, { path })), `lock ${path}`).toBe(code);
      expect(await codeOf(() => unlockForLoop(fx.ctx, caller, { path })), `unlock ${path}`).toBe(
        code,
      );
    }
    expect(await fx.sql`select 1 from loop_locks`).toHaveLength(0);
  });

  it('unlock lifts the lock and records loop.unlock with the node id; a path with no lock of its own answers not_found', async () => {
    const clients = await nodeAt('clients');
    await lock('clients');
    expect(await codeOf(() => unlock(OVERVIEW))).toBe('not_found'); // under the lock, but not its own
    await unlock('clients');
    expect(await fx.sql`select 1 from loop_locks`).toHaveLength(0);
    expect(await codeOf(() => unlock('clients'))).toBe('not_found');
    const [event] = await fx.sql`
      select actor_principal_id, resource_kind, detail from audit_events
      where action = 'loop.unlock' and resource_id = ${clients} order by seq desc limit 1`;
    expect({ ...event }).toEqual({
      actor_principal_id: fx.adminId,
      resource_kind: 'node',
      detail: { nodeId: clients, reopened: 0 },
    });
  });
});

describe('loop_locked', () => {
  it('is true for the locked node and everything under it, false beside it and in another workspace', async () => {
    await fx.sql`insert into loop_locks (workspace_id, node_id, locked_by) values (${fx.kenso}, ${fx.folderId}, ${fx.adminId})`;
    const locked = (node: string) =>
      withLoop(fx.deps.db, fx.kenso, async (tx) => {
        const [row] = await tx.execute<{ locked: boolean }>(
          sql`select loop_locked(${node}::uuid) as locked`,
        );
        return row?.locked;
      });
    expect(await locked(fx.folderId)).toBe(true);
    expect(await locked(overview)).toBe(true);
    expect(await locked(pricing)).toBe(true);
    expect(await locked(await nodeAt('clients'))).toBe(false);
    expect(await locked(handbook)).toBe(false);
    // Another workspace's transaction never sees kenso's lock, not even for kenso's node id.
    const [other] = await fx.admin.transaction(async (tx) => {
      await tx.execute(sql`select set_config('app.workspace_id', ${fx.other}, true)`);
      return tx.execute<{ locked: boolean }>(sql`select loop_locked(${overview}::uuid) as locked`);
    });
    expect(other?.locked).toBe(false);
  });
});

describe('who may see and change a lock', () => {
  it('an admin reads and adds locks; an editor sees none and may add none; the worker and the loop role read none', async () => {
    await fx.sql`insert into loop_locks (workspace_id, node_id, locked_by) values (${fx.kenso}, ${fx.folderId}, ${fx.adminId})`;
    const select = sql`select node_id from loop_locks`;
    expect(await withPrincipal(fx.ctx.db, fx.asAdmin, (tx) => tx.execute(select))).toHaveLength(1);
    expect(await withPrincipal(fx.ctx.db, fx.asA, (tx) => tx.execute(select))).toHaveLength(0);
    const add = (who: string) =>
      sql`insert into loop_locks (workspace_id, node_id, locked_by) values (${fx.kenso}, ${overview}, ${who})`;
    expect(
      await codeOf(() => withPrincipal(fx.ctx.db, fx.asA, (tx) => tx.execute(add(fx.a)))),
    ).toBe('42501');
    expect(
      await codeOf(() => withPrincipal(fx.ctx.db, fx.asAdmin, (tx) => tx.execute(add(fx.a)))),
    ).toBe('42501');
    expect(
      await codeOf(() =>
        withPrincipal(fx.ctx.db, fx.asAdmin, (tx) => tx.execute(sql`delete from loop_locks`)),
      ),
    ).toBe('42501');
    expect(
      await codeOf(() =>
        withPrincipal(fx.ctx.db, fx.asAdmin, (tx) =>
          tx.execute(sql`update loop_locks set locked_by = ${fx.a}`),
        ),
      ),
    ).toBe('42501');
    expect(await codeOf(() => withLoop(fx.deps.db, fx.kenso, (tx) => tx.execute(select)))).toBe(
      '42501',
    );
    const [worker] = await fx.sql`
      select has_table_privilege('onebrain_worker', 'loop_locks', 'select') as select,
             has_table_privilege('onebrain_loop', 'loop_locks', 'select') as loop`;
    expect({ ...worker }).toEqual({ select: false, loop: false });
    expect(await fx.sql`select 1 from loop_locks`).toHaveLength(1);
  });

  it('lets only an admin unlock and only the loop role ask loop_locked; public runs neither', async () => {
    await fx.sql`insert into loop_locks (workspace_id, node_id, locked_by) values (${fx.kenso}, ${fx.folderId}, ${fx.adminId})`;
    const unlockSql = sql`select loop_unlock(${fx.folderId}::uuid)`;
    expect(
      await codeOf(() => withPrincipal(fx.ctx.db, fx.asA, (tx) => tx.execute(unlockSql))),
    ).toBe('OB403');
    expect(await codeOf(() => withLoop(fx.deps.db, fx.kenso, (tx) => tx.execute(unlockSql)))).toBe(
      '42501',
    );
    expect(
      await codeOf(() =>
        withPrincipal(fx.ctx.db, fx.asAdmin, (tx) =>
          tx.execute(sql`select loop_locked(${overview}::uuid)`),
        ),
      ),
    ).toBe('42501');
    const [open] = await fx.sql`
      select has_function_privilege('public', 'loop_locked(uuid)', 'execute') as locked,
             has_function_privilege('public', 'loop_unlock(uuid)', 'execute') as unlock`;
    expect({ ...open }).toEqual({ locked: false, unlock: false });
    expect(await fx.sql`select 1 from loop_locks`).toHaveLength(1); // the refused calls changed nothing
  });
});

describe('the target search', () => {
  it('records no target on a locked file or under a locked folder: the memory gets the next file, or none', async () => {
    await lock(OVERVIEW);
    const m1 = await memoryAt(
      fx,
      { folderNodeId: fx.folderId },
      'Acme moved its renewal to April',
      axisVector(10, 0.1),
    );
    await look();
    expect(await targetsOf(m1)).toEqual({ pricing: 'waiting' });
    await lock('clients');
    const m2 = await memoryAt(
      fx,
      { folderNodeId: fx.folderId },
      'Acme asked for a renewal call',
      axisVector(10, 0.2),
    );
    await look();
    expect(await targetsOf(m2)).toEqual({});
    expect(await targetedAt(m2)).not.toBeNull(); // looked at, and nothing it may wait on
  });

  it('after unlock it looks again at what it passed over while the lock stood, and leaves a considered row considered', async () => {
    const before = await memoryAt(
      fx,
      { folderNodeId: fx.folderId },
      'The Acme renewal is on the first of the month',
      axisVector(10, 0.05),
    );
    await look(); // before the lock: it waits on both files
    expect(await targetsOf(before)).toEqual({ overview: 'waiting', pricing: 'waiting' });
    // A person dismissed a proposal that used it: its row on the overview rests at version 1.
    await fx.sql`update memory_targets set state = 'considered', considered_version = 1
                 where memory_id = ${before} and node_id = ${overview}`;
    const passed = await memoryAt(
      fx,
      { folderNodeId: fx.folderId },
      'The Acme renewal needs a signed order form',
      axisVector(10, 0.15),
    );
    await lock(OVERVIEW);
    fx.clock.now = new Date(Date.now() + 1_000); // the search looks after the lock was made
    const during = await memoryAt(
      fx,
      { folderNodeId: fx.folderId },
      'The Acme renewal goes through procurement',
      axisVector(10, 0.25),
    );
    await look();
    expect(await targetsOf(passed)).toEqual({ pricing: 'waiting' });
    expect(await targetsOf(during)).toEqual({ pricing: 'waiting' });
    // A row some other path made on the locked file while it was locked: it must stay as it is.
    await fx.sql`insert into memory_targets (workspace_id, memory_id, node_id, state, considered_version, score)
                 values (${fx.kenso}, ${during}, ${overview}, 'considered', 1, 0.9)`;

    await unlock(OVERVIEW);
    expect(await targetedAt(before)).not.toBeNull(); // looked at before the lock: not opened again
    expect(await targetedAt(passed)).toBeNull();
    expect(await targetedAt(during)).toBeNull();
    const [event] = await fx.sql`
      select detail from audit_events where action = 'loop.unlock' and resource_id = ${overview}
      order by seq desc limit 1`;
    expect(event?.detail).toEqual({ nodeId: overview, reopened: 2 });

    await look();
    expect(await targetsOf(passed)).toEqual({ overview: 'waiting', pricing: 'waiting' });
    expect(await targetsOf(during)).toEqual({ overview: 'considered', pricing: 'waiting' });
    expect(await targetsOf(before)).toEqual({ overview: 'considered', pricing: 'waiting' });
  });
});

describe('drafts', () => {
  it('a locked file is not due, a job sent before the lock calls no model, an answer that arrives after it writes nothing, and the rows wait until unlock', async () => {
    const ids: string[] = [];
    for (const text of [
      'Acme renews in April',
      'Acme confirmed April for the renewal',
      'Acme signs in April',
    ]) {
      const id = await addMemory(fx, text);
      await addTarget(fx, id, overview);
      ids.push(id);
    }
    const state = await fx.state();
    const due = () => withLoop(fx.deps.db, fx.kenso, (tx) => dueTargets(tx, fx.deps, state));
    const [job] = (await due()) as [DraftJob];
    expect(job).toMatchObject({ kind: 'edit', nodeId: overview, privateTo: null });
    expect(await prepareDraft(fx.deps, job)).not.toBeNull(); // unlocked, it would be drafted

    await lock('clients/acme');
    expect(await due()).toEqual([]);
    expect(await prepareDraft(fx.deps, job)).toBeNull();
    fx.provider.script([{ answer: ANSWER }]);
    await runDraft(fx.deps, job); // the job was queued before the lock
    expect(fx.provider.calls).toHaveLength(0);
    await applyDraft(fx.deps, job, ANSWER, META); // a batch answer that arrives after the lock
    expect(await fx.sql`select 1 from improvements`).toHaveLength(0);
    const rows =
      await fx.sql`select state from memory_targets where node_id = ${overview} order by memory_id`;
    expect(rows.map((row) => row.state)).toEqual(['waiting', 'waiting', 'waiting']);

    await unlock('clients/acme');
    expect((await due()).map((found) => found.nodeId)).toEqual([overview]);
  });

  it('sends no private draft for a locked file (task 21), and does again after unlock', async () => {
    // S-tier D4: private memories are drafted only into their owner's own file under me/, and an
    // admin locks only their own me/: so the admin's private notes, on the admin's me/acme.md.
    await putFile(fx.ctx, fx.asAdmin, { path: 'me/acme.md', body: BODY, baseVersion: 0 });
    const own = (
      await fx.one<{ id: string }>(sql`
        select id from nodes
        where path = 'me/acme.md' and owner_principal_id = ${fx.adminId} and deleted_at is null`)
    ).id;
    for (const text of [
      'Acme renews in April, admin@test heard',
      'admin@test: April',
      'admin@test: Acme, April',
    ]) {
      const id = await addMemory(fx, text, { folderId: null, owner: fx.adminId });
      await addTarget(fx, id, own);
    }
    const privateJobs = async () => {
      fx.sent.length = 0;
      await queuePrivateDrafts(fx.deps, await fx.state());
      return fx.sent
        .filter((job) => job.name === QUEUES.loopPropose)
        .map((job) => [job.data.nodeId, job.data.privateTo]);
    };
    expect(await privateJobs()).toEqual([[own, fx.adminId]]);
    await lock('me/acme.md');
    expect(await privateJobs()).toEqual([]);
    await unlock('me/acme.md');
    expect(await privateJobs()).toEqual([[own, fx.adminId]]);
  });

  it('puts no new file in a locked folder or under one', async () => {
    const folders = () =>
      withLoop(fx.deps.db, fx.kenso, async (tx) => [
        ...(await newFileFolders(tx, [fx.folderId])).keys(),
      ]);
    expect(await folders()).toEqual([fx.folderId]);
    await lock('clients');
    expect(await folders()).toEqual([]);
    await unlock('clients');
    expect(await folders()).toEqual([fx.folderId]);
  });
});

describe('the tick', () => {
  it('supersedes an open loop proposal on a locked file or under a locked folder as locked, and its memories wait again; one elsewhere stays open', async () => {
    const propose = async (nodeId: string, texts: string[]) => {
      const ids: string[] = [];
      for (const text of texts) {
        const id = await addMemory(fx, text);
        await addTarget(fx, id, nodeId);
        ids.push(id);
      }
      const made = await withLoop(fx.deps.db, fx.kenso, (tx, agentId) =>
        createLoopImprovement(tx, fx.deps, agentId, {
          nodeId,
          baseVersion: 1,
          title: 'Change the renewal month to April',
          why: '3 notes say April.',
          newBody: '# Acme\nRenewal is in April.\n',
          memoryIds: ids,
          privateTo: null,
        }),
      );
      return { id: made.improvementId, ids };
    };
    const onOverview = await propose(overview, [
      'Acme: April renewal',
      'Acme renews each April',
      'April is when Acme renews',
    ]);
    const onHandbook = await propose(handbook, [
      'Acme handbook note one',
      'Acme handbook note two',
      'Acme handbook note three',
    ]);
    const statusOf = async (id: string) =>
      (await fx.one<{ status: string }>(sql`select status from improvements where id = ${id}`))
        .status;

    await lock('clients');
    expect(await settleProposals(fx.deps, await fx.state())).toBe(1);
    expect(await statusOf(onOverview.id)).toBe('superseded');
    expect(await statusOf(onHandbook.id)).toBe('deferred'); // made in a review folder too (S-tier D1), not gated here
    const events = await fx.sql`
      select detail from audit_events where action = 'loop.supersede' and resource_id = ${onOverview.id}`;
    expect(events.map((event) => event.detail)).toEqual([{ reason: 'locked' }]);
    const rows = await fx.sql`
      select state, improvement_id from memory_targets where node_id = ${overview} order by memory_id`;
    expect(rows.map((row) => ({ ...row }))).toEqual(
      onOverview.ids.map(() => ({ state: 'waiting', improvement_id: null })),
    );
    expect(await settleProposals(fx.deps, await fx.state())).toBe(0); // nothing more on the next tick
  });
});

describe('unlock after the loop was switched off and on', () => {
  it('opens again a memory saved while the loop was off and looked at while the lock stood', async () => {
    await lock(OVERVIEW);
    await putLoopSettings(fx.ctx, fx.asAdmin, { enabled: false });
    const whileOff = await memoryAt(
      fx,
      { folderNodeId: fx.folderId },
      'The Acme renewal is signed by the finance lead',
      axisVector(10, 0.1),
    );
    await putLoopSettings(fx.ctx, fx.asAdmin, { enabled: true });
    fx.clock.now = new Date(Date.now() + 1_000); // the search looks after the lock was made
    await look();
    expect(await targetsOf(whileOff)).toEqual({ pricing: 'waiting' });

    await unlock(OVERVIEW);
    expect(await targetedAt(whileOff)).toBeNull(); // older than the latest switch-on, opened all the same
    await look();
    expect(await targetsOf(whileOff)).toEqual({ overview: 'waiting', pricing: 'waiting' });
  });
});

describe('unlock and a loop write taking the same memories', () => {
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
  /** A memory in clients/acme with the id given, looked at now (while a lock stands). */
  const memoryWithId = (id: string, text: string) =>
    fx.admin.transaction(async (tx) => {
      const enc = Buffer.from(
        await encryptField(tx, fx.ctx, fx.kenso, 'memories.text_enc', id, text),
      );
      await tx.execute(sql`
        insert into memories (id, workspace_id, folder_node_id, text_enc, status, author_principal_id, dedupe_key, targeted_at)
        values (${id}, ${fx.kenso}, ${fx.folderId}, ${enc}, 'unreviewed', ${await fx.agentId()}, ${randomUUID()}, now())`);
      return id;
    });

  // Loop task 46, from the second review of the fix wave: loop_unlock's one update locked the
  // memories it opens in whatever order the plan read them, against the merge's, a draft's and a
  // source delete's row locks in id order (99-loop-unlock-order.sql).
  it('takes the memories it opens in id order: a writer that holds the first waits for nothing unlock holds', async () => {
    await lock(OVERVIEW);
    const tail = randomUUID().slice(-12);
    // The higher id first, so it is first on disk too.
    const high = await memoryWithId(`ffffffff-ffff-4fff-bfff-${tail}`, 'Acme moved its office.');
    const low = await memoryWithId(`00000000-0000-4000-8000-${tail}`, 'Acme hired a new CFO.');
    let held!: () => void;
    let go!: () => void;
    const holding = new Promise<void>((resolve) => (held = resolve));
    const proceed = new Promise<void>((resolve) => (go = resolve));
    // A loop write: the memories in id order, the second once unlock waits.
    const writer = fx.admin.transaction(async (tx) => {
      await tx.execute(sql`select id from memories where id = ${low} for update`);
      held();
      await proceed;
      await tx.execute(sql`select id from memories where id = ${high} for update`);
    });
    await holding;
    const unlocking = unlock(OVERVIEW).then(
      () => 'ok',
      (error: unknown) => pgErrorCode(error) ?? 'error',
    );
    await untilWaiting(1); // unlock waits for the first memory, holding none
    go();
    await writer;
    expect(await unlocking).toBe('ok');
    expect(await targetedAt(low)).toBeNull();
    expect(await targetedAt(high)).toBeNull();

    // On a table this small the update's own plan already reads in id order (the index on
    // workspace_id and id), so the order of the function's statements is checked too: the
    // memories are locked in id order before the update, which on a large table may read them by
    // created_at or as they lie on disk.
    const [fn] = await fx.admin.execute<{ body: string }>(
      sql`select pg_get_functiondef('loop_unlock(uuid)'::regprocedure) as body`,
    );
    const body = fn?.body ?? '';
    const locked = body.search(/order by m\.id\s+for update/);
    expect(locked).toBeGreaterThan(-1);
    expect(locked).toBeLessThan(body.indexOf('update memories'));
  });
});
