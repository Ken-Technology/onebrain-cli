// Sign-in to the admin page at the team's own provider (OpenID Connect), done by the server: the
// authorization code with PKCE, then the session cookie (routes/session.ts), started by the same
// check of the token as POST /v1/session.
import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from 'node:crypto';
import { builtInSignIn, log, pagesUrl } from '@onebrain/core';
import {
  type Ctx,
  DomainError,
  isGithubSubject,
  revokeWebSession,
  startWebSession,
} from '@onebrain/domain';
import { type Context, Hono } from 'hono';
import { getCookie } from 'hono/cookie';
import { html } from 'hono/html';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { checkSessionRate } from '../rate-limit.ts';
import { isFromOwnPage, ownOrigin, SESSION_COOKIE, sessionCookies } from '../routes/session.ts';
import type { AppDeps, AppEnv } from '../routes/shared.ts';
import { transportSecurity } from '../web.ts';
import { adminPage, signOutForm } from './index.ts';
import { type Html, notice } from './page.ts';

export const SIGNIN_PATH = '/signin';
export const CALLBACK_PATH = '/auth/callback';
export const SIGNOUT_PATH = '/signout';
/** The paths app.ts gives these routes, and the admin page's headers. */
export const SIGNIN_PATHS = [SIGNIN_PATH, CALLBACK_PATH, SIGNOUT_PATH];

/**
 * What the callback needs from the start of the sign-in, in the browser and sealed: the server
 * keeps nothing per sign-in. `__Host-`, HttpOnly and Secure as the session cookie. SameSite=Lax:
 * the provider's redirect back is a navigation from another site, and Lax still lets it come.
 */
const STATE_COOKIE = '__Host-ob_signin';
const STATE_SECONDS = 10 * 60;
const STATE_ATTRIBUTES = 'Path=/; HttpOnly; Secure; SameSite=Lax';
const SESSION_ATTRIBUTES = 'Path=/; HttpOnly; Secure; SameSite=Strict';
/**
 * Left by a sign-out that could not reach the provider's own session, as it has no address for that or
 * could not be read, until a sign-in succeeded: each until then asks the provider to show its login,
 * which would else sign the same person straight back in. It says nothing of who that was. The error
 * `invalid_request` ends it too: a provider that does not know `prompt=login` would else refuse them for
 * a year. No other error does: somebody cancelled, or the provider failed, and its session is still there.
 */
const SIGNED_OUT_COOKIE = '__Host-ob_signed_out';
const SIGNED_OUT_SECONDS = 365 * 24 * 60 * 60;
/** The key's derivation label, and the seal's associated data: a seal is good for this only. */
const SEAL_LABEL = 'onebrain:signin-state:v1';
/** The most spent states held at once: past it the oldest go, and the provider's one-use code remains. */
const MAX_SPENT = 10_000;
const EXCHANGE_MS = 5_000;
/**
 * What personOfToken needs from /userinfo, and `profile` for the GitHub username of somebody who is not
 * invited (notInvitedPage). No offline_access: the server keeps no token.
 */
const SCOPE = 'openid email profile';
/** As POST /v1/session/revoke: a browser sends the cookie once, twice at most. */
const MAX_REVOKED_COOKIES = 2;
const FAILED = 'Could not sign in, try again';
/** How often a provider that cannot be reached is logged: anyone can open /signin, uncounted. */
const DISCOVERY_LOG_MS = 60_000;
/** Longer return addresses go to /admin: the cookie must stay under a browser's 4 KB. */
const MAX_RETURN = 512;

type Provider = { issuer: string; clientId: string; audience: string };
type Endpoints = { authorize: string; token: string; endSession: string | null };
type Pending = { state: string; nonce: string; verifier: string; back: string; at: number };

/**
 * Where a sign-in may lead: a path under /admin, with its query, as a browser resolves it on this
 * server (so `//host`, `/\host` and `/admin/../v1` are judged where they really go). Anything else
 * is /admin.
 */
export function adminReturn(value: string | undefined): string {
  const base = 'https://onebrain.invalid';
  if (!value?.startsWith('/') || value.length > MAX_RETURN || !URL.canParse(value, base)) {
    return '/admin';
  }
  const url = new URL(value, base);
  const under = url.pathname === '/admin' || url.pathname.startsWith('/admin/');
  if (url.origin !== base || !under) return '/admin';
  // How they came to PAGES_URL, not part of what they asked for.
  if (url.searchParams.has(MOVED)) url.searchParams.delete(MOVED);
  return url.pathname + url.search;
}

/** The address that signs a person in and leads them to `back` after it, or to /admin (adminReturn). */
export const signInLink = (back: string): string =>
  `${SIGNIN_PATH}?return=${encodeURIComponent(adminReturn(back)).replaceAll('%2F', '/')}`;

/**
 * The provider people sign in at, or null where the server has none. That is builtInSignIn's rule,
 * which turns the invite links on, and app.ts asks here before it mounts the page link's routes: so
 * /signin sends people to a link exactly where one works. 'incomplete': an issuer without the rest
 * that sign-in needs, so nobody gets in here until whoever runs the server adds it.
 */
export function providerOf({ env }: Pick<Ctx, 'env'>): Provider | 'incomplete' | null {
  if (builtInSignIn(env)) return null;
  const { OIDC_ISSUER: issuer, OIDC_WEB_CLIENT_ID: clientId, OIDC_AUDIENCE: audience } = env;
  return issuer && clientId && audience ? { issuer, clientId, audience } : 'incomplete';
}

/** On an address that onPagesUrl made. Also what STATE_COOKIE holds on the way there from /signin. */
const MOVED = 'moved';
const MOVED_SECONDS = 60;

/** Whether PAGES_URL is set and the request came to another host, as far as the server can see. */
function offPagesUrl(requestUrl: string, env: Ctx['env']): boolean {
  if (!env.PAGES_URL) return false;
  return new URL(ownOrigin(requestUrl)).host !== new URL(env.PAGES_URL).host;
}

/**
 * What the request asked for, on PAGES_URL, when that is set and the request came to another host: the
 * provider takes people back on that one alone. null: go on here. Of the request only its path and
 * query are in it, never its host. A browser is sent on once: when a proxy rewrites the host, PAGES_URL
 * itself looks like another one here, and it would go round for ever.
 */
export function onPagesUrl(requestUrl: string, env: Ctx['env']): string | null {
  const { pathname, search, searchParams } = new URL(requestUrl);
  if (!offPagesUrl(requestUrl, env) || searchParams.has(MOVED)) return null;
  return `${pagesUrl(env)}${pathname}${search}${search ? '&' : '?'}${MOVED}=1`;
}

/**
 * What a PAGES_URL that may be a mistake does here, for the log at the start, else null. It stops no
 * start: a team on a network of its own may run without https. Of what is left out it says nothing, as
 * that can be a password.
 */
export function pagesUrlNote(ctx: Pick<Ctx, 'env'>): string | null {
  const { PAGES_URL } = ctx.env;
  if (!PAGES_URL) return null;
  if (!providerOf(ctx)) {
    return 'PAGES_URL sends nobody anywhere here: with no sign-in provider (OIDC_ISSUER) people come in by links, which are on PUBLIC_URL';
  }
  const { href, origin, protocol, port } = new URL(PAGES_URL);
  const cut = href !== `${origin}/`;
  const plain = protocol !== 'https:';
  if (!cut && !plain && !port) return null;
  return [
    `PAGES_URL sends people to ${origin} to sign in`,
    ...(cut ? ['the rest of what it says is left out'] : []),
    ...(plain ? ['over plain http a browser keeps a sign-in at localhost at most'] : []),
    ...(Object.keys(transportSecurity(ctx, origin)).length === 0
      ? ['pages there go without Strict-Transport-Security']
      : []),
  ].join('; ');
}

/**
 * Where the provider sends people back to: PAGES_URL, else the host the person opened. The state cookie
 * is the host's alone that the browser has open, which onPagesUrl makes PAGES_URL's.
 */
const signInOrigin = (requestUrl: string, env: Ctx['env']): string =>
  env.PAGES_URL ? pagesUrl(env) : ownOrigin(requestUrl);

/**
 * The provider's endpoints, from the metadata the identity provider keeps for an hour. Each on the
 * issuer's own origin, as the web app required: a code, a verifier or a person goes nowhere else.
 */
async function endpointsOf(ctx: Ctx, issuer: string): Promise<Endpoints | null> {
  const document = await ctx.identity.authorizationServer().catch(() => null);
  if (!document) return null;
  const origin = new URL(issuer).origin;
  const at = (name: string): string | null => {
    const value = document[name];
    return typeof value === 'string' && URL.canParse(value) && new URL(value).origin === origin
      ? value
      : null;
  };
  const authorize = at('authorization_endpoint');
  const token = at('token_endpoint');
  return authorize && token ? { authorize, token, endSession: at('end_session_endpoint') } : null;
}

/**
 * Seals and opens the state cookie with AES-256-GCM, under a key derived from the server's own
 * secret: WORKER_EMBED_TOKEN, which a server in production has to set. Without one (a
 * local stack, the tests) the key is new each start, and a sign-in begun before a restart fails.
 */
function stateSeal(env: Ctx['env']) {
  const secret = env.WORKER_EMBED_TOKEN;
  const key = secret
    ? Buffer.from(hkdfSync('sha256', secret, Buffer.alloc(0), SEAL_LABEL, 32))
    : randomBytes(32);
  const label = Buffer.from(SEAL_LABEL, 'utf8');
  return {
    seal(pending: Pending): string {
      const nonce = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, nonce).setAAD(label);
      const text = Buffer.from(JSON.stringify(pending), 'utf8');
      const sealed = [nonce, cipher.update(text), cipher.final(), cipher.getAuthTag()];
      return Buffer.concat(sealed).toString('base64url');
    },
    /** null for a value this server did not seal, or that changed since. */
    open(value: string): Pending | null {
      try {
        const bytes = Buffer.from(value, 'base64url');
        if (bytes.length < 12 + 16) return null;
        const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
        decipher.setAAD(label).setAuthTag(bytes.subarray(bytes.length - 16));
        const body = bytes.subarray(12, bytes.length - 16);
        const text = Buffer.concat([decipher.update(body), decipher.final()]).toString('utf8');
        const pending = JSON.parse(text) as Partial<Pending>;
        const { state, nonce, verifier, back, at } = pending;
        const strings = [state, nonce, verifier, back].every((one) => typeof one === 'string');
        return strings && typeof at === 'number' ? (pending as Pending) : null;
      } catch {
        return null;
      }
    },
  };
}

/** 32 random bytes, base64url: a state, a nonce or a PKCE verifier (43 characters). */
const random = () => randomBytes(32).toString('base64url');

/** An OAuth error code as the provider wrote it, or null when it is not one (RFC 6749 5.2). */
const oauthCode = (value: unknown): string | null =>
  typeof value === 'string' && /^[\w.-]{1,64}$/.test(value) ? value : null;

/**
 * The error codes a provider sends a person back with (RFC 6749 4.1.2.1, OpenID Connect Core
 * 3.1.2.6). They come in the address, which anyone can write, so the log says no other word.
 */
const CALLBACK_ERRORS = new Set([
  'invalid_request',
  'unauthorized_client',
  'access_denied',
  'unsupported_response_type',
  'invalid_scope',
  'server_error',
  'temporarily_unavailable',
  'interaction_required',
  'login_required',
  'account_selection_required',
  'consent_required',
]);

/** The claims of a JWT, unchecked: the ID token came straight from the token endpoint. */
function claimsOf(jwt: string): Record<string, unknown> {
  try {
    const claims: unknown = JSON.parse(
      Buffer.from(jwt.split('.')[1] ?? '', 'base64url').toString(),
    );
    return claims && typeof claims === 'object' ? (claims as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

type Grant = { accessToken: string; idToken: string } | { failed: string };

/**
 * Trades the code for tokens, from the server, within EXCHANGE_MS. A failure is the provider's
 * error code when it sent one, else a word of ours: what the log may say, and all it says.
 */
async function exchangeCode(url: string, form: Record<string, string>): Promise<Grant> {
  let response: Response;
  let text: string;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams(form),
      redirect: 'error',
      signal: AbortSignal.timeout(EXCHANGE_MS),
    });
    text = await response.text();
  } catch (error) {
    return { failed: (error as Error).name === 'TimeoutError' ? 'timeout' : 'unreachable' };
  }
  let reply: Record<string, unknown> = {};
  try {
    reply = (JSON.parse(text) ?? {}) as Record<string, unknown>;
  } catch {
    // Not JSON: judged below as an answer without tokens.
  }
  if (!response.ok) return { failed: oauthCode(reply.error) ?? `status_${response.status}` };
  const { access_token: accessToken, id_token: idToken } = reply;
  if (typeof accessToken !== 'string' || typeof idToken !== 'string')
    return { failed: 'no_tokens' };
  return { accessToken, idToken };
}

/** A page that goes on to `to` by itself, and has a link for when it does not. */
function onwardPage(title: string, to: string, label: string): Html {
  // In the body, as the shared frame has no place in the head: browsers act on it anywhere.
  return adminPage(
    title,
    html`<meta http-equiv="refresh" content="0;url=${to}">
<p><a class="button primary" href="${to}">${label}</a></p>`,
  );
}

const failedPage = (back: string): Html =>
  adminPage(
    'Could not sign in',
    html`${notice('refused', FAILED)}
<p><a class="button primary" href="${signInLink(back)}">Try again</a></p>`,
  );

/**
 * A person the provider knows and One Brain does not: who they are signed in as, and what to do.
 * The same words whether or not an admin added the address (personOfToken never says).
 */
function notInvitedPage(claims: Record<string, unknown>, unverified: boolean): Html {
  const email = typeof claims.email === 'string' ? claims.email : '';
  if (isGithubSubject(claims.sub)) return githubNotInvitedPage(claims.nickname, email);
  const who = email ? html`<strong>${email}</strong>` : 'an account without an email address';
  const content = unverified
    ? html`<p>You are signed in as ${who}, which your sign-in provider has not verified yet. Verify it with the email the provider sent you, then sign in again.</p>
<p>An admin of your team has to invite that address to One Brain too.</p>`
    : html`<p>You are signed in as ${who}. An admin of your team has to invite that address to One Brain before you can open it.</p>`;
  return adminPage(
    unverified ? 'Email not verified' : 'Not invited yet',
    html`${content}
<p>Signed in with another account than you meant?</p>
${signOutForm}`,
  );
}

/** The same for a GitHub account, which an admin adds by its username. `login` as the provider says it. */
function githubNotInvitedPage(login: unknown, email: string): Html {
  const named = typeof login === 'string' && /^[\w-]{1,39}$/.test(login);
  const who = named ? html`the GitHub account <strong>@${login}</strong>` : 'a GitHub account';
  return adminPage(
    'Not invited yet',
    html`<p>You are signed in with ${who}, and no team on One Brain has added it.</p>
<p>Ask an admin of your team to add ${named ? html`<strong>@${login}</strong>` : 'your GitHub username'} under People and groups${email ? html`, or the address <strong>${email}</strong> if it is verified at GitHub` : ''}. Then sign in again.</p>
<p>Signed in with another account than you meant?</p>
${signOutForm}`,
  );
}

/**
 * Where the server signs nobody in at a provider (built-in sign-in): an admin comes by a link, and
 * everybody opens To decide from their own computer (380-invites.sql). `here`: the page they asked
 * for, as in signInPage (index.ts).
 */
export const linksPage = (here = '/admin'): Html =>
  adminPage(
    'Sign in',
    html`<p>This server has no sign-in provider: an admin of the team opens these pages with a link that works once.</p>
<ul>
<li>On the server, run <code>onebrain server link</code> and open the link it prints.</li>
<li>Or ask whoever runs the server for a link.</li>
</ul>
<p>To open the page To decide, run <code>onebrain page</code> on your own computer, admin or not.</p>
<p>Signed in already, and came here from a link? <a href="${here}">Try again</a></p>`,
  );

/** Where there is a provider, and the server lacks the settings to sign people in at it. */
const incompletePage = (): Html =>
  adminPage(
    'Sign in',
    html`<p>Sign-in to the admin page is not set up on this server yet.</p>
<p>Whoever runs it sets <code>OIDC_WEB_CLIENT_ID</code> and <code>OIDC_AUDIENCE</code>, and starts it again.</p>`,
  );

export function signinRoutes({ ctx }: AppDeps): Hono<AppEnv> {
  const router = new Hono<AppEnv>();
  const note = pagesUrlNote(ctx); // createApp runs once, at the start
  if (note) log.warn(note);
  const sealer = stateSeal(ctx.env);
  let discoveryLoggedAt = Number.NEGATIVE_INFINITY;
  // States spent here, until their cookie would have expired: a cookie sent again starts nothing,
  // even from a client that kept it. Oldest first, so expired ones leave from the front.
  const spent = new Map<string, number>();

  const spend = (pending: Pending, now: number): boolean => {
    for (const [state, until] of spent) {
      if (until > now && spent.size < MAX_SPENT) break;
      spent.delete(state);
    }
    if (spent.has(pending.state)) return false;
    spent.set(pending.state, pending.at + STATE_SECONDS * 1000);
    return true;
  };

  const failed = (
    c: Context<AppEnv>,
    back: string,
    status: ContentfulStatusCode,
    code?: string,
  ) => {
    if (code) log.warn('Could not sign in at the provider', { code });
    return c.html(failedPage(back), status);
  };

  const forgetSignOut = (c: Context<AppEnv>) => {
    if (!getCookie(c, SIGNED_OUT_COOKIE)) return;
    const over = `${SIGNED_OUT_COOKIE}=; Max-Age=0; ${STATE_ATTRIBUTES}`;
    c.header('Set-Cookie', over, { append: true });
  };

  router.get(SIGNIN_PATH, async (c) => {
    const provider = providerOf(ctx);
    if (!provider) return c.html(linksPage());
    if (provider === 'incomplete') return c.html(incompletePage(), 503);
    const there = onPagesUrl(c.req.url, ctx.env);
    if (there) {
      const moved = `${STATE_COOKIE}=${MOVED}; Max-Age=${MOVED_SECONDS}`;
      c.header('Set-Cookie', `${moved}; ${STATE_ATTRIBUTES}`);
      return c.redirect(there);
    }
    const back = adminReturn(c.req.query('return'));
    const endpoints = await endpointsOf(ctx, provider.issuer);
    const now = Date.now();
    if (!endpoints) {
      const quiet = now - discoveryLoggedAt < DISCOVERY_LOG_MS;
      if (!quiet) discoveryLoggedAt = now;
      return failed(c, back, 502, quiet ? undefined : 'discovery');
    }
    const pending = { state: random(), nonce: random(), verifier: random(), back, at: now };
    const to = new URL(endpoints.authorize);
    const query = {
      response_type: 'code',
      client_id: provider.clientId,
      redirect_uri: signInOrigin(c.req.url, ctx.env) + CALLBACK_PATH,
      scope: SCOPE,
      audience: provider.audience,
      state: pending.state,
      nonce: pending.nonce,
      code_challenge: createHash('sha256').update(pending.verifier).digest('base64url'),
      code_challenge_method: 'S256',
      ...(getCookie(c, SIGNED_OUT_COOKIE) ? { prompt: 'login' } : {}),
    };
    for (const [name, value] of Object.entries(query)) to.searchParams.set(name, value);
    // The provider sends people back to PAGES_URL, so a sign-in begun on another host cannot end, and
    // gets no cookie to end with. Behind a proxy that rewrites the host every request looks like that:
    // there the browser had PAGES_URL open all along, and so brings the cookie of the redirect above.
    if (!offPagesUrl(c.req.url, ctx.env) || getCookie(c, STATE_COOKIE) === MOVED) {
      const cookie = `${STATE_COOKIE}=${sealer.seal(pending)}; Max-Age=${STATE_SECONDS}`;
      c.header('Set-Cookie', `${cookie}; ${STATE_ATTRIBUTES}`);
    }
    return c.redirect(to.href, 302);
  });

  router.get(CALLBACK_PATH, async (c) => {
    const provider = providerOf(ctx);
    const header = c.req.header('cookie');
    const [sealed, ...more] = (header ?? '')
      .split(';')
      .map((pair) => pair.trim())
      .filter((pair) => pair.startsWith(`${STATE_COOKIE}=`))
      .map((pair) => pair.slice(STATE_COOKIE.length + 1));
    const pending = sealed && more.length === 0 ? sealer.open(sealed) : null;
    const begunHere = pending !== null && c.req.query('state') === pending.state;
    // No sign-in of this host's: it starts again where one can end. The code stays here, unspent.
    if (provider && !begunHere && offPagesUrl(c.req.url, ctx.env)) {
      return c.redirect(pagesUrl(ctx.env) + SIGNIN_PATH);
    }
    // A state this browser's last sign-in did not send: another person's code, or a tab whose
    // sign-in a second tab's replaced. The cookie stays, for the callback it belongs to.
    if (!provider || provider === 'incomplete' || !begunHere) return failed(c, '/admin', 400);
    // One use: the cookie leaves with the first answer to its own state, whatever it is.
    c.header('Set-Cookie', `${STATE_COOKIE}=; Max-Age=0; ${STATE_ATTRIBUTES}`, { append: true });
    const now = Date.now();
    const age = now - pending.at;
    // An old cookie, or one spent already. A minute is allowed for a second API process's clock.
    if (age > STATE_SECONDS * 1000 || age < -60_000 || !spend(pending, now)) {
      return failed(c, '/admin', 400);
    }
    // As POST /v1/session, which this starts a session like. Before anything is logged.
    checkSessionRate(c, ctx, 'POST /v1/session');
    const { back } = pending;
    const code = c.req.query('code');
    const error = c.req.query('error');
    if (error !== undefined) {
      if (error === 'invalid_request') forgetSignOut(c);
      return failed(c, back, 400, CALLBACK_ERRORS.has(error) ? error : 'unknown_error');
    }
    if (!code) return failed(c, back, 400, 'no_code');
    const endpoints = await endpointsOf(ctx, provider.issuer);
    if (!endpoints) return failed(c, back, 502, 'discovery');
    const grant = await exchangeCode(endpoints.token, {
      grant_type: 'authorization_code',
      client_id: provider.clientId,
      code,
      code_verifier: pending.verifier,
      redirect_uri: signInOrigin(c.req.url, ctx.env) + CALLBACK_PATH,
    });
    if ('failed' in grant) return failed(c, back, 502, grant.failed);
    // The ID token must be this sign-in's, from this issuer, for this client. Its signature is
    // not checked: it came straight from the token endpoint (OpenID Connect Core 3.1.3.7), and the
    // access token that starts the session is checked in full.
    const claims = claimsOf(grant.idToken);
    const audiences: unknown[] = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    const ours = claims.iss === provider.issuer && audiences.includes(provider.clientId);
    if (!ours || claims.nonce !== pending.nonce) return failed(c, back, 502, 'bad_id_token');

    // The browser left the session cookie out of the provider's redirect (SameSite=Strict), so a
    // session it still holds is not ended here; the new cookie replaces it in the browser.
    const [replaces = null, ...others] = sessionCookies(header);
    try {
      const started = await startWebSession(
        ctx,
        grant.accessToken,
        others.length ? null : replaces,
      );
      const seconds = Math.max(0, Math.floor((started.expiresAt.getTime() - now) / 1000));
      const cookie = `${SESSION_COOKIE}=${started.cookie}; Max-Age=${seconds}`;
      c.header('Set-Cookie', `${cookie}; ${SESSION_ATTRIBUTES}`, { append: true });
      forgetSignOut(c);
    } catch (error) {
      if (!(error instanceof DomainError)) throw error;
      if (error.code === 'not_invited') {
        const unverified = error.extra.reason === 'email_unverified';
        return c.html(notInvitedPage(claims, unverified), 403);
      }
      if (error.code === 'unauthorized' || error.code === 'forbidden') {
        return failed(c, back, 400, error.code);
      }
      throw error;
    }
    // The cookie is Strict: it comes with the next request this page starts, not with this one.
    return c.html(onwardPage('Signed in', back, 'Open the admin page'));
  });

  router.post(SIGNOUT_PATH, async (c) => {
    // Before the cookie is looked at, so a refusal says nothing about it.
    if (!isFromOwnPage(c)) {
      throw new DomainError('forbidden', 'Open the admin page and sign out from there');
    }
    const cookies = sessionCookies(c.req.header('cookie'));
    if (cookies.length > MAX_REVOKED_COOKIES) {
      throw new DomainError('unauthorized', 'More session cookies than a browser sends');
    }
    for (const cookie of cookies) await revokeWebSession(ctx, cookie);
    c.header('Set-Cookie', `${SESSION_COOKIE}=; Max-Age=0; ${SESSION_ATTRIBUTES}`);
    // Out at the provider too, else /signin would sign the person straight back in. A page and
    // not a redirect: a browser holds a form's redirect to the form-action rule, 'self' here.
    const provider = providerOf(ctx);
    const known = provider !== null && provider !== 'incomplete';
    const endpoints = known ? await endpointsOf(ctx, provider.issuer) : null;
    if (known && endpoints?.endSession) {
      const to = new URL(endpoints.endSession);
      to.searchParams.set('client_id', provider.clientId);
      to.searchParams.set(
        'post_logout_redirect_uri',
        signInOrigin(c.req.url, ctx.env) + SIGNIN_PATH,
      );
      return c.html(onwardPage('Signing out', to.href, 'Sign out at your sign-in provider'));
    }
    if (known) {
      const kept = `${SIGNED_OUT_COOKIE}=1; Max-Age=${SIGNED_OUT_SECONDS}; ${STATE_ATTRIBUTES}`;
      c.header('Set-Cookie', kept, { append: true });
    }
    return c.html(
      adminPage(
        'Signed out',
        html`<p>You are signed out of the admin page.</p>
<p><a class="button primary" href="/admin">Open the admin page</a></p>`,
      ),
    );
  });

  return router;
}
