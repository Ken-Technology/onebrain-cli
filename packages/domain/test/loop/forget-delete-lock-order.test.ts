// A forget and a delete of the source its memory was learned from, by one agent key, at once
// (hardening 26). The source delete counts on the key row (note_key_guard_event), then locks the
// memory inside delete_source. The forget locked the memory first and counted on the key row
// second, so each could hold what the other waited for, and Postgres ended one with a deadlock
// (40P01). Each round runs the real forget and the real deleteSource, each on its own connection in
// its own transaction, in one of the two interleavings that deadlocked: a third connection holds the
// row the first call stops at until the second one waits too. What moves a step on is a lock wait
// seen in pg_stat_activity, not a sleep.

import { createHash, randomUUID } from 'node:crypto';
import { type Caller, withLoop } from '@onebrain/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pgErrorCode } from '../../src/errors.ts';
import { saveLoopMemory } from '../../src/loop/save.ts';
import { forget } from '../../src/memories/forget.ts';
import { createSource } from '../../src/sources/create.ts';
import { deleteSource } from '../../src/sources/delete.ts';
import { type Fixture, lifecycleFixture } from './lifecycle-fixture.ts';

let f: Fixture;
let acme = '';
beforeAll(async () => {
  f = await lifecycleFixture();
  acme = await f.nodeId('clients/acme');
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
  const keyId = `lockOrder${String(round).padStart(3, '0')}`;
  await f.seed`
    insert into agent_keys (workspace_id, agent_principal_id, key_id, secret_hash, scopes)
    values (${f.ws}, ${f.asAgent.principalId}, ${keyId},
            ${createHash('sha256').update(randomUUID()).digest('hex')}, '{read,write,remember}')`;
  return { keyId, caller: { ...f.asAgent, keyId } };
}

/** A session in clients/acme and the one memory the loop learned from it. */
async function seed(round: number): Promise<{ sourceId: string; memoryId: string }> {
  const content = `user: lock order ${round}\nassistant: noted, lock order ${round}.`;
  const source = await createSource(f.ctx, f.asA, {
    kind: 'session',
    folder: 'clients/acme',
    content,
  });
  const { memoryId } = await withLoop(f.loop, f.ws, (tx, agentId) =>
    saveLoopMemory(tx, f.deps, agentId, {
      text: `Acme renewal note ${round}.`,
      kind: 'fact',
      folderNodeId: acme,
      ownerPrincipalId: null,
      sourceItemId: source.id,
      quote: `lock order ${round}`,
    }),
  );
  return { sourceId: source.id, memoryId };
}

const exists = async (table: 'memories' | 'source_items', id: string) =>
  (table === 'memories'
    ? await f.seed`select 1 from memories where id = ${id}`
    : await f.seed`select 1 from source_items where id = ${id}`
  ).length === 1;

describe('a forget and a delete of its source by one agent key, at once', () => {
  it('never deadlock, whichever starts first, 20 times', async () => {
    for (let round = 0; round < 20; round++) {
      const forgetFirst = round % 2 === 0;
      // Every other pair forgets with a correction, whose dedupe lock forget takes first.
      const correction = round % 4 >= 2 ? `Acme renewal note ${round}, corrected.` : undefined;
      const { keyId, caller } = await newKey(round);
      const { sourceId, memoryId } = await seed(round);

      // The row the first call stops at: the memory, which forget locks to retire it, or the
      // source, which delete_source locks after the key row was counted.
      const held = gate();
      const release = gate();
      const holder = f.seed.begin(async (tx) => {
        if (forgetFirst) await tx`select 1 from memories where id = ${memoryId} for update`;
        else await tx`select 1 from source_items where id = ${sourceId} for update`;
        held.open();
        await release.opened;
      });
      await held.opened;
      const runForget = () =>
        forget(f.ctx, caller, { id: memoryId, reason: 'The client moved it', correction });
      const runDelete = () => deleteSource(f.ctx, caller, { id: sourceId });
      // The first call starts now, the second once the first waits for the held row.
      const turn = gate();
      const forgetting = (forgetFirst ? Promise.resolve() : turn.opened).then(runForget);
      const deleting = (forgetFirst ? turn.opened : Promise.resolve()).then(runDelete);
      // Unhandled until allSettled below: keep a rejection from failing the run on its own.
      forgetting.catch(() => {});
      deleting.catch(() => {});
      await untilWaiting(1);
      turn.open();
      await untilWaiting(2);
      release.open();
      const [h, forgotten, deleted] = await Promise.allSettled([holder, forgetting, deleting]);
      const label = `round ${round}, ${forgetFirst ? 'forget' : 'delete'} first`;
      const reason = (settled: PromiseSettledResult<unknown>) =>
        settled.status === 'rejected'
          ? { code: pgErrorCode(settled.reason) ?? settled.reason?.code, error: settled.reason }
          : null;

      expect(h.status, label).toBe('fulfilled');
      expect(reason(deleted), label).toBeNull();
      if (forgetFirst) {
        // The forget retires the memory, then the delete takes it with its source.
        expect(reason(forgotten), label).toBeNull();
        if (forgotten.status === 'fulfilled') {
          expect(forgotten.value.memory.status, label).toBe('retired');
          expect(forgotten.value.replacement?.text ?? null, label).toBe(correction ?? null);
        }
      } else {
        // The delete took the memory with its source: the forget finds it gone, as it does today.
        expect(forgotten.status, label).toBe('rejected');
        if (forgotten.status === 'rejected') {
          expect(forgotten.reason, label).toMatchObject({
            code: 'not_found',
            message: 'No such memory',
          });
        }
      }
      expect(await exists('source_items', sourceId), label).toBe(false);
      expect(await exists('memories', memoryId), label).toBe(false);
      // Both windows count as before: each call that went through once, the refused forget not.
      const [key] = await f.seed`
        select paused_at, cardinality(guard_events)::int as events
          from agent_keys where key_id = ${keyId}`;
      expect({ ...key }, label).toEqual({ paused_at: null, events: forgetFirst ? 2 : 1 });
      const [deleteEvent] = await f.seed`
        select detail from audit_events
         where workspace_id = ${f.ws} and action = 'source.delete' and resource_id = ${sourceId}`;
      expect(deleteEvent?.detail, label).toEqual({
        kind: 'session',
        quotes: 1,
        memories: 1,
        guard: 'delete',
        keyId,
      });
      const forgets = await f.seed`
        select 1 from audit_events
         where workspace_id = ${f.ws} and action = 'memory.forget' and resource_id = ${memoryId}`;
      expect(forgets.length, label).toBe(forgetFirst ? 1 : 0);
    }
  }, 180_000);
});
