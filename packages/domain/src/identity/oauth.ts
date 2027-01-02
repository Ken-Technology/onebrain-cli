// A server with built-in sign-in is its MCP clients' authorization server, so an app needs only the address.
// A person's yes gives a code, which gives an agent key of an agent they own and a refresh token
// (381-oauth.sql; protocol checks in apps/api/src/routes/oauth.ts).
import { createHash } from 'node:crypto';
import { type Caller, type Scope, withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { issueKey, keyText, newKeySecret, revokeKey } from '../agents/keys.ts';
import { mayHaveScope, requireKeyScopes, requireScope } from '../agents/scopes.ts';
import { recordAudit } from '../audit/record.ts';
import { DomainError } from '../errors.ts';
import type { Ctx } from '../types.ts';
import { clientDocumentUrl, readClientDocument } from './client-document.ts';
import { addDeviceAgent, requireBuiltIn, requirePage } from './invites.ts';
import { callerOfPerson } from './sign-in.ts';
import { hashWebSecret, isWebSecret, newWebSecret } from './web-credential.ts';

/** How long an app's key lasts before its refresh token has to renew it. */
export const OAUTH_KEY_SECONDS = 30 * 24 * 60 * 60;

type OauthErrorCode =
  | 'invalid_request'
  | 'invalid_client'
  | 'invalid_grant'
  | 'invalid_target'
  | 'unsupported_response_type'
  | 'unsupported_grant_type'
  | 'invalid_redirect_uri'
  | 'invalid_client_metadata'
  // RFC 8628 3.5: the board's device code (board-sign-in.ts).
  | 'authorization_pending'
  | 'access_denied'
  | 'expired_token';

/** A refusal in the words OAuth has for it, which a client acts on (RFC 6749 5.2, RFC 7591 3.2.2). */
export class OauthError extends Error {
  readonly code: OauthErrorCode;

  constructor(code: OauthErrorCode, message: string) {
    super(message);
    this.name = 'OauthError';
    this.code = code;
  }
}

/** One answer for every code and token that does not work: which of the reasons it is stays unsaid. */
const grantOver = () =>
  new OauthError('invalid_grant', 'This does not work, or not any more. Connect the app again.');
const unknownClient = () =>
  new OauthError('invalid_client', 'This server does not know the app. Add One Brain to it again.');

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);
/** Whether an address is this computer itself: an app that listens on it for the answer. */
export const isLoopback = (uri: string): boolean => LOOPBACK.has(new URL(uri).hostname);

/**
 * Where a code may go: https, or http on this computer, plain characters, no user, password or fragment. The
 * page puts the host in its policy.
 */
function isRedirect(uri: string): boolean {
  if (!/^https?:\/\/[\x21-\x7e]{1,990}$/.test(uri) || /[#\\]/.test(uri) || !URL.canParse(uri)) {
    return false;
  }
  const url = new URL(uri);
  if (url.username || url.password) return false;
  return url.protocol === 'http:' ? isLoopback(uri) : /^[a-z0-9.-]+$/.test(url.hostname);
}

/**
 * Only an exactly registered URI, except the port of an address on this computer, which an app picks anew
 * (RFC 8252 7.3; Claude Code registers http://localhost/callback).
 */
function allows(registered: string[], uri: string): boolean {
  if (registered.includes(uri)) return true;
  if (!isRedirect(uri) || !isLoopback(uri)) return false;
  const anyPort = (one: string) => Object.assign(new URL(one), { port: '' }).href;
  return registered.some((one) => isLoopback(one) && anyPort(one) === anyPort(uri));
}

/** A name fit to show: one line, with no character that hides or turns the text around it. */
const plainName = (name: string) =>
  name
    .replace(/[\p{C}\p{Z}]+/gu, ' ')
    .trim()
    .slice(0, 80)
    .trim();

const Metadata = z.object({
  client_name: z.string().optional(),
  redirect_uris: z.array(z.string()).min(1).max(20),
  grant_types: z.array(z.string()).optional(),
  response_types: z.array(z.string()).optional(),
});
const ClientDocument = Metadata.extend({
  client_id: z.string(),
  client_name: z.string(),
  token_endpoint_auth_method: z.string().default('none'),
  token_endpoint_auth_methods_supported: z.array(z.string()).optional(),
});

const keepClient = (ctx: Ctx, clientId: string, name: string, redirectUris: string[]) =>
  ctx.db.execute(sql`select keep_oauth_client(${clientId}::text, ${name}::text,
                                              ${sql.param(redirectUris)}::text[])`);

/**
 * POST /oauth/register (RFC 7591): an id for an app without a document. Anyone may, so no workspace and no
 * event. All apps are public: PKCE and the exact address protect the code.
 */
export async function registerOauthClient(
  ctx: Ctx,
  metadata: unknown,
): Promise<{ clientId: string; name: string; redirectUris: string[] }> {
  requireBuiltIn(ctx);
  const { data } = Metadata.safeParse(metadata);
  if (
    !data ||
    data.grant_types?.includes('authorization_code') === false ||
    data.response_types?.includes('code') === false
  ) {
    throw new OauthError(
      'invalid_client_metadata',
      'Send JSON with client_name and 1 to 20 redirect_uris, for the grant authorization_code',
    );
  }
  const redirectUris = data.redirect_uris;
  if (!redirectUris.every(isRedirect)) {
    throw new OauthError(
      'invalid_redirect_uri',
      'Each of redirect_uris must be an https address, or an http one on localhost',
    );
  }
  const clientId = newWebSecret();
  const name = plainName(data.client_name ?? '') || 'An app without a name';
  await keepClient(ctx, clientId, name, redirectUris);
  return { clientId, name, redirectUris };
}

/** Reads what an app says about itself at its client id, and keeps it. */
async function readClient(ctx: Ctx, url: URL): Promise<void> {
  // One answer whatever went wrong: it must not tell what this server can reach.
  const refused = () =>
    new OauthError('invalid_client', `One Brain could not read who the app is from ${url.host}`);
  const read = await readClientDocument(url).catch(() => {
    throw refused();
  });
  const { data } = ClientDocument.safeParse(read);
  if (!data || data.client_id !== url.href) throw refused();
  // The key route knows no signed client, so one that can only sign must not pass for a public one.
  const { token_endpoint_auth_methods_supported: methods = [data.token_endpoint_auth_method] } =
    data;
  const redirectUris = data.redirect_uris.filter(isRedirect);
  const name = plainName(data.client_name);
  if (!methods.includes('none') || redirectUris.length === 0 || !name) throw refused();
  await keepClient(ctx, url.href, name, redirectUris);
}

async function clientOf(ctx: Ctx, clientId: string) {
  if (!isWebSecret(clientId) && !clientDocumentUrl(clientId)) throw unknownClient();
  // The raw handle only calls the definer functions in packages/db/sql/381-oauth.sql: an app
  // belongs to no workspace, and a code or a token comes before anyone is known.
  const [client] = await ctx.db.execute<{ name: string; redirect_uris: string[] }>(
    sql`select name, redirect_uris from oauth_client(${clientId}::text)`,
  );
  if (!client) throw unknownClient();
  return client;
}

/**
 * The app a person is asked about, once client id and redirect belong together. `host`: where its document
 * is, null if only registered. `read` fetches it, only for a signed-in person, as the link names the address.
 */
export async function oauthClient(
  ctx: Ctx,
  asked: { clientId: string; redirectUri: string },
  { read = false } = {},
): Promise<{ name: string; host: string | null }> {
  requireBuiltIn(ctx);
  const document = clientDocumentUrl(asked.clientId);
  if (document && read) await readClient(ctx, document);
  const { name, redirect_uris } = await clientOf(ctx, asked.clientId);
  if (!allows(redirect_uris, asked.redirectUri)) {
    throw new OauthError('invalid_request', 'The app did not register the address it goes back to');
  }
  return { name, host: document?.host ?? null };
}

/** The person's yes, in the caller's workspace: the code the app gets. It works once, for a minute. */
export async function allowOauthClient(
  ctx: Ctx,
  caller: Caller,
  asked: { clientId: string; redirectUri: string; challenge: string; scopes: Scope[] },
): Promise<string> {
  requireScope(caller, 'write');
  requirePage(caller);
  requireKeyScopes(caller, true, asked.scopes);
  await oauthClient(ctx, asked);
  const code = newWebSecret();
  return withPrincipal(ctx.db, caller, async (tx) => {
    const [row] = await tx.execute<{ id: string | null }>(sql`
      select add_oauth_code(${asked.clientId}::text, ${hashWebSecret(code)}::text,
                            ${asked.redirectUri}::text, ${asked.challenge}::text,
                            ${sql.param(asked.scopes)}::text[]) as id`);
    if (!row?.id) throw new DomainError('forbidden', 'You are not in this team any more');
    await recordAudit(tx, caller, {
      action: 'oauth.allow',
      resourceKind: 'oauth_code',
      resourceId: row.id,
      detail: { scopes: asked.scopes },
    });
    return code;
  });
}

export type OauthTokens = { key: string; refreshToken: string; scopes: Scope[] };

/** A code or refresh token used twice may be stolen: its key ends with every token of the connection. */
async function endSpentGrant(ctx: Ctx, hash: string): Promise<void> {
  const [spent] = await ctx.db.execute<
    Record<'principal_id' | 'workspace_slug' | 'agent_id' | 'key_id', string>
  >(sql`select * from spent_oauth_grant(${hash}::text)`);
  if (!spent) return;
  try {
    const { principal_id, workspace_slug, agent_id, key_id } = spent;
    const person = (await callerOfPerson(ctx, principal_id, workspace_slug, 'api')) as Caller;
    await revokeKey(ctx, person, { agentId: agent_id, keyId: key_id });
  } catch (error) {
    // Ended since the look, by an admin, by the person leaving or by a third use of it.
    if (!(error instanceof DomainError)) throw error;
  }
}

/** The person a code or a token acts for. One who left the team since gets the answer of a dead one. */
const personOf = async (ctx: Ctx, row: { principal_id: string; workspace_slug: string }) =>
  (await callerOfPerson(ctx, row.principal_id, row.workspace_slug, 'api').catch((error) => {
    throw error instanceof DomainError ? grantOver() : error;
  })) as Caller;

const keyEnd = () => new Date(Date.now() + OAUTH_KEY_SECONDS * 1000);

/**
 * Trades a code for key and refresh token: only for its app, address and verifier. Anything else uses it up.
 */
export async function exchangeOauthCode(
  ctx: Ctx,
  given: { clientId: string; code: string; verifier: string; redirectUri: string | undefined },
): Promise<OauthTokens> {
  requireBuiltIn(ctx);
  await clientOf(ctx, given.clientId);
  const hash = hashWebSecret(given.code);
  const [open] = await ctx.db.execute<{
    client_id: string;
    client_name: string;
    redirect_uri: string;
    challenge: string;
    scopes: Scope[];
    principal_id: string;
    workspace_slug: string;
  }>(sql`select * from open_oauth_code(${hash}::text)`);
  const spend = sql<{ ok: boolean }>`select use_oauth_code(${hash}::text) as ok`;
  if (!open) {
    await endSpentGrant(ctx, hash);
    throw grantOver();
  }
  const challenge = createHash('sha256').update(given.verifier).digest('base64url');
  if (
    open.client_id !== given.clientId ||
    open.challenge !== challenge ||
    // OAuth 2.1 leaves it out here, OAuth 2.0 asks for it: a client that sends it means it.
    (given.redirectUri !== undefined && given.redirectUri !== open.redirect_uri)
  ) {
    await ctx.db.execute(spend);
    throw grantOver();
  }
  const caller = await personOf(ctx, open);
  // No admin any more since the yes, which was for more than they may give now.
  if (!open.scopes.every((scope) => mayHaveScope(caller.role, scope))) throw grantOver();
  const tokens = await withPrincipal(ctx.db, caller, async (tx) => {
    const [used] = await tx.execute<{ ok: boolean }>(spend);
    if (!used?.ok) return null; // another use of the code won
    const agentId = await addDeviceAgent(tx, caller, open.client_name);
    const { row, key } = await issueKey(tx, caller, {
      agentId,
      scopes: open.scopes,
      expiresAt: keyEnd(),
    });
    const refreshToken = newWebSecret();
    await tx.execute(sql`select trade_oauth_code(${hash}::text, ${row.id}::uuid,
                                                 ${hashWebSecret(refreshToken)}::text)`);
    await recordAudit(tx, caller, {
      action: 'oauth.connect',
      resourceKind: 'agent_key',
      resourceId: row.id,
      detail: { agentId, scopes: open.scopes },
    });
    return { key, refreshToken, scopes: open.scopes };
  });
  if (tokens) return tokens;
  await endSpentGrant(ctx, hash);
  throw grantOver();
}

/** Trades a refresh token for the next secret and token. The same key, so pauses and revocations hold. */
export async function refreshOauthKey(
  ctx: Ctx,
  given: { clientId: string; refreshToken: string },
): Promise<OauthTokens> {
  requireBuiltIn(ctx);
  await clientOf(ctx, given.clientId);
  const hash = hashWebSecret(given.refreshToken);
  const [open] = await ctx.db.execute<
    Record<'client_id' | 'principal_id' | 'workspace_slug', string>
  >(sql`select * from open_oauth_refresh_token(${hash}::text)`);
  if (!open) {
    await endSpentGrant(ctx, hash);
    throw grantOver();
  }
  if (open.client_id !== given.clientId) throw grantOver();
  const caller = await personOf(ctx, open);
  const tokens = await withPrincipal(ctx.db, caller, async (tx) => {
    const refreshToken = newWebSecret();
    const { secret, hash: secretHash } = newKeySecret();
    const [renewed] = await tx.execute<{ id: string; key_id: string; scopes: Scope[] }>(sql`
      select id, key_id, scopes
        from renew_oauth_key(${hash}::text, ${hashWebSecret(refreshToken)}::text,
                             ${secretHash}::text, ${keyEnd().toISOString()}::timestamptz)`);
    if (!renewed) return null; // another use of the token won, or the key was revoked meanwhile
    await recordAudit(tx, caller, {
      action: 'oauth.refresh',
      resourceKind: 'agent_key',
      resourceId: renewed.id,
    });
    // Those the key signs in with (agents/keys.ts), which its person's role decides anew each time.
    const scopes = renewed.scopes.filter((scope) => mayHaveScope(caller.role, scope));
    return { key: keyText(renewed.key_id, secret), refreshToken, scopes };
  });
  if (tokens) return tokens;
  await endSpentGrant(ctx, hash);
  throw grantOver();
}
