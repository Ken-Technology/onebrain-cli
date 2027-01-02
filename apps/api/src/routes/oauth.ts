// How an app connects to a server with built-in sign-in, from its address alone (DEV-32636): the
// server is then its own OAuth authorization server, as the MCP authorization spec has it. The page
// asks the person, the other two routes answer the app. The documents that lead an app here:
// mcp/metadata.ts. What a code and a token are good for: packages/domain/src/identity/oauth.ts.
// None of it is in the OpenAPI document: the protocol describes it.
import { boardSignIn } from '@onebrain/core';
import { AGENT_SCOPES } from '@onebrain/db';
import {
  allowOauthClient,
  BOARD_CLIENT,
  BOARD_TOKEN_SECONDS,
  type BoardTokens,
  type Ctx,
  callerOfPerson,
  DomainError,
  ERROR_STATUS,
  exchangeOauthCode,
  isLoopback,
  type Me,
  mayHaveScope,
  OAUTH_KEY_SECONDS,
  OauthError,
  type OauthTokens,
  oauthClient,
  refreshOauthKey,
  registerOauthClient,
  renewBoardTokens,
  tradeBoardCode,
} from '@onebrain/domain';
import { type Context, Hono } from 'hono';
import { html } from 'hono/html';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { ADMIN_CSP, adminPage, signedIn } from '../admin/index.ts';
import { type Html, notice } from '../admin/page.ts';
import { AGENT_SCOPE_WORDS } from '../admin/scope-words.ts';
import {
  DEVICE_GRANT,
  KEY_SCOPES,
  mcpResource,
  NAMED_SCOPES,
  serverOrigin,
} from '../mcp/metadata.ts';
import { checkOauthRate } from '../rate-limit.ts';
import { isFromOwnPage } from './session.ts';
import type { AppDeps, AppEnv } from './shared.ts';

/** What an app asks for, and the page's form sends again. */
const ASKED = [
  'response_type',
  'client_id',
  'redirect_uri',
  'code_challenge',
  'code_challenge_method',
  'resource',
  'scope',
  'state',
];

/** The value of a parameter. One sent twice is refused: two readers could each take another one. */
export function one(params: URLSearchParams, name: string): string | undefined {
  const [value, ...more] = params.getAll(name);
  if (more.length > 0) throw new OauthError('invalid_request', `${name} is sent twice`);
  return value || undefined; // RFC 6749 3.1: an empty one counts as left out
}
export function need(params: URLSearchParams, name: string): string {
  const value = one(params, name);
  if (!value) throw new OauthError('invalid_request', `${name} is missing`);
  return value;
}

/** The parts of the request a person is asked about, each checked but for the app itself. */
function askedFor(env: AppDeps['ctx']['env'], params: URLSearchParams) {
  if (need(params, 'response_type') !== 'code') {
    throw new OauthError('unsupported_response_type', 'response_type must be code');
  }
  const challenge = need(params, 'code_challenge');
  // A request without a method means plain, which would hand the verifier to whoever reads it.
  if (one(params, 'code_challenge_method') !== 'S256' || !/^[\w-]{43}$/.test(challenge)) {
    throw new OauthError(
      'invalid_request',
      'The app must use PKCE with code_challenge_method S256',
    );
  }
  checkResource(env, need(params, 'resource'));
  // The ones a key can have, of those asked for. None of them: all over memory, which the page says. One
  // over the coding agents only by its name.
  const scopes = one(params, 'scope')?.split(' ') ?? [];
  const known = NAMED_SCOPES.filter((scope) => scopes.includes(scope));
  return {
    clientId: need(params, 'client_id'),
    redirectUri: need(params, 'redirect_uri'),
    challenge,
    scopes: known.length > 0 ? known : KEY_SCOPES,
    state: one(params, 'state'),
  };
}

/**
 * RFC 8707: what the app wants a key for must be this server, not one that sent it here. Compared
 * as addresses: an app may write the host in small letters or leave :443 out, where PUBLIC_URL
 * does not.
 */
function checkResource(env: AppDeps['ctx']['env'], resource: string | undefined): void {
  if (resource === undefined) return;
  if (!URL.canParse(resource) || new URL(resource).href !== new URL(mcpResource(env)).href) {
    throw new OauthError('invalid_target', `resource must be ${mcpResource(env)}`);
  }
}

/** Text added to the address as it was registered, which a URL object could write another way. */
function backTo(uri: string, answer: Record<string, string | undefined>): string {
  const query = new URLSearchParams();
  for (const [name, value] of Object.entries(answer)) if (value) query.set(name, value);
  return `${uri}${uri.includes('?') ? '&' : '?'}${query}`;
}

/**
 * No session came with the request. The browser leaves the cookie out when another site's link
 * opened the page (SameSite=Strict) and sends it with a click here, so the button is all a person
 * who is signed in needs. `asks`: what wants in. `who`: the people this page is for.
 */
export const signInPage = (here: string, asks: string, who: Html): Html =>
  adminPage(
    'Sign in first',
    html`<p>${asks} You decide that here, once you are signed in to One Brain in this browser.</p>
<p><a class="button primary" href="${here}">Go on, I am signed in</a></p>
<p>Not signed in yet? An admin of a team gets in with a link:</p>
<ol>
<li>On the server, run <code>onebrain server link</code>.</li>
<li>Open the page link it prints in this browser, and press its button.</li>
<li>Come back to this page and go on.</li>
</ol>
<p>${who}</p>`,
  );
const appSignInPage = (here: string): Html =>
  signInPage(
    here,
    'An app wants to connect to your memories.',
    html`For now only an admin can allow an app here; a member connects with <code>onebrain connect</code>.`,
  );

type Asked = ReturnType<typeof askedFor>;

function decidePage(
  me: Me,
  asked: Asked,
  app: { name: string; host: string | null },
  params: URLSearchParams,
): Html {
  const { principal } = me;
  if (me.workspaces.length === 0) throw new DomainError('forbidden', 'You are in no team here');
  const workspaces = me.workspaces.filter(({ role }) =>
    asked.scopes.every((scope) => mayHaveScope(role, scope)),
  );
  if (workspaces.length === 0) {
    throw new OauthError(
      'invalid_request',
      'Only an admin of a team can let an app start, steer or manage coding agents, and you are an admin of none',
    );
  }
  const loopback = isLoopback(asked.redirectUri);
  const saves = asked.scopes.includes('write') || asked.scopes.includes('remember');
  const may = [asked.scopes.includes('read') && 'read', saves && 'save'].filter(Boolean);
  const agents = AGENT_SCOPES.filter((scope) => asked.scopes.includes(scope));
  const wants = [
    may.length > 0 && `wants to ${may.join(' and ')} your memories in One Brain`,
    agents.length > 0 && "wants to work with the coding agents on your team's servers",
  ].filter(Boolean);
  const [first, ...others] = workspaces;
  const team =
    others.length === 0
      ? html`<input type="hidden" name="workspace" value="${first?.slug ?? ''}"><p>Team: <strong>${first?.name ?? ''}</strong></p>`
      : html`<label for="workspace">Team</label>
<select id="workspace" name="workspace">${workspaces.map(({ slug, name }) => html`<option value="${slug}">${name}</option>`)}</select>`;
  return adminPage(
    'Connect an app',
    html`<p><strong>${app.name}</strong> ${wants.join(', and it ')}. You are signed in as <strong>${principal.email ?? principal.displayName}</strong>.</p>
${
  agents.length > 0
    ? html`<p>With the coding agents it could:</p>
<ul>${agents.map((scope) => {
        const [name, means] = AGENT_SCOPE_WORDS[scope];
        return html`<li><strong>${name}</strong>: ${means}.</li>`;
      })}</ul>`
    : ''
}
<p>${
      app.host
        ? html`The app describes itself at <strong>${app.host}</strong>.`
        : html`The app gave this name itself, and One Brain did not check it.`
    }</p>
<p>It goes back to <strong>${new URL(asked.redirectUri).host}</strong>${loopback ? ', a program on this computer' : ''}:<br><code>${asked.redirectUri}</code></p>
${loopback ? notice('refused', 'Any program on this computer can ask under this name. Allow it only if you started connecting it yourself, just now.') : ''}
<form method="post" action="/oauth/authorize">
${ASKED.map((name) => {
  const value = params.get(name);
  return value ? html`<input type="hidden" name="${name}" value="${value}">` : '';
})}
${team}
<p class="hint">${may.length > 0 ? `It sees ${saves ? 'and changes ' : ''}what you can` : 'It can do this'}, until an admin revokes its key on the admin page.</p>
<p><button class="primary" name="decision" value="allow">Allow</button>
<button name="decision" value="deny">Do not allow</button></p>
</form>`,
  );
}

/** An answer of a page. What is wrong is said on it, and then `again`: nobody is sent on from there. */
export async function onPage(
  c: Context<AppEnv>,
  answer: () => Promise<Response>,
  again: string,
): Promise<Response> {
  try {
    return await answer();
  } catch (error) {
    if (!(error instanceof OauthError)) throw error;
    const content = html`${notice('refused', error.message)}
<p>${again}</p>`;
    return c.html(adminPage('This did not work', content), 400);
  }
}

/** An answer to a program, in the shape RFC 6749 5.2 gives a refusal. */
export async function toApp(
  c: Context<AppEnv>,
  route: Parameters<typeof checkOauthRate>[1],
  answer: () => Promise<Response>,
): Promise<Response> {
  c.header('Cache-Control', 'no-store');
  try {
    checkOauthRate(c, route);
    return await answer();
  } catch (error) {
    if (error instanceof OauthError) {
      const status = error.code === 'invalid_client' ? 401 : 400;
      return c.json({ error: error.code, error_description: error.message }, status);
    }
    if (error instanceof DomainError && error.code === 'too_many_requests') {
      const status = ERROR_STATUS[error.code] as ContentfulStatusCode;
      return c.json({ error: error.code, error_description: error.message }, status);
    }
    throw error;
  }
}

/** The board's tokens come from the apps' route, by grants of its own (routes/board-sign-in.ts). */
function boardTokens(ctx: Ctx, grant: string, form: URLSearchParams): Promise<BoardTokens> {
  if (grant === DEVICE_GRANT) return tradeBoardCode(ctx, need(form, 'device_code'));
  if (grant === 'refresh_token') return renewBoardTokens(ctx, need(form, 'refresh_token'));
  throw new OauthError('unsupported_grant_type', 'The board signs in with a device code');
}

/** Mounted only on a server with no provider (app.ts). */
export function oauthRoutes(deps: AppDeps): Hono<AppEnv> {
  const { ctx } = deps;
  const router = new Hono<AppEnv>();

  // An app may open the page in a window of its own and wait for it, which the admin page's policy
  // would cut off. The page runs no script, so there is nothing in it to reach.
  const onAppPage = (c: Context<AppEnv>, answer: () => Promise<Response>) => {
    c.header('Cross-Origin-Opener-Policy', 'unsafe-none');
    return onPage(c, answer, 'Nothing was connected. Start again from the app.');
  };

  router.get('/oauth/authorize', (c) =>
    onAppPage(c, async () => {
      const { search, searchParams } = new URL(c.req.url);
      // Before the request is looked at: only for a person here does this server look an app up.
      const me = await signedIn(c, deps);
      if (!me) return c.html(appSignInPage(`/oauth/authorize${search}`));
      const asked = askedFor(ctx.env, searchParams);
      const app = await oauthClient(ctx, asked, { read: true });
      // The button's answer leads back to the app, which the browser follows only if named here.
      // A policy has no way to write an IPv6 address.
      const { origin, hostname } = new URL(asked.redirectUri);
      const to = hostname.startsWith('[') ? 'http:' : origin;
      const policy = ADMIN_CSP.replace("form-action 'self'", `form-action 'self' ${to}`);
      c.header('Content-Security-Policy', policy);
      return c.html(decidePage(me, asked, app, searchParams));
    }),
  );

  router.post('/oauth/authorize', (c) =>
    onAppPage(c, async () => {
      // As the admin page's forms: before the cookie is looked at.
      if (!isFromOwnPage(c)) {
        throw new DomainError('forbidden', 'Start again from the app, and use the button here');
      }
      const form = new URLSearchParams(await c.req.text());
      const me = await signedIn(c, deps);
      if (!me) {
        const again = [...form].filter(([name]) => ASKED.includes(name));
        return c.html(appSignInPage(`/oauth/authorize?${new URLSearchParams(again)}`));
      }
      const asked = askedFor(ctx.env, form);
      const iss = serverOrigin(ctx.env);
      // Checked for a no as well: it too sends the browser to the address the request names.
      await oauthClient(ctx, asked);
      if (one(form, 'decision') !== 'allow') {
        const denied = { error: 'access_denied', state: asked.state, iss };
        return c.redirect(backTo(asked.redirectUri, denied), 303);
      }
      const slug = need(form, 'workspace');
      const caller = await callerOfPerson(ctx, me.principal.id, slug, 'rest');
      if (!('workspaceId' in caller)) throw new DomainError('not_found', 'No such workspace');
      c.set('who', caller);
      const code = await allowOauthClient(ctx, caller, asked);
      return c.redirect(backTo(asked.redirectUri, { code, state: asked.state, iss }), 303);
    }),
  );

  router.post('/oauth/token', (c) =>
    toApp(c, 'POST /oauth/token', async () => {
      const form = new URLSearchParams(await c.req.text());
      const grant = need(form, 'grant_type');
      const clientId = need(form, 'client_id');
      if (boardSignIn(ctx.env) && clientId === BOARD_CLIENT) {
        const { access, refresh } = await boardTokens(ctx, grant, form);
        return c.json({
          access_token: access,
          token_type: 'Bearer',
          expires_in: BOARD_TOKEN_SECONDS,
          refresh_token: refresh,
        });
      }
      let tokens: OauthTokens;
      if (grant === 'authorization_code') {
        const code = need(form, 'code');
        const verifier = need(form, 'code_verifier');
        checkResource(ctx.env, one(form, 'resource'));
        const redirectUri = one(form, 'redirect_uri');
        tokens = await exchangeOauthCode(ctx, { clientId, code, verifier, redirectUri });
      } else if (grant === 'refresh_token') {
        const refreshToken = need(form, 'refresh_token');
        checkResource(ctx.env, one(form, 'resource'));
        tokens = await refreshOauthKey(ctx, { clientId, refreshToken });
      } else {
        throw new OauthError(
          'unsupported_grant_type',
          'grant_type must be authorization_code or refresh_token',
        );
      }
      return c.json({
        access_token: tokens.key,
        token_type: 'Bearer',
        expires_in: OAUTH_KEY_SECONDS,
        refresh_token: tokens.refreshToken,
        scope: NAMED_SCOPES.filter((scope) => tokens.scopes.includes(scope)).join(' '),
      });
    }),
  );

  router.post('/oauth/register', (c) =>
    toApp(c, 'POST /oauth/register', async () => {
      const metadata: unknown = await c.req.json().catch(() => null);
      const client = await registerOauthClient(ctx, metadata);
      return c.json(
        {
          client_id: client.clientId,
          client_id_issued_at: Math.floor(Date.now() / 1000),
          client_name: client.name,
          redirect_uris: client.redirectUris,
          grant_types: ['authorization_code', 'refresh_token'],
          response_types: ['code'],
          token_endpoint_auth_method: 'none',
        },
        201,
      );
    }),
  );
  return router;
}
