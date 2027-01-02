import { setTimeout as sleep } from 'node:timers/promises';
import type { Tx } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { DomainError } from '../errors.ts';

/** How long a change of the rules tries to get the lock, and how long it steps aside in between. */
const TRY_MS = 10_000;
const ASIDE_MS = 250;
/**
 * How long each try waits for the lock, growing. Saves queue behind a waiter, so they wait at most as long.
 */
const WAITS_MS = [250, 500, 1_000, 2_000];

/**
 * One rule write per workspace at a time, taken by every function changing what a rule is or whom it admits
 * (also access_rules_forget): otherwise two new rules both take the last slot, or a leaver stays in a new
 * rule.
 *
 * It waits on memory writers and saves queue behind it, so it waits briefly, lets them pass, then longer
 * (250ms to 2s): a short wait alone loses to overlapping savers. After TRY_MS it throws `busy`. Take it
 * before locking or changing anything.
 */
export async function lockRules(tx: Tx, workspaceId: string): Promise<void> {
  const until = Date.now() + TRY_MS;
  for (let tries = 0; ; tries += 1) {
    const wait = WAITS_MS[Math.min(tries, WAITS_MS.length - 1)] as number;
    const [lock] = await tx.execute<{ held: boolean }>(
      sql`select access_rules_lock(${workspaceId}::uuid, ${wait}::integer) as held`,
    );
    if (lock?.held) return;
    if (Date.now() >= until) {
      throw new DomainError(
        'busy',
        'Memories are being saved right now, so the access rules could not change. Nothing was changed: try again.',
        { retryAfterSeconds: 5 },
      );
    }
    await sleep(ASIDE_MS);
  }
}

/**
 * The same lock shared, for whoever writes who sees a memory by the rules (save, move, merge, check): the
 * rules stay as read until it ends, so a rule switched on later finds every memory written without it. Take
 * it before any other lock and before reading the rules: a waiting rule switch lets nobody past it, so holding
 * a lock another writer needs would hold up all three.
 */
export async function holdRules(tx: Tx, workspaceId: string): Promise<void> {
  await tx.execute(
    sql`select pg_advisory_xact_lock_shared(hashtextextended(${`access-rules:${workspaceId}`}, 0))`,
  );
}
