// DEV-35560: readers working the same memories as sets while a person moves some, forgets some
// and the daily purge takes a deleted folder. indexMemories holds many memories' locks at once, so
// this is where a wrong lock order would show: as a deadlock (40P01) on either side, a chunk left
// on a memory that was just forgotten, or a live memory left without one. Each round runs the real
// move, forget and purge, each on its own connection, and ends with every job they queued run.
import type { ChunkJob } from '@onebrain/core';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { indexMemories, indexOwner } from '../../src/chunks/index-owner.ts';
import { DomainError, pgErrorCode } from '../../src/errors.ts';
import { purgeDeleted } from '../../src/lifecycle/purge.ts';
import { forget } from '../../src/memories/forget.ts';
import { moveMemories } from '../../src/memories/move.ts';
import { createFolder } from '../../src/tree/folders.ts';
import { type Fixture, setup } from './fixture.ts';

let fx: Fixture;
const queued: ChunkJob[] = [];
beforeAll(async () => {
  fx = await setup();
  // What a move and a forget queue after their commit, kept for the readers.
  fx.ctx.queue = {
    send: async (name: string, data: ChunkJob) => {
      if (name === 'chunk') queued.push(data);
      return 'job-id';
    },
    insert: async (name: string, jobs: { data: ChunkJob }[]) => {
      if (name === 'chunk') queued.push(...jobs.map((job) => job.data));
      return null;
    },
  } as unknown as typeof fx.ctx.queue;
});
afterAll(() => fx?.close());

/** One fetched batch, as the worker's chunk handler works it: the set, then what it left, alone. */
async function work(jobs: ChunkJob[], sets: boolean): Promise<void> {
  const left = sets ? await indexMemories(fx.deps, fx.kenso, jobs) : jobs;
  for (const job of left) await indexOwner(fx.deps, job);
}

const deadlock = (error: unknown) =>
  pgErrorCode(error) === '40P01' ||
  // conflictOnDeadlock's words (memories/move.ts): a deadlock a move answers as 409.
  (error instanceof DomainError && error.message.startsWith('The memories changed while'));

const FETCH = 20;

it.each([
  ['as sets', true],
  ['job by job, as before', false],
])(
  'readers %s beside a move, a forget and the purge: no deadlock, nothing forgotten keeps a chunk, nothing live lacks one',
  async (_name, sets) => {
    const deadlocks: unknown[] = [];
    let moved = 0;
    let forgotten = 0;
    const guard = async (run: () => Promise<unknown>) => {
      try {
        await run();
      } catch (error) {
        if (deadlock(error)) deadlocks.push(error);
        else if (!(error instanceof DomainError)) throw error; // a 409 or a 404 of the race is an answer
      }
    };
    for (let round = 0; round < 3; round++) {
      const base = `race-${sets ? 'sets' : 'alone'}-${round}`;
      for (const name of ['a', 'b', 'gone']) {
        await createFolder(fx.ctx, fx.asA, { path: `${base}/${name}` });
      }
      const [a, gone] = [await fx.nodeId(`${base}/a`), await fx.nodeId(`${base}/gone`)];
      const inA: string[] = [];
      const mine: string[] = [];
      const inGone: string[] = [];
      for (let i = 0; i < 40; i++) {
        inA.push(await fx.addMemory(`Round ${round}: client ${i} renews in spring`, a, 'accepted'));
        mine.push(await fx.addMemory(`Round ${round}: my note ${i} on renewals`, null, 'accepted'));
        if (i < 20)
          inGone.push(await fx.addMemory(`Round ${round}: old plan ${i}`, gone, 'accepted'));
      }
      const all = [...inA, ...mine, ...inGone];
      const jobs = (more: Partial<ChunkJob>): ChunkJob[] =>
        all.map((ownerId) => ({ workspaceId: fx.kenso, ownerKind: 'memory', ownerId, ...more }));
      queued.length = 0;
      const reader = async (list: ChunkJob[]) => {
        for (let at = 0; at < list.length; at += FETCH) {
          await guard(() => work(list.slice(at, at + FETCH), sets));
        }
      };
      await Promise.all([
        // The backlog's jobs, the same again the other way round (a second reader's sets), and a
        // third job for every memory that embeds (a save's own), which is never in a set.
        reader(jobs({ bulk: true })),
        reader(jobs({ bulk: true }).reverse()),
        reader(jobs({})),
        // The first 30 of the folder move, ten a call; the last 10 and 8 private ones are forgotten.
        // Never the same memory: a move that meets a forget answers 409, and then moves nothing.
        (async () => {
          for (let at = 0; at < 30; at += 10) {
            await guard(async () => {
              const ids = inA.slice(at, at + 10);
              moved += (await moveMemories(fx.ctx, fx.asA, { ids, to: `${base}/b` })).moved;
            });
          }
        })(),
        (async () => {
          for (const id of [...inA.slice(30), ...mine.slice(0, 8)]) {
            await guard(async () => {
              await forget(fx.ctx, fx.asA, { id, reason: 'No longer true' });
              forgotten += 1;
            });
          }
        })(),
        (async () => {
          await fx.admin.execute(
            sql`update nodes set deleted_at = now() - interval '31 days' where id = ${gone}`,
          );
          await guard(async () => {
            const report = await purgeDeleted(fx.deps);
            expect(report.failed).toBe(0);
          });
        })(),
      ]);
      // What the move and the forget queued, worked the same way until nothing is left.
      while (queued.length > 0) await work(queued.splice(0, FETCH), sets);

      const rows = await fx.admin.execute<{
        id: string;
        live: boolean;
        chunks: number;
        placed: number;
      }>(sql`
      select m.id,
             m.status in ('unreviewed', 'accepted', 'archived') and (m.valid_to is null or m.valid_to > now())
               and (m.folder_node_id is null or exists (
                 select 1 from nodes f where f.id = m.folder_node_id and f.deleted_at is null)) as live,
             (select count(*)::int from chunks c where c.owner_id = m.id) as chunks,
             (select count(*)::int from chunks c where c.owner_id = m.id
                and c.node_id is not distinct from m.folder_node_id
                and c.owner_principal_id is not distinct from
                    (case when m.folder_node_id is null then m.owner_principal_id end)) as placed
      from memories m where m.id = any (${`{${all.join(',')}}`}::uuid[])`);
      const wrong = rows.filter((row) =>
        row.live ? row.chunks !== 1 || row.placed !== 1 : row.chunks !== 0,
      );
      expect(wrong.map((row) => ({ ...row }))).toEqual([]);
      const [orphans] = await fx.admin.execute<{ n: number }>(sql`
      select count(*)::int as n from chunks c
       where c.owner_id = any (${`{${all.join(',')}}`}::uuid[])
         and not exists (select 1 from memories m where m.id = c.owner_id)`);
      expect(orphans?.n).toBe(0);
    }
    expect(deadlocks).toEqual([]);
    // Every move and every forget went through, so each round did race them.
    expect({ moved, forgotten }).toEqual({ moved: 90, forgotten: 54 });
  },
  // Three rounds of 100 memories with six writers each: 6 to 12 seconds, and past the default 30
  // on a machine with no time to spare.
  180_000,
);
