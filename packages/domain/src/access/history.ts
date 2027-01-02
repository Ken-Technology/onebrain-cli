import { type Caller, withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { requirePath, requireScope } from '../agents/scopes.ts';
import { recordAudit } from '../audit/record.ts';
import { DomainError } from '../errors.ts';
import { requirePerson } from '../identity/roles.ts';
import { findNode, normalizePath } from '../tree/nodes.ts';
import type { AccessEvent, Ctx } from '../types.ts';
import { pathNotFound } from './hints.ts';

/** How many of the workspace's newest audit rows one read looks at: audit_events has no index on action. */
const WINDOW = 100_000;

// A grant's row or a node's kept columns, as audit_access_change wrote them (to_jsonb, snake_case).
type Recorded = {
  grantee_kind?: 'principal' | 'group';
  grantee_id?: string;
  role?: 'view' | 'edit' | 'manage';
  access?: 'open' | 'restricted' | null;
};
type Row = {
  seq: string;
  at: Date | string;
  actorId: string;
  action: 'access.change' | 'reviewer.add' | 'reviewer.remove';
  kind: string; // an access.change's is 'grant' or 'node'
  op: 'insert' | 'update' | 'delete' | null; // null on a reviewer event
  before: Recorded | null;
  after: Recorded | null;
  // A reviewer event's person or group (access/reviewers.ts). An access.change has neither.
  principal: string | null;
  group: string | null;
};

/**
 * GET access/history: who gave and took access on a path, newest first, for people who manage it: this node's
 * grants added, changed and removed, restricting and opening it, and reviewers added and removed, from the
 * workspace's newest 100,000 audit rows (92-access-audit.sql). No workspace key check, so it answers after a
 * revoke too.
 */
export async function listAccessHistory(
  ctx: Ctx,
  caller: Caller,
  input: { path: string; limit?: number; cursor?: string },
): Promise<{ data: AccessEvent[]; nextCursor: string | null }> {
  requirePerson(caller);
  requireScope(caller, 'read');
  const path = normalizePath(input.path);
  requirePath(caller, path);
  const limit = Math.min(input.limit ?? 50, 200);
  const before = parseCursor(input.cursor);

  return withPrincipal(ctx.db, caller, async (tx) => {
    const node = await findNode(tx, caller, path);
    // A file with no version yet is a pending proposal for a new file: not there, as in GET tree.
    if (!node || (node.kind === 'file' && !node.currentVersion)) {
      throw await pathNotFound(tx, caller, path, 'Not found');
    }
    const [own] = await tx.execute<{ level: string | null }>(
      sql`select node_access(${node.id}::uuid) as level`,
    );
    if (own?.level !== 'manage') {
      throw new DomainError(
        'forbidden',
        'Only someone who manages this can read its access history',
      );
    }
    const ws = caller.workspaceId;
    // seq counts up by one per workspace, so the window and the cursor are a range on the one index,
    // (workspace_id, seq). The floor is a number, not a subquery: under row-level security Postgres keeps a
    // subquery's condition out of the index scan. An update that leaves the role as it was is not a change.
    const [top] = await tx.execute<{ seq: string }>(sql`
      select coalesce(max(seq), 0)::text as seq from audit_events where workspace_id = ${ws}`);
    const floor = Number(top?.seq ?? 0) - WINDOW;
    const rows = Array.from(
      await tx.execute<Row>(sql`
        select e.seq::text as seq, e.occurred_at as at, e.actor_principal_id as "actorId",
               e.action, e.resource_kind as kind, e.detail->>'op' as op,
               e.detail->'before' as before, e.detail->'after' as after,
               e.detail->>'principal' as principal, e.detail->>'group' as "group"
          from audit_events e
         where e.workspace_id = ${ws}
           and e.seq > ${floor}::bigint
           ${before === null ? sql`` : sql`and e.seq < ${before}::bigint`}
           and ((e.action = 'access.change'
                 and ((e.resource_kind = 'grant'
                       and coalesce(e.detail->'after'->>'node_id', e.detail->'before'->>'node_id') = ${node.id}
                       and (e.detail->>'op' <> 'update'
                            or (e.detail->'after'->>'role') is distinct from (e.detail->'before'->>'role')))
                   or (e.resource_kind = 'node' and e.resource_id = ${node.id}::uuid
                       and ((e.detail->'after'->>'access' = 'restricted'
                             and (e.detail->'before'->>'access') is distinct from 'restricted')
                         or (e.detail->'after'->>'access' = 'open'
                             and e.detail->'before'->>'access' = 'restricted')))))
             or (e.action in ('reviewer.add', 'reviewer.remove') and e.resource_id = ${node.id}::uuid))
         order by e.seq desc
         limit ${limit + 1}`),
    );
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    const nextCursor = rows.length > limit && last ? last.seq : null;

    const state = (row: Row): Recorded => row.after ?? row.before ?? {};
    // Whose grant changed, or who became or stopped being a reviewer: a person or a group.
    const granteeOf = (row: Row): Recorded => {
      if (row.principal) return { grantee_kind: 'principal', grantee_id: row.principal };
      if (row.group) return { grantee_kind: 'group', grantee_id: row.group };
      return row.action === 'access.change' && row.kind === 'grant' ? state(row) : {};
    };
    const granted = page.map(granteeOf);
    const idsOf = (kind: Recorded['grantee_kind']) =>
      granted.flatMap((grant) => (grant.grantee_kind === kind ? (grant.grantee_id ?? []) : []));
    const principalIds = [...new Set([...page.map((row) => row.actorId), ...idsOf('principal')])];
    const groupIds = [...new Set(idsOf('group'))];
    const people = await tx.execute<{ id: string; name: string }>(sql`
      select id, display_name as name from principals
       where id = any (${`{${principalIds.join(',')}}`}::uuid[])`);
    const groups = await tx.execute<{ id: string; name: string }>(sql`
      select id, name from groups
       where workspace_id = ${ws} and id = any (${`{${groupIds.join(',')}}`}::uuid[])`);
    const names = new Map([...people, ...groups].map((found) => [found.id, found.name] as const));
    // Someone who left the workspace, a deleted group and the nil uuid of plain SQL have no row here.
    const ref = (id: string) => ({ id, displayName: names.get(id) ?? 'unknown' });

    const data = page.map((row): AccessEvent => {
      const now = state(row);
      const base = { at: new Date(row.at).toISOString(), actor: ref(row.actorId) };
      const who = granteeOf(row).grantee_id;
      const grantee = who ? ref(who) : null;
      if (row.action !== 'access.change')
        return { ...base, action: row.action, grantee, level: null };
      if (row.kind === 'node') {
        const action = now.access === 'restricted' ? 'folder.restrict' : 'folder.open';
        return { ...base, action, grantee: null, level: null };
      }
      const action =
        row.op === 'insert' ? 'grant.add' : row.op === 'delete' ? 'grant.remove' : 'grant.change';
      return { ...base, action, grantee, level: now.role ?? null };
    });
    await recordAudit(tx, caller, {
      action: 'access.history',
      resourceKind: 'node',
      resourceId: node.id,
      detail: { count: data.length },
    });
    return { data, nextCursor };
  });
}

/** The last seq of the page before. At most 18 digits: the route allows more, which overflows a bigint. */
function parseCursor(cursor: string | undefined): string | null {
  if (cursor === undefined || cursor === '') return null;
  if (!/^\d{1,18}$/.test(cursor)) {
    throw new DomainError('invalid_request', 'cursor is not valid');
  }
  return cursor;
}
