import { createRoute, z } from '@hono/zod-openapi';
import {
  DomainError,
  exchangeWebSession,
  revokeWebSession,
  startWebSession,
  type WebSessionStart,
} from '@onebrain/domain';
import type { Context } from 'hono';
import { checkSessionRate } from '../rate-limit.ts';
import { MeSchema } from '../schemas/admin.ts';
import {
  type AppDeps,
  type AppEnv,
  errors,
  json,
  limitedByAddress,
  newRouter,
  security,
} from './shared.ts';

/**
 * The web app's session cookie (DEV-15110). Its value is 256 random bits that name a row of
 * web_sessions by their hash and say nothing else. `__Host-`: a browser takes the name only over
 * HTTPS, with Path=/ and no Domain, so the cookie is this host's alone and no other host of the
 * site can plant one. HttpOnly: no script reads it. SameSite=Strict: no request another site
 * starts carries it. Only the three routes below and the admin page (admin/index.ts) read it, and
 * the form of a page or decide link, which replaces it (admin/enter.ts); every other route takes a
 * bearer.
 */
export const SESSION_COOKIE = '__Host-ob_session';
/** The header every session route asks for: a page of another site cannot send it unasked. */
export const SESSION_HEADER = 'X-OneBrain-Session';

const ATTRIBUTES = 'Path=/; HttpOnly; Secure; SameSite=Strict';
/** The Set-Cookie of a session that starts: it lasts no longer than the session. */
export function sessionSetCookie({ cookie, expiresAt }: WebSessionStart): string {
  const seconds = Math.max(0, Math.floor((expiresAt.getTime() - Date.now()) / 1000));
  return `${SESSION_COOKIE}=${cookie}; Max-Age=${seconds}; ${ATTRIBUTES}`;
}
const CLEARED = `${SESSION_COOKIE}=; Max-Age=0; ${ATTRIBUTES}`;

/** Hosts a page may be served from over plain HTTP: this machine's own (a local stack, the tests). */
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * Whether `origin` is the origin of the page that sent this request to this API: a bare origin
 * (scheme, host and port, with no path, user or anything else: what a browser sends), on the host
 * and port the request came to, over HTTPS unless that host is this machine. The scheme is not
 * compared with the request's: TLS ends before the API (at a proxy or a tunnel, which
 * reaches the API over plain HTTP on the loopback), so the API sees http:// whatever the page used.
 * HTTPS is required instead. The API has no list of its own addresses: a server may answer on
 * more than one host name.
 */
export function isOwnOrigin(origin: string | undefined, requestUrl: string): boolean {
  if (!origin || !URL.canParse(origin)) return false;
  const page = new URL(origin);
  if (page.origin !== origin) return false;
  if (page.protocol !== 'https:' && !(page.protocol === 'http:' && LOOPBACK.has(page.hostname))) {
    return false;
  }
  return page.host === new URL(requestUrl).host;
}

/**
 * This server's origin as the browser that sent the request knows it, by the rule of isOwnOrigin:
 * the host the request came to, over HTTPS unless that host is this machine. Not PUBLIC_URL, which
 * names one address where people may open another.
 */
export function ownOrigin(requestUrl: string): string {
  const { protocol, host, hostname } = new URL(requestUrl);
  return `${LOOPBACK.has(hostname) ? protocol : 'https:'}//${host}`;
}

/**
 * Whether a page of this server sent the request: an Origin that is the page's own (isOwnOrigin),
 * and Sec-Fetch-Site, where the browser sends it, saying same-origin.
 */
export function isFromOwnPage(c: Context<AppEnv>): boolean {
  const site = c.req.header('sec-fetch-site');
  return (
    isOwnOrigin(c.req.header('origin'), c.req.url) && (site === undefined || site === 'same-origin')
  );
}

/**
 * Refuses every request the web app's own page did not make. Both must hold:
 * - the session header, which a form cannot set and a script of another origin can send only
 *   after a preflight, which the API answers with no CORS grant (no route under /v1 has one);
 * - the page is this server's own (isFromOwnPage).
 * The cookie is SameSite=Strict besides. Checked before the cookie or the token is looked at, so
 * a refusal says nothing about either.
 */
function requireOwnPage(c: Context<AppEnv>): void {
  if (c.req.header(SESSION_HEADER) !== '1' || !isFromOwnPage(c)) {
    throw new DomainError('forbidden', 'This route answers the web app only');
  }
}

/**
 * Every value of the session cookie the request carries, as sent. A browser sends this server's
 * one cookie once: `__Host-` lets no other host or path plant a second one beside it. Two of them
 * is a request no page of this app made, and the routes refuse it rather than pick one.
 */
export function sessionCookies(header: string | undefined): string[] {
  return (header ?? '')
    .split(';')
    .map((pair) => pair.trim())
    .filter((pair) => pair.startsWith(`${SESSION_COOKIE}=`))
    .map((pair) => pair.slice(SESSION_COOKIE.length + 1));
}

/** The most session cookies a revoke ends in one request (POST /v1/session/revoke). */
const MAX_REVOKED_COOKIES = 2;

/** The one session cookie of the request, null without one. Unauthorized when there are more. */
function sessionCookie(c: Context<AppEnv>): string | null {
  const values = sessionCookies(c.req.header('cookie'));
  if (values.length > 1) throw new DomainError('unauthorized', 'The session cookie is sent twice');
  return values[0] ?? null;
}

/** Never kept by a cache: one answer sets a cookie, another carries a bearer. */
const noStore = (c: Context<AppEnv>) => c.header('Cache-Control', 'no-store');

const HEADER_NOTE = `Send the header ${SESSION_HEADER}: 1 from the web app's own page.`;
const cookieAuth = [{ session: [] }];

export const SessionExchangeSchema = z
  .object({
    token: z.string().openapi({
      description: 'The bearer for every other route. Kept in the page only, never stored',
    }),
    expiresIn: z.number().int().openapi({ description: 'Seconds the bearer is good for' }),
    me: MeSchema,
  })
  .openapi('SessionExchange');

/**
 * The web app's server session: started once the issuer has signed the person in, asked for on
 * every reload, ended at sign-out. For the web app's own page only; the CLI, the Mac app and
 * agents sign in as before. They are mounted before the bearer check (app.ts): each signs its
 * caller in itself.
 */
export function sessionRoutes({ ctx }: AppDeps) {
  const router = newRouter();

  router.openapi(
    createRoute({
      method: 'post',
      path: '/v1/session',
      operationId: 'startSession',
      security,
      description: `Starts the web app's session from the issuer's token. ${HEADER_NOTE}`,
      responses: {
        204: { description: 'The session cookie is set (Set-Cookie)' },
        ...errors,
        ...limitedByAddress,
      },
    }),
    async (c) => {
      // Only the own page's requests count: another site's refused POSTs never fill the bucket.
      requireOwnPage(c);
      checkSessionRate(c, ctx, 'POST /v1/session');
      const bearer = /^Bearer\s+(\S+)$/i.exec(c.req.header('authorization') ?? '')?.[1];
      if (!bearer) throw new DomainError('unauthorized', 'Missing bearer token');
      const replaces = sessionCookie(c);
      const started = await startWebSession(ctx, bearer, replaces);
      noStore(c);
      c.header('Set-Cookie', sessionSetCookie(started));
      return c.body(null, 204);
    },
  );

  router.openapi(
    createRoute({
      method: 'post',
      path: '/v1/session/exchange',
      operationId: 'exchangeSession',
      security: cookieAuth,
      description: `What a reload asks instead of signing in again. ${HEADER_NOTE}`,
      responses: {
        200: json(SessionExchangeSchema, 'Who the person is, and a bearer for the other routes'),
        ...errors,
        ...limitedByAddress,
      },
    }),
    async (c) => {
      // Only the own page's requests count: another site's refused POSTs never fill the bucket.
      requireOwnPage(c);
      checkSessionRate(c, ctx, 'POST /v1/session/exchange');
      noStore(c);
      const cookie = sessionCookie(c);
      try {
        if (!cookie) throw new DomainError('unauthorized', 'There is no session to continue');
        const { token, expiresInSeconds, me } = await exchangeWebSession(ctx, cookie);
        return c.json({ token, expiresIn: expiresInSeconds, me }, 200);
      } catch (error) {
        // A cookie that names no live session, or a person who is gone, leaves the browser.
        if (cookie && error instanceof DomainError && error.code === 'unauthorized') {
          c.header('Set-Cookie', CLEARED);
        }
        throw error;
      }
    },
  );

  router.openapi(
    createRoute({
      method: 'post',
      path: '/v1/session/revoke',
      operationId: 'revokeSession',
      security: cookieAuth,
      description: `Sign-out. ${HEADER_NOTE} Never counted per address.`,
      responses: {
        204: {
          description:
            'Every session the request named is over, and the cookie is cleared, if there was one. Any other answer leaves the cookie, so the next try still ends the session',
        },
        ...errors,
      },
    }),
    async (c) => {
      // A request the page did not make changes nothing, its cookie included.
      requireOwnPage(c);
      noStore(c);
      // Sign-out is never refused, and never counted per address: every session the request
      // names ends, twice sent or not (revokeWebSession tries again on a dropped connection or a
      // busy database). The cookie leaves only once they all have. A failure answers as any error
      // and leaves the cookie, so the page's next try, which it sends at every page load until it
      // gets 204 or 401 (the marker ob-session-end, apps/web src/auth/session.ts), still carries
      // it and ends the session.
      const cookies = sessionCookies(c.req.header('cookie'));
      // A browser sends the cookie once, twice at most (two left from before): more is a script
      // sending one database call per value, uncounted, so it is refused before any.
      if (cookies.length > MAX_REVOKED_COOKIES) {
        throw new DomainError('unauthorized', 'More session cookies than a browser sends');
      }
      for (const cookie of cookies) {
        await revokeWebSession(ctx, cookie);
      }
      c.header('Set-Cookie', CLEARED);
      return c.body(null, 204);
    },
  );

  return router;
}
