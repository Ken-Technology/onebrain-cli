// The two secrets of a web session: the cookie value and the bearer an exchange hands out. 256 random bits
// each, only the SHA-256 stored, so a database copy signs nobody in (310-web-sessions.sql).
import { createHash, randomBytes } from 'node:crypto';
import { builtInSignIn } from '@onebrain/core';
import { sql } from 'drizzle-orm';
import { DomainError } from '../errors.ts';
import type { Ctx } from '../types.ts';

/** The bearer an exchange hands out starts with this, as an agent key starts with ob_. */
export const WEB_CREDENTIAL_PREFIX = 'obw_';

/** 32 random bytes as base64url: 43 characters, no padding. */
const SECRET = /^[A-Za-z0-9_-]{43}$/;
const BEARER = new RegExp(`^${WEB_CREDENTIAL_PREFIX}[A-Za-z0-9_-]{43}$`);

/** A new secret: 256 bits from the system's random source. */
export const newWebSecret = (): string => randomBytes(32).toString('base64url');

/** What the database keeps of a secret: its SHA-256, hex. */
export const hashWebSecret = (secret: string): string =>
  createHash('sha256').update(secret).digest('hex');

/** Whether a cookie's value has the shape of a session secret. Anything else is never looked up. */
export const isWebSecret = (value: string): boolean => SECRET.test(value);

/**
 * The person a web-session bearer acts for. Unauthorized if malformed, unknown, over 10 minutes old, or its
 * session is revoked, expired, orphaned or was started by a page link before the server had an issuer.
 * Revoking a session ends all its bearers.
 */
export async function personOfWebCredential(
  ctx: Pick<Ctx, 'db' | 'env'>,
  bearer: string,
): Promise<string> {
  const refused = new DomainError('unauthorized', 'The token is not valid');
  if (!BEARER.test(bearer)) throw refused;
  // The raw handle only calls the definer function in packages/db/sql/310-web-sessions.sql:
  // nothing is known yet that a policy could scope to.
  const [row] = await ctx.db.execute<{ id: string | null }>(
    sql`select resolve_web_credential(${hashWebSecret(bearer)}::text,
                                      ${!builtInSignIn(ctx.env)}::boolean) as id`,
  );
  if (!row?.id) throw refused;
  return row.id;
}
