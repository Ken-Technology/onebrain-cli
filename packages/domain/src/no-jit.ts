import type { Tx } from '@onebrain/db';
import { sql } from 'drizzle-orm';

/**
 * Call before a statement that reads improvements: its policy makes the planner price the query so high that
 * JIT compiles it for 1 to 2 seconds to run 0.2 (docs/performance.md). Ends with the transaction. Can go once
 * jit is off for the API's role.
 */
export async function withoutJit(tx: Tx): Promise<void> {
  await tx.execute(sql`select set_config('jit', 'off', true)`);
}
