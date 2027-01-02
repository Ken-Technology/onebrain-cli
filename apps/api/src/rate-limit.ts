import { isIPv4, isIPv6 } from 'node:net';
import { getConnInfo } from '@hono/node-server/conninfo';
import type { Caller } from '@onebrain/db';
import { AGENT_OPERATIONS, type Ctx, DomainError, recordRateLimited } from '@onebrain/domain';
import type { Context, MiddlewareHandler } from 'hono';
import { routePath } from 'hono/route';
import type { AppDeps, AppEnv } from './routes/shared.ts';

/** What a counted call is (AMEM-102). Reads and lists are not counted. */
export type RateKind = 'write' | 'search';

/**
 * Every counted REST operation, named by routeKey. apps/api/test/rate-limit-routes.test.ts fails
 * for an operation that is not a GET and is neither here nor in its UNLIMITED_ROUTES.
 */
export const LIMITED_ROUTES: Readonly<Record<string, RateKind>> = {
  'PUT files': 'write',
  'POST files/restore': 'write',
  'POST memories': 'write',
  'POST memories/{id}/forget': 'write',
  'POST sources': 'write',
  'DELETE sources/{id}': 'write',
  'POST folders': 'write',
  'PATCH folders': 'write',
  'DELETE nodes': 'write',
  'POST nodes/move': 'write',
  'POST deleted/restore': 'write',
  'PUT files/original': 'write',
  'PATCH nodes/meta': 'write',
  'POST nodes/reviewed': 'write',
  'POST memories/{id}/accept': 'write',
  'POST memories/{id}/reject': 'write',
  'PUT skills/{name}/files': 'write',
  'POST skills/{name}/releases/{version}/restore': 'write',
  'POST improvements/{id}/accept': 'write',
  'POST improvements/{id}/dismiss': 'write',
  'POST search': 'search',
  'POST transcription/token': 'write',
  'POST memories/{id}/restore': 'write',
  'POST feedback': 'write',
  'DELETE sources': 'write',
  'POST memories/move': 'write',
  'POST memories/archive': 'write',
  'PUT memories/{id}/access': 'write',
  // What changes something at the coding agents (AMEM-161).
  ...Object.fromEntries(
    AGENT_OPERATIONS.filter(({ change }) => change).map(({ op }) => [
      `POST coding-agents/${op}`,
      'write' as const,
    ]),
  ),
};

/**
 * The counted MCP tools. apps/api/test/rate-limit-routes.test.ts reads the registered tools and
 * fails for one that is neither here nor in its UNLIMITED_TOOLS (those that only read, and message).
 */
export const LIMITED_TOOLS: Readonly<Record<string, RateKind>> = {
  remember: 'write',
  write: 'write',
  forget: 'write',
  search: 'search',
  move_memories: 'write',
  // As their routes are.
  ...Object.fromEntries(
    AGENT_OPERATIONS.filter(({ change }) => change).map(({ tool }) => [tool, 'write' as const]),
  ),
};

const WORKSPACE = '/v1/workspaces/{workspace}/';
const WINDOW_MS = 60_000;
const NOTE_EVERY_MS = 10 * 60_000; // one key.rate_limited per subject and kind in this time

/**
 * 'POST memories/{id}/forget' for POST /v1/workspaces/:workspace/memories/:id/forget: the method
 * and the route as the OpenAPI document names it, without the workspace prefix. A route outside a
 * workspace keeps its whole path.
 */
export function routeKey(method: string, path: string): string {
  const route = path.replace(/:(\w+)/g, '{$1}');
  const short = route.startsWith(WORKSPACE) ? route.slice(WORKSPACE.length) : route;
  return `${method.toUpperCase()} ${short}`;
}

type Window = { startedAt: number; count: number; notedAt: number | null };
// One entry per subject and kind, in this process only. This assumes one API process: with two, a
// key gets twice the limit. A restart clears every count.
const windows = new Map<string, Window>();

/** An agent key is counted by its key id, a person through MCP per workspace and person. */
function subjectOf(caller: Caller): string | null {
  if (caller.keyId) return `key:${caller.keyId}`;
  if (caller.kind === 'user' && caller.via === 'mcp') {
    return `mcp:${caller.workspaceId}:${caller.principalId}`;
  }
  return null; // a person on REST, in the web app or in the CLI, and the worker
}

/**
 * Counts one call of `kind`, or refuses it with 429 too_many_requests and kind, limit and
 * retryAfterSeconds. A fixed window of 60 seconds per subject and kind opens at the subject's
 * first counted call; calls up to the limit pass, every further call in the window is refused and
 * not counted. A limit of 0 counts nothing. The first refusal of a subject and kind records
 * key.rate_limited, then none for 10 minutes. `now` is for tests. `calls` is how many one request
 * holds (the questions of an MCP search): all are counted, or all refused and none counted when
 * fewer are left, so a batch never gets past the limit and what is left stays usable. While some
 * are left the limit is not hit: such a refusal records nothing and starts no 10 minutes.
 */
export async function checkRate(
  ctx: Ctx,
  caller: Caller,
  kind: RateKind,
  now = Date.now(),
  calls = 1,
): Promise<void> {
  const limit =
    kind === 'write'
      ? ctx.env.RATE_LIMIT_WRITES_PER_MINUTE
      : ctx.env.RATE_LIMIT_SEARCHES_PER_MINUTE;
  const subject = subjectOf(caller);
  if (limit === 0 || subject === null) return;
  const key = `${subject}:${kind}`;
  let window = windows.get(key);
  if (!window || now >= window.startedAt + WINDOW_MS) {
    window = { startedAt: now, count: 0, notedAt: window?.notedAt ?? null };
    windows.set(key, window);
  }
  // The check and the count happen before any await: two calls at once never share a last place.
  const left = limit - window.count;
  if (calls <= left) {
    window.count += calls;
    return;
  }
  const retryAfterSeconds = Math.max(1, Math.ceil((window.startedAt + WINDOW_MS - now) / 1000));
  const hit = left === 0; // only a batch is refused with some left
  if (hit && (window.notedAt === null || now - window.notedAt >= NOTE_EVERY_MS)) {
    window.notedAt = now; // before the await, so two refusals at once write one event
    const keyId = caller.keyId ? { keyId: caller.keyId } : {};
    await recordRateLimited(ctx.db, caller, { ...keyId, kind, limit });
  }
  const things = kind === 'write' ? 'writes' : 'searches';
  const what = `${limit} ${things} a minute`;
  const wait = `${retryAfterSeconds} ${retryAfterSeconds === 1 ? 'second' : 'seconds'}`;
  const over = caller.keyId
    ? `over its limit of ${what}`
    : `over your limit of ${what} through MCP`;
  const message = hit
    ? `${caller.keyId ? 'This key is' : 'You are'} ${over}. Try again in ${wait}.`
    : `These ${calls} ${things} would put ${caller.keyId ? 'this key' : 'you'} ${over} (${left} left), so none ran. Send fewer at once, or try again in ${wait}.`;
  throw new DomainError('too_many_requests', message, { kind, limit, retryAfterSeconds });
}

/**
 * After authMiddleware: counts a workspace caller's call of a route in LIMITED_ROUTES when it
 * arrives, before its body is checked, so a call that then fails with 400 still counts. A refusal
 * carries Retry-After in whole seconds, and app.onError writes the body.
 */
export function rateLimitMiddleware(deps: AppDeps): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const who = c.get('who');
    // routePath(c, -1) is the pattern of the route that will answer, not of this middleware.
    const kind = LIMITED_ROUTES[routeKey(c.req.method, routePath(c, -1))];
    if (kind && 'workspaceId' in who) {
      try {
        await checkRate(deps.ctx, who, kind);
      } catch (error) {
        if (error instanceof DomainError && error.code === 'too_many_requests') {
          c.header('Retry-After', String(error.extra.retryAfterSeconds));
        }
        throw error;
      }
    }
    await next();
  };
}

/**
 * The address a request came from: CF-Connecting-IP, the client-address header a Cloudflare proxy
 * in front of the server sets on every request, else the socket's peer (a server with no such
 * proxy, a local stack), else one shared name. The header is taken as it comes, so the API must
 * listen only where the proxy reaches it: a client that gets past the proxy can name any address.
 */
export function clientAddress(c: Context<AppEnv>): string {
  const forwarded = c.req.header('cf-connecting-ip')?.trim();
  if (forwarded) return forwarded;
  try {
    return getConnInfo(c).remote.address ?? 'unknown';
  } catch {
    return 'unknown'; // no socket: a request made in process
  }
}

/**
 * The operations counted per client address instead of per caller: the web app's session routes
 * that start or continue a session and the invite link's, which sign their caller in themselves. Sign-out
 * (POST /v1/session/revoke) is not counted: a refused sign-out would leave the session live.
 * apps/api/test/rate-limit-routes.test.ts checks each declares its 429.
 */
export const ADDRESS_LIMITED_ROUTES = [
  'POST /v1/session',
  'POST /v1/session/exchange',
  'POST /v1/join',
] as const;
type SessionRoute = Exclude<(typeof ADDRESS_LIMITED_ROUTES)[number], 'POST /v1/join'>;
/** The admin page's screens and forms (admin/index.ts), counted per address too: one count for all. */
export const ADMIN_PAGE = 'admin page';

/** Tries a minute at an invite link from one address (checkLinkRate). No setting raises it. */
const LINK_TRIES_PER_MINUTE = 10;
/** Requests a minute from one address to each of the routes that connect an app (checkOauthRate). */
const OAUTH_REQUESTS_PER_MINUTE = 30;

// One entry per address and route, in this process only, as the windows above. Entries
// whose window has passed are dropped at most once a window, by the first request after it, so a
// spread of addresses holds no memory for long and no request pays for a scan of all of them.
const addressWindows = new Map<string, { startedAt: number; count: number }>();
let prunedAt = Number.NEGATIVE_INFINITY;

/**
 * Who an address counts as: an IPv4 address as it is; an IPv6 address by its /64, the block one
 * line or one host is given, so a sender who rotates addresses inside it is still one, or by its
 * /56 when `ipv6PrefixBits` asks (gate.ts, the body budget); and an IPv4-mapped IPv6 address
 * (::ffff:a.b.c.d) as its IPv4 address. Anything else ('unknown') as it is.
 */
export function addressKey(address: string, ipv6PrefixBits: 56 | 64 = 64): string {
  if (isIPv4(address)) return address;
  // As a socket that takes both kinds names an IPv4 one: the usual case, without the reading below.
  if (address.startsWith('::ffff:') && isIPv4(address.slice(7))) return address.slice(7);
  if (!isIPv6(address)) return address;
  const groups = ipv6Groups(address.toLowerCase());
  if (groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff) {
    const [high = 0, low = 0] = groups.slice(6);
    return [high >> 8, high & 0xff, low >> 8, low & 0xff].join('.');
  }
  // The fourth group keeps its first ipv6PrefixBits - 48 bits.
  const [a = 0, b = 0, c = 0, d = 0] = groups;
  const fourth = d & ((0xffff << (64 - ipv6PrefixBits)) & 0xffff);
  return `${[a, b, c, fourth].map((group) => group.toString(16)).join(':')}::/${ipv6PrefixBits}`;
}

/** The eight 16-bit groups of a valid IPv6 address, `::` expanded and a dotted tail read as two. */
function ipv6Groups(address: string): number[] {
  const [head = '', tail] = address.split('::');
  const parse = (part: string) =>
    part === ''
      ? []
      : part.split(':').flatMap((group) => {
          if (!group.includes('.')) return [Number.parseInt(group, 16)];
          const [a = 0, b = 0, c = 0, d = 0] = group.split('.').map(Number);
          return [(a << 8) | b, (c << 8) | d];
        });
  const front = parse(head);
  if (tail === undefined) return front;
  const back = parse(tail);
  return [...front, ...new Array<number>(8 - front.length - back.length).fill(0), ...back];
}

/**
 * The web app's session routes (routes/session.ts) and the admin page (admin/index.ts), which sign
 * their caller in themselves and so come before rateLimitMiddleware: RATE_LIMIT_SESSION_PER_MINUTE
 * requests a minute from one address (addressKey) to one route, or to the admin page as a whole, in
 * a fixed window as checkRate's. The counts are apart, so neither page uses up the other's. Over
 * it: 429 too_many_requests with Retry-After. The web app takes that as no answer and signs in at
 * the issuer as before; the admin page says when to try again. Called after the session routes'
 * own-page check, and on the admin page only for a request with the session cookie, which another
 * site's never carries: so only this server's own pages are counted.
 */
export function checkSessionRate(
  c: Context<AppEnv>,
  ctx: Pick<Ctx, 'env'>,
  route: SessionRoute | typeof ADMIN_PAGE,
  now = Date.now(),
): void {
  const limit = ctx.env.RATE_LIMIT_SESSION_PER_MINUTE;
  if (limit > 0) countAddress(c, route, limit, now);
}

/**
 * The two routes that use an invite link (routes/join.ts, admin/enter.ts): LINK_TRIES_PER_MINUTE
 * tries a minute from one address to each, refused as checkSessionRate refuses. The page's route is
 * no operation of the OpenAPI document, so ADDRESS_LIMITED_ROUTES does not name it.
 */
export function checkLinkRate(
  c: Context<AppEnv>,
  route: 'POST /v1/join' | 'POST /admin/enter',
): void {
  countAddress(c, route, LINK_TRIES_PER_MINUTE, Date.now());
}

/**
 * The routes an app and the board call to connect (routes/oauth.ts, routes/board-sign-in.ts), before
 * anyone is known.
 */
export function checkOauthRate(
  c: Context<AppEnv>,
  route:
    | 'POST /oauth/register'
    | 'POST /oauth/token'
    | 'POST /oauth/device_authorization'
    | 'POST /oauth/revoke',
): void {
  countAddress(c, route, OAUTH_REQUESTS_PER_MINUTE, Date.now());
}

function countAddress(c: Context<AppEnv>, route: string, limit: number, now: number): void {
  if (now - prunedAt >= WINDOW_MS) {
    prunedAt = now;
    for (const [key, window] of addressWindows) {
      if (now >= window.startedAt + WINDOW_MS) addressWindows.delete(key);
    }
  }
  const key = `${route}:${addressKey(clientAddress(c))}`;
  let window = addressWindows.get(key);
  if (!window || now >= window.startedAt + WINDOW_MS) {
    window = { startedAt: now, count: 0 };
    addressWindows.set(key, window);
  }
  if (window.count < limit) {
    window.count += 1;
    return;
  }
  const retryAfterSeconds = Math.max(1, Math.ceil((window.startedAt + WINDOW_MS - now) / 1000));
  c.header('Retry-After', String(retryAfterSeconds));
  const what = route === ADMIN_PAGE ? 'pages opened' : 'sign-in requests';
  throw new DomainError(
    'too_many_requests',
    `Too many ${what} from this address. Try again in ${retryAfterSeconds} s.`,
    { limit, retryAfterSeconds },
  );
}
