import { boardSignIn, type Env, type IdentityProvider } from '@onebrain/core';
import { authenticate, BOARD_TOKEN_PREFIX, DomainError } from '@onebrain/domain';
import type { MiddlewareHandler } from 'hono';
import { tryDecodeURIComponent } from 'hono/utils/url';
import { createRemoteJWKSet, decodeJwt, jwtVerify } from 'jose';
import { mcpResource } from './mcp/metadata.ts';
import type { AppDeps, AppEnv } from './routes/shared.ts';

/**
 * The clients X-OneBrain-Via may name: the CLI and the Mac app. Any other value is 'rest', which
 * authenticate keeps only for a token the issuer gave the web app (else 'api'). The header labels
 * a channel and never raises a save's tier: both names are tier 4 (salience/tier.ts).
 */
const VIA = new Set(['cli', 'desktop']);

/**
 * What a board's sign-in opens (DEV-32584): who the person is, the message board, and which memories
 * a session taught. All else is refused before the token is looked at, so whoever takes one from the
 * board's machine can neither invite anybody nor make a key that outlives it. /mcp is mcp.ts's.
 */
const BOARD_ROUTES = [
  /^GET \/v1\/me$/,
  /^(GET|PUT|POST) \/v1\/workspaces\/[^/]+\/agent-board(\/|$)/,
  /^GET \/v1\/workspaces\/[^/]+\/memories$/,
];

/** Reads the bearer token, resolves it to a caller and stores it for the handlers. */
export function authMiddleware(deps: AppDeps): MiddlewareHandler<AppEnv> {
  const resolve = deps.authenticate ?? authenticate;
  // Where there is no board such a token is one like any other that does not work: 401, below.
  const board = boardSignIn(deps.ctx.env);
  return async (c, next) => {
    const bearer = /^Bearer\s+(\S+)$/i.exec(c.req.header('authorization') ?? '')?.[1];
    if (!bearer) {
      throw new DomainError('unauthorized', 'Missing bearer token');
    }
    // c.req.path is the text Hono matches its routes against, so the two never read one differently.
    if (board && bearer.startsWith(BOARD_TOKEN_PREFIX)) {
      const asked = `${c.req.method} ${c.req.path}`;
      if (!BOARD_ROUTES.some((route) => route.test(asked))) {
        throw new DomainError('forbidden', "The board's sign-in does not open this");
      }
    }
    // Decoded the way Hono decodes the {workspace} route param, which never throws.
    const slug = /^\/v1\/workspaces\/([^/]+)/.exec(c.req.path)?.[1];
    const header = c.req.header('x-onebrain-via') ?? '';
    const via = VIA.has(header) ? header : 'rest';
    c.set('who', await resolve(deps.ctx, bearer, slug ? tryDecodeURIComponent(slug) : null, via));
    await next();
  };
}

type Discovery = { jwks: ReturnType<typeof createRemoteJWKSet>; userinfo: string };
const TIMEOUT_MS = 5_000; // jose's own default for the JWKS fetch
/** How long the API keeps the issuer's authorization-server metadata before reading it again. */
const METADATA_TTL_MS = 60 * 60 * 1000;

/**
 * Where an issuer publishes its metadata, in the order tried: RFC 8414's path (the well-known
 * segment goes before the issuer's own path), then OpenID Connect's (after it).
 */
export function issuerMetadataUrls(issuer: string): URL[] {
  const url = new URL(issuer);
  const path = url.pathname.replace(/\/+$/, '');
  const base = issuer.endsWith('/') ? issuer : `${issuer}/`;
  return [
    new URL(`/.well-known/oauth-authorization-server${path}`, url.origin),
    new URL('.well-known/openid-configuration', base),
  ];
}

/** The first document an issuer publishes for itself: its issuer member equals the issuer exactly. */
async function readIssuerMetadata(issuer: string): Promise<Record<string, unknown>> {
  for (const url of issuerMetadataUrls(issuer)) {
    const response = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) }).catch(
      () => null,
    );
    if (!response?.ok) continue;
    const document: unknown = await response.json().catch(() => null);
    if (
      document &&
      typeof document === 'object' &&
      !Array.isArray(document) &&
      (document as { issuer?: unknown }).issuer === issuer
    ) {
      return document as Record<string, unknown>;
    }
  }
  throw new Error(`The issuer ${issuer} published no metadata for itself`);
}
/** The signing algorithms a person's access token may use: asymmetric only. */
export const TOKEN_ALGORITHMS = ['RS256', 'PS256', 'ES256', 'EdDSA'];

/** Reads where an issuer keeps its keys and /userinfo, at first use, and keeps the answer. */
function discoveryOf(issuer: string): () => Promise<Discovery> {
  const base = issuer.endsWith('/') ? issuer : `${issuer}/`;
  let discovery: Promise<Discovery> | undefined;
  return () => {
    discovery ??= fetch(new URL('.well-known/openid-configuration', base), {
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
      .then(async (response) => {
        if (!response.ok) throw new Error(`The issuer's metadata answered ${response.status}`);
        const document = (await response.json()) as { jwks_uri: string; userinfo_endpoint: string };
        return {
          jwks: createRemoteJWKSet(new URL(document.jwks_uri)),
          userinfo: document.userinfo_endpoint,
        };
      })
      .catch((error: unknown) => {
        discovery = undefined; // try again on the next request
        throw error;
      });
    return discovery;
  };
}

/** An issuer whose tokens the API takes. `clientOf`: today's id of a client there. */
type Issuer = {
  issuer: string;
  discover: () => Promise<Discovery>;
  clientOf: (id: string) => string | undefined;
};

/**
 * The OpenID Connect provider named by OIDC_ISSUER and OIDC_AUDIENCE. Nothing is fetched until
 * first use. A token is for OIDC_AUDIENCE (onebrain login) or for the /mcp resource the
 * protected-resource document names, which an AI client signing in without a key asks for.
 *
 * After a move, tokens of OIDC_PREVIOUS_ISSUER work as well, for the same audiences. A token's own
 * iss chooses the issuer, whose keys alone then verify it and whose /userinfo it is sent to. What
 * tells people where to sign in (metadata, authorizationServer) names OIDC_ISSUER only.
 */
export function createOidcIdentityProvider(env: Env): IdentityProvider {
  const { OIDC_ISSUER: issuer, OIDC_AUDIENCE: audience, OIDC_PREVIOUS_ISSUER: previous } = env;
  const audiences = audience ? [audience, mcpResource(env)] : [];
  const today: Issuer | undefined = issuer
    ? { issuer, discover: discoveryOf(issuer), clientOf: (id) => id }
    : undefined;
  const before: Issuer | undefined = previous
    ? {
        issuer: previous,
        discover: discoveryOf(previous),
        // Its CLI and its web client are today's to everything that compares them (authenticate,
        // startWebSession). No other client of it is, even one that has the same id as one of today's.
        clientOf: (id) => {
          if (id === env.OIDC_PREVIOUS_WEB_CLIENT_ID) return env.OIDC_WEB_CLIENT_ID;
          return id === env.OIDC_PREVIOUS_CLI_CLIENT_ID ? env.OIDC_CLI_CLIENT_ID : undefined;
        },
      }
    : undefined;
  // One read at a time; a document read in the last hour is served as is, a failure is not kept.
  let published: { at: number; read: Promise<Record<string, unknown>> } | undefined;

  /** The issuer a token says it is of, else today's, which then refuses it. Throws on no JWT. */
  const issuerOf = (token: string): Issuer => {
    if (!today || !audience) throw new Error('OIDC_ISSUER and OIDC_AUDIENCE are not set');
    return before && before.issuer !== today.issuer && decodeJwt(token).iss === before.issuer
      ? before
      : today;
  };

  return {
    // Signature against the issuer's JWKS, issuer, audience and expiry. Throws on any failure,
    // and on a token without exp, which would never expire.
    async verify(token) {
      const from = issuerOf(token);
      const { jwks } = await from.discover();
      const { payload } = await jwtVerify(token, jwks, {
        issuer: from.issuer,
        audience: audiences,
        algorithms: TOKEN_ALGORITHMS,
        requiredClaims: ['exp'],
      });
      if (!payload.sub) throw new Error('The token has no subject');
      const id = typeof payload.azp === 'string' ? payload.azp : payload.client_id;
      const client = typeof id === 'string' ? from.clientOf(id) : undefined;
      return {
        subject: payload.sub,
        ...(client !== undefined ? { client } : {}),
        ...(typeof payload.iat === 'number' ? { issuedAt: payload.iat } : {}),
      };
    },
    async userinfo(token) {
      const { userinfo } = await issuerOf(token).discover();
      const response = await fetch(userinfo, {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (!response.ok) throw new Error(`userinfo answered ${response.status}`);
      const body = (await response.json()) as {
        email?: string;
        email_verified?: boolean;
        name?: string;
      };
      return {
        email: (body.email ?? '').trim().toLowerCase(),
        emailVerified: body.email_verified === true,
        name: body.name ?? null,
      };
    },
    metadata: () => ({ issuer: issuer ?? '' }),
    authorizationServer() {
      if (!issuer) return Promise.reject(new Error('OIDC_ISSUER is not set'));
      if (!published || Date.now() - published.at > METADATA_TTL_MS) {
        const read = readIssuerMetadata(issuer);
        const entry = { at: Date.now(), read };
        published = entry;
        read.catch(() => {
          if (published === entry) published = undefined; // try again on the next request
        });
      }
      return published.read;
    },
  };
}
