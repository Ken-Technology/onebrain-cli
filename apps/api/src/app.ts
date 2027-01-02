import type { ServerOptions } from 'node:http';
import { boardSignIn, log } from '@onebrain/core';
import {
  busyError,
  DomainError,
  ERROR_STATUS,
  fromDatabaseError,
  isDatabaseAway,
  keyStoreMismatch,
  pgErrorCode,
  recordDenied,
} from '@onebrain/domain';
import type { Context } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { routePath } from 'hono/route';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { enterRoutes } from './admin/enter.ts';
import { adminFrame, adminRoutes } from './admin/index.ts';
import { JOIN_PATH, joinPageRoutes } from './admin/join.ts';
import {
  CALLBACK_PATH,
  providerOf,
  SIGNIN_PATHS,
  SIGNOUT_PATH,
  signinRoutes,
} from './admin/signin.ts';
import { authMiddleware } from './auth.ts';
import { createDownloadsHandler } from './downloads.ts';
import {
  AGENT_FILES_IN_FLIGHT,
  BODY_BYTES_PER_CLIENT,
  createBodyBudget,
  createGate,
  FIRST_BYTES_MS,
  gateMiddleware,
  readBodyFirst,
} from './gate.ts';
import { mcpRouter } from './mcp.ts';
import { rateLimitMiddleware } from './rate-limit.ts';
import { accessRoutes } from './routes/access.ts';
import { accessRulesRoutes } from './routes/access-rules.ts';
import { agentBoardRoutes } from './routes/agent-board.ts';
import { agentMessagesRoutes } from './routes/agent-messages.ts';
import { agentMessagesLineRoutes } from './routes/agent-messages-line.ts';
import { agentPoolsRoutes } from './routes/agent-pools.ts';
import { agentsRoutes } from './routes/agents.ts';
import { analyticsRoutes } from './routes/analytics.ts';
import { auditRoutes } from './routes/audit.ts';
import { boardPeopleRoutes } from './routes/board-people.ts';
import { boardSignInRoutes, DEVICE_PATH } from './routes/board-sign-in.ts';
import { captureRoutes } from './routes/capture.ts';
import { codingAgentsRoutes } from './routes/coding-agents.ts';
import { codingAgentsStreamRoutes } from './routes/coding-agents-stream.ts';
import { contextRoutes } from './routes/context.ts';
import { digestRoutes } from './routes/digest.ts';
import { erasureRoutes } from './routes/erasure.ts';
import { expertsRoutes } from './routes/experts.ts';
import { feedbackRoutes } from './routes/feedback.ts';
import { filesRoutes } from './routes/files.ts';
import { folderMapRoutes } from './routes/folder-map.ts';
import { grantsRoutes } from './routes/grants.ts';
import { groupsRoutes } from './routes/groups.ts';
import { improvementsRoutes } from './routes/improvements.ts';
import { deviceRoutes, joinRoutes } from './routes/join.ts';
import { lifecycleRoutes } from './routes/lifecycle.ts';
import { loopRoutes } from './routes/loop.ts';
import { meRoutes } from './routes/me.ts';
import { membersRoutes } from './routes/members.ts';
import { memoriesRoutes } from './routes/memories.ts';
import { oauthRoutes } from './routes/oauth.ts';
import { organizationsRoutes } from './routes/organizations.ts';
import { searchRoutes } from './routes/search.ts';
import { SESSION_COOKIE, sessionRoutes } from './routes/session.ts';
import { settingsRoutes } from './routes/settings.ts';
import { type AppDeps, type AppEnv, fail, newRouter } from './routes/shared.ts';
import { skillsRoutes } from './routes/skills.ts';
import { sourcesRoutes } from './routes/sources.ts';
import { statusRoutes } from './routes/status.ts';
import { treeRoutes } from './routes/tree.ts';
import { oldAddresses } from './web.ts';

/** The largest request body under /v1, uploads included. */
export const MAX_BODY_BYTES = 16 * 1024 * 1024;

/**
 * How long a request may take to arrive, body included (DEV-17724): long enough for 16 MB at about
 * 1.2 Mbit/s. Node answers a slower one 408 and closes it (it checks every 30 s, so the cut comes
 * within 2.5 minutes), and readBodyFirst gives its bytes back. Node's own default is 5 minutes.
 */
export const REQUEST_TIMEOUT_MS = 120_000;
/** index.ts passes these to the API's HTTP server. */
export const SERVER_OPTIONS = { requestTimeout: REQUEST_TIMEOUT_MS } satisfies ServerOptions;

// One router per area. A task fills its own router file and never edits this list.
const routers = [
  treeRoutes,
  filesRoutes,
  memoriesRoutes,
  searchRoutes,
  improvementsRoutes,
  skillsRoutes,
  sourcesRoutes,
  meRoutes,
  deviceRoutes,
  organizationsRoutes,
  membersRoutes,
  boardPeopleRoutes,
  groupsRoutes,
  agentsRoutes,
  agentMessagesRoutes,
  agentMessagesLineRoutes,
  agentBoardRoutes,
  agentPoolsRoutes,
  grantsRoutes,
  accessRoutes,
  accessRulesRoutes,
  auditRoutes,
  lifecycleRoutes,
  settingsRoutes,
  folderMapRoutes,
  loopRoutes,
  analyticsRoutes,
  captureRoutes,
  codingAgentsRoutes,
  codingAgentsStreamRoutes,
  contextRoutes,
  digestRoutes,
  expertsRoutes,
  feedbackRoutes,
  erasureRoutes,
  statusRoutes,
];

// A refusal the audit log records as access.denied. 401, 404 and 423 are not refusals of a known
// caller, so they leave nothing.
const REFUSED = new Set<string>(['forbidden', 'insufficient_scope']);

/** A request this slow is logged whatever it answered; a 5xx always is (DEV-16069). */
const SLOW_MS = 2_000;

/** The pattern of the route a request matched, as the spec writes it: never its path. */
const routeOf = (c: Context<AppEnv>) => routePath(c, -1).replace(/:(\w+)/g, '{$1}');

export function createApp(deps: AppDeps) {
  const app = newRouter();

  // One line for a request that took SLOW_MS or more, or answered 5xx: the route pattern, never the
  // path, which holds a workspace slug and can hold a file's name. The time runs until the handler
  // returns its response, so a streamed body (an export) counts until its headers, without what it
  // waited for another server (Away in gate.ts). A warning even
  // for a 5xx: a 503 busy is no fault, and an unhandled error already logs its own error line.
  // First, so it times everything, healthz included.
  app.use('*', async (c, next) => {
    const started = performance.now();
    let threw = true;
    try {
      await next();
      threw = false;
    } finally {
      const ms = Math.round(performance.now() - started - (c.get('awayMs') ?? 0));
      // Thrown past app.onError (its own database call failed, say): it still answers an error.
      const status = threw ? 500 : c.res.status;
      // A request the gate turned away (gate.ts) has its own line, with the gate's numbers.
      if (
        (ms >= SLOW_MS || status >= 500) &&
        !c.get('turnedAway') &&
        !(c.error !== undefined && isDatabaseAway(c.error))
      ) {
        const who = c.get('who');
        log.warn('Slow or failed request', {
          method: c.req.method,
          route: routeOf(c),
          status,
          ms,
          via: who?.via,
          requestId: who?.requestId,
        });
      }
    }
  });

  // A refused workspace caller leaves one event with ids and the route pattern only.
  const recordRefusal = async (c: Context<AppEnv>, code: string) => {
    const who = c.get('who');
    if (!REFUSED.has(code) || !who || !('workspaceId' in who)) return;
    await recordDenied(deps.ctx.db, who, { method: c.req.method, route: routeOf(c), code });
  };

  app.onError(async (error, c) => {
    if (error instanceof DomainError) {
      await recordRefusal(c, error.code);
      const status = ERROR_STATUS[error.code] as ContentfulStatusCode;
      // Every 503 says when to send again (routes/shared.ts): a third upload at once, say. Not
      // unavailable, whose change may have been made: its message says what to do.
      if (error.code === 'busy') {
        const seconds = error.extra.retryAfterSeconds;
        c.header('Retry-After', String(typeof seconds === 'number' ? seconds : 1));
      }
      return c.json(
        { error: { code: error.code, message: error.message, ...error.extra } },
        status,
      );
    }
    // Middleware rejects a request by throwing its own response. Hono's validators throw a bare
    // 400 for a body that is not JSON or form data, and the router a bare 415 for a body of
    // another media type (JSON sent to a form route): both answer the error envelope.
    if (error instanceof HTTPException) {
      if (error.status === 400 && !error.res) {
        return c.json(fail('invalid_request', error.message), 400);
      }
      if (error.status === 415 && !error.res) {
        return c.json(fail('unsupported_media_type', error.message), 415);
      }
      return error.getResponse();
    }
    // Never String(error): a database error's message holds the query's parameters.
    const code = pgErrorCode(error);
    // A safe-to-repeat database failure: 503 busy, no event. An outage logs an error with its
    // driver code and no message or address; the request logger skips its duplicate warning.
    const busy = busyError(error);
    if (busy) {
      log[isDatabaseAway(error) ? 'error' : 'warn']('The database was busy', {
        path: c.req.path,
        code,
      });
      c.header('Retry-After', String(busy.extra.retryAfterSeconds ?? 1));
      return c.json(fail(busy.code, busy.message, busy.extra), 503);
    }
    const refused = fromDatabaseError(error);
    if (refused) {
      log.warn('The database refused a request', { path: c.req.path, code });
      await recordRefusal(c, refused.code);
      // 403 for a refusal, 409 for a folder that moved or was deleted under the write.
      const status = ERROR_STATUS[refused.code] as ContentfulStatusCode;
      return c.json(fail(refused.code, refused.message), status);
    }
    // The client closed the connection (a timeout, before a retry) and the work stopped for it
    // (redactAsync): nobody reads this answer, and it is no fault. 499, as nginx logs it.
    if (error.name === 'AbortError' && c.req.raw.signal.aborted) {
      log.info('The client closed the request', { path: c.req.path });
      return new Response(null, { status: 499 });
    }
    log.error('Unhandled error', { path: c.req.path, name: error.name, code });
    return c.json(fail('internal_error', 'Something went wrong'), 500);
  });
  // A browser that opens an address no route has gets a page (web.ts). Everything else gets this 404.
  const oldAddress = oldAddresses(deps);
  app.notFound(async (c) => {
    // A person reads this one, on a page (adminFrame).
    const message = c.req.path.startsWith('/admin/') ? 'There is no such page' : 'No such route';
    return (await oldAddress(c)) ?? c.json(fail('not_found', message), 404);
  });
  // The admin page is the only page, so the bare address leads there, any client: an uptime check too.
  app.get('/', adminFrame(deps), (c) => c.redirect('/admin'));

  // Also checks the key file against the database: with the wrong one the API is not healthy.
  app.get('/healthz', async (c) => {
    if (await keyStoreMismatch(deps.ctx.db, deps.ctx.keys)) {
      return c.json({ status: 'key_mismatch' }, 503);
    }
    return c.json({ status: 'ok' });
  });

  // The Mac app's update feed: files under DOWNLOADS_DIR, public, no listing (downloads.ts).
  // Without the variable no route is mounted and /downloads/ is an unknown route.
  const downloads = createDownloadsHandler(deps.ctx);
  if (downloads) app.get('/downloads/*', downloads);

  app.openAPIRegistry.registerComponent('securitySchemes', 'bearer', {
    type: 'http',
    scheme: 'bearer',
  });
  // Before the gate and the auth middleware, so an oversized body is refused before anything else
  // runs (Zod's length limits only apply once the whole body is in memory), and a body arrives in
  // full before its request takes a slot (gate.ts, DEV-17150). Bodies over 1 MB still arriving
  // hold at most API_MAX_BODY_BYTES_IN_FLIGHT bytes between them, every byte counted, and one
  // client at most BODY_BYTES_PER_CLIENT; past it a large body answers 503 busy. A small one is
  // never refused for want of room, and has FIRST_BYTES_MS to arrive (DEV-17724).
  const budget =
    deps.bodyBudget ??
    createBodyBudget(deps.ctx.env.API_MAX_BODY_BYTES_IN_FLIGHT, BODY_BYTES_PER_CLIENT);
  const firstBytesMs = deps.bodyTimeouts?.firstBytesMs ?? FIRST_BYTES_MS;
  const readBodyOf = (maxBytes: number, size: string) =>
    readBodyFirst({
      maxBytes,
      budget,
      tooLarge: (c) => c.json(fail('payload_too_large', `The request body is over ${size}`), 413),
      firstBytesMs,
    });
  const readBody = readBodyOf(MAX_BODY_BYTES, '16 MB');
  // Anyone may send one of these, and none needs more.
  const readOauthBody = readBodyOf(64 * 1024, '64 KB');
  // First: it makes a page of what the next two refuse.
  app.use('/admin/*', adminFrame(deps, { signOut: true }));
  app.use('/v1/*', readBody);
  app.use('/mcp', readBody);
  app.use('/admin/*', readBody);
  // Before the gate of all requests, so that one that waits here holds no slot of that one.
  app.use(
    '/v1/workspaces/:workspace/agent-files',
    gateMiddleware(createGate(AGENT_FILES_IN_FLIGHT)),
  );
  // At most API_MAX_IN_FLIGHT requests do database work at once, sign-in included (gate.ts,
  // DEV-17150): the rest wait up to 5 s, then answer 503 busy, and one whose client left runs
  // nothing. healthz stays outside: a probe asks it whether the API is up, and a busy API is not a down one.
  const gate = gateMiddleware(createGate(deps.ctx.env.API_MAX_IN_FLIGHT));
  app.use('/v1/*', gate);
  app.use('/mcp', gate);
  app.use('/admin/*', gate);
  // The session routes sign their caller in themselves (the issuer's token to start
  // one, the session cookie after), so they answer before the bearer check. A request to their
  // paths that is not theirs (another method) goes on to it and answers 401.
  app.openAPIRegistry.registerComponent('securitySchemes', 'session', {
    type: 'apiKey',
    in: 'cookie',
    name: SESSION_COOKIE,
  });
  app.route('/', sessionRoutes(deps));
  // The admin page signs its caller in by the same cookie. HTML, so not in the API's document.
  app.route('/', adminRoutes(deps, { signOut: true }));
  // The server signs people in at the provider itself (admin/signin.ts), with the admin page's
  // headers and its pages for an error.
  for (const path of SIGNIN_PATHS) app.use(path, adminFrame(deps, { signOut: true }));
  app.use(CALLBACK_PATH, gate); // they start and end sessions: database work
  app.use(SIGNOUT_PATH, gate);
  app.route('/', signinRoutes(deps));
  // An invite link signs its person in by itself, in a terminal and in a browser.
  app.route('/', joinRoutes(deps));
  // With a provider nothing is mounted, so a link's address is an unknown one in every way,
  // and MCP clients go to that provider instead of here.
  if (!providerOf(deps.ctx)) {
    app.route('/', enterRoutes(deps));
    app.use(JOIN_PATH, adminFrame(deps));
    app.route('/', joinPageRoutes());
    app.use('/oauth/authorize', adminFrame(deps));
    const board = boardSignIn(deps.ctx.env);
    if (board) app.use(DEVICE_PATH, adminFrame(deps));
    app.use('/oauth/*', readOauthBody);
    app.use('/oauth/*', gate);
    app.route('/', oauthRoutes(deps));
    if (board) app.route('/', boardSignInRoutes(deps));
  }
  app.use('/v1/*', authMiddleware(deps));
  app.use('/v1/*', rateLimitMiddleware(deps)); // after auth: it counts per caller
  for (const routes of routers) {
    app.route('/', routes(deps));
  }
  app.route('/', mcpRouter(deps));
  return app;
}

export const openApiInfo = {
  openapi: '3.1.0',
  info: { title: 'One Brain API', version: '0.0.0' },
};
