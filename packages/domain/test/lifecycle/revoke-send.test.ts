// A key revoke and what was open at it (DEV-37742). The job deletes the readable words of a
// workspace's messages, and the vectors its forgets kept. A send or a forget that read the key before
// the revoke writes them with its commit: the job deletes what is there, waits for the transactions
// that are open, and deletes again, so it finds them in either order. The order of the two decides, so
// the tests set it and time nothing: they stop the write once it has read the key for the last time. It
// has not come to its audit event then, whose lock the revoke takes too: past that, the revoke itself
// waits for the write.
import { withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { deleteSearchData, revokeWorkspaceKey } from '../../src/lifecycle/revoke.ts';
import { forget } from '../../src/memories/forget.ts';
import { remember } from '../../src/memories/remember.ts';
import { sendMessage } from '../../src/messages/index.ts';
import { holdingDb } from '../loop/helpers.ts';
import {
  alice,
  before,
  bob,
  ctx,
  fx,
  row,
  session,
  useSummaries,
  worker,
} from '../messages/summaries-fixture.ts';
import { someoneWaits, waitingJob } from './held.ts';

useSummaries();

// A revoke cannot be undone: each test gets the key back as it was before.
type Key = { state: string; wrapped_key: Buffer; recovery_wrapped_key: Buffer | null };
let key: Key;
beforeEach(async () => {
  key = await row<Key>(sql`
    select state, wrapped_key, recovery_wrapped_key from workspace_keys where workspace_id = ${fx.kenso}`);
});
afterEach(async () => {
  await fx.admin.execute(sql`
    update workspace_keys set state = ${key.state}, wrapped_key = ${key.wrapped_key},
                              recovery_wrapped_key = ${key.recovery_wrapped_key}
     where workspace_id = ${fx.kenso}`);
});

/** Revokes the key once `write` has come to its `stop`, and runs the job before or after its commit. */
async function revokedBeside<T>(
  job: 'before the commit' | 'after the commit',
  write: (stop: () => Promise<void>) => Promise<T>,
): Promise<T> {
  let arrived = () => {};
  const stopped = new Promise<void>((resolve) => {
    arrived = resolve;
  });
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const writing = write(() => {
    arrived();
    return gate;
  });
  writing.catch(() => {});
  try {
    await Promise.race([stopped, writing]);
    await revokeWorkspaceKey(ctx, fx.asAdmin); // it does not wait for the write
    const { db, waits } = waitingJob(worker.db);
    if (job === 'after the commit') {
      release();
      await writing;
      await deleteSearchData(db, fx.kenso);
    } else {
      let ended = false;
      const deleting = deleteSearchData(db, fx.kenso).finally(() => {
        ended = true;
      });
      deleting.catch(() => {});
      await someoneWaits(fx.admin, () => ended || waits());
      release();
      await deleting;
    }
    return await writing;
  } finally {
    release();
  }
}

describe.each(['after the commit', 'before the commit'] as const)(
  'a key-revoke job that starts %s of',
  (job) => {
    it('a send that was open at the revoke leaves none of its words', async () => {
      const from = await session(alice);
      const to = await session(bob);
      const [sent] = await revokedBeside(job, (stop) => {
        // What it sends together with its commit: the message, its words, the event, the counts.
        const db = holdingDb(ctx.db, ({ batch }) => ({
          batch: async (statements) => {
            await stop();
            return batch(statements);
          },
        }));
        return sendMessage({ ...ctx, db }, alice, {
          from: from.address,
          to: to.address,
          text: 'The quokka invoice is due on Friday.',
        });
      });
      expect(sent).toMatchObject({ state: 'sent' });
      expect(
        await row(sql`
          select (select count(*)::int from agent_message_words where workspace_id = ${fx.kenso}) as words,
                 (select state from workspace_keys where workspace_id = ${fx.kenso}) as key`),
      ).toEqual({ words: 0, key: 'revoked' });
    });

    it('a forget that was open at the revoke leaves no vector', async () => {
      const { memory } = await remember(ctx, fx.asA, { text: `The quokka is fed ${job}.` });
      await fx.index({ kind: 'memory', id: memory.id });
      await revokedBeside(job, (stop) =>
        forget({ ...ctx, db: before(/set_forgotten_text/, stop, ctx.db).db }, fx.asA, {
          id: memory.id,
          reason: 'No longer true',
        }),
      );
      expect(
        await row(sql`
          select (select status from memories where id = ${memory.id}) as status,
                 (select count(*)::int from forgotten_memories where workspace_id = ${fx.kenso}) as kept`),
      ).toEqual({ status: 'retired', kept: 0 });
    });
  },
);

it('deletes what was there at once, also when a transaction stays open until the job is told to stop', async () => {
  const from = await session(alice);
  const to = await session(bob);
  await sendMessage(ctx, alice, {
    from: from.address,
    to: to.address,
    text: 'The quokka contract is signed.',
  });
  const words = () =>
    row(
      sql`select count(*)::int as words from agent_message_words where workspace_id = ${fx.kenso}`,
    );
  expect(await words()).toEqual({ words: 1 });
  await revokeWorkspaceKey(ctx, fx.asAdmin);
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let began = () => {};
  const running = new Promise<void>((resolve) => {
    began = resolve;
  });
  const open = withPrincipal(ctx.db, fx.asA, async (tx) => {
    await tx.execute(sql`select state from workspace_keys`);
    began();
    await gate;
  });
  try {
    await Promise.race([running, open]);
    const stop = new AbortController();
    const { db, waits } = waitingJob(worker.db);
    const deleting = deleteSearchData(db, fx.kenso, stop.signal);
    deleting.catch(() => {});
    await someoneWaits(fx.admin, waits);
    expect(await words()).toEqual({ words: 0 });
    stop.abort();
    await expect(deleting).rejects.toThrow();
  } finally {
    release();
    await open;
  }
});
