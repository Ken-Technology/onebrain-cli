import { type Caller, type Tx, withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { requirePath, requireScope } from '../agents/scopes.ts';
import { recordAudit } from '../audit/record.ts';
import { requirePerson } from '../identity/roles.ts';
import { findNode, normalizePath } from '../tree/nodes.ts';
import type { Ctx, NodeRow, Reader } from '../types.ts';
import { pathNotFound } from './hints.ts';

type Level = 'view' | 'edit' | 'manage';
// One row of readers_explained (packages/db/sql/101-readers.sql).
type Explained = {
  id: string;
  level: Level;
  viaRole: 'admin' | 'editor' | 'viewer' | null;
  reaching: { nodeId: string; role: Level; groupId: string | null }[];
};

/**
 * People only: it names members by email. A caller who manages the path also gets each reader's level and
 * rules; anyone else gets null. A path the caller cannot read answers as a missing one. No workspace key
 * check, so it answers after a revoke too.
 */
export async function listReaders(
  ctx: Ctx,
  caller: Caller,
  input: { path: string },
): Promise<{ count: number; data: Reader[] }> {
  requirePerson(caller);
  requireScope(caller, 'read');
  const path = normalizePath(input.path);
  requirePath(caller, path);

  return withPrincipal(ctx.db, caller, async (tx) => {
    const node = await findNode(tx, caller, path);
    // A file with no version yet is a pending proposal for a new file: not there, as in GET tree.
    if (!node || (node.kind === 'file' && !node.currentVersion)) {
      throw await pathNotFound(tx, caller, path, 'Not found');
    }
    const people = await tx.execute<{
      id: string;
      kind: 'user' | 'agent';
      displayName: string;
      email: string | null;
    }>(sql`
      select p.id, p.kind, p.display_name as "displayName", p.email
        from unnest(readers_of(${node.id}::uuid)) as r(id)
        join principals p on p.id = r.id
       order by lower(p.display_name) collate "C", p.id`);
    const explained = await explain(tx, caller, node); // empty unless the caller manages the node
    const data = Array.from(people, (person): Reader => {
      const found = explained.get(person.id);
      return {
        principal: {
          id: person.id,
          name: person.email ?? person.displayName,
          displayName: person.displayName,
          kind: person.kind,
          email: person.email,
        },
        level: found?.level ?? null,
        reasons: found?.reasons ?? null,
      };
    });
    await recordAudit(tx, caller, {
      action: 'access.readers',
      resourceKind: 'node',
      resourceId: node.id,
      detail: { count: data.length, managed: explained.size > 0 },
    });
    return { count: data.length, data };
  });
}

/** Each reader's level and reasons, by id. Empty when the caller does not manage the node. */
async function explain(
  tx: Tx,
  caller: Caller,
  node: NodeRow,
): Promise<Map<string, { level: Level; reasons: string[] }>> {
  const rows = Array.from(
    await tx.execute<Explained>(sql`
      select reader_id as id, level, via_role as "viaRole", reaching
        from readers_explained(${node.id}::uuid)`),
  );
  const groupIds = [
    ...new Set(rows.flatMap((row) => row.reaching.flatMap((grant) => grant.groupId ?? []))),
  ];
  const groups = await tx.execute<{ id: string; name: string }>(sql`
    select id, name from groups
     where workspace_id = ${caller.workspaceId} and id = any (${`{${groupIds.join(',')}}`}::uuid[])`);
  const groupName = new Map(Array.from(groups, (group) => [group.id, group.name] as const));
  // A folder on the way down has a path that is a prefix of the node's: nothing is looked up.
  const chain = [...node.ancestors, node.id];
  const parts = node.path.split('/');
  const pathOf = (id: string) => parts.slice(0, chain.indexOf(id) + 1).join('/');

  const reasonsOf = (row: Explained): string[] => {
    if (node.visibility === 'private') return ['Owner of this private item'];
    const reasons: string[] = [];
    if (row.viaRole === 'admin') reasons.push('Workspace admin');
    for (const grant of row.reaching) {
      const through = grant.groupId
        ? ` through the group ${groupName.get(grant.groupId) ?? 'unknown'}`
        : '';
      reasons.push(`Grant of ${grant.role} on ${pathOf(grant.nodeId)}${through}`);
    }
    if (row.viaRole === 'editor') reasons.push('Editor role');
    if (row.viaRole === 'viewer') reasons.push('Viewer role');
    return reasons;
  };
  return new Map(
    rows.map((row) => [row.id, { level: row.level, reasons: reasonsOf(row) }] as const),
  );
}
