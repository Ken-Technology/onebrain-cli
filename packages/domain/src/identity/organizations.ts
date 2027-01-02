import { type Caller, withUser } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { DomainError } from '../errors.ts';
import type { Ctx, Organization, UserSession } from '../types.ts';
import { mapPgError } from './pg-errors.ts';

/**
 * POST /v1/organizations: the caller owns it. Only ONEBRAIN_PLATFORM_ADMINS. No audit row: not tenant data.
 */
export async function createOrganization(
  ctx: Ctx,
  who: Caller | UserSession,
  input: { name: string },
): Promise<Organization> {
  // Outside a workspace, authenticate returns a full Caller only for an agent key.
  if ('workspaceId' in who) {
    throw new DomainError('forbidden', 'An agent belongs to no organization');
  }
  if (!ctx.env.ONEBRAIN_PLATFORM_ADMINS.includes(who.email.toLowerCase())) {
    throw new DomainError('forbidden', 'Only a platform admin can create an organization');
  }
  return withUser(ctx.db, who, async (tx) => {
    const created = await tx
      .execute<{ id: string }>(sql`select create_organization(${input.name}) as id`)
      .catch(mapPgError);
    const [organization] = await tx.execute<Organization>(
      sql`select id, name, region from organizations where id = ${created[0]?.id ?? null}`,
    );
    return { ...(organization as Organization) };
  });
}
