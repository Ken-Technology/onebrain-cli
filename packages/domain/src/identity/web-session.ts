// The web app's server session, so a reload does not sign in at the issuer again. Three steps, one per route
// in routes/session.ts (310-web-sessions.sql). No audit event: no workspace.
import { setTimeout as delay } from 'node:timers/promises';
import { builtInSignIn } from '@onebrain/core';
import { sql } from 'drizzle-orm';
import { busyError, DomainError, pgErrorCode } from '../errors.ts';
import type { Ctx, Me } from '../types.ts';
import { getMe } from './me.ts';
import { callerOfPerson, personOfToken } from './sign-in.ts';
import {
  hashWebSecret,
  isWebSecret,
  newWebSecret,
  WEB_CREDENTIAL_PREFIX,
} from './web-credential.ts';

/**
 * The issuer token starting a session must be from the sign-in just made (5 minutes), not a kept or stolen
 * one turned into 30 days, with a little future skew.
 */
export const START_TOKEN_MAX_AGE_SECONDS = 5 * 60;
export const START_TOKEN_MAX_SKEW_SECONDS = 60;

/** The cookie's new value, and when the session ends for good: the cookie lasts no longer. */
export type WebSessionStart = { cookie: string; expiresAt: Date };
/** What a page needs to start signed in: who the person is, and a bearer for the other routes. */
export type WebSessionExchange = { token: string; expiresInSeconds: number; me: Me };

/**
 * POST /v1/session: starts a session for the person the issuer just signed in. Nothing else starts one, but a
 * page or decide link on a server with no issuer. `bearer` passes every normal check (personOfToken), so agent
 * keys and session bearers are refused, and it must be the web app's own client, issued in the last 5 minutes,
 * and used once, however its signature is written. At most 20 live sessions of a kind per person, oldest
 * ended. `replaces`: the old cookie, ended in the same step.
 */
export async function startWebSession(
  ctx: Omit<Ctx, 'embed'>,
  bearer: string,
  replaces: string | null,
): Promise<WebSessionStart> {
  const { principalId, subject, client, issuedAt } = await personOfToken(ctx, bearer);
  const age = Date.now() / 1000 - (issuedAt ?? Number.NaN);
  // Refused as any token that is not valid: the same 401 and the same body.
  if (!(age <= START_TOKEN_MAX_AGE_SECONDS && age >= -START_TOKEN_MAX_SKEW_SECONDS)) {
    throw new DomainError('unauthorized', 'The token is not valid');
  }
  const web = ctx.env.OIDC_WEB_CLIENT_ID;
  if (!web || client !== web) {
    throw new DomainError('forbidden', 'Only the web app starts a session');
  }
  const cookie = newWebSecret();
  const old = replaces !== null && isWebSecret(replaces) ? hashWebSecret(replaces) : null;
  // The SHA-256 of header and payload is kept on the session, so it starts only one. Not the whole token:
  // base64url ignores some signature bits, so one token can be written several ways. Equal claims in one
  // second would refuse the second start, which falls back to issuer tokens.
  const signed = bearer.split('.', 2).join('.');
  const [row] = await ctx.db.execute<{ ends: string | Date | null }>(sql`
    select web_session_start(${principalId}::uuid, ${subject}::text,
                             ${hashWebSecret(cookie)}::text, ${old}::text,
                             ${hashWebSecret(signed)}::text) as ends`);
  // The token started a session already, or the person was deleted, or bound to another
  // subject, since the token was resolved.
  if (!row?.ends) throw new DomainError('unauthorized', 'The token is not valid');
  return { cookie, expiresAt: new Date(row.ends) };
}

/**
 * POST /v1/session/exchange: the person re-read as on every request, GET /v1/me, and a new bearer of at most
 * 10 minutes. Unauthorized for any bad, revoked, idle (3 days), old (30 days), orphaned, pre-issuer or
 * decide-only cookie, never saying which.
 */
export async function exchangeWebSession(ctx: Ctx, cookie: string): Promise<WebSessionExchange> {
  const refused = new DomainError('unauthorized', 'There is no session to continue');
  if (!isWebSecret(cookie)) throw refused;
  const token = `${WEB_CREDENTIAL_PREFIX}${newWebSecret()}`;
  const [row] = await ctx.db.execute<{ principal_id: string; expires_in_seconds: number }>(sql`
    select principal_id, expires_in_seconds
      from web_session_exchange(${hashWebSecret(cookie)}::text, ${hashWebSecret(token)}::text,
                                ${!builtInSignIn(ctx.env)}::boolean)`);
  if (!row) throw refused;
  const person = await callerOfPerson(ctx, row.principal_id, null, 'rest');
  const me = await getMe(ctx, person);
  return { token, expiresInSeconds: Math.max(0, row.expires_in_seconds), me };
}

/**
 * Who opens To decide with an `onebrain page` session, and from which machine; null for other cookies, which
 * exchange refuses these. `me` has that one team, admins as editors, so admin checks refuse by themselves.
 */
export async function decideSession(
  ctx: Ctx,
  cookie: string,
): Promise<{ me: Me; machineId: string } | null> {
  if (!builtInSignIn(ctx.env) || !isWebSecret(cookie)) return null;
  const [row] = await ctx.db.execute<
    Record<'principal_id' | 'workspace_slug' | 'machine_id', string>
  >(sql`
    select principal_id, workspace_slug, machine_id
      from decide_session(${hashWebSecret(cookie)}::text)`);
  if (!row) return null;
  const me = await getMe(ctx, await callerOfPerson(ctx, row.principal_id, null, 'rest'));
  const workspaces = me.workspaces
    .filter(({ slug }) => slug === row.workspace_slug)
    .map((one) => (one.role === 'admin' ? { ...one, role: 'editor' as const } : one));
  return { me: { ...me, workspaces, organizations: [] }, machineId: row.machine_id };
}

/**
 * Errors after which revoke is retried: connection lost, server going or full, or busy. Revoking is
 * idempotent.
 */
const RETRIED_CODES = new Set([
  'CONNECTION_CLOSED',
  'CONNECTION_ENDED',
  'CONNECTION_DESTROYED',
  'CONNECT_TIMEOUT',
  'ECONNREFUSED',
  'ECONNRESET',
  'EPIPE',
  'ETIMEDOUT',
  '57P01',
  '57P02',
  '57P03',
  '53300',
]);
const REVOKE_TRIES = 3;
const REVOKE_PAUSE_MS = 100;

/** Whether a revoke that failed with `error` is tried again. */
export function isRetriedRevokeError(error: unknown): boolean {
  const code = pgErrorCode(error);
  if (code === undefined) return false;
  return RETRIED_CODES.has(code) || code.startsWith('08') || busyError(error) !== null;
}

/**
 * POST /v1/session/revoke: ends this cookie's session and its bearers, saying nothing of whether there was
 * one. Up to 3 tries on transient errors, else throws and the route keeps the cookie.
 */
export async function revokeWebSession(ctx: Pick<Ctx, 'db'>, cookie: string): Promise<void> {
  if (!isWebSecret(cookie)) return;
  const hash = hashWebSecret(cookie);
  for (let tried = 1; ; tried += 1) {
    try {
      await ctx.db.execute(sql`select web_session_revoke(${hash}::text)`);
      return;
    } catch (error) {
      if (tried >= REVOKE_TRIES || !isRetriedRevokeError(error)) throw error;
      await delay(REVOKE_PAUSE_MS * tried);
    }
  }
}
