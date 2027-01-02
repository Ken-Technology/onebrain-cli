// The chunk job and the daily purge on one memory at once (DEV-15052). purge_deleted() locks the
// deleted folder's node row for update, then deletes the memory's chunk, whose cascade reaches its
// vectors. The chunk job deleted the vectors first and the chunk second, so each could hold what
// the other waited for, and Postgres ended one with a deadlock (40P01), as 69-purge-deleted.test.ts
// step 24 saw in CI. Each round runs the real chunk job and the real purge, each on its own
// connection, in one of the two orders. The memory's chunk has two vectors, one per model, and a
// third connection holds one of them until the second call waits too, so the chunk job stops
// between its two deletes. What moves a step on is a lock wait seen in pg_stat_activity, not a sleep.
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { indexOwner } from '../../src/chunks/index-owner.ts';
import { pgErrorCode } from '../../src/errors.ts';
import { purgeDeleted } from '../../src/lifecycle/purge.ts';
import { createFolder } from '../../src/tree/folders.ts';
import { type Fixture, setup } from './fixture.ts';

let fx: Fixture;
beforeAll(async () => {
  fx = await setup();
});
afterAll(() => fx?.close());

/** Resolves when `n` backends of this test's database wait for a lock; fails after 20 seconds. */
async function untilWaiting(n: number): Promise<void> {
  for (let tries = 0; tries < 800; tries++) {
    const [row] = await fx.admin.execute<{ n: number }>(sql`
      select count(*)::int as n from pg_stat_activity
       where datname = current_database() and wait_event_type = 'Lock'`);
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

/** A memory in a folder deleted 31 days ago, its one chunk with a vector of 'fake' and one of 'old-model'. */
async function seed(round: number): Promise<{ memoryId: string; chunkId: string }> {
  const path = `old-${round}`;
  await createFolder(fx.ctx, fx.asA, { path });
  const folder = await fx.nodeId(path);
  const memoryId = await fx.addMemory(`The old plan, round ${round}.`, folder);
  await indexOwner(fx.deps, { workspaceId: fx.kenso, ownerKind: 'memory', ownerId: memoryId });
  await fx.admin.execute(sql`
    insert into chunk_embeddings (workspace_id, chunk_id, node_id, owner_principal_id, model_id, embedding)
    select workspace_id, id, node_id, owner_principal_id, 'old-model', ${`[${Array(1024).fill(0.5)}]`}::halfvec
      from chunks where owner_id = ${memoryId}`);
  const rows = await fx.chunksOf(memoryId);
  expect(rows.map((row) => row.model_id).sort()).toEqual(['fake', 'old-model']);
  await fx.admin.execute(
    sql`update nodes set deleted_at = now() - interval '31 days' where id = ${folder}`,
  );
  return { memoryId, chunkId: rows[0]?.id as string };
}

describe('the chunk job and the purge on one memory at once', () => {
  it('never deadlock, whichever starts first', async () => {
    for (let round = 0; round < 4; round++) {
      const chunkFirst = round % 2 === 0;
      const { memoryId, chunkId } = await seed(round);

      // The vector row the first call stops at: the chunk job deletes it before the chunk, the
      // purge's cascade after the chunk.
      const held = gate();
      const release = gate();
      const holder = fx.admin.transaction(async (tx) => {
        await tx.execute(sql`
          select 1 from chunk_embeddings
           where chunk_id = ${chunkId} and model_id = 'old-model' for update`);
        held.open();
        await release.opened;
      });
      await held.opened;
      const runChunk = () =>
        indexOwner(fx.deps, { workspaceId: fx.kenso, ownerKind: 'memory', ownerId: memoryId });
      const runPurge = () => purgeDeleted({ db: fx.deps.db });
      // The first call starts now, the second once the first waits for the held row.
      const turn = gate();
      const chunking = (chunkFirst ? Promise.resolve() : turn.opened).then(runChunk);
      const purging = (chunkFirst ? turn.opened : Promise.resolve()).then(runPurge);
      // Unhandled until allSettled below: keep a rejection from failing the run on its own.
      chunking.catch(() => {});
      purging.catch(() => {});
      await untilWaiting(1);
      turn.open();
      await untilWaiting(2);
      release.open();
      const [h, chunked, purged] = await Promise.allSettled([holder, chunking, purging]);
      const label = `round ${round}, ${chunkFirst ? 'chunk job' : 'purge'} first`;
      const reason = (settled: PromiseSettledResult<unknown>) =>
        settled.status === 'rejected'
          ? { code: pgErrorCode(settled.reason) ?? settled.reason?.code, error: settled.reason }
          : null;

      expect(h.status, label).toBe('fulfilled');
      expect(reason(chunked), label).toBeNull();
      expect(reason(purged), label).toBeNull();
      // purgeDeleted logs a workspace whose purge failed and goes on: a deadlock there is `failed`.
      expect(purged.status === 'fulfilled' && purged.value, label).toMatchObject({
        failed: 0,
        nodes: 1,
        memories: 1,
      });
      expect(await fx.chunksOf(memoryId), label).toHaveLength(0);
      const [left] = await fx.admin.execute<{ n: number }>(
        sql`select count(*)::int as n from memories where id = ${memoryId}`,
      );
      expect(left?.n, label).toBe(0);
    }
  }, 120_000);
});
