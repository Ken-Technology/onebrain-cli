import type { Tx } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import type { Member } from '../types.ts';

/** How many of the workspace's newest audit events lastActiveAt reads. No index serves more. */
export const ACTIVITY_SCAN = 100_000;

type Row = Omit<Member, 'lastActiveAt' | 'address'> & { address: string | null };

/**
 * The workspace's members with every field of Member, by email, narrowed by `where`, which may name
 * m (the workspace_members row) and p (the principal). joined: the person has signed in once
 * (principals.subject is set at first sign-in, but not by a GitHub account an admin linked). orgRole: their row in the workspace's
 * organization, through member_org_roles() (sql/101-members.sql). address: their fixed address for
 * agent messages, only where the workspace has them on. lastActiveAt is null unless `activity`. Internal to identity/: not exported from index.ts.
 */
export async function memberRows(
  tx: Tx,
  workspaceId: string,
  where: SQL = sql`true`,
  activity = false,
): Promise<Member[]> {
  const rows = [
    ...(await tx.execute<Row>(sql`
      select m.principal_id as "principalId", p.email, p.display_name as "displayName", m.role,
             p.subject is not null or p.id in (select members_in_by_github()) as joined,
             o.role as "orgRole", p.title, p.timezone,
             case when w.agent_messages then a.address end as address
        from workspace_members m
        join workspaces w on w.id = m.workspace_id
        join principals p on p.id = m.principal_id
        left join member_org_roles() o on o.principal_id = m.principal_id
        left join agent_addresses a
          on a.workspace_id = m.workspace_id and a.principal_id = m.principal_id
       where m.workspace_id = ${workspaceId} and ${where}
       order by p.email`)),
  ];
  const seen = activity ? await lastActive(tx, workspaceId) : new Map<string, string>();
  return rows.map(({ address, ...row }) => ({
    ...row,
    ...(address ? { address } : {}),
    lastActiveAt: seen.get(row.principalId) ?? null,
  }));
}

/**
 * When each principal last acted, by itself or through an agent acting for it, among the
 * workspace's newest ACTIVITY_SCAN audit events. audit_events has only the unique
 * (workspace_id, seq) index: the bound keeps this one backward walk of it.
 */
async function lastActive(tx: Tx, workspaceId: string): Promise<Map<string, string>> {
  const rows = await tx.execute<{ principalId: string; at: string | Date }>(sql`
    with recent as (
      select actor_principal_id, on_behalf_of, occurred_at from audit_events
       where workspace_id = ${workspaceId}
       order by seq desc
       limit ${ACTIVITY_SCAN})
    select principal_id as "principalId", max(occurred_at) as at
      from (select actor_principal_id as principal_id, occurred_at from recent
            union all
            select on_behalf_of, occurred_at from recent where on_behalf_of is not null) seen
     group by principal_id`);
  return new Map([...rows].map((row) => [row.principalId, new Date(row.at).toISOString()]));
}
