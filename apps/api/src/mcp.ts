import { randomUUID } from 'node:crypto';
import { StreamableHTTPTransport } from '@hono/mcp';
import { boardSignIn, builtInSignIn, log } from '@onebrain/core';
import { type Ctx, DomainError, messagesAreOn, pgErrorCode } from '@onebrain/domain';
import { type Context, Hono } from 'hono';
import { type McpAccess, resolveMcpAccess } from './mcp/caller.ts';
import {
  boardSignInDocument,
  ownAuthorizationServer,
  protectedResource,
  unauthorized,
} from './mcp/metadata.ts';
import { createMcpServer } from './mcp/server.ts';
import { AGENT_CHAT_HEADER } from './routes/coding-agents.ts';
import { type AppDeps, type AppEnv, fail } from './routes/shared.ts';

/** The clients that `onebrain mcp` runs beside, by what their names hold. It passes the name on. */
const WITH_HOOKS = ['claude-code', 'codex', 'cursor', 'gemini'];
/** An Mcp-Session-Id of ours. It proves nothing: a session is looked up by the key as well. */
const CLIENT_SESSION = /^ob-[0-9a-f-]{36}$/;

/**
 * The Mcp-Session-Id for a client that says hello and has no hooks, where messages are on: it sends
 * it back with every later request, and that is how its messages find it (DEV-33769). The transport
 * keeps no sessions. Null for any other client, which costs no query, and when the setting cannot
 * be read: the client then works as before, without messages.
 */
async function newClientSession(ctx: Ctx, access: McpAccess, name: string): Promise<string | null> {
  const { caller } = access;
  const said = name.toLowerCase();
  if (caller === null || WITH_HOOKS.some((one) => said.includes(one))) return null;
  try {
    return (await messagesAreOn(ctx, caller)) ? `ob-${randomUUID()}` : null;
  } catch (error) {
    log.warn('The setting for agent messages could not be read', {
      requestId: caller.requestId,
      name: (error as Error).name,
      code: pgErrorCode(error),
    });
    return null;
  }
}

/** The tool a request calls, when that call is all of it. */
function calledIn(body: unknown): string | undefined {
  const { method, params } = (body ?? {}) as { method?: unknown; params?: { name?: unknown } };
  const name = method === 'tools/call' ? params?.name : undefined;
  return typeof name === 'string' ? name : undefined;
}

/**
 * /mcp and its sign-in metadata document. It does its own auth; app.ts mounts it outside /v1, and
 * caps and reads a body to /mcp before the gate, as for /v1/*.
 */
export function mcpRouter(deps: AppDeps): Hono<AppEnv> {
  const { ctx } = deps;
  const router = new Hono<AppEnv>();
  const cors = { 'Access-Control-Allow-Origin': '*' };
  const document = (c: Context) => c.json(protectedResource(ctx), 200, cors);
  router.get('/.well-known/oauth-protected-resource/mcp', document);
  router.get('/.well-known/oauth-protected-resource', document);
  // The issuer's authorization-server metadata, again on this host. Some clients look for it on the
  // MCP server's own origin instead of following authorization_servers: Vercel Connect checks the
  // origin and the /mcp path form (RFC 8414 section 3.1). The document is the issuer's own, so
  // its issuer member is the issuer, not this server. With built-in sign-in the server is its own.
  let authorizationServer: ((c: Context) => Response | Promise<Response>) | undefined;
  if (builtInSignIn(ctx.env)) {
    authorizationServer = (c) => c.json(ownAuthorizationServer(ctx.env), 200, cors);
  } else if (ctx.identity.metadata().issuer) {
    authorizationServer = async (c) => {
      const issuerDocument = await ctx.identity.authorizationServer().catch(() => {
        throw new DomainError('busy', "The sign-in provider's metadata did not answer", {
          retryAfterSeconds: 5,
        });
      });
      return c.json(issuerDocument, 200, cors);
    };
  }
  if (authorizationServer) {
    router.get('/.well-known/oauth-authorization-server/mcp', authorizationServer);
    router.get('/.well-known/oauth-authorization-server', authorizationServer);
  }
  if (boardSignIn(ctx.env)) {
    const path = '/.well-known/openid-configuration';
    router.get(path, (c) => c.json(boardSignInDocument(ctx.env), 200, cors));
  }
  router.all('/mcp', async (c) => {
    const bearer = /^Bearer\s+(\S+)$/i.exec(c.req.header('Authorization') ?? '')?.[1];
    if (!bearer) {
      return unauthorized(c, ctx, null);
    }
    let access: McpAccess;
    try {
      access = {
        ...(await resolveMcpAccess(deps, bearer)),
        nextSlot: c.get('nextSlot'),
        away: c.get('away'),
        chat: c.req.header(AGENT_CHAT_HEADER) ?? null,
        signal: c.req.raw.signal,
      };
    } catch (error) {
      if (error instanceof DomainError && error.code === 'unauthorized') {
        return unauthorized(c, ctx, 'invalid_token');
      }
      throw error; // not_invited and the rest go through app.onError's mapping
    }
    if (c.req.method !== 'POST') {
      return c.json(fail('invalid_request', 'Use POST'), 405, { Allow: 'POST' });
    }
    // Stateless: a new server and transport per request, so nothing is shared between callers.
    const session = c.req.header('Mcp-Session-Id') ?? '';
    // What is no JSON stays undefined, and the transport reads it again to refuse it.
    const body: unknown = await c.req.json().catch(() => undefined);
    const server = createMcpServer(
      ctx,
      access,
      CLIENT_SESSION.test(session) ? session : undefined,
      calledIn(body),
    );
    const transport = new StreamableHTTPTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    await server.connect(transport);
    try {
      const response = await transport.handleRequest(c, body);
      const client = server.server.getClientVersion(); // set only by initialize
      const given = client && (await newClientSession(ctx, access, client.name));
      if (response && given) response.headers.set('Mcp-Session-Id', given);
      return response;
    } finally {
      // With JSON responses the answer is complete here. The SDK takes the call for one still running
      // until its last callback ran, and closing then makes an error, stack and all, to abort it with.
      // Nothing waits for it there, so a close that failed would end the process: it leaves a line.
      setImmediate(() => {
        server.close().catch((error: Error) => {
          const requestId = access.caller?.requestId;
          log.error('The MCP server of a request did not close', { requestId, name: error.name });
        });
      });
    }
  });
  return router;
}
