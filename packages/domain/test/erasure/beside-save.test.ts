// An erasure and a save that was open at its request (DEV-37744). The save commits when it commits,
// and nobody sees its memory before: the job waits for the transactions that are open when it starts,
// so its passes see the memory in either order. The order of the two decides, so the tests set it and
// time nothing: the save's transaction is held open after its last statement.
import { randomUUID } from 'node:crypto';
import { type SQL, sql } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { encryptField } from '../../src/crypto/index.ts';
import { runErasure } from '../../src/erasure/run.ts';
import { remember } from '../../src/memories/remember.ts';
import { type Fixture, setup } from '../chunks/fixture.ts';
import { held, someoneWaits, waitingJob } from '../lifecycle/held.ts';

let fx: Fixture;
beforeAll(async () => {
  fx = await setup();
});
afterAll(() => fx?.close());

const one = async <T>(query: SQL) => (await fx.admin.execute(query))[0] as T;

/**
 * A memory with the term, saved before the erasure is asked for and committed after it, and the
 * job started before or after that commit. Answers how many memories are left, and what the erasure
 * says that it did.
 */
async function erased(job: 'after the commit' | 'before the commit') {
  const save = held(fx.ctx.db);
  const saving = remember({ ...fx.ctx, db: save.db }, fx.asA, {
    text: `Uma Reyes signs the renewal ${job}.`,
  });
  saving.catch(() => {});
  try {
    await save.written;
    // The request's commit (requestErasure): the row, with its term.
    const id = randomUUID();
    const termEnc = await fx.admin.transaction(async (tx) =>
      Buffer.from(await encryptField(tx, fx.ctx, fx.kenso, 'erasures.term_enc', id, 'Uma Reyes')),
    );
    await fx.admin.execute(sql`
      insert into erasures (id, workspace_id, requested_by, term_kind, term_enc)
      values (${id}, ${fx.kenso}, ${fx.a}, 'name', ${termEnc})`);
    const { db, waits } = waitingJob(fx.deps.db);
    const run = () => runErasure({ ...fx.deps, db }, { workspaceId: fx.kenso, erasureId: id });
    if (job === 'before the commit') {
      let ended = false;
      const running = run().finally(() => {
        ended = true;
      });
      running.catch(() => {});
      await someoneWaits(fx.admin, () => ended || waits());
      save.release();
      await running;
    } else {
      save.release();
      await saving;
      await run();
    }
    const { memory } = await saving;
    return await one<{ left: number; state: string; counted: number }>(sql`
      select (select count(*)::int from memories where id = ${memory.id}) as left, state,
             (counts ->> 'memories')::int as counted
        from erasures where id = ${id}`);
  } finally {
    save.release();
  }
}

it('erases a memory whose save was open at the request, when the job starts after its commit', async () => {
  expect(await erased('after the commit')).toEqual({ left: 0, state: 'done', counted: 1 });
});

it('waits for that save when the job starts before its commit, and erases the memory', async () => {
  expect(await erased('before the commit')).toEqual({ left: 0, state: 'done', counted: 1 });
});
