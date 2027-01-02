// forget with a correction against the loop's merge. The merge takes the dedupe locks, then the
// memory rows (loop/merge.ts applyAll); forget takes the correction's dedupe lock first too, so the
// two cannot wait for each other. Each test makes the merge's two steps with one connection and
// runs the real forget on another, in one of the two interleavings that deadlocked when forget took
// the row lock first. What moves a step on is a lock wait seen in pg_stat_activity, not a sleep.

import { withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { forget } from '../../src/memories/forget.ts';
import { dedupeKey, memoryScope } from '../../src/memories/keys.ts';
import { remember } from '../../src/memories/remember.ts';
import { lockKey } from '../../src/memories/store.ts';
import { ensureFolder } from '../../src/tree/nodes.ts';
import { type Fixture, setup } from './fixture.ts';

let fx: Fixture;
beforeAll(async () => {
  fx = await setup();
  await withPrincipal(fx.ctx.db, fx.asA, (tx) => ensureFolder(tx, fx.asA, 'clients/acme'));
});
afterAll(() => fx?.close());

/** Resolves when `n` backends of this test's database wait for a lock; fails after 10 seconds. */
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

const gate = () => {
  let open: () => void = () => {};
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, opened };
};

async function seed(text: string, correction: string) {
  const { memory } = await remember(fx.ctx, fx.asA, { text, folder: 'clients/acme' });
  const [row] = await fx.admin.execute<{ folder_node_id: string }>(
    sql`select folder_node_id from memories where id = ${memory.id}`,
  );
  const key = await fx.admin.transaction((tx) =>
    dedupeKey(tx, fx.ctx, fx.kenso, memoryScope(row?.folder_node_id ?? null, null), correction),
  );
  return { id: memory.id, key };
}

const lockRow = (tx: Parameters<typeof lockKey>[0], id: string) =>
  tx.execute(sql`select id from memories where id = ${id} for update`);

describe('forget with a correction against a merge', () => {
  it('does not deadlock when the merge holds the dedupe lock first', async () => {
    const { id, key } = await seed('Renewal is in March', 'Renewal is in April');
    const locked = gate();
    const go = gate();
    // The merge: the dedupe lock, then (once forget waits for it) the memory row.
    const merge = fx.admin.transaction(async (tx) => {
      await lockKey(tx, key);
      locked.open();
      await go.opened;
      await lockRow(tx, id);
    });
    await locked.opened;
    const forgotten = forget(fx.ctx, fx.asA, {
      id,
      reason: 'The client moved it',
      correction: 'Renewal is in April',
    });
    await untilWaiting(1); // forget waits for the dedupe lock
    go.open();
    const [m, f] = await Promise.allSettled([merge, forgotten]);
    expect(m.status).toBe('fulfilled');
    expect(f.status).toBe('fulfilled');
    expect(f.status === 'fulfilled' && f.value.replacement?.text).toBe('Renewal is in April');
  });

  it('does not deadlock when forget holds the dedupe lock first', async () => {
    const { id, key } = await seed('Kickoff is on Monday', 'Kickoff is on Tuesday');
    const held = gate();
    const release = gate();
    // Holds the memory row, so forget stops at its row lock after it took the dedupe lock.
    const holder = fx.admin.transaction(async (tx) => {
      await lockRow(tx, id);
      held.open();
      await release.opened;
    });
    await held.opened;
    const forgotten = forget(fx.ctx, fx.asA, {
      id,
      reason: 'The client moved it',
      correction: 'Kickoff is on Tuesday',
    });
    await untilWaiting(1); // forget waits for the row
    // The merge: the dedupe lock, then the memory row.
    const merge = fx.admin.transaction(async (tx) => {
      await lockKey(tx, key);
      await lockRow(tx, id);
    });
    await untilWaiting(2); // the merge waits too
    release.open();
    const [h, f, m] = await Promise.allSettled([holder, forgotten, merge]);
    expect(h.status).toBe('fulfilled');
    expect(f.status).toBe('fulfilled');
    expect(m.status).toBe('fulfilled');
    expect(f.status === 'fulfilled' && f.value.replacement?.text).toBe('Kickoff is on Tuesday');
  });
});
