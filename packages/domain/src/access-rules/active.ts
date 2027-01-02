import { type Caller, type Tx, withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { requireScope } from '../agents/scopes.ts';
import { recordAudit } from '../audit/record.ts';
import { requireAdmin } from '../identity/roles.ts';
import type { Ctx } from '../types.ts';

/** Whether the workspace has an active access rule. Without one nothing is hidden. */
export async function accessRulesActive(tx: Tx): Promise<boolean> {
  const [row] = await tx.execute<{ active: boolean }>(sql`select access_rules_active() as active`);
  return row?.active === true;
}

/** The same for an admin's screen: what learning switched off means depends on it. Nobody else may know. */
export async function isRuleOn(ctx: Ctx, caller: Caller): Promise<boolean> {
  requireScope(caller, 'read');
  requireAdmin(caller);
  return withPrincipal(ctx.db, caller, async (tx) => {
    const on = await accessRulesActive(tx);
    await recordAudit(tx, caller, { action: 'access_rule.any', resourceKind: 'access_rule' });
    return on;
  });
}
