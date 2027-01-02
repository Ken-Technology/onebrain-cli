import { boardSignIn, builtInSignIn, type Env } from '@onebrain/core';
import { AGENT_SCOPES, type Scope } from '@onebrain/db';
import { BOARD_CLIENT, type Ctx } from '@onebrain/domain';
import type { Context } from 'hono';

/** This server's address, and its name as the issuer where it signs people in itself. */
export const serverOrigin = (env: Env) => env.PUBLIC_URL.replace(/\/+$/, '');

/** The resource this document names. auth.ts accepts a token for it, so the two never differ. */
export const mcpResource = (env: Env) => `${serverOrigin(env)}/mcp`;

/**
 * The scopes a client asks the provider for, the ones onebrain login asks for. A person's first
 * sign-in reads their email from the provider's /userinfo, which answers only a token granted
 * `openid` (and gives the email only with `email`); `offline_access` lets the client renew the
 * token without a new sign-in. An MCP client that finds no scope in the 401 challenge takes this
 * list (the MCP authorization spec's scope selection).
 */
export const SIGN_IN_SCOPES = ['openid', 'email', 'profile', 'offline_access'];

/**
 * The scopes of an agent key, which is what an app gets where the server signs people in itself: the
 * ones both documents below list, and what an app gets that names none.
 */
export const KEY_SCOPES: Scope[] = ['read', 'remember', 'write'];
/**
 * Every scope an app gets by naming it: those over the coding agents too. No document lists these. An
 * MCP client that finds no scope in the 401 asks for all that scopes_supported lists, so every app that
 * wants its person's memories would ask to start agents on their servers as well. RFC 8414 and RFC 9728
 * (both in section 2) let a server support a scope that it does not list.
 */
export const NAMED_SCOPES: Scope[] = [...KEY_SCOPES, ...AGENT_SCOPES];

/**
 * RFC 9728 protected-resource metadata, so MCP clients can find where a person signs in and what
 * to ask for. Three extension members, each only when the server has the value, let onebrain login
 * and the web app run with the API's address alone: the CLI's public client id, the audience the
 * API accepts, and the web app's public client id, which the web app reads to sign in. A server
 * with no issuer names itself (routes/oauth.ts), and the client of its board where it has one
 * (routes/board-sign-in.ts): under a name of its own, as onebrain login cannot sign in there.
 */
export function protectedResource(ctx: Ctx) {
  const { OIDC_CLI_CLIENT_ID, OIDC_AUDIENCE, OIDC_WEB_CLIENT_ID } = ctx.env;
  const own = builtInSignIn(ctx.env);
  // The issuer is passed through untouched: it must equal the token's iss exactly (Auth0's ends
  // with /).
  const issuer = own ? serverOrigin(ctx.env) : ctx.identity.metadata().issuer;
  return {
    resource: mcpResource(ctx.env),
    ...(issuer ? { authorization_servers: [issuer] } : {}),
    scopes_supported: own ? KEY_SCOPES : SIGN_IN_SCOPES,
    bearer_methods_supported: ['header'],
    resource_name: 'One Brain',
    ...(OIDC_CLI_CLIENT_ID ? { onebrain_cli_client_id: OIDC_CLI_CLIENT_ID } : {}),
    ...(OIDC_AUDIENCE ? { onebrain_audience: OIDC_AUDIENCE } : {}),
    ...(OIDC_WEB_CLIENT_ID ? { onebrain_web_client_id: OIDC_WEB_CLIENT_ID } : {}),
    ...(boardSignIn(ctx.env) ? { onebrain_board_client_id: BOARD_CLIENT } : {}),
  };
}

/** RFC 8414 metadata of this server as the authorization server of its MCP clients. */
export function ownAuthorizationServer(env: Env) {
  const issuer = serverOrigin(env);
  return {
    issuer,
    authorization_endpoint: `${issuer}/oauth/authorize`,
    token_endpoint: `${issuer}/oauth/token`,
    registration_endpoint: `${issuer}/oauth/register`,
    scopes_supported: KEY_SCOPES,
    response_types_supported: ['code'],
    response_modes_supported: ['query'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    token_endpoint_auth_methods_supported: ['none'],
    code_challenge_methods_supported: ['S256'],
    client_id_metadata_document_supported: true,
    authorization_response_iss_parameter_supported: true,
  };
}

/** The grant of a device code (RFC 8628), which the board asks with. */
export const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';

/** The same under OpenID Connect's name, which the board reads, with what it signs in by. */
export function boardSignInDocument(env: Env) {
  const own = ownAuthorizationServer(env);
  return {
    ...own,
    device_authorization_endpoint: `${own.issuer}/oauth/device_authorization`,
    revocation_endpoint: `${own.issuer}/oauth/revoke`,
    grant_types_supported: [...own.grant_types_supported, DEVICE_GRANT],
  };
}

/** 401 with the challenge that points an MCP client at the metadata document. */
export function unauthorized(c: Context, ctx: Ctx, error: 'invalid_token' | null): Response {
  const metadata = `resource_metadata="${serverOrigin(ctx.env)}/.well-known/oauth-protected-resource/mcp"`;
  const challenge = error ? `Bearer error="${error}", ${metadata}` : `Bearer ${metadata}`;
  const message = error ? 'The bearer token is not valid' : 'Missing bearer token';
  return c.json({ error: { code: 'unauthorized', message } }, 401, {
    'WWW-Authenticate': challenge,
  });
}
