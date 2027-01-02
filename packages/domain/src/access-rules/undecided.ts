import { type Caller, withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { requireScope } from '../agents/scopes.ts';
import { recordAudit } from '../audit/record.ts';
import { requireAdmin } from '../identity/roles.ts';
import type { Ctx } from '../types.ts';
import type { Undecided } from './types.ts';

/**
 * How many memories show to one person alone because nothing decided, for the admin screen
 * (access_undecided). Numbers only, left out of the audit event.
 */
export async function countUndecided(ctx: Ctx, caller: Caller): Promise<Undecided> {
  requireScope(caller, 'read');
  requireAdmin(caller);
  return withPrincipal(ctx.db, caller, async (tx) => {
    const [count] = await tx.execute<Undecided>(
      sql`select waiting, unsure from access_undecided()`,
    );
    await recordAudit(tx, caller, {
      action: 'access_rule.undecided',
      resourceKind: 'access_rule',
    });
    return { waiting: count?.waiting ?? 0, unsure: count?.unsure ?? 0 };
  });
}
