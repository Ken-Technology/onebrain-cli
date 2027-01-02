import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  agentKeys,
  askSigningIn,
  type Caller,
  literal,
  MEMORY_SCOPES,
  principals,
  SCOPES,
  type Scope,
  type SignInRow,
  type Tx,
  withPrincipal,
} from '@onebrain/db';
import { and, asc, desc, eq, isNull, type SQL, sql } from 'drizzle-orm';
import { recordAudit } from '../audit/record.ts';
import { DomainError } from '../errors.ts';
import { requireAdmin, requirePerson } from '../identity/roles.ts';
import { normalizePath } from '../tree/nodes.ts';
import type { AgentKey, Ctx, WorkspaceKey } from '../types.ts';
import { KEY_ID_LENGTH, KEY_PREFIX, KEY_SECRET_LENGTH } from './key-format.ts';
import { mayHaveScope, requireKeyScopes, requireScope } from './scopes.ts';

// <prefix><keyId>_<secret>, both base62 (key-format.ts). Anchored: the bearer is the key.
const KEY = new RegExp(
  `^${KEY_PREFIX}([0-9A-Za-z]{${KEY_ID_LENGTH}})_([0-9A-Za-z]{${KEY_SECRET_LENGTH}})$`,
);
const BASE62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const sha256Hex = (text: string) => createHash('sha256').update(text).digest('hex');

/** Random base62 text. Bytes of 248 and up are skipped so every character is equally likely. */
function base62(length: number): string {
  let out = '';
  while (out.length < length) {
    for (const byte of randomBytes(length * 2)) {
      if (byte < 248 && out.length < length) out += BASE62.charAt(byte % 62);
    }
  }
  return out;
}

/** A new secret for a key: its text for whoever holds the key, and the hash the database keeps. */
export function newKeySecret(): { secret: string; hash: string } {
  const secret = base62(KEY_SECRET_LENGTH);
  return { secret, hash: sha256Hex(secret) };
}

/** The whole key, as its holder sends it. */
export const keyText = (keyId: string, secret: string) => `${KEY_PREFIX}${keyId}_${secret}`;

/** What sign_in_agent_key answers (packages/db/sql/431-key-sign-in.sql). */
type KeySignIn = SignInRow & {
  secret_hash: string;
  scopes: Scope[];
  path_prefix: string | null;
  agent_name: string;
  workspace_slug: string;
  owner_role: 'admin' | 'editor' | 'viewer' | null;
  paused_at: string | Date | null;
  agent_messages: boolean;
  use_noted: boolean;
};

/**
 * Resolves an agent key (a bearer that starts with ob_) to its caller. An owned agent acts for its
 * person with the person's role; a workspace-owned agent acts for itself with no role. A key that
 * is malformed, wrong, revoked or expired, of a deleted agent, or whose person left the workspace
 * is unauthorized; a good key used against another workspace's slug is not_found.
 */
export async function authenticateAgentKey(
  ctx: Omit<Ctx, 'embed'>,
  bearer: string,
  workspaceSlug: string | null,
  via: string,
): Promise<Caller> {
  const key = partsOf(bearer);
  // The raw handle only calls the definer functions in packages/db/sql/431-key-sign-in.sql: no
  // workspace is known yet that a policy could scope to.
  const [row] = await ctx.db.execute<KeySignIn>(sql`select * from ${signInOf(key.keyId)}`);
  const caller = callerOfKey(row, key, { workspaceSlug, via }, randomUUID());
  if (!row?.use_noted) await noteUse(ctx, key.keyId);
  return caller;
}

/** A bearer as a request carries it: `workspaceSlug` is the workspace its address names, if any. */
export type Credentials = { bearer: string; workspaceSlug: string | null; via: string };

const refused = () => new DomainError('unauthorized', 'The agent key is not valid');

function partsOf(bearer: string): { keyId: string; secret: string } {
  const [, keyId, secret] = KEY.exec(bearer) ?? [];
  if (!keyId || !secret) throw refused();
  return { keyId, secret };
}

/** The caller a key signs in as, or why it does not: every check that refuses one is here. */
function callerOfKey(
  row: KeySignIn | undefined,
  key: { keyId: string; secret: string },
  { workspaceSlug, via }: Omit<Credentials, 'bearer'>,
  requestId: string,
): Caller {
  if (!row) throw refused();
  const expected = Buffer.from(row.secret_hash, 'hex');
  const given = Buffer.from(sha256Hex(key.secret), 'hex');
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) throw refused();
  const owned = row.owner_kind === 'user';
  if (owned && (row.owner_role === null || row.owner_principal_id === null)) throw refused();
  if (workspaceSlug !== null && workspaceSlug !== row.workspace_slug) {
    throw new DomainError('not_found', 'No such workspace');
  }
  return {
    principalId: row.agent_id,
    kind: 'agent',
    displayName: row.agent_name,
    email: null,
    workspaceId: row.workspace_id,
    workspaceSlug: row.workspace_slug,
    role: owned ? row.owner_role : null,
    ownerPrincipalId: owned ? row.owner_principal_id : null,
    actsAs: owned ? (row.owner_principal_id as string) : row.agent_id,
    // As its person's role is now, which this sign-in read: control and admin go with the admin's role.
    scopes: row.scopes.filter((scope) => mayHaveScope(owned ? row.owner_role : null, scope)),
    pathPrefix: row.path_prefix,
    via,
    requestId,
    keyId: key.keyId,
    agentMessages: row.agent_messages,
    // The pause the large-deletion guard set (packages/db/sql/91-key-pause.sql). A paused key still
    // signs in and reads; requireScope refuses what it writes.
    ...(row.paused_at ? { keyPausedAt: new Date(row.paused_at).toISOString() } : {}),
  };
}

const signInOf = (keyId: string) => sql`sign_in_agent_key(${literal(keyId)})`;

/** Notes that a key was used, once a minute: the app shows it to the minute. It waits for no lock. */
async function noteUse(ctx: Pick<Ctx, 'db'>, keyId: string): Promise<void> {
  await ctx.db.execute(sql`select touch_agent_key(${literal(keyId)})`);
}

/**
 * authenticateAgentKey and askAsPrincipal in one round trip: the key signs in with the first statement of
 * the transaction that then runs `statements`, so what the key may do holds for their answers. None of
 * them takes effect for a key that is refused. But a paused key signs in too, and requireScope, which
 * asks for its scopes and its pause, runs after them. So they read, or write only what a key may that is
 * paused and has the scope `read`: that a session is there (seenForLine in messages/take.ts).
 */
export async function askWithKey(
  ctx: Omit<Ctx, 'embed'>,
  { bearer, workspaceSlug, via }: Credentials,
  statements: SQL[],
): Promise<{ caller: Caller; answers: Record<string, unknown>[][] }> {
  const key = partsOf(bearer);
  const requestId = randomUUID();
  // Whatever refuses a key in callerOfKey leaves no row here, and Postgres then runs none of the others.
  const signIn = sql`
    select * from ${signInOf(key.keyId)}
     where secret_hash = ${literal(sha256Hex(key.secret))}
       and (owner_kind <> 'user' or owner_role is not null)
       ${workspaceSlug === null ? sql`` : sql`and workspace_slug = ${literal(workspaceSlug)}`}`;
  const asked = await askSigningIn<KeySignIn>(ctx.db, requestId, signIn, statements);
  if (!asked.row) {
    await authenticateAgentKey(ctx, bearer, workspaceSlug, via); // says why it is refused
    throw refused();
  }
  const caller = callerOfKey(asked.row, key, { workspaceSlug, via }, requestId);
  if (!asked.row.use_noted) await noteUse(ctx, key.keyId);
  return { caller, answers: asked.answers };
}

const keyColumns = {
  id: agentKeys.id,
  keyId: agentKeys.keyId,
  scopes: agentKeys.scopes,
  pathPrefix: agentKeys.pathPrefix,
  expiresAt: agentKeys.expiresAt,
  lastUsedAt: agentKeys.lastUsedAt,
  revokedAt: agentKeys.revokedAt,
  createdAt: agentKeys.createdAt,
};
type KeyRow = { [K in keyof typeof keyColumns]: (typeof agentKeys.$inferSelect)[K] };

// paused_at and pause_reason come from packages/db/sql/91-key-pause.sql, not from schema.ts, so
// they are read as SQL text and are absent from a row an insert returns.
const pauseColumns = {
  pausedAt: sql<string | null>`paused_at`,
  pauseReason: sql<'large_deletions' | null>`pause_reason`,
};
const listedColumns = { ...keyColumns, ...pauseColumns };
type Pause = { pausedAt: string | Date | null; pauseReason: 'large_deletions' | null };

const iso = (at: Date | null) => at?.toISOString() ?? null;
const toAgentKey = (row: KeyRow & Partial<Pause>): AgentKey => ({
  ...row,
  expiresAt: iso(row.expiresAt),
  lastUsedAt: iso(row.lastUsedAt),
  revokedAt: iso(row.revokedAt),
  createdAt: row.createdAt.toISOString(),
  pausedAt: row.pausedAt ? new Date(row.pausedAt).toISOString() : null,
  pauseReason: row.pauseReason ?? null,
});

/**
 * Throws unless the caller may do this with a live agent of their workspace: not_found when there
 * is none with this id, forbidden when they may not. A key acts as its agent's owner, so only the
 * owner creates an owned agent's keys; the owner and any workspace admin list and revoke them and
 * delete the agent. A workspace-owned agent is its admins'. Call requirePerson first. Postgres
 * holds the same rule (agent_key_right in packages/db/sql/22-agent-owners.sql). Answers whether a
 * person owns the agent.
 */
export async function requireAgentRight(
  tx: Tx,
  caller: Caller,
  agentId: string,
  need: 'create' | 'revoke',
): Promise<{ owned: boolean }> {
  const [agent] = await tx
    .select({ owner: principals.ownerPrincipalId })
    .from(principals)
    .where(
      and(
        eq(principals.id, agentId),
        eq(principals.kind, 'agent'),
        eq(principals.workspaceId, caller.workspaceId),
        isNull(principals.deletedAt),
      ),
    );
  if (!agent) throw new DomainError('not_found', 'No such agent');
  if (agent.owner === null) {
    requireAdmin(caller);
  } else if (agent.owner !== caller.principalId) {
    if (need === 'create') {
      throw new DomainError('forbidden', "Only the agent's owner can create its keys");
    }
    if (caller.role !== 'admin') {
      throw new DomainError('forbidden', "Only the agent's owner or a workspace admin can do this");
    }
  }
  return { owned: agent.owner !== null };
}

/** GET agents/{id}/keys, newest first. Never the secret or its hash. Its owner or an admin. */
export async function listKeys(
  ctx: Ctx,
  caller: Caller,
  input: { agentId: string },
): Promise<{ data: AgentKey[] }> {
  requirePerson(caller);
  requireScope(caller, 'read');
  return withPrincipal(ctx.db, caller, async (tx) => {
    await requireAgentRight(tx, caller, input.agentId, 'revoke');
    const rows = await tx
      .select(listedColumns)
      .from(agentKeys)
      .where(
        and(
          eq(agentKeys.workspaceId, caller.workspaceId),
          eq(agentKeys.agentPrincipalId, input.agentId),
        ),
      )
      .orderBy(desc(agentKeys.createdAt));
    await recordAudit(tx, caller, {
      action: 'key.list',
      resourceKind: 'agent',
      resourceId: input.agentId,
      detail: { count: rows.length },
    });
    return { data: rows.map(toAgentKey) };
  });
}

/**
 * POST agents/{id}/keys: the key (ob_<keyId>_<secret>) is returned once and never stored. An owned
 * agent's owner only, since the key acts as them; a workspace agent's, an admin. Without scopes it gets
 * those over memory: one over the coding agents is given only by name (requireKeyScopes).
 */
export async function createKey(
  ctx: Ctx,
  caller: Caller,
  input: { agentId: string; scopes?: Scope[]; pathPrefix?: string; expiresAt?: string },
): Promise<AgentKey & { key: string }> {
  requirePerson(caller);
  requireScope(caller, 'write');
  const named: readonly Scope[] = input.scopes ?? MEMORY_SCOPES;
  const scopes = SCOPES.filter((scope) => named.includes(scope));
  if (scopes.length === 0) {
    throw new DomainError(
      'invalid_request',
      `Give at least one of the scopes ${SCOPES.join(', ')}`,
    );
  }
  const pathPrefix = input.pathPrefix === undefined ? '' : normalizePath(input.pathPrefix);
  const expiresAt = input.expiresAt === undefined ? null : new Date(input.expiresAt);
  if (expiresAt && !(expiresAt.getTime() > Date.now())) {
    throw new DomainError('invalid_request', 'expiresAt must be a time in the future');
  }

  return withPrincipal(ctx.db, caller, async (tx) => {
    const { owned } = await requireAgentRight(tx, caller, input.agentId, 'create');
    requireKeyScopes(caller, owned, scopes);
    const { row, key } = await issueKey(tx, caller, {
      agentId: input.agentId,
      scopes,
      pathPrefix: pathPrefix === '' ? null : pathPrefix,
      expiresAt,
    });
    await recordAudit(tx, caller, {
      action: 'key.create',
      resourceKind: 'agent_key',
      resourceId: row.id,
      detail: { agentId: input.agentId, scopes },
    });
    return { ...toAgentKey(row), key };
  });
}

/**
 * Makes the key of an agent the caller may create keys for: its row, and the key itself, which
 * nothing keeps. For createKey, a new device (identity/invites.ts) and an app that connects
 * (identity/oauth.ts), which check the caller and the scopes and record the event. With no scopes: those
 * over memory.
 */
export async function issueKey(
  tx: Tx,
  caller: Caller,
  input: Pick<typeof agentKeys.$inferInsert, 'pathPrefix' | 'expiresAt'> & {
    agentId: string;
    scopes?: Scope[];
  },
): Promise<{ row: KeyRow; key: string }> {
  const keyId = base62(KEY_ID_LENGTH);
  const { secret, hash } = newKeySecret();
  // Locked for share, so a removal or a leave of the caller waits for this key and then revokes
  // it, or this read finds them gone (identity/members.ts). For an owned agent the caller is its
  // owner, the person the key acts as: requireAgentRight lets no one else create its keys.
  const [member] = await tx.execute(sql`
    select 1 from workspace_members
     where workspace_id = ${caller.workspaceId} and principal_id = ${caller.principalId}
       for share`);
  if (!member) throw new DomainError('not_found', 'No such workspace');
  const { agentId, scopes = [...MEMORY_SCOPES], ...limits } = input;
  const rows = await tx
    .insert(agentKeys)
    .values({
      workspaceId: caller.workspaceId,
      agentPrincipalId: agentId,
      keyId,
      secretHash: hash,
      scopes,
      ...limits,
    })
    .returning(keyColumns);
  return { row: rows[0] as KeyRow, key: keyText(keyId, secret) };
}

/**
 * DELETE agents/{id}/keys/{keyId}: keyId is the public 12-character id. Its owner or an admin.
 * The agent's open writes (pending and deferred) that no key it still holds may write are
 * superseded, so the loop never applies what a revoked key queued, and the empty file of a new-file
 * one goes (S-tier task 114; supersede_keyless_proposals in
 * packages/db/sql/292-stier-proposer-may-write.sql). A paused key still counts here: the loop
 * drops its rows (loop/gates/legacy-apply.ts). A key limited to another folder does not.
 * key.revoke carries how many.
 */
export async function revokeKey(
  ctx: Ctx,
  caller: Caller,
  input: { agentId: string; keyId: string },
): Promise<void> {
  requirePerson(caller);
  requireScope(caller, 'write');
  await withPrincipal(ctx.db, caller, async (tx) => {
    await requireAgentRight(tx, caller, input.agentId, 'revoke');
    const rows = await tx
      .update(agentKeys)
      .set({ revokedAt: new Date() })
      .where(
        and(
          eq(agentKeys.workspaceId, caller.workspaceId),
          eq(agentKeys.agentPrincipalId, input.agentId),
          eq(agentKeys.keyId, input.keyId),
          isNull(agentKeys.revokedAt),
        ),
      )
      .returning({ id: agentKeys.id });
    const row = rows[0];
    if (!row) throw new DomainError('not_found', 'No such key');
    const [superseded] = await tx.execute<{ n: number }>(
      sql`select supersede_keyless_proposals(${input.agentId}::uuid) as n`,
    );
    await recordAudit(tx, caller, {
      action: 'key.revoke',
      resourceKind: 'agent_key',
      resourceId: row.id,
      detail: { agentId: input.agentId, superseded: Number(superseded?.n ?? 0) },
    });
  });
}

/**
 * POST agents/{id}/keys/{keyId}/resume: lifts the pause the large-deletion guard set
 * (files/guard.ts). A workspace admin only, not the agent's owner: the pause stops a runaway
 * agent, and an owner can still mint a new key. keyId is the public 12-character id. A key that
 * is not paused comes back as it is.
 */
export async function resumeKey(
  ctx: Ctx,
  caller: Caller,
  input: { agentId: string; keyId: string },
): Promise<AgentKey> {
  requireAdmin(caller);
  requireScope(caller, 'write');
  return withPrincipal(ctx.db, caller, async (tx) => {
    await requireAgentRight(tx, caller, input.agentId, 'revoke'); // not_found for no such agent
    const theKey = and(
      eq(agentKeys.workspaceId, caller.workspaceId),
      eq(agentKeys.agentPrincipalId, input.agentId),
      eq(agentKeys.keyId, input.keyId),
    );
    const [found] = await tx.select({ id: agentKeys.id }).from(agentKeys).where(theKey);
    if (!found) throw new DomainError('not_found', 'No such key');
    // The app role cannot change the pause columns itself (refuse_agent_key_change).
    await tx.execute(sql`select resume_agent_key(${input.keyId})`);
    const [row] = await tx.select(listedColumns).from(agentKeys).where(theKey);
    await recordAudit(tx, caller, {
      action: 'key.resume',
      resourceKind: 'agent_key',
      resourceId: found.id,
      detail: { keyId: input.keyId },
    });
    return toAgentKey(row as NonNullable<typeof row>);
  });
}

/**
 * GET keys: the keys of the workspace's live agents, newest first, each with its agent. A
 * workspace admin sees every one; anyone else the keys of the agents they own: the owner filter
 * here decides which keys a member sees.
 * Revoked keys are listed, as GET agents/{id}/keys lists them. Never the secret or its hash.
 * People only.
 */
export async function listAllKeys(ctx: Ctx, caller: Caller): Promise<{ data: WorkspaceKey[] }> {
  requireScope(caller, 'read');
  requirePerson(caller);
  return withPrincipal(ctx.db, caller, async (tx) => {
    const rows = await tx
      .select({ ...listedColumns, agentId: principals.id, agentName: principals.displayName })
      .from(agentKeys)
      .innerJoin(principals, eq(principals.id, agentKeys.agentPrincipalId))
      .where(
        and(
          eq(agentKeys.workspaceId, caller.workspaceId),
          eq(principals.kind, 'agent'),
          eq(principals.workspaceId, caller.workspaceId),
          isNull(principals.deletedAt),
          caller.role === 'admin' ? undefined : eq(principals.ownerPrincipalId, caller.principalId),
        ),
      )
      .orderBy(desc(agentKeys.createdAt), asc(agentKeys.keyId));
    await recordAudit(tx, caller, {
      action: 'key.list',
      resourceKind: 'agent_key',
      detail: { count: rows.length },
    });
    return {
      data: rows.map(({ agentId, agentName, ...row }) => ({
        ...toAgentKey(row),
        agent: { id: agentId, displayName: agentName },
      })),
    };
  });
}
