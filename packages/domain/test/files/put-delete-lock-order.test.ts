// A file write and a delete of the same file by one agent key, at once (hardening 36). A write that
// removes most of the file is applied and counted under me/ and refused in a shared folder (S-tier
// D3), and the delete is counted (files/guard.ts). The write locked the file's node
// row and counted on the key row second; the delete counts on the key row first and updates the
// node row second. So each could hold what the other waited for, and Postgres ended one with a
// deadlock (40P01), answered as 503 busy. Each round runs the real putFile and the real deleteNode,
// each on its own connection in its own transaction, in one of the two interleavings that
// deadlocked: a third connection holds the row the first call stops at until the second one waits
// too. What moves a step on is a lock wait seen in pg_stat_activity, not a sleep. Built like
// loop/forget-delete-lock-order.test.ts (hardening 26).

import { createHash, randomUUID } from 'node:crypto';
import type { Caller } from '@onebrain/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pgErrorCode } from '../../src/errors.ts';
import { putFile } from '../../src/files/put.ts';
import { deleteNode } from '../../src/tree/delete.ts';
import { type Fixture, lifecycleFixture } from '../loop/lifecycle-fixture.ts';

let f: Fixture;
beforeAll(async () => {
  f = await lifecycleFixture();
  // Two direct folders: the agent's large deletion in the shared one is refused (S-tier D3), in
  // a@test's private one applied and counted. A review folder refuses the agent's delete before
  // it counts (refuseAgentInReview), so only a direct folder holds both calls.
  await putFile(f.ctx, f.asA, { path: 'me/direct/start.md', body: 'Start', baseVersion: 0 });
  await f.seed`update nodes set write_policy = 'direct'
                where workspace_id = ${f.ws} and path in ('notes', 'me/direct') and kind = 'folder'`;
}, 60_000);
afterAll(() => f?.close());

/** Resolves when `n` backends of this test's database wait for a lock; fails after 20 seconds. */
async function untilWaiting(n: number): Promise<void> {
  for (let tries = 0; tries < 800; tries++) {
    const [row] = await f.seed`
      select count(*)::int as n from pg_stat_activity
       where datname = current_database() and wait_event_type = 'Lock'`;
    if ((row?.n ?? 0) >= n) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Fewer than ${n} backends waited for a lock`);
}

const gate = () => {
  let open: () => void = () => {};
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, opened };
};

/** A new key of a-claude (it acts for a@test), so no round counts toward another's pause. */
async function newKey(round: number): Promise<{ keyId: string; caller: Caller }> {
  const keyId = `putLock${String(round).padStart(3, '0')}`;
  await f.seed`
    insert into agent_keys (workspace_id, agent_principal_id, key_id, secret_hash, scopes)
    values (${f.ws}, ${f.asAgent.principalId}, ${keyId},
            ${createHash('sha256').update(randomUUID()).digest('hex')}, '{read,write,remember}')`;
  return { keyId, caller: { ...f.asAgent, keyId } };
}

/** 1,200 bytes: emptying most of it is a large deletion (LARGE_DELETION_MIN_BYTES). */
const LONG = `# Notes\n${'Renewal is in March. '.repeat(57)}`;

/** A file at version 1, private to a@test in me/direct or shared in notes. */
async function seed(round: number, mine: boolean): Promise<{ path: string; nodeId: string }> {
  const path = mine ? `me/direct/lock-${round}.md` : `notes/lock-${round}.md`;
  await putFile(f.ctx, mine ? f.asA : f.asAdmin, { path, body: LONG, baseVersion: 0 });
  const [row] = await f.seed`
    select id from nodes where workspace_id = ${f.ws} and path = ${path} and deleted_at is null`;
  return { path, nodeId: row?.id };
}

describe('a large deletion written to a file and a delete of that file by one agent key, at once', () => {
  it('never deadlock, whichever starts first, 20 times', async () => {
    for (let round = 0; round < 20; round++) {
      const writeFirst = round % 2 === 0;
      // Every other pair writes under me/ (applied and counted); the others in a direct folder
      // (refused).
      const mine = round % 4 < 2;
      const { keyId, caller } = await newKey(round);
      const { path, nodeId } = await seed(round, mine);

      // The row the first call stops at: the file's node, which the write locks to write it, or
      // the key row, which the delete counts on before it touches the node.
      const held = gate();
      const release = gate();
      const holder = f.seed.begin(async (tx) => {
        if (writeFirst) await tx`select 1 from nodes where id = ${nodeId} for update`;
        else await tx`select 1 from agent_keys where key_id = ${keyId} for update`;
        held.open();
        await release.opened;
      });
      await held.opened;
      const runWrite = () => putFile(f.ctx, caller, { path, body: 'Emptied.', baseVersion: 1 });
      const runDelete = () => deleteNode(f.ctx, caller, { path });
      // The first call starts now, the second once the first waits for the held row.
      const turn = gate();
      const writing = (writeFirst ? Promise.resolve() : turn.opened).then(runWrite);
      const deleting = (writeFirst ? turn.opened : Promise.resolve()).then(runDelete);
      // Unhandled until allSettled below: keep a rejection from failing the run on its own.
      writing.catch(() => {});
      deleting.catch(() => {});
      await untilWaiting(1);
      turn.open();
      await untilWaiting(2);
      release.open();
      const [h, written, deleted] = await Promise.allSettled([holder, writing, deleting]);
      const label = `round ${round}, ${writeFirst ? 'write' : 'delete'} first, ${mine ? 'me/' : 'notes/'}`;
      const reason = (settled: PromiseSettledResult<unknown>) =>
        settled.status === 'rejected'
          ? { code: pgErrorCode(settled.reason) ?? settled.reason?.code, error: settled.reason }
          : null;

      expect(h.status, label).toBe('fulfilled');
      expect(reason(deleted), label).toBeNull();
      if (writeFirst) {
        if (mine) {
          // Under me/ the write goes through, then the delete takes the file.
          expect(reason(written), label).toBeNull();
          if (written.status === 'fulfilled') {
            expect(written.value, label).toMatchObject({ path, version: 2 });
          }
        } else {
          // In a shared folder the large deletion is refused and writes nothing (S-tier D3).
          expect(written.status, label).toBe('rejected');
          if (written.status === 'rejected') {
            expect(written.reason, label).toMatchObject({ code: 'large_deletion' });
          }
        }
      } else {
        // The delete took the file: the write finds it gone, as it does today.
        expect(written.status, label).toBe('rejected');
        if (written.status === 'rejected') {
          expect(written.reason, label).toMatchObject({ code: 'not_found' });
        }
      }
      const [node] = await f.seed`
        select deleted_at is not null as deleted, current_version from nodes where id = ${nodeId}`;
      expect({ ...node }, label).toEqual({
        deleted: true,
        current_version: writeFirst && mine ? 2 : 1,
      });
      // Each call that went through counted once; a refused write did not.
      const [key] = await f.seed`
        select paused_at, cardinality(guard_events)::int as events
          from agent_keys where key_id = ${keyId}`;
      expect({ ...key }, label).toEqual({ paused_at: null, events: writeFirst && mine ? 2 : 1 });
      const [deleteEvent] = await f.seed`
        select detail from audit_events
         where workspace_id = ${f.ws} and action = 'node.delete' and resource_id = ${nodeId}`;
      expect(deleteEvent?.detail, label).toEqual({ count: 1, guard: 'delete', keyId });
      const writes = await f.seed`
        select 1 from audit_events
         where workspace_id = ${f.ws} and action in ('file.write', 'improvement.create')
           and detail->>'keyId' = ${keyId}`;
      expect(writes.length, label).toBe(writeFirst && mine ? 1 : 0);
    }
  }, 180_000);
});
