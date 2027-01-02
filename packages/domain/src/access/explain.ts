import { type Caller, type Scope, type Tx, withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { requirePath, requireScope } from '../agents/scopes.ts';
import { recordAudit } from '../audit/record.ts';
import { DomainError } from '../errors.ts';
import { findNode, isPrivatePath, normalizePath } from '../tree/nodes.ts';
import type { Ctx } from '../types.ts';

type GrantRole = 'view' | 'edit' | 'manage';
type Decided =
  | 'principal_deleted'
  | 'not_member'
  | 'node_deleted'
  | 'private_owner'
  | 'admin_role'
  | 'grant'
  | 'member_role'
  | 'restricted_no_grant';
/** The rule that decided. The last two come with found false. */
export type AccessReason = Decided | 'private_space' | 'not_found';
type GrantVia = { grantId: string; role: GrantRole; through: 'direct' | 'group' };
type Key = {
  keyId: string;
  scopes: Scope[];
  pathPrefix: string | null;
  state: 'active' | 'expired' | 'revoked' | 'paused';
  covers: boolean;
};

/** Why a principal can or cannot read or write a path, and what would change it. */
export type AccessExplanation = {
  found: boolean;
  path: string;
  action: 'read' | 'write';
  nodeId: string | null;
  subject: {
    id: string;
    kind: 'user' | 'agent';
    name: string; // a person's email, an agent's name
    actsAs: { id: string; name: string } | null; // an owned agent's person
    role: 'admin' | 'editor' | 'viewer' | null;
    member: boolean;
    deleted: boolean;
  };
  level: 'none' | GrantRole | null;
  writePolicy: 'review' | 'direct' | null;
  reason: AccessReason;
  restrictedAt: string | null; // the path of the nearest restricted folder
  grants: (GrantVia & { path: string; group: string | null })[];
  why: string[];
  need: { text: string; command: string | null } | null;
  keys: Key[] | null;
};
type Subject = AccessExplanation['subject'];
// What explain_access answers when found is true (packages/db/sql/93-explain-access.sql).
type Answer = {
  found: boolean;
  level: 'none' | GrantRole;
  writePolicy: 'review' | 'direct';
  restrictedAt: string | null;
  grants: (GrantVia & { nodeId: string; groupId: string | null })[];
  reason: Decided;
};

const PRIVATE_SPACE =
  'Paths under me/ are private to each person. Only they read their own. No role and no grant changes that.';

/** A principal the asker may see, by id. With byName also a member by email or a live agent by name. */
async function findSubject(tx: Tx, caller: Caller, who: string, byName: boolean): Promise<Subject> {
  const ws = caller.workspaceId;
  const [row] = await tx.execute<{
    id: string;
    kind: 'user' | 'agent';
    name: string;
    ownerId: string | null;
    ownerName: string | null;
    role: Subject['role'];
    deleted: boolean;
  }>(sql`
    select p.id, p.kind, coalesce(p.email, p.display_name) as name,
           p.owner_principal_id as "ownerId", o.email as "ownerName", m.role,
           (p.deleted_at is not null or coalesce(o.deleted_at is not null, false)) as deleted
      from principals p
      left join principals o on o.id = p.owner_principal_id
      left join workspace_members m on m.workspace_id = ${ws}
           and m.principal_id = coalesce(p.owner_principal_id, p.id)
     where (p.id::text = ${who}
            or (${byName} and p.kind = 'user' and p.email = ${who.toLowerCase()})
            or (${byName} and p.kind = 'agent' and p.display_name = ${who} and p.deleted_at is null))
       and (p.workspace_id = ${ws} or p.id in (${caller.principalId}, ${caller.actsAs})
            or exists (select 1 from workspace_members x
                        where x.workspace_id = ${ws} and x.principal_id = p.id))
     order by p.kind = 'user' desc
     limit 1`);
  if (!row) throw new DomainError('not_found', 'No such member or agent');
  const { ownerId, ownerName, ...subject } = row;
  // 'unknown': the owner left the workspace, so the asker cannot see them.
  const actsAs = ownerId ? { id: ownerId, name: ownerName ?? 'unknown' } : null;
  return { ...subject, actsAs, member: row.role !== null };
}

/** The agent's keys with their state, for a person who asks: listing keys is a person's (listKeys). */
async function keysOf(tx: Tx, caller: Caller, subject: Subject, path: string) {
  if (subject.kind !== 'agent' || caller.kind !== 'user') return null;
  // paused_at comes from 91-key-pause.sql and is not in schema.ts, so this is raw SQL.
  const rows = await tx.execute<Omit<Key, 'covers'>>(sql`
    select key_id as "keyId", scopes, path_prefix as "pathPrefix",
           case when revoked_at is not null then 'revoked'
                when expires_at <= now() then 'expired'
                when paused_at is not null then 'paused'
                else 'active' end as state
      from agent_keys
     where workspace_id = ${caller.workspaceId} and agent_principal_id = ${subject.id}
     order by created_at desc`);
  return Array.from(rows, (key) => {
    const prefix = key.pathPrefix ?? '';
    return { ...key, covers: prefix === '' || path === prefix || path.startsWith(`${prefix}/`) };
  });
}

/**
 * Postgres decides (explain_access) and refuses an asker who is neither the principal nor a workspace admin
 * (OB403). This adds paths, names, sentences and `need`. No scope check and no audit event: the caller owns
 * both.
 *
 * found is false, with nothing else said, for a path under me/ that is not the subject's own (with no lookup)
 * and for a path the asker reads nothing of: a hidden path and a missing one answer the same.
 */
export async function explainAccess(
  tx: Tx,
  caller: Caller,
  input: { principalId: string; path: string; action: 'read' | 'write' },
): Promise<AccessExplanation> {
  const path = normalizePath(input.path);
  const { action } = input;
  const subject = await findSubject(tx, caller, input.principalId, false);
  const nothing = {
    found: false,
    path,
    action,
    nodeId: null,
    subject,
    level: null,
    writePolicy: null,
    restrictedAt: null,
    grants: [],
    need: null,
    keys: null,
  };
  if (isPrivatePath(path) && (subject.actsAs?.id ?? subject.id) !== caller.actsAs) {
    return { ...nothing, reason: 'private_space', why: [PRIVATE_SPACE] };
  }
  const unreadable: AccessExplanation = {
    ...nothing,
    reason: 'not_found',
    why: [`Nothing readable at ${path}. It does not exist, or you have no access to it.`],
  };
  const node = await findNode(tx, caller, path);
  // A file with no version yet is a pending proposal for a new file: not there, as in GET tree.
  if (!node || (node.kind === 'file' && !node.currentVersion)) return unreadable;
  const [row] = await tx.execute<{ answer: Answer }>(
    sql`select explain_access(${subject.id}::uuid, ${node.id}::uuid) as answer`,
  );
  if (!row?.answer.found) return unreadable;
  const { level, reason, writePolicy } = row.answer;

  // A folder on the way down has a path that is a prefix of the node's: nothing is looked up, so
  // a folder the asker cannot read is named only by what the asker typed.
  const chain = [...node.ancestors, node.id];
  const parts = node.path.split('/');
  const pathOf = (id: string) => parts.slice(0, chain.indexOf(id) + 1).join('/');
  const restrictedAt = row.answer.restrictedAt ? pathOf(row.answer.restrictedAt) : null;
  const groupIds = row.answer.grants.flatMap((grant) => grant.groupId ?? []);
  const groups = await tx.execute<{ id: string; name: string }>(sql`
    select id, name from groups
     where workspace_id = ${caller.workspaceId} and id = any (${`{${groupIds.join(',')}}`}::uuid[])`);
  const groupName = new Map(Array.from(groups, (group) => [group.id, group.name] as const));
  const grants = row.answer.grants.map(({ nodeId, groupId, ...grant }) => ({
    ...grant,
    path: pathOf(nodeId),
    group: groupId ? (groupName.get(groupId) ?? 'unknown') : null,
  }));

  const acting = subject.actsAs?.name ?? subject.name; // whose access applies, and who a grant names
  const workspaceAgent = subject.kind === 'agent' && !subject.actsAs;
  const rules: Partial<Record<Decided, string>> = {
    principal_deleted: `${subject.name} is deleted and cannot sign in.`,
    not_member: workspaceAgent
      ? `${subject.name} is a workspace agent, not a member. Roles give it nothing: it reads only what a grant names.`
      : `${acting} is not a member of this workspace.`,
    node_deleted: `${path} is deleted.`,
    private_owner: `${path} is under me/, which is private to its owner.`,
    admin_role: `${acting} is a workspace admin. An admin manages every shared file and folder.`,
    member_role: `${acting} is a member with the ${subject.role} role, and no folder on the way to ${path} is restricted.`,
  };
  const rule = rules[reason];
  const why: string[] = [];
  if (subject.actsAs) {
    why.push(`${subject.name} is an agent of ${acting} and has that person's access.`);
  }
  if (rule) {
    why.push(rule);
  } else if (restrictedAt) {
    why.push(`${restrictedAt} is restricted. Roles do not reach inside it.`); // grant, or none
  }
  if (reason === 'restricted_no_grant') {
    why.push(`No grant on ${restrictedAt} or above names ${acting} or a group they are in.`);
  }
  for (const grant of grants) {
    const to = grant.through === 'group' ? `the group ${grant.group}` : acting;
    why.push(`A grant of ${grant.role} on ${grant.path} to ${to} reaches ${acting}.`);
  }
  const readOnly = action === 'write' && level === 'view';
  if (readOnly) {
    why.push(`${acting} can read ${path} but not change it.`);
  }

  const role = action === 'write' ? 'edit' : 'view';
  const put = (on: string) =>
    `onebrain admin grants put ${on} --principal ${acting} --role ${role}`;
  const agentWrite = action === 'write' && subject.kind === 'agent';
  let need: AccessExplanation['need'] = null;
  if (reason === 'principal_deleted' || reason === 'node_deleted') {
    need = { text: 'Nothing can be given.', command: null };
  } else if (reason === 'restricted_no_grant' && restrictedAt) {
    need = {
      text: `A grant of ${role} on ${restrictedAt} or below, to ${acting} or a group they are in. A manager of that folder or a workspace admin gives it.`,
      command: put(restrictedAt),
    };
  } else if (reason === 'not_member' && workspaceAgent) {
    need = {
      text: `A workspace agent needs a grant instead: ${role} on ${path} or a folder above it.`,
      command: put(path),
    };
  } else if (reason === 'not_member') {
    need = { text: 'Membership of the workspace.', command: null };
  } else if (readOnly) {
    // Inside a restricted folder the editor role gives nothing, so it is not offered there.
    const start = restrictedAt ? 'A' : 'The editor role, or a';
    need = { text: `${start} grant of edit on the file or a folder above it.`, command: put(path) };
  } else if (agentWrite && writePolicy === 'review' && level !== 'none') {
    const text = "Nothing more: the write is accepted and waits for a person's review.";
    need = { text, command: null };
  }

  return {
    found: true,
    path,
    action,
    nodeId: node.id,
    subject,
    level,
    writePolicy,
    reason,
    restrictedAt,
    grants,
    why,
    need,
    keys: await keysOf(tx, caller, subject, path),
  };
}

/**
 * Left out, `who` is the caller, which anyone may ask. About someone else is a workspace admin's, refused
 * before anything is looked up, so a refusal never says whether `who` exists.
 */
export async function explainAccessFor(
  ctx: Ctx,
  caller: Caller,
  input: { who?: string | undefined; path: string; action: 'read' | 'write' },
): Promise<AccessExplanation> {
  requireScope(caller, 'read');
  const path = normalizePath(input.path);
  requirePath(caller, path);
  const { who, action } = input;
  const self = caller.kind === 'user' ? caller.email : caller.displayName;
  const own = who === undefined || [caller.principalId, caller.actsAs, self].includes(who);
  if (!own && (caller.kind === 'agent' || caller.role !== 'admin')) {
    throw new DomainError('forbidden', 'Only a workspace admin can ask about someone else');
  }
  return withPrincipal(ctx.db, caller, async (tx) => {
    const principalId =
      who === undefined || who === self
        ? caller.principalId
        : (await findSubject(tx, caller, who, true)).id;
    const explanation = await explainAccess(tx, caller, { principalId, path, action });
    await recordAudit(tx, caller, {
      action: 'access.explain',
      resourceKind: 'node',
      resourceId: explanation.nodeId,
      detail: { subjectId: principalId, nodeId: explanation.nodeId, level: explanation.level },
    });
    return explanation;
  });
}
