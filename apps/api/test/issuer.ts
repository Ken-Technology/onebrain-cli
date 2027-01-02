import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { text } from 'node:stream/consumers';
import { fileURLToPath } from 'node:url';
import { exportJWK, generateKeyPair, jwtVerify, SignJWT } from 'jose';

/** The client id the browser sign-in accepts unless a test passes its own. */
export const TEST_WEB_CLIENT_ID = 'onebrain-web-test';
/** The client id the device flow accepts unless a test passes its own. */
export const TEST_CLI_CLIENT_ID = 'onebrain-cli-test';

export type TestIssuerOptions = {
  port?: number;
  /**
   * The address it listens on, 127.0.0.1 unless given. In a container whose port Docker publishes
   * (boot-image.sh) it is 0.0.0.0: Docker forwards to the container's own address, not its loopback.
   */
  host?: string;
  /** The one client id /authorize, /token (form) and /logout accept. */
  clientId?: string;
  /** Origins a redirect may return to and CORS answers, beside every loopback origin. */
  redirectOrigins?: string[];
  /** How long a token of the browser sign-in lives, in seconds. */
  tokenSeconds?: number;
  /** The one client id POST /device/code and the device grant accept. */
  cliClientId?: string;
  /** How long a device waits between two polls of /token, in seconds. 0: never slow_down. */
  deviceIntervalSeconds?: number;
  /** How long a device code can be approved and polled, in seconds. */
  deviceExpiresSeconds?: number;
};

type Grant = { email: string; scope: string; audience: string | null };
type Code = Grant & {
  redirectUri: string;
  challenge: string;
  nonce: string | null;
  expiresAt: number;
};
/**
 * The refresh tokens of one sign-in, and the client it was given to. Only `current` works; an
 * older one coming back ends it.
 */
type Family = Grant & { current: string | null; clientId: string };
/** A device-flow sign-in in progress: approved once POST /device/approve names who signs in. */
type Device = {
  clientId: string;
  scope: string;
  audience: string | null;
  userCode: string; // eight letters, no dash
  expiresAt: number;
  interval: number; // seconds; slow_down adds 5
  lastPollAt: number | null;
  email: string | null;
};

const CODE_MS = 60_000;
const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';
const USER_CODE_LETTERS = 'BCDFGHJKLMNPQRSTVWXZ';
const newUserCode = () =>
  Array.from(randomBytes(8), (byte) => USER_CODE_LETTERS[byte % 20]).join('');
const shownCode = (code: string) => `${code.slice(0, 4)}-${code.slice(4)}`;
const normalizedCode = (value: string) => value.toUpperCase().replace(/[^A-Z]/g, '');
/**
 * Whether the issuer calls an email verified: every address but one with "+unverified" in it, which
 * stands for a person who signed up with a password and has not opened the verification email yet.
 */
const verified = (email: unknown) => !(typeof email === 'string' && email.includes('+unverified'));
/** Who an email is here: test|<email>, and for ana+github42@test the GitHub account 42, called ana. */
const githubOf = (email: string) => /^([\w-]+)\+github(\d+)@/.exec(email);
const subjectFor = (email: string) => {
  const github = githubOf(email);
  return github ? `github|${github[2]}` : `test|${email}`;
};
/** The headers of both pages. */
const PAGE_HEADERS = {
  'Content-Type': 'text/html; charset=utf-8',
  'Cache-Control': 'no-store',
  'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
};
const CORS_PATHS = new Set(['/token', '/userinfo', '/jwks', '/.well-known/openid-configuration']);
const LOOPBACK = /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/;
const random = () => randomBytes(32).toString('base64url');
const escapeHtml = (value: string) => value.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
const originOf = (value: string | null): string | null => {
  try {
    return new URL(value ?? '').origin;
  } catch {
    return null;
  }
};

/** The one-field page: whoever is typed is who signs in. It runs no script. */
const signInPage = (action: string) => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Test issuer</title>
</head><body><main>
<h1>Test issuer</h1>
<form method="post" action="${escapeHtml(action)}">
<label for="email">Sign in as</label>
<input id="email" name="email" type="email" required autofocus>
<button type="submit">Continue</button>
</form></main></body></html>`;

/** Confirms a device's code: whoever is typed is who signs in on the device. It runs no script. */
const devicePage = (code: string) => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Test issuer</title>
</head><body><main>
<h1>Confirm a device</h1>
<form method="post" action="/device/approve">
<label for="user_code">Code</label>
<input id="user_code" name="user_code" value="${escapeHtml(code)}" required>
<label for="email">Sign in as</label>
<input id="email" name="email" type="email" required autofocus>
<button type="submit">Confirm</button>
</form></main></body></html>`;

/**
 * A local OpenID Connect issuer for tests: discovery, JWKS, /userinfo, and tokens for any email,
 * in process through token() or over HTTP through POST /token { email } -> { access_token }.
 * It also runs a browser's sign-in: /authorize (code, PKCE S256, state, nonce, prompt=none, a
 * one-field page), /token with the authorization_code and refresh_token grants, and /logout.
 * And a device's sign-in (RFC 8628), for cliClientId alone: POST /device/code, the device_code
 * grant on /token, and what stands in for the person: POST /device/approve { user_code, email },
 * test only, which the page at /device posts too.
 * Standalone: `node apps/api/test/issuer.ts --port <n> [--host <address>]` prints
 * { issuer, audience, clientId, cliClientId } and serves.
 */
export async function startTestIssuer(options: TestIssuerOptions = {}): Promise<{
  /** Where it listens: http://127.0.0.1:<port>. Tokens and discovery name it. */
  issuer: string;
  audience: string;
  clientId: string;
  cliClientId: string;
  /**
   * `expires: false` leaves out exp, for the test that such a token is refused. `audience`
   * replaces the issuer's own, for the tests of which audiences the API accepts. `client` is the
   * token's azp: the web app's client id unless given, null for none. `issuedAt`: its iat in
   * seconds, now unless given (it expires an hour after). `subject`: test|<email> unless given.
   */
  token(
    email: string,
    options?: {
      expires?: boolean;
      audience?: string | string[];
      client?: string | null;
      issuedAt?: number;
      subject?: string;
    },
  ): Promise<string>;
  stop(): Promise<void>;
}> {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const jwk = { ...(await exportJWK(publicKey)), kid: 'test', alg: 'RS256', use: 'sig' };
  const audience = 'onebrain-test';
  const clientId = options.clientId ?? TEST_WEB_CLIENT_ID;
  const cliClientId = options.cliClientId ?? TEST_CLI_CLIENT_ID;
  const deviceInterval = options.deviceIntervalSeconds ?? 5;
  const deviceExpires = options.deviceExpiresSeconds ?? 600;
  const tokenSeconds = options.tokenSeconds ?? 3600;
  let issuer = '';
  let cookie = ''; // named after the port: cookies on 127.0.0.1 are shared between ports
  const codes = new Map<string, Code>();
  const families = new Map<string, Family>(); // every refresh token issued -> its sign-in
  const sessions = new Map<string, string>(); // session id -> email
  const devices = new Map<string, Device>(); // device code -> its sign-in in progress

  /** Where a redirect may go, and whose pages may read an answer. */
  const allowed = (origin: string | null): origin is string =>
    origin !== null && (LOOPBACK.test(origin) || (options.redirectOrigins ?? []).includes(origin));
  const cors = (req: IncomingMessage): Record<string, string> => {
    const origin = req.headers.origin ?? null;
    return allowed(origin) ? { 'Access-Control-Allow-Origin': origin, Vary: 'Origin' } : {};
  };
  const send = (
    res: ServerResponse,
    status: number,
    body: unknown,
    headers: Record<string, string> = {},
  ) => {
    res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
    res.end(JSON.stringify(body));
  };

  // The email claim is only there so /userinfo can answer. The API never reads it from the token.
  // azp, as Auth0 stamps it: these stand for the web app's tokens unless a test names its client.
  const sign = (
    email: string,
    {
      expires = true,
      audience: aud = audience,
      client = clientId,
      issuedAt = Math.floor(Date.now() / 1000),
      subject = `test|${email}`,
    }: {
      expires?: boolean;
      audience?: string | string[];
      client?: string | null;
      issuedAt?: number;
      subject?: string;
    } = {},
  ) => {
    const jwt = new SignJWT({ email, ...(client ? { azp: client } : {}) })
      .setProtectedHeader({ alg: 'RS256', kid: 'test' })
      .setIssuer(issuer)
      .setAudience(aud)
      .setSubject(subject)
      .setIssuedAt(issuedAt)
      .setJti(randomUUID()); // two tokens of one second differ, as two sign-ins' do
    return (expires ? jwt.setExpirationTime(issuedAt + 3600) : jwt).sign(privateKey);
  };
  /** A token of the browser sign-in: any claims, and the lifetime the test asked for. */
  const signFor = (claims: Record<string, unknown>, email: string, aud: string) => {
    const issuedAt = Math.floor(Date.now() / 1000); // one clock read: exp - iat is tokenSeconds
    return new SignJWT(claims)
      .setProtectedHeader({ alg: 'RS256', kid: 'test' })
      .setIssuer(issuer)
      .setAudience(aud)
      .setSubject(subjectFor(email))
      .setIssuedAt(issuedAt)
      .setJti(randomUUID())
      .setExpirationTime(issuedAt + tokenSeconds)
      .sign(privateKey);
  };

  /**
   * What /token answers for a grant. Without an audience the access token is for /userinfo only,
   * as Auth0's is, so an app that forgets the parameter is refused by the API here too. `client`
   * is who asked: the id token is for it, and so is the sign-in a refresh token starts.
   */
  const tokens = async (
    grant: Grant,
    nonce: string | null,
    family: Family | null,
    client: string,
  ) => {
    const { email, scope } = grant;
    const scopes = scope.split(' ');
    const body: Record<string, unknown> = {
      access_token: await signFor(
        { email, azp: client },
        email,
        grant.audience ?? `${issuer}/userinfo`,
      ),
      token_type: 'Bearer',
      expires_in: tokenSeconds,
      scope,
    };
    if (scopes.includes('openid')) {
      const claims = {
        email,
        email_verified: verified(email),
        name: email,
        ...(scopes.includes('profile') && githubOf(email)
          ? { nickname: githubOf(email)?.[1] }
          : {}),
        ...(nonce ? { nonce } : {}),
      };
      body.id_token = await signFor(claims, email, client);
    }
    if (scopes.includes('offline_access')) {
      const held = family ?? {
        email,
        scope,
        audience: grant.audience,
        current: null,
        clientId: client,
      };
      held.current = random();
      families.set(held.current, held);
      body.refresh_token = held.current;
    }
    return body;
  };

  /** The answer to a form-encoded POST /token, or null for invalid_grant. */
  const grant = async (form: URLSearchParams) => {
    const client = form.get('client_id') === clientId;
    if (form.get('grant_type') === 'authorization_code') {
      const code = form.get('code') ?? '';
      const held = codes.get(code);
      codes.delete(code); // one use, whatever the outcome: a wrong client spends it too
      const verifier = form.get('code_verifier') ?? '';
      const challenge = createHash('sha256').update(verifier).digest('base64url');
      if (!client || !held || held.expiresAt < Date.now()) return null;
      if (held.redirectUri !== form.get('redirect_uri') || held.challenge !== challenge) {
        return null;
      }
      return tokens(held, held.nonce, null, clientId);
    }
    if (form.get('grant_type') === 'refresh_token') {
      const presented = form.get('refresh_token') ?? '';
      const family = families.get(presented);
      // Only the client the sign-in was given to refreshes it: the app's, or the device's.
      if (!family || form.get('client_id') !== family.clientId) return null;
      if (family.current !== presented) {
        family.current = null; // an older token came back: the whole sign-in ends
        return null;
      }
      return tokens(family, null, family, family.clientId);
    }
    return null;
  };

  /** The device grant's answer: tokens once the code is approved, else the error RFC 8628 names. */
  const deviceGrant = async (form: URLSearchParams): Promise<Record<string, unknown>> => {
    const code = form.get('device_code') ?? '';
    const device = devices.get(code);
    if (!device || form.get('client_id') !== device.clientId) return { error: 'invalid_grant' };
    const now = Date.now();
    if (device.expiresAt <= now) return { error: 'expired_token' };
    if (device.email === null) {
      const early = device.lastPollAt !== null && now - device.lastPollAt < device.interval * 1000;
      device.lastPollAt = now;
      if (early) {
        device.interval += 5;
        return { error: 'slow_down' };
      }
      return { error: 'authorization_pending' };
    }
    devices.delete(code); // one use
    const signedIn = { email: device.email, scope: device.scope, audience: device.audience };
    return tokens(signedIn, null, null, device.clientId);
  };

  /** The user code and the email of a POST /device/approve body, JSON or a form; '' when absent. */
  const approval = async (req: IncomingMessage) => {
    const raw = await text(req);
    const type = req.headers['content-type'] ?? '';
    const form = type.startsWith('application/x-www-form-urlencoded');
    let fields: Record<string, unknown> = {};
    if (form) {
      fields = Object.fromEntries(new URLSearchParams(raw));
    } else {
      try {
        const parsed: unknown = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') fields = parsed as Record<string, unknown>;
      } catch {
        // Not JSON: no code and no email.
      }
    }
    const field = (name: string) => {
      const value = fields[name];
      return typeof value === 'string' ? value : '';
    };
    return { form, userCode: normalizedCode(field('user_code')), email: field('email').trim() };
  };

  /** The checked parameters of an /authorize request, or the error to answer 400 with. */
  const authorizeRequest = (query: URLSearchParams) => {
    const redirectUri = query.get('redirect_uri') ?? '';
    const challenge = query.get('code_challenge');
    if (query.get('client_id') !== clientId) return { error: 'unauthorized_client' };
    if (!allowed(originOf(redirectUri))) return { error: 'invalid_redirect_uri' };
    if (query.get('response_type') !== 'code') return { error: 'unsupported_response_type' };
    if (!challenge || query.get('code_challenge_method') !== 'S256') {
      return { error: 'invalid_request' };
    }
    return {
      redirectUri,
      challenge,
      state: query.get('state'),
      nonce: query.get('nonce'),
      scope: query.get('scope') ?? '',
      audience: query.get('audience'),
    };
  };
  type AuthorizeRequest = Exclude<ReturnType<typeof authorizeRequest>, { error: string }>;

  /** Back to the app: with a one-use code for the email, or with an error. */
  const back = (
    res: ServerResponse,
    request: AuthorizeRequest,
    outcome: { email: string } | { error: string },
    headers: Record<string, string> = {},
  ) => {
    const to = new URL(request.redirectUri);
    if ('error' in outcome) {
      to.searchParams.set('error', outcome.error);
    } else {
      const code = random();
      const { redirectUri, challenge, nonce, scope, audience: aud } = request;
      const expiresAt = Date.now() + CODE_MS;
      const { email } = outcome;
      codes.set(code, { email, scope, audience: aud, redirectUri, challenge, nonce, expiresAt });
      to.searchParams.set('code', code);
    }
    if (request.state) to.searchParams.set('state', request.state);
    res.writeHead(302, { Location: to.href, ...headers });
    res.end();
  };
  const sessionOf = (req: IncomingMessage): string =>
    new RegExp(`(?:^|; )${cookie}=([^;]+)`).exec(req.headers.cookie ?? '')?.[1] ?? '';

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://issuer');
    const path = url.pathname;
    if (req.method === 'OPTIONS' && CORS_PATHS.has(path)) {
      res.writeHead(204, {
        ...cors(req),
        'Access-Control-Allow-Methods': 'GET, POST',
        'Access-Control-Allow-Headers': 'authorization, content-type',
      });
      res.end();
      return;
    }
    if (path === '/token' && req.method === 'POST') {
      const type = (req.headers['content-type'] ?? '').split(';')[0]?.trim();
      if (type === 'application/x-www-form-urlencoded') {
        const form = new URLSearchParams(await text(req));
        const headers = { ...cors(req), 'Cache-Control': 'no-store' };
        const answer =
          form.get('grant_type') === DEVICE_GRANT
            ? await deviceGrant(form)
            : ((await grant(form)) ?? { error: 'invalid_grant' });
        return send(res, 'error' in answer ? 400 : 200, answer, headers);
      }
      const email = await readEmail(req);
      if (!email) return send(res, 400, { error: 'invalid_request' }, cors(req));
      return send(res, 200, { access_token: await sign(email) }, cors(req));
    }
    if (path === '/device/code' && req.method === 'POST') {
      const form = new URLSearchParams(await text(req));
      if (form.get('client_id') !== cliClientId) {
        return send(res, 400, { error: 'unauthorized_client' });
      }
      const deviceCode = random();
      const userCode = newUserCode();
      devices.set(deviceCode, {
        clientId: cliClientId,
        scope: form.get('scope') ?? '',
        audience: form.get('audience'),
        userCode,
        expiresAt: Date.now() + deviceExpires * 1000,
        interval: deviceInterval,
        lastPollAt: null,
        email: null,
      });
      return send(
        res,
        200,
        {
          device_code: deviceCode,
          user_code: shownCode(userCode),
          verification_uri: `${issuer}/device`,
          verification_uri_complete: `${issuer}/device?user_code=${shownCode(userCode)}`,
          expires_in: deviceExpires,
          interval: deviceInterval,
        },
        { 'Cache-Control': 'no-store' },
      );
    }
    if (path === '/device/approve' && req.method === 'POST') {
      const { form, userCode, email } = await approval(req);
      if (!email.includes('@')) return send(res, 400, { error: 'invalid_request' });
      const now = Date.now();
      const device = [...devices.values()].find(
        (held) => held.userCode === userCode && held.expiresAt > now && held.email === null,
      );
      if (!device) return send(res, 404, { error: 'invalid_user_code' });
      device.email = email;
      if (!form) return send(res, 200, { approved: true });
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Approved. Go back to the app.');
      return;
    }
    if (path === '/device' && req.method === 'GET') {
      res.writeHead(200, PAGE_HEADERS);
      res.end(devicePage(url.searchParams.get('user_code') ?? ''));
      return;
    }
    if (path === '/authorize' && (req.method === 'GET' || req.method === 'POST')) {
      const request = authorizeRequest(url.searchParams);
      if ('error' in request) return send(res, 400, request);
      if (req.method === 'POST') {
        const email = (new URLSearchParams(await text(req)).get('email') ?? '').trim();
        if (!email.includes('@')) return send(res, 400, { error: 'invalid_request' });
        const id = random();
        sessions.set(id, email);
        return back(
          res,
          request,
          { email },
          { 'Set-Cookie': `${cookie}=${id}; Path=/; HttpOnly; SameSite=Lax` },
        );
      }
      const email = sessions.get(sessionOf(req));
      if (email && url.searchParams.get('prompt') !== 'login') return back(res, request, { email });
      if (url.searchParams.get('prompt') === 'none') {
        return back(res, request, { error: 'login_required' });
      }
      // No form-action: Chromium applies it to the redirect after the post, which leaves this origin.
      res.writeHead(200, PAGE_HEADERS);
      res.end(signInPage(`/authorize?${url.searchParams}`));
      return;
    }
    if (path === '/logout') {
      sessions.delete(sessionOf(req));
      const expired = { 'Set-Cookie': `${cookie}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax` };
      const to = url.searchParams.get('post_logout_redirect_uri');
      if (to === null) {
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', ...expired });
        res.end('Signed out');
        return;
      }
      if (url.searchParams.get('client_id') !== clientId || !allowed(originOf(to))) {
        return send(res, 400, { error: 'invalid_request' }, expired);
      }
      const target = new URL(to);
      const state = url.searchParams.get('state');
      if (state) target.searchParams.set('state', state);
      res.writeHead(302, { Location: target.href, ...expired });
      res.end();
      return;
    }
    if (path === '/.well-known/openid-configuration') {
      return send(
        res,
        200,
        {
          issuer,
          jwks_uri: `${issuer}/jwks`,
          userinfo_endpoint: `${issuer}/userinfo`,
          authorization_endpoint: `${issuer}/authorize`,
          token_endpoint: `${issuer}/token`,
          device_authorization_endpoint: `${issuer}/device/code`,
          end_session_endpoint: `${issuer}/logout`,
          code_challenge_methods_supported: ['S256'],
        },
        cors(req),
      );
    }
    if (path === '/jwks') {
      return send(res, 200, { keys: [jwk] }, cors(req));
    }
    if (path === '/userinfo') {
      try {
        const token = (req.headers.authorization ?? '').replace(/^Bearer /, '');
        // Any audience it signed: which audiences the API accepts is the API's check, not this one.
        const { payload } = await jwtVerify(token, publicKey, { issuer });
        return send(
          res,
          200,
          {
            sub: payload.sub,
            email: payload.email,
            email_verified: verified(payload.email),
            name: payload.email,
          },
          cors(req),
        );
      } catch {
        return send(res, 401, { error: 'invalid_token' }, cors(req));
      }
    }
    send(res, 404, {});
  });
  await new Promise<void>((resolve) =>
    server.listen(options.port ?? 0, options.host ?? '127.0.0.1', resolve),
  );
  const { port } = server.address() as AddressInfo;
  issuer = `http://127.0.0.1:${port}`;
  cookie = `ob_issuer_${port}`;

  return {
    issuer,
    audience,
    clientId,
    cliClientId,
    token: sign,
    stop: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

/** The email of a POST /token body, or null when the body is not { "email": "<non-empty>" }. */
async function readEmail(req: IncomingMessage): Promise<string | null> {
  try {
    const body = JSON.parse(await text(req)) as { email?: unknown };
    return typeof body.email === 'string' && body.email !== '' ? body.email : null;
  } catch {
    return null;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const flag = (name: string) =>
    process.argv.flatMap((arg, i) => (arg === name ? [process.argv[i + 1] ?? ''] : []));
  const started = await startTestIssuer({
    port: Number(flag('--port')[0] ?? 0),
    host: flag('--host')[0],
  });
  const { issuer, audience, clientId, cliClientId } = started;
  console.log(JSON.stringify({ issuer, audience, clientId, cliClientId }));
}
