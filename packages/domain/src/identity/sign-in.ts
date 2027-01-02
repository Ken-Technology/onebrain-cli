import { randomUUID } from 'node:crypto';
import {
  askAsPrincipal,
  type Caller,
  MEMORY_SCOPES,
  principals,
  withUser,
  workspaces,
} from '@onebrain/db';
import { eq, type SQL, sql } from 'drizzle-orm';
import { askWithKey, authenticateAgentKey, type Credentials } from '../agents/keys.ts';
import { scopesOfPerson } from '../agents/scopes.ts';
import { DomainError } from '../errors.ts';
import type { Ctx, UserSession } from '../types.ts';
import { BOARD_TOKEN_PREFIX, personOfBoardToken } from './board-credential.ts';
import { personOfWebCredential, WEB_CREDENTIAL_PREFIX } from './web-credential.ts';

type Membership = {
  workspace_id: string;
  slug: string;
  role: 'admin' | 'editor' | 'viewer';
  agent_messages: boolean;
};

/** The message of a 403 not_invited with reason email_unverified. */
const UNVERIFIED_MESSAGE =
  'The email you signed in with is not verified yet: verify it, then sign in again';

const NO_EMAIL = 'No one has added this email to One Brain';
const NO_GITHUB =
  'No one has added this GitHub account to One Brain: ask an admin of your team to add its username';
/** Whether the issuer signed the person in at GitHub, as Auth0 writes it. */
export const isGithubSubject = (subject: unknown): boolean =>
  typeof subject === 'string' && subject.startsWith('github|');

/**
 * The refusal of somebody no admin added. An email the provider has not verified claims nothing,
 * whether or not an admin added it. The answer says that, and only that: it never tells whether the
 * address was added. Its message says it too, for the clients that show only the message (MCP
 * clients, scripts).
 */
function notInvited(subject: string, info: { email: string; emailVerified: boolean }): DomainError {
  if (info.email !== '' && !info.emailVerified) {
    return new DomainError('not_invited', UNVERIFIED_MESSAGE, { reason: 'email_unverified' });
  }
  return new DomainError('not_invited', isGithubSubject(subject) ? NO_GITHUB : NO_EMAIL);
}

/**
 * Resolves a bearer token to the caller of a workspace route, or to a UserSession for a route
 * outside a workspace (workspaceSlug null). An agent key (ob_...) goes to authenticateAgentKey,
 * the bearer a web session's exchange handed out (obw_...) to personOfWebCredential, and the token
 * of a person's sign-in from the board (obb_...) to personOfBoardToken.
 * A person's token is verified by the identity provider; the first time its subject is seen,
 * the person an admin added under the same verified email is claimed.
 */
export async function authenticate(
  ctx: Omit<Ctx, 'embed'>,
  bearer: string,
  workspaceSlug: string | null,
  via: string,
): Promise<Caller | UserSession> {
  if (bearer.startsWith('ob_')) {
    return authenticateAgentKey(ctx, bearer, workspaceSlug, via);
  }
  if (bearer.startsWith(WEB_CREDENTIAL_PREFIX)) {
    // Only the web app's exchange hands this bearer out (POST /v1/session/exchange), so 'rest'
    // stays the web app; the person and the workspace are read as for any other bearer.
    const person = await personOfWebCredential(ctx, bearer);
    return callerOfPerson(ctx, person, workspaceSlug, via);
  }
  if (bearer.startsWith(BOARD_TOKEN_PREFIX)) {
    // Never 'rest', whatever the header says: that is the web app. And no admin: whatever asks for
    // one refuses by itself (decideSession does the same). `board` tells the database, whose own
    // answers are then an editor's at most too (app_board, packages/db/sql/01-settings.sql).
    const person = await personOfBoardToken(ctx, bearer);
    const channel = via === 'mcp' ? 'mcp' : 'api';
    const caller = overMemory(await callerOfPerson(ctx, person, workspaceSlug, channel));
    return 'role' in caller && caller.role === 'admin'
      ? { ...caller, role: 'editor', board: true }
      : { ...caller, board: true };
  }
  const { principalId, client } = await personOfToken(ctx, bearer);
  // 'rest' is the web app alone, told by the client the issuer gave the token to, never by a
  // header (I22): a person's save there is tier 1. Any other client on REST (a script, an agent
  // holding its person's token, the CLI's or the Mac app's sign-in without its header) is 'api'.
  const { OIDC_WEB_CLIENT_ID: web, OIDC_CLI_CLIENT_ID: cli } = ctx.env;
  const channel = via === 'rest' && !(web && client === web) ? 'api' : via;
  const caller = await callerOfPerson(ctx, principalId, workspaceSlug, channel);
  if (client && (client === web || client === cli)) return caller;
  return { ...overMemory(caller), app: true };
}

/**
 * A person signed in through something else than the web app or onebrain login: an MCP client at the
 * provider, or a board. The page where they let it in says nothing of coding agents, so it has no scope
 * over them. What should have one gets a key made for it (agents/keys.ts).
 */
const overMemory = (caller: Caller | UserSession): Caller | UserSession =>
  'scopes' in caller ? { ...caller, scopes: [...MEMORY_SCOPES] } : caller;

/**
 * Signs a bearer in again and asks `statements` as its caller (askAsPrincipal), for what goes on after its
 * request, as an open line does. An agent key does both in one round trip (askWithKey).
 */
export async function askWithCredentials(
  ctx: Omit<Ctx, 'embed'>,
  credentials: Credentials,
  statements: SQL[],
): Promise<{ caller: Caller; answers: Record<string, unknown>[][] }> {
  const { bearer, workspaceSlug, via } = credentials;
  if (bearer.startsWith('ob_')) return askWithKey(ctx, credentials, statements);
  const caller = await authenticate(ctx, bearer, workspaceSlug, via);
  if (!('workspaceId' in caller)) throw new DomainError('not_found', 'No such workspace');
  return { caller, answers: await askAsPrincipal(ctx.db, caller, statements) };
}

/**
 * The person an issuer's token names: the token verified by the identity provider, its subject
 * resolved to a live person, or claimed for the person an admin added under the same verified
 * email. `client` is the client the issuer gave the token to, when the token names one.
 * `issuedAt` is its `iat` (seconds), when it has one.
 */
export async function personOfToken(
  ctx: Omit<Ctx, 'embed'>,
  bearer: string,
): Promise<{
  principalId: string;
  subject: string;
  client: string | undefined;
  issuedAt: number | undefined;
}> {
  let subject: string;
  let client: string | undefined;
  let issuedAt: number | undefined;
  try {
    ({ subject, client, issuedAt } = await ctx.identity.verify(bearer));
  } catch {
    throw new DomainError('unauthorized', 'The token is not valid');
  }

  // The raw handle only calls the sign-in functions in packages/db/sql/10-sign-in.sql: nothing
  // is known yet that a policy could scope to.
  const resolve = async () =>
    (await ctx.db.execute<{ id: string | null }>(sql`select resolve_sign_in(${subject}) as id`))[0]
      ?.id ?? null;
  let principalId = await resolve();
  if (!principalId) {
    let info: Awaited<ReturnType<typeof ctx.identity.userinfo>>;
    try {
      info = await ctx.identity.userinfo(bearer);
    } catch {
      throw new DomainError('unauthorized', 'The identity provider did not confirm the token');
    }
    if (info.emailVerified && info.email) {
      const claimed = await ctx.db.execute<{ id: string | null }>(
        sql`select claim_principal(${info.email}, ${subject}) as id`,
      );
      // Null also when a second request claimed it a moment ago: look once more.
      principalId = claimed[0]?.id ?? (await resolve());
    }
    if (!principalId) {
      throw notInvited(subject, info);
    }
  }
  return { principalId, subject, client, issuedAt };
}

/**
 * The caller a signed-in person is on this request: a UserSession outside a workspace, else the
 * person with their role in the workspace the address names, and the scopes that go with that role.
 * Read on every request, whatever signed the person in (the issuer's token, or a web session's
 * bearer): a person who is gone is unauthorized, and one who is not a member of the workspace finds
 * none.
 */
export async function callerOfPerson(
  ctx: Omit<Ctx, 'embed'>,
  principalId: string,
  workspaceSlug: string | null,
  channel: string,
): Promise<Caller | UserSession> {
  const id = principalId;
  const requestId = randomUUID();
  const rows = await withUser(ctx.db, { principalId: id, requestId }, (tx) =>
    tx
      .select({ email: principals.email, displayName: principals.displayName })
      .from(principals)
      .where(eq(principals.id, id)),
  );
  const me = rows[0];
  if (!me) {
    throw new DomainError('unauthorized', 'The token is not valid');
  }
  if (workspaceSlug === null) {
    return {
      principalId: id,
      email: me.email ?? '',
      displayName: me.displayName,
      requestId,
      via: channel,
    };
  }

  // Postgres takes no text with a NUL in it, so no workspace is called that and none is asked for.
  const [membership] = workspaceSlug.includes('\0')
    ? []
    : await ctx.db.execute<Membership>(
        sql`select workspace_id, slug, role, agent_messages from sign_in_member(${id}, ${workspaceSlug})`,
      );
  if (!membership) {
    throw new DomainError('not_found', 'No such workspace');
  }
  return {
    principalId: id,
    kind: 'user',
    displayName: me.displayName,
    email: me.email,
    workspaceId: membership.workspace_id,
    workspaceSlug: membership.slug,
    role: membership.role,
    ownerPrincipalId: null,
    actsAs: id,
    scopes: scopesOfPerson(membership.role),
    pathPrefix: null,
    via: channel,
    requestId,
    agentMessages: membership.agent_messages,
  };
}

/**
 * The slug of the person's current workspace, or null when none is set or they no longer belong
 * to it: under withUser, workspaces_app shows only the caller's own workspaces.
 */
export async function currentWorkspaceSlug(
  ctx: Pick<Ctx, 'db'>,
  session: UserSession,
): Promise<string | null> {
  const rows = await withUser(ctx.db, session, (tx) =>
    tx
      .select({ slug: workspaces.slug })
      .from(principals)
      .innerJoin(workspaces, eq(workspaces.id, principals.currentWorkspaceId))
      .where(eq(principals.id, session.principalId)),
  );
  return rows[0]?.slug ?? null;
}
