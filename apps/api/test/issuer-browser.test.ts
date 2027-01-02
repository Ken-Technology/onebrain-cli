// Web 02a: the test issuer runs the sign-in a browser does: authorization code with PKCE, a
// sign-in page, silent sign-in, rotating refresh tokens, sign-out, CORS. It is strict on purpose:
// the web app's sign-in is proven against it before it meets a real provider.
import { createHash, randomBytes } from 'node:crypto';
import { loadEnv } from '@onebrain/core';
import { decodeJwt } from 'jose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createOidcIdentityProvider } from '../src/auth.ts';
import { startTestIssuer, TEST_WEB_CLIENT_ID } from './issuer.ts';

type Issuer = Awaited<ReturnType<typeof startTestIssuer>>;
const APP = 'http://127.0.0.1:25180';
const REDIRECT = `${APP}/auth/callback`;
const FORM = { 'Content-Type': 'application/x-www-form-urlencoded' };
let issuer: Issuer;
let provider: ReturnType<typeof createOidcIdentityProvider>;

beforeAll(async () => {
  issuer = await startTestIssuer();
  provider = createOidcIdentityProvider(
    loadEnv({ OIDC_ISSUER: issuer.issuer, OIDC_AUDIENCE: issuer.audience }),
  );
});
afterAll(() => issuer?.stop());

function pkce() {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
}

/** An /authorize URL. A null leaves the parameter out. */
function authorizeUrl(over: Record<string, string | null> = {}, on: Issuer = issuer): string {
  const url = new URL(`${on.issuer}/authorize`);
  const params: Record<string, string | null> = {
    response_type: 'code',
    client_id: on.clientId,
    redirect_uri: REDIRECT,
    scope: 'openid email profile offline_access',
    audience: on.audience,
    state: 'state-1',
    nonce: 'nonce-1',
    code_challenge: pkce().challenge,
    code_challenge_method: 'S256',
    ...over,
  };
  for (const [name, value] of Object.entries(params)) {
    if (value !== null) url.searchParams.set(name, value);
  }
  return url.href;
}

const open = (url: string, headers: Record<string, string> = {}) =>
  fetch(url, { redirect: 'manual', headers });

/** Types an email into the sign-in page: where the issuer sends the browser, and its cookie. */
async function typeEmail(email: string, over: Record<string, string | null> = {}, on = issuer) {
  const response = await fetch(authorizeUrl(over, on), {
    method: 'POST',
    redirect: 'manual',
    headers: FORM,
    body: new URLSearchParams({ email }),
  });
  expect(response.status).toBe(302);
  return {
    to: new URL(response.headers.get('location') ?? ''),
    cookie: (response.headers.get('set-cookie') ?? '').split(';')[0] ?? '',
  };
}

const token = (form: Record<string, string>, headers: Record<string, string> = {}, on = issuer) =>
  fetch(`${on.issuer}/token`, {
    method: 'POST',
    headers: { ...FORM, ...headers },
    body: new URLSearchParams(form),
  });

const codeForm = (code: string, verifier: string, over: Record<string, string> = {}) => ({
  grant_type: 'authorization_code',
  client_id: issuer.clientId,
  code,
  code_verifier: verifier,
  redirect_uri: REDIRECT,
  ...over,
});

type Tokens = {
  access_token: string;
  id_token?: string;
  refresh_token?: string;
  token_type: string;
  expires_in: number;
  scope: string;
};

/** A whole sign-in as `email`: the page, the code, the exchange. */
async function signIn(email: string, over: Record<string, string | null> = {}) {
  const { verifier, challenge } = pkce();
  const { to, cookie } = await typeEmail(email, { code_challenge: challenge, ...over });
  const response = await token(codeForm(to.searchParams.get('code') ?? '', verifier));
  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toBe('no-store');
  return { tokens: (await response.json()) as Tokens, cookie };
}

const refresh = (refreshToken: string) =>
  token({ grant_type: 'refresh_token', client_id: issuer.clientId, refresh_token: refreshToken });

async function expectInvalidGrant(response: Response): Promise<void> {
  expect(response.status).toBe(400);
  expect(await response.json()).toEqual({ error: 'invalid_grant' });
}

describe('discovery and the sign-in page', () => {
  it('names the three endpoints and S256', async () => {
    const response = await fetch(`${issuer.issuer}/.well-known/openid-configuration`);
    expect(await response.json()).toEqual({
      issuer: issuer.issuer,
      jwks_uri: `${issuer.issuer}/jwks`,
      userinfo_endpoint: `${issuer.issuer}/userinfo`,
      authorization_endpoint: `${issuer.issuer}/authorize`,
      token_endpoint: `${issuer.issuer}/token`,
      device_authorization_endpoint: `${issuer.issuer}/device/code`,
      end_session_endpoint: `${issuer.issuer}/logout`,
      code_challenge_methods_supported: ['S256'],
    });
    expect(issuer.clientId).toBe(TEST_WEB_CLIENT_ID);
  });

  it('shows one field to someone with no session', async () => {
    const response = await open(authorizeUrl());
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('content-security-policy')).toBe(
      "default-src 'none'; frame-ancestors 'none'",
    );
    const html = await response.text();
    expect(html).toContain('<h1>Test issuer</h1>');
    expect(html).toContain('<label for="email">Sign in as</label>');
    expect(html).toContain('<input id="email" name="email" type="email" required autofocus>');
    expect(html).toContain('<button type="submit">Continue</button>');
    expect(html).toMatch(/<form method="post" action="\/authorize\?[^"]+">/);
    expect(html).not.toContain('<script');
  });

  it('escapes what it writes into the page', async () => {
    const html = await (await open(authorizeUrl({ state: '"><script>alert(1)</script>' }))).text();
    expect(html).not.toContain('<script');
    expect(html).not.toContain('"><');
  });

  it('answers login_required to a silent request with no session', async () => {
    const response = await open(authorizeUrl({ prompt: 'none' }));
    expect(response.status).toBe(302);
    const to = new URL(response.headers.get('location') ?? '');
    expect(to.origin + to.pathname).toBe(REDIRECT);
    expect(Object.fromEntries(to.searchParams)).toEqual({
      error: 'login_required',
      state: 'state-1',
    });
  });
});

describe('the code and the tokens', () => {
  it('signs a person in: a code, then tokens the API accepts', async () => {
    const { verifier, challenge } = pkce();
    const { to, cookie } = await typeEmail('a@test', { code_challenge: challenge });
    expect(to.origin + to.pathname).toBe(REDIRECT);
    expect(to.searchParams.get('state')).toBe('state-1');
    expect(cookie).toMatch(/^ob_issuer_\d+=[\w-]{43}$/);
    const response = await token(codeForm(to.searchParams.get('code') ?? '', verifier));
    const tokens = (await response.json()) as Tokens;
    expect(tokens).toEqual({
      access_token: expect.any(String),
      id_token: expect.any(String),
      refresh_token: expect.stringMatching(/^[\w-]{43}$/),
      token_type: 'Bearer',
      expires_in: 3600,
      scope: 'openid email profile offline_access',
    });
    await expect(provider.verify(tokens.access_token)).resolves.toEqual({
      subject: 'test|a@test',
      client: TEST_WEB_CLIENT_ID,
      issuedAt: expect.any(Number),
    });
    await expect(provider.userinfo(tokens.access_token)).resolves.toEqual({
      email: 'a@test',
      emailVerified: true,
      name: 'a@test',
    });
    expect(decodeJwt(tokens.id_token ?? '')).toMatchObject({
      iss: issuer.issuer,
      aud: issuer.clientId,
      sub: 'test|a@test',
      email: 'a@test',
      email_verified: true,
      nonce: 'nonce-1',
    });
  });

  it('signs in an address with +unverified in it as not verified', async () => {
    const { verifier, challenge } = pkce();
    const { to } = await typeEmail('lee+unverified@test', { code_challenge: challenge });
    const response = await token(codeForm(to.searchParams.get('code') ?? '', verifier));
    const tokens = (await response.json()) as Tokens;
    await expect(provider.userinfo(tokens.access_token)).resolves.toEqual({
      email: 'lee+unverified@test',
      emailVerified: false,
      name: 'lee+unverified@test',
    });
    expect(decodeJwt(tokens.id_token ?? '')).toMatchObject({ email_verified: false });
  });

  it('refuses a wrong verifier, and the code is spent by that try', async () => {
    const { verifier, challenge } = pkce();
    const { to } = await typeEmail('a@test', { code_challenge: challenge });
    const code = to.searchParams.get('code') ?? '';
    await expectInvalidGrant(await token(codeForm(code, pkce().verifier)));
    await expectInvalidGrant(await token(codeForm(code, verifier)));
  });

  it('refuses a code a second time, another redirect_uri, another client and no verifier', async () => {
    const first = pkce();
    const used = await typeEmail('a@test', { code_challenge: first.challenge });
    const code = used.to.searchParams.get('code') ?? '';
    expect((await token(codeForm(code, first.verifier))).status).toBe(200);
    await expectInvalidGrant(await token(codeForm(code, first.verifier)));

    const cases: Record<string, string>[] = [
      { redirect_uri: `${APP}/elsewhere` },
      { client_id: 'another-client' },
      { code_verifier: '' },
    ];
    for (const over of cases) {
      const fresh = pkce();
      const { to } = await typeEmail('a@test', { code_challenge: fresh.challenge });
      await expectInvalidGrant(
        await token(codeForm(to.searchParams.get('code') ?? '', fresh.verifier, over)),
      );
    }
    await expectInvalidGrant(await token(codeForm('never-issued', first.verifier)));
  });

  it('gives no refresh token without offline_access and no ID token without openid', async () => {
    const { tokens } = await signIn('a@test', { scope: 'email' });
    expect(tokens.refresh_token).toBeUndefined();
    expect(tokens.id_token).toBeUndefined();
  });

  it('signs a token the API refuses when the app sent no audience', async () => {
    const { tokens } = await signIn('a@test', { audience: null });
    await expect(provider.verify(tokens.access_token)).rejects.toThrow(/aud/);
  });

  it('gives tokens the lifetime the test asks for', async () => {
    const short = await startTestIssuer({ tokenSeconds: 2 });
    try {
      const { verifier, challenge } = pkce();
      const { to } = await typeEmail('a@test', { code_challenge: challenge }, short);
      const response = await token(
        { ...codeForm(to.searchParams.get('code') ?? '', verifier), client_id: short.clientId },
        {},
        short,
      );
      const tokens = (await response.json()) as Tokens;
      const { iat, exp } = decodeJwt(tokens.access_token);
      expect(tokens.expires_in).toBe(2);
      expect((exp ?? 0) - (iat ?? 0)).toBe(2);
    } finally {
      await short.stop();
    }
  });
});

describe('the session', () => {
  it('sends a person with a session straight back, silent or not', async () => {
    const { cookie } = await signIn('b@test');
    const requests: Record<string, string | null>[] = [{ prompt: 'none' }, {}];
    for (const over of requests) {
      const response = await open(authorizeUrl(over), { Cookie: cookie });
      expect(response.status).toBe(302);
      const to = new URL(response.headers.get('location') ?? '');
      expect(to.searchParams.get('code')).toMatch(/^[\w-]{43}$/);
      expect(to.searchParams.get('error')).toBeNull();
    }
  });

  it('shows its page to a person with a session when the app asks for the login', async () => {
    const { cookie } = await signIn('b@test');
    const response = await open(authorizeUrl({ prompt: 'login' }), { Cookie: cookie });
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('<label for="email">Sign in as</label>');
  });

  it('ends the session at /logout and returns only to an allowed place', async () => {
    const { cookie } = await signIn('b@test');
    const back = `${APP}/signin`;
    const out = await open(
      `${issuer.issuer}/logout?client_id=${issuer.clientId}&post_logout_redirect_uri=${encodeURIComponent(back)}&state=s2`,
      { Cookie: cookie },
    );
    expect(out.status).toBe(302);
    expect(out.headers.get('location')).toBe(`${back}?state=s2`);
    expect(out.headers.get('set-cookie')).toMatch(/^ob_issuer_\d+=; .*Max-Age=0/);
    const silent = await open(authorizeUrl({ prompt: 'none' }), { Cookie: cookie });
    expect(new URL(silent.headers.get('location') ?? '').searchParams.get('error')).toBe(
      'login_required',
    );

    const again = await signIn('b@test');
    for (const query of [
      `client_id=${issuer.clientId}&post_logout_redirect_uri=${encodeURIComponent('https://evil.test/')}`,
      `client_id=another&post_logout_redirect_uri=${encodeURIComponent(back)}`,
    ]) {
      const refused = await open(`${issuer.issuer}/logout?${query}`, { Cookie: again.cookie });
      expect(refused.status).toBe(400);
      expect(refused.headers.get('location')).toBeNull();
    }
    const plain = await open(`${issuer.issuer}/logout`);
    expect(plain.status).toBe(200);
    expect(await plain.text()).toBe('Signed out');
  });
});

describe('refresh tokens', () => {
  it('rotates, and ends the whole sign-in when an old one comes back', async () => {
    const { tokens } = await signIn('c@test');
    const first = tokens.refresh_token ?? '';
    const second = (await (await refresh(first)).json()) as Tokens;
    expect(second.refresh_token).toMatch(/^[\w-]{43}$/);
    expect(second.refresh_token).not.toBe(first);
    expect(decodeJwt(second.id_token ?? '').nonce).toBeUndefined();
    await expect(provider.verify(second.access_token)).resolves.toEqual({
      subject: 'test|c@test',
      client: TEST_WEB_CLIENT_ID,
      issuedAt: expect.any(Number),
    });

    await expectInvalidGrant(await refresh(first));
    await expectInvalidGrant(await refresh(second.refresh_token ?? ''));
    await expectInvalidGrant(await refresh('never-issued'));
  });
});

describe('what it refuses before any redirect', () => {
  it('answers 400 and no Location for a bad authorize request, GET or POST', async () => {
    const cases: [Record<string, string | null>, string][] = [
      [{ client_id: 'another-client' }, 'unauthorized_client'],
      [{ redirect_uri: 'https://evil.test/auth/callback' }, 'invalid_redirect_uri'],
      [{ redirect_uri: 'http://127.0.0.1.evil.test/auth/callback' }, 'invalid_redirect_uri'],
      [{ redirect_uri: 'javascript:alert(1)' }, 'invalid_redirect_uri'],
      [{ redirect_uri: null }, 'invalid_redirect_uri'],
      [{ response_type: 'token' }, 'unsupported_response_type'],
      [{ code_challenge_method: 'plain' }, 'invalid_request'],
      [{ code_challenge_method: null }, 'invalid_request'],
      [{ code_challenge: null }, 'invalid_request'],
    ];
    for (const [over, error] of cases) {
      const requests = [
        open(authorizeUrl({ prompt: 'none', ...over })),
        fetch(authorizeUrl(over), {
          method: 'POST',
          redirect: 'manual',
          headers: FORM,
          body: new URLSearchParams({ email: 'a@test' }),
        }),
      ];
      for (const response of await Promise.all(requests)) {
        expect([error, response.status]).toEqual([error, 400]);
        expect(response.headers.get('location')).toBeNull();
        expect(await response.json()).toEqual({ error });
      }
    }
    const noEmail = await fetch(authorizeUrl(), {
      method: 'POST',
      redirect: 'manual',
      headers: FORM,
      body: new URLSearchParams({ email: 'not-an-email' }),
    });
    expect(noEmail.status).toBe(400);
  });

  it('allows another origin only when the test names it', async () => {
    const preview = await startTestIssuer({
      clientId: 'preview-web',
      redirectOrigins: ['https://preview.test'],
    });
    try {
      expect(preview.clientId).toBe('preview-web');
      const { to } = await typeEmail(
        'a@test',
        { redirect_uri: 'https://preview.test/auth/callback' },
        preview,
      );
      expect(to.origin).toBe('https://preview.test');
      const elsewhere = await open(
        authorizeUrl({ redirect_uri: 'https://other.test/auth/callback' }, preview),
      );
      expect(elsewhere.status).toBe(400);
    } finally {
      await preview.stop();
    }
  });
});

describe('CORS', () => {
  const PATHS = ['/token', '/userinfo', '/jwks', '/.well-known/openid-configuration'];

  it('answers an allowed origin and no other', async () => {
    for (const path of PATHS) {
      const method = path === '/token' ? 'POST' : 'GET';
      const allowed = await fetch(`${issuer.issuer}${path}`, { method, headers: { Origin: APP } });
      expect([path, allowed.headers.get('access-control-allow-origin')]).toEqual([path, APP]);
      expect(allowed.headers.get('vary')).toBe('Origin');
      for (const Origin of ['https://evil.test', 'http://127.0.0.1.evil.test', 'null']) {
        const refused = await fetch(`${issuer.issuer}${path}`, { method, headers: { Origin } });
        expect([path, refused.headers.get('access-control-allow-origin')]).toEqual([path, null]);
      }
      const preflight = await fetch(`${issuer.issuer}${path}`, {
        method: 'OPTIONS',
        headers: { Origin: APP, 'Access-Control-Request-Method': method },
      });
      expect(preflight.status).toBe(204);
      expect(preflight.headers.get('access-control-allow-origin')).toBe(APP);
      expect(preflight.headers.get('access-control-allow-methods')).toBe('GET, POST');
      expect(preflight.headers.get('access-control-allow-headers')).toBe(
        'authorization, content-type',
      );
    }
    const page = await fetch(authorizeUrl(), { headers: { Origin: APP } });
    expect(page.headers.get('access-control-allow-origin')).toBeNull();
  });
});

describe('what it did before', () => {
  it('still mints a token for an email sent as JSON', async () => {
    const response = await fetch(`${issuer.issuer}/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'a@test' }),
    });
    const { access_token } = (await response.json()) as { access_token: string };
    await expect(provider.verify(access_token)).resolves.toEqual({
      subject: 'test|a@test',
      client: TEST_WEB_CLIENT_ID,
      issuedAt: expect.any(Number),
    });
    const bad = await fetch(`${issuer.issuer}/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({ error: 'invalid_request' });
  });
});
