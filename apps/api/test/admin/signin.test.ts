// Sign-in to the admin page at the team's own provider, run by the server (admin/signin.ts), with
// the test issuer on another site. A small browser keeps cookies as a browser does: per host name,
// with Max-Age, the __Host- rules and SameSite, so the session cookie (Strict) is left off the
// provider's redirect back, as a real browser leaves it off.
import { randomBytes } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { log } from '@onebrain/core';
import type { Ctx } from '@onebrain/domain';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { screens } from '../../src/admin/index.ts';
import { adminReturn } from '../../src/admin/signin.ts';
import { createApp } from '../../src/app.ts';
import { createOidcIdentityProvider } from '../../src/auth.ts';
import { SESSION_COOKIE } from '../../src/routes/session.ts';
import { type Stack, startStack } from '../acceptance/helpers.ts';
import { startTestIssuer } from '../issuer.ts';

const ORIGIN = 'https://app.onebrain.test';
/** The API's own host, where people open another: the test issuer takes no sign-in back there. */
const API = 'https://api.onebrain.test';
const STATE_COOKIE = '__Host-ob_signin';
const FAILED = 'Could not sign in, try again';
const CSP =
  "default-src 'none'; style-src 'self'; img-src 'self' data: https://avatars.githubusercontent.com; font-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";
const PEOPLE = screens.find((screen) => screen.path === 'people')?.title as string;

type Issuer = Awaited<ReturnType<typeof startTestIssuer>>;
type App = ReturnType<typeof createApp>;
type Cookie = { value: string; sameSite: string; expires: number; secure: boolean };
type Page = { url: string; status: number; body: string; headers: Headers };

let stack: Stack;
let issuer: Issuer;
let app: App;

const providerOf = (one: Pick<Issuer, 'issuer' | 'audience' | 'clientId'>) => ({
  OIDC_ISSUER: one.issuer,
  OIDC_AUDIENCE: one.audience,
  OIDC_WEB_CLIENT_ID: one.clientId,
});

/** The app on the stack's database, at ORIGIN, signing in at the provider `settings` name. */
function appAt(settings: Partial<Ctx['env']>): App {
  const ctx = stack.ctx as Ctx;
  const env = { ...ctx.env, PUBLIC_URL: ORIGIN, ...settings };
  return createApp({ ctx: { ...ctx, env, identity: createOidcIdentityProvider(env) } });
}

/** What an attribute value of a page says, entities read back. */
const attributeText = (value: string) =>
  value
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;|&#38;/g, '&'); // last, or `&amp;quot;` would be read back twice
const refreshOf = (page: Page): string | undefined => {
  const found = /<meta http-equiv="refresh" content="0;url=([^"]+)">/.exec(page.body)?.[1];
  return found === undefined ? undefined : attributeText(found);
};

/** The site of an address as SameSite compares it: scheme and registrable domain, never the port. */
const siteOf = (url: string) => {
  const { protocol, hostname } = new URL(url);
  return `${protocol}//${hostname.endsWith('.onebrain.test') ? 'onebrain.test' : hostname}`;
};

/** A browser: navigations only, as the admin page runs no script. */
class Browser {
  readonly jar = new Map<string, Map<string, Cookie>>(); // host name -> cookie name -> cookie
  readonly on: App;

  constructor(on: App) {
    this.on = on;
  }

  cookie(name: string, url = ORIGIN): string | undefined {
    return this.jar.get(new URL(url).hostname)?.get(name)?.value;
  }

  setCookie(name: string, value: string, url = ORIGIN): void {
    const host = new URL(url).hostname;
    const cookies = this.jar.get(host) ?? new Map<string, Cookie>();
    cookies.set(name, { value, sameSite: 'lax', expires: Date.now() + 60_000, secure: true });
    this.jar.set(host, cookies);
  }

  /** The Cookie header of a request, as SameSite allows it. */
  #cookies(url: string, crossSite: boolean, method: string): string {
    const { protocol, hostname } = new URL(url);
    const secure = protocol === 'https:' || hostname === '127.0.0.1';
    const now = Date.now();
    return [...(this.jar.get(hostname) ?? new Map<string, Cookie>())]
      .filter(([, cookie]) => cookie.expires > now && (secure || !cookie.secure))
      .filter(([, cookie]) => {
        if (!crossSite || cookie.sameSite === 'none') return true;
        return cookie.sameSite === 'lax' && method === 'GET';
      })
      .map(([name, cookie]) => `${name}=${cookie.value}`)
      .join('; ');
  }

  #keep(url: string, lines: string[]): void {
    const host = new URL(url).hostname;
    const cookies = this.jar.get(host) ?? new Map<string, Cookie>();
    this.jar.set(host, cookies);
    for (const line of lines) {
      const [pair = '', ...rest] = line.split(';').map((part) => part.trim());
      const at = pair.indexOf('=');
      const name = pair.slice(0, at);
      const attributes = new Map(
        rest.map((part) => {
          const [key = '', ...value] = part.split('=');
          return [key.toLowerCase(), value.join('=')] as const;
        }),
      );
      const secure = attributes.has('secure');
      // What a browser refuses: a __Host- cookie must be Secure, on Path=/, with no Domain.
      if (name.startsWith('__Host-') && !(secure && attributes.get('path') === '/')) continue;
      if (attributes.has('domain')) continue;
      const maxAge = attributes.has('max-age') ? Number(attributes.get('max-age')) : 3600;
      if (maxAge <= 0) {
        cookies.delete(name);
        continue;
      }
      const sameSite = (attributes.get('samesite') ?? 'lax').toLowerCase();
      cookies.set(name, {
        value: pair.slice(at + 1),
        sameSite,
        expires: Date.now() + maxAge * 1000,
        secure,
      });
    }
  }

  async #fetch(url: string, init: RequestInit): Promise<Response> {
    // TLS ends before the API, as on a server behind a proxy: it sees http:// and the host the browser opened.
    if ([ORIGIN, API].includes(new URL(url).origin)) {
      return this.on.request(url.replace(/^https:/, 'http:'), init);
    }
    return fetch(url, { ...init, redirect: 'manual' });
  }

  /**
   * A navigation to `url`: from the address bar (`from` null), or a link, a form (`form`) or a
   * refresh of the page at `from`. Follows redirects unless `follow` is false. It is cross-site
   * once any address of the chain is on another site than the one that started it.
   */
  async go(
    url: string,
    from: string | null,
    form?: Record<string, string>,
    follow = true,
  ): Promise<Page> {
    const started = siteOf(from ?? url);
    let method = form ? 'POST' : 'GET';
    let body: URLSearchParams | undefined = form ? new URLSearchParams(form) : undefined;
    let crossSite = false;
    for (let hop = 0; hop < 10; hop += 1) {
      crossSite ||= siteOf(url) !== started;
      const headers: Record<string, string> = { Accept: 'text/html' };
      const cookies = this.#cookies(url, crossSite, method);
      if (cookies) headers.Cookie = cookies;
      if (method === 'POST' && from) {
        headers.Origin = new URL(from).origin;
        headers['Sec-Fetch-Site'] =
          new URL(from).origin === new URL(url).origin ? 'same-origin' : 'cross-site';
      }
      const response = await this.#fetch(url, { method, headers, body });
      this.#keep(url, response.headers.getSetCookie());
      const location = response.headers.get('location');
      if (follow && response.status >= 300 && response.status < 400 && location) {
        url = new URL(location, url).href;
        method = 'GET';
        body = undefined;
        continue;
      }
      return {
        url,
        status: response.status,
        body: await response.text(),
        headers: response.headers,
      };
    }
    throw new Error('Too many redirects');
  }

  /** From the admin page signed out to the provider's page, and its form sent as `email`. */
  async signIn(email: string, path = '/admin', follow = true): Promise<Page> {
    const signIn = await this.go(`${ORIGIN}/signin?return=${encodeURIComponent(path)}`, ORIGIN);
    return this.sendAs(signIn, email, follow);
  }

  /** Presses "Sign in" on `page`, signs in at the provider as `email`, and goes on as the page does. */
  async signInFrom(page: Page, email: string): Promise<Page> {
    const button = /<a class="button primary" href="([^"]+)">Sign in<\/a>/.exec(page.body)?.[1];
    const to = new URL(attributeText(button as string), page.url).href;
    const back = await this.sendAs(await this.go(to, page.url), email);
    return this.go(new URL(refreshOf(back) as string, back.url).href, back.url);
  }

  /** Sends the form of the provider's page, which `signIn` must be. */
  async sendAs(signIn: Page, email: string, follow = true): Promise<Page> {
    expect(signIn.body).toContain('Test issuer');
    const action = attributeText(/action="([^"]+)"/.exec(signIn.body)?.[1] ?? '');
    return this.go(new URL(action, signIn.url).href, signIn.url, { email }, follow);
  }
}

/** The page that says sign-in failed, and nothing else happened: no session cookie. */
function expectFailed(page: Page, status: number): void {
  expect(page.status).toBe(status);
  expect(page.body).toContain(FAILED);
  expect(page.headers.get('content-security-policy')).toBe(CSP);
  expect(page.headers.getSetCookie().join('\n')).not.toContain(`${SESSION_COOKIE}=`);
}

/** What the sign-in's own log lines carried. */
const signInLogs = (warn: { mock: { calls: unknown[][] } }) =>
  warn.mock.calls
    .filter(([message]) => message === 'Could not sign in at the provider')
    .map(([, fields]) => fields);

type FakeProvider = {
  /** Metadata over the fake's own. */
  metadata?: Record<string, unknown>;
  /** Answers its token endpoint. Without it, that never answers. */
  token?: (res: ServerResponse) => void;
};

/** A provider that is only metadata and a token endpoint. `asked`: the paths requested of it. */
async function fakeProvider({ metadata, token }: FakeProvider = {}) {
  let issuerUrl = '';
  const asked: string[] = [];
  const server = createServer((req, res) => {
    asked.push(req.url ?? '');
    if (req.url === '/.well-known/openid-configuration') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          issuer: issuerUrl,
          authorization_endpoint: `${issuerUrl}/authorize`,
          token_endpoint: `${issuerUrl}/token`,
          ...metadata,
        }),
      );
      return;
    }
    if (req.url === '/token') {
      token?.(res);
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  issuerUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    asked,
    settings: { OIDC_ISSUER: issuerUrl, OIDC_AUDIENCE: 'a', OIDC_WEB_CLIENT_ID: 'c' },
    stop: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

/** A sign-in started at `on`, as far as the provider: its state, and the cookie that holds it. */
async function started(on: App): Promise<{ state: string; cookie: string }> {
  const response = await on.request(`${ORIGIN}/signin`);
  const to = new URL(response.headers.get('location') as string);
  const cookie = (response.headers.getSetCookie()[0] as string).split(';')[0] as string;
  return { state: to.searchParams.get('state') as string, cookie };
}

/** What a browser that holds `cookie` gets at the callback with `query`. */
async function callback(
  on: App,
  query: Record<string, string>,
  cookie: string,
  headers: Record<string, string> = {},
): Promise<Page> {
  const url = `${ORIGIN}/auth/callback?${new URLSearchParams(query)}`;
  const response = await on.request(url, { headers: { ...headers, Cookie: cookie } });
  return { url, status: response.status, body: await response.text(), headers: response.headers };
}

beforeAll(async () => {
  stack = await startStack();
  await stack.bootstrap('Kenso', 'owner@test', 'kenso');
  issuer = await startTestIssuer({ redirectOrigins: [ORIGIN] });
  app = appAt(providerOf(issuer));
});
afterAll(async () => {
  await issuer?.stop();
  await stack?.stop();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('signing in', () => {
  it('goes from /admin signed out to the people screen, and out again', async () => {
    const browser = new Browser(app);
    const signedOut = await browser.go(`${ORIGIN}/admin`, null);
    expect(signedOut.url).toBe(`${ORIGIN}/admin`);
    expect(signedOut.body).toContain('<h1>Sign in</h1>');
    expect(signedOut.body).toContain('href="/signin?return=/admin"');

    const back = await browser.signIn('owner@test');
    // The provider's redirect back is cross-site: the session cookie could not have come with it,
    // so the answer is a page that goes on by itself, with a link.
    expect(back.url).toMatch(new RegExp(`^${ORIGIN}/auth/callback\\?`));
    expect([back.status, refreshOf(back)]).toEqual([200, '/admin']);
    expect(back.body).toContain('href="/admin"');
    expect(back.headers.get('content-security-policy')).toBe(CSP);
    expect(back.headers.get('cache-control')).toBe('no-store, no-transform');
    expect(browser.cookie(STATE_COOKIE)).toBeUndefined();
    const session = browser.cookie(SESSION_COOKIE) as string;
    expect(session).toBeTruthy();
    expect(back.headers.getSetCookie()).toContainEqual(
      expect.stringMatching(
        new RegExp(
          `^${SESSION_COOKIE}=${session}; Max-Age=\\d+; Path=/; HttpOnly; Secure; SameSite=Strict$`,
        ),
      ),
    );

    const people = await browser.go(new URL(refreshOf(back) as string, back.url).href, back.url);
    expect([people.url, people.status]).toEqual([`${ORIGIN}/admin/people`, 200]);
    expect(people.body).toContain(`<h1>${PEOPLE}</h1>`);
    expect(people.body).toContain('Kenso');
    expect(people.body).toContain('<form method="post" action="/signout">');

    const out = await browser.go(`${ORIGIN}/signout`, people.url, {});
    expect(out.status).toBe(200);
    expect(browser.cookie(SESSION_COOKIE)).toBeUndefined();
    const logout = new URL(refreshOf(out) as string);
    expect(logout.origin + logout.pathname).toBe(`${issuer.issuer}/logout`);
    expect(Object.fromEntries(logout.searchParams)).toEqual({
      client_id: issuer.clientId,
      post_logout_redirect_uri: `${ORIGIN}/signin`,
    });
    expect(out.body).toContain(`href="${logout.href.replace(/&/g, '&amp;')}"`);
    // The session is over on the server, not only gone from this browser.
    const kept = await app.request(`${ORIGIN}/admin/people`, {
      headers: { Cookie: `${SESSION_COOKIE}=${session}` },
    });
    expect(await kept.text()).toContain('<h1>Sign in</h1>');

    // Out at the provider too: back at /signin, it asks who signs in again.
    const again = await browser.go(logout.href, out.url);
    expect(again.url.startsWith(`${issuer.issuer}/authorize?`)).toBe(true);
    expect(again.body).toContain('Sign in as');
    expect((await browser.go(`${ORIGIN}/admin`, null)).body).toContain('<h1>Sign in</h1>');
  });

  it('leaves for the provider with PKCE and a sealed state cookie of 10 minutes', async () => {
    const response = await app.request(`${ORIGIN}/signin?return=/admin/keys`);
    expect(response.status).toBe(302);
    const to = new URL(response.headers.get('location') as string);
    expect(to.origin + to.pathname).toBe(`${issuer.issuer}/authorize`);
    const query = Object.fromEntries(to.searchParams);
    expect(query).toMatchObject({
      response_type: 'code',
      client_id: issuer.clientId,
      redirect_uri: `${ORIGIN}/auth/callback`,
      audience: issuer.audience,
      code_challenge_method: 'S256',
    });
    expect(query.scope?.split(' ')).toEqual(expect.arrayContaining(['openid', 'email']));
    expect(query.code_challenge).toMatch(/^[\w-]{43}$/);
    expect(query.state).toMatch(/^[\w-]{43}$/);
    expect(query.nonce).toMatch(/^[\w-]{43}$/);
    const [cookie, ...more] = response.headers.getSetCookie();
    expect(more).toEqual([]);
    expect(cookie).toMatch(
      new RegExp(`^${STATE_COOKIE}=[\\w-]+; Max-Age=600; Path=/; HttpOnly; Secure; SameSite=Lax$`),
    );
    // Sealed: nothing of it reads in the clear.
    const value = /=([^;]+)/.exec(cookie as string)?.[1] as string;
    const opened = Buffer.from(value, 'base64url').toString('latin1');
    for (const part of [query.state, query.nonce, '/admin/keys']) {
      expect(opened).not.toContain(part);
    }
  });

  it('goes back to the admin page asked for', async () => {
    const browser = new Browser(app);
    const back = await browser.signIn('owner@test', '/admin/keys?workspace=kenso');
    expect(refreshOf(back)).toBe('/admin/keys?workspace=kenso');
    const keys = await browser.go(new URL(refreshOf(back) as string, back.url).href, back.url);
    expect([keys.status, keys.url]).toEqual([200, `${ORIGIN}/admin/keys?workspace=kenso`]);
  });
});

describe('a page of the admin page opened signed out', () => {
  const DECIDE = screens.find((screen) => screen.path === 'decide')?.title as string;
  const ASKED = '/admin/decide?workspace=kenso';

  it('is where the sign-in ends', async () => {
    const browser = new Browser(app);
    const signedOut = await browser.go(ORIGIN + ASKED, null);
    expect([signedOut.url, signedOut.status]).toEqual([ORIGIN + ASKED, 200]);
    const page = await browser.signInFrom(signedOut, 'owner@test');
    expect([page.url, page.status]).toEqual([ORIGIN + ASKED, 200]);
    expect(page.body).toContain(`<h1>${DECIDE}</h1>`);
  });

  it('is where it ends across two hosts, without the mark of the move', async () => {
    const browser = new Browser(
      appAt({ ...providerOf(issuer), PUBLIC_URL: API, PAGES_URL: ORIGIN }),
    );
    const signedOut = await browser.go(API + ASKED, null);
    expect([signedOut.url, signedOut.status]).toEqual([`${ORIGIN}${ASKED}&moved=1`, 200]);
    const page = await browser.signInFrom(signedOut, 'owner@test');
    expect([page.url, page.status]).toEqual([ORIGIN + ASKED, 200]);
    expect(page.body).toContain(`<h1>${DECIDE}</h1>`);
  });

  it('is where it ends behind a proxy that rewrites the host', async () => {
    const on = appAt({ ...providerOf(issuer), PUBLIC_URL: API, PAGES_URL: ORIGIN });
    const request = (url: string, init?: RequestInit) =>
      on.request(url.replace('//app.onebrain.test', '//api.onebrain.test'), init);
    const browser = new Browser({ request } as App);
    const signedOut = await browser.go(ORIGIN + ASKED, null);
    const page = await browser.signInFrom(signedOut, 'owner@test');
    expect([page.url, page.status]).toEqual([ORIGIN + ASKED, 200]);
    expect(page.body).toContain(`<h1>${DECIDE}</h1>`);
  });

  it('keeps its whole query, and an address in it leads nowhere', async () => {
    const asked = '/admin/keys?workspace=kenso&x=%22%3E%3Cb%3E&return=https://evil.example//admin';
    const browser = new Browser(app);
    const page = await browser.signInFrom(await browser.go(ORIGIN + asked, null), 'owner@test');
    expect([page.url, page.status]).toEqual([ORIGIN + asked, 200]);
  });

  it('is the screen of a form whose session was over', async () => {
    const browser = new Browser(app);
    const sent = `${ORIGIN}/admin/people/add?workspace=kenso`;
    const page = await browser.go(sent, `${ORIGIN}/admin/people`, { email: 'x@test' });
    expect([page.url, page.status]).toEqual([sent, 200]);
    const people = await browser.signInFrom(page, 'owner@test');
    expect([people.url, people.status]).toEqual([`${ORIGIN}/admin/people?workspace=kenso`, 200]);
  });
});

describe('the address it signs in on', () => {
  it('is the host the person opened, where PUBLIC_URL names another', async () => {
    // As on a server with two host names: PUBLIC_URL is the API's, people open the app's, and the provider allows
    // the app's only (the test issuer refuses a redirect to any other).
    const browser = new Browser(
      appAt({ ...providerOf(issuer), PUBLIC_URL: 'https://api.onebrain.test' }),
    );
    const back = await browser.signIn('owner@test');
    expect([back.status, refreshOf(back)]).toEqual([200, '/admin']);
    expect(back.url.startsWith(`${ORIGIN}/auth/callback?`)).toBe(true);
    const people = await browser.go(new URL(refreshOf(back) as string, back.url).href, back.url);
    expect(people.body).toContain(`<h1>${PEOPLE}</h1>`);
    const out = await browser.go(`${ORIGIN}/signout`, people.url, {});
    const logout = new URL(refreshOf(out) as string);
    expect(logout.searchParams.get('post_logout_redirect_uri')).toBe(`${ORIGIN}/signin`);
  });

  it('is plain HTTP on this machine only', async () => {
    for (const [asked, origin] of [
      ['http://127.0.0.1:8787', 'http://127.0.0.1:8787'],
      ['http://localhost:8787', 'http://localhost:8787'],
      ['http://brain.example:8443', 'https://brain.example:8443'],
    ]) {
      const response = await app.request(`${asked}/signin`);
      const to = new URL(response.headers.get('location') as string);
      expect(to.searchParams.get('redirect_uri')).toBe(`${origin}/auth/callback`);
    }
  });
});

describe('PAGES_URL, the address people sign in at', () => {
  /** As a server with two host names sets it: PUBLIC_URL is the API's host, and the provider allows the other. */
  const live = (settings: Partial<Ctx['env']> = {}) =>
    appAt({ ...providerOf(issuer), PUBLIC_URL: API, PAGES_URL: ORIGIN, ...settings });
  /** Where a request for `url` is sent, or null when it gets a page. */
  const sentTo = async (on: App, url: string, init?: RequestInit) => {
    const response = await on.request(url.replace(/^https:/, 'http:'), init);
    await response.text();
    return response.headers.get('location');
  };

  it('gets whoever has to sign in from another host, on the page they asked for', async () => {
    const on = live();
    expect(await sentTo(on, `${API}/admin`)).toBe(`${ORIGIN}/admin?moved=1`);
    expect(await sentTo(on, `${API}/admin/keys?workspace=kenso&q=a%20b`)).toBe(
      `${ORIGIN}/admin/keys?workspace=kenso&q=a%20b&moved=1`,
    );
    const browser = new Browser(on);
    const page = await browser.go(`${API}/admin`, null);
    expect([page.status, page.url]).toEqual([200, `${ORIGIN}/admin?moved=1`]);
    expect(page.body).toContain('<h1>Sign in</h1>');
    // And from the sign-in's own address, all the way in.
    const back = await browser.sendAs(
      await browser.go(`${API}/signin?return=/admin/keys`, null),
      'owner@test',
    );
    expect(back.url.startsWith(`${ORIGIN}/auth/callback?`)).toBe(true);
    expect([back.status, refreshOf(back)]).toEqual([200, '/admin/keys']);
    // Signed in there: the API's host leads straight to the page.
    const keys = await browser.go(`${API}/admin/keys?workspace=kenso`, null);
    expect([keys.status, keys.url]).toEqual([200, `${ORIGIN}/admin/keys?workspace=kenso&moved=1`]);
    expect(keys.body).toContain('action="/signout"');
  });

  it('is the only host a request is sent to, whatever the request names', async () => {
    const on = live();
    const headers = {
      Host: 'evil.example',
      'X-Forwarded-Host': 'evil.example',
      Forwarded: 'host=evil.example',
      Referer: 'https://evil.example/',
    };
    for (const path of [
      '/admin',
      '/admin/keys?workspace=//evil.example',
      '/signin?return=https://evil.example/',
      '/signin?return=//evil.example&PAGES_URL=https://evil.example',
    ]) {
      const to = await sentTo(on, `https://evil.example${path}`, { headers });
      expect(to, path).toBe(`${ORIGIN}${path}${path.includes('?') ? '&' : '?'}moved=1`);
    }
    // Sent on already: the provider still hears of no other host.
    const to = await sentTo(on, 'https://evil.example/signin?moved=1', { headers });
    expect(new URL(to as string).searchParams.get('redirect_uri')).toBe(`${ORIGIN}/auth/callback`);
  });

  it('sends nobody on who is there, however the host is written', async () => {
    for (const PAGES_URL of [ORIGIN, `${ORIGIN}/`, 'https://App.OneBrain.Test:443/admin']) {
      const on = live({ PAGES_URL });
      for (const host of ['app.onebrain.test', 'APP.onebrain.test', 'app.onebrain.test:443']) {
        expect(await sentTo(on, `http://${host}/admin`), `${PAGES_URL} ${host}`).toBeNull();
        const provider = new URL((await sentTo(on, `http://${host}/signin`)) as string);
        expect(provider.origin).toBe(issuer.issuer);
        expect(provider.searchParams.get('redirect_uri')).toBe(`${ORIGIN}/auth/callback`);
      }
    }
    const same = live({ PUBLIC_URL: ORIGIN });
    expect(await sentTo(same, `${ORIGIN}/admin`)).toBeNull();
  });

  it.each(['api.onebrain.test', '127.0.0.1:8787'])(
    'goes round no loop behind a proxy that names every request %s',
    async (host) => {
      const on = live();
      const request = (url: string, init?: RequestInit) =>
        on.request(url.replace('//app.onebrain.test', `//${host}`), init);
      const browser = new Browser({ request } as App);
      const page = await browser.go(`${ORIGIN}/admin/keys`, null); // it stops after 10 redirects
      expect([page.status, page.url]).toEqual([200, `${ORIGIN}/admin/keys?moved=1`]);
      expect(page.body).toContain('<h1>Sign in</h1>');
      const back = await browser.signIn('owner@test');
      expect([back.status, refreshOf(back)]).toEqual([200, '/admin']);
      const people = await browser.go(new URL('/admin', back.url).href, back.url);
      expect(people.body).toContain(`<h1>${PEOPLE}</h1>`);
    },
  );

  it('takes no sign-in back on another host: it starts again here, with nothing of the address', async () => {
    const on = live();
    for (const query of [
      '',
      '?code=the-code&state=the-state',
      '?code=the-code&state=the-state&moved=1',
      '?error=access_denied&state=the-state&return=https://evil.example/',
    ]) {
      for (const host of [API, 'https://evil.example']) {
        expect(await sentTo(on, `${host}/auth/callback${query}`), query).toBe(`${ORIGIN}/signin`);
      }
    }
    // A sign-in begun on that host all the same, its good callback opened there by hand.
    const browser = new Browser(on);
    const asked = await browser.go(`${API}/signin?moved=1`, null);
    const back = await browser.sendAs(asked, 'owner@test', false);
    const callback = back.headers.get('location') as string;
    expect(callback.startsWith(`${ORIGIN}/auth/callback?code=`)).toBe(true);
    const moved = callback.replace(ORIGIN, API);
    const sent = await browser.go(moved, issuer.issuer, undefined, false);
    expect([sent.status, sent.headers.get('location')]).toEqual([302, `${ORIGIN}/signin`]);
    expect(sent.headers.getSetCookie()).toEqual([]);
    // Followed, it signs in on PAGES_URL, and only there: the provider knows the person by now.
    const done = await browser.go(moved, issuer.issuer);
    expect([done.status, refreshOf(done)]).toEqual([200, '/admin']);
    expect(done.url.startsWith(`${ORIGIN}/auth/callback?`)).toBe(true);
    expect(browser.cookie(SESSION_COOKIE)).toBeTruthy();
    expect(browser.cookie(SESSION_COOKIE, API)).toBeUndefined();
  });

  it('leaves whoever is signed in on another host there, and signs them out to it', async () => {
    const browser = new Browser(live());
    await browser.signIn('owner@test');
    browser.setCookie(SESSION_COOKIE, browser.cookie(SESSION_COOKIE) as string, API);
    const people = await browser.go(`${API}/admin/people`, `${API}/`);
    expect([people.status, people.url]).toEqual([200, `${API}/admin/people`]);
    const out = await browser.go(`${API}/signout`, people.url, {});
    const logout = new URL(refreshOf(out) as string);
    expect(logout.searchParams.get('post_logout_redirect_uri')).toBe(`${ORIGIN}/signin`);
    // A form gets the page, not a redirect: a browser would hold that to form-action.
    const form = await browser.go(`${API}/admin/people/add`, people.url, { email: 'x@test' });
    expect([form.status, form.url]).toEqual([200, `${API}/admin/people/add`]);
    expect(form.body).toContain('<h1>Sign in</h1>');
  });

  it('changes nothing where it is not set, nor where links sign people in', async () => {
    const unset = live({ PAGES_URL: undefined });
    expect(await sentTo(unset, `${API}/admin/keys`)).toBeNull();
    const provider = new URL((await sentTo(unset, `${API}/signin`)) as string);
    expect(provider.searchParams.get('redirect_uri')).toBe(`${API}/auth/callback`);
    // The session a page link starts is on PUBLIC_URL's host, so its person stays there.
    const links = live({ OIDC_ISSUER: undefined });
    for (const path of ['/admin/keys', '/signin', '/join', `/admin/enter/${'A'.repeat(43)}`]) {
      expect(await sentTo(links, `${API}${path}`), path).toBeNull();
    }
  });
});

describe('the state cookie', () => {
  it('refuses a state the sign-in did not send, and a callback without the cookie', async () => {
    const browser = new Browser(app);
    const back = await browser.signIn('owner@test', '/admin', false);
    const callback = new URL(back.headers.get('location') as string);
    const state = callback.searchParams.get('state') as string;
    callback.searchParams.set('state', `${state.slice(0, -1)}${state.endsWith('A') ? 'B' : 'A'}`);
    expectFailed(await browser.go(callback.href, issuer.issuer), 400);
    expect(browser.cookie(SESSION_COOKIE)).toBeUndefined();
    // Another browser opening someone's callback address: no cookie, no session.
    callback.searchParams.set('state', state);
    expectFailed(await new Browser(app).go(callback.href, issuer.issuer), 400);
  });

  it('is good for one callback: the same one twice starts nothing', async () => {
    const warn = vi.spyOn(log, 'warn');
    const browser = new Browser(app);
    const back = await browser.signIn('owner@test', '/admin', false);
    const callback = back.headers.get('location') as string;
    const sealed = browser.cookie(STATE_COOKIE) as string;
    const first = await browser.go(callback, issuer.issuer);
    expect(refreshOf(first)).toBe('/admin');
    expect(browser.cookie(STATE_COOKIE)).toBeUndefined();
    const session = browser.cookie(SESSION_COOKIE);
    browser.setCookie(STATE_COOKIE, sealed); // a client that kept it
    expectFailed(await browser.go(callback, issuer.issuer), 400);
    expect(browser.cookie(SESSION_COOKIE)).toBe(session);
    // Refused here, before the provider was asked to spend the code again.
    expect(signInLogs(warn)).toEqual([]);
  });

  it('refuses a cookie older than 10 minutes, even from a client that kept it', async () => {
    const browser = new Browser(app);
    const back = await browser.signIn('owner@test', '/admin', false);
    const callback = back.headers.get('location') as string;
    const sealed = browser.cookie(STATE_COOKIE) as string;
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 10 * 60_000 + 1_000);
    const response = await app.request(callback, {
      headers: { Accept: 'text/html', Cookie: `${STATE_COOKIE}=${sealed}` },
    });
    const page = { url: callback, status: response.status, body: await response.text() };
    expectFailed({ ...page, headers: response.headers }, 400);
  });

  it('takes no cookie this server did not seal', async () => {
    const browser = new Browser(app);
    const back = await browser.signIn('owner@test', '/admin', false);
    const sealed = browser.cookie(STATE_COOKIE) as string;
    const bytes = Buffer.from(sealed, 'base64url');
    bytes[20] = (bytes[20] as number) ^ 1;
    browser.setCookie(STATE_COOKIE, bytes.toString('base64url'));
    expectFailed(await browser.go(back.headers.get('location') as string, issuer.issuer), 400);
  });
});

describe('two sign-ins in one browser', () => {
  it('fails the first and still lets the second in', async () => {
    const browser = new Browser(app);
    const send = async (page: Page) => {
      const action = attributeText(/action="([^"]+)"/.exec(page.body)?.[1] ?? '');
      const to = new URL(action, page.url).href;
      const sent = await browser.go(to, page.url, { email: 'owner@test' }, false);
      return sent.headers.get('location') as string;
    };
    const tabA = await browser.go(`${ORIGIN}/signin`, null);
    const tabB = await browser.go(`${ORIGIN}/signin`, null);
    const [backA, backB] = [await send(tabA), await send(tabB)];
    // The second start replaced the cookie, so the first tab's state is not in it any more.
    expectFailed(await browser.go(backA, issuer.issuer), 400);
    expect(browser.cookie(STATE_COOKIE)).toBeTruthy();
    expect(refreshOf(await browser.go(backB, issuer.issuer))).toBe('/admin');
    expect(browser.cookie(STATE_COOKIE)).toBeUndefined();
    expect(browser.cookie(SESSION_COOKIE)).toBeTruthy();
  });
});

describe('the key of the state cookie', () => {
  it("comes from the server's own secret: another process with it finishes the sign-in", async () => {
    const secret = () => ({
      ...providerOf(issuer),
      WORKER_EMBED_TOKEN: randomBytes(24).toString('hex'),
    });
    const ours = secret();
    const browser = new Browser(appAt(ours));
    const back = await browser.signIn('owner@test', '/admin', false);
    const query = Object.fromEntries(new URL(back.headers.get('location') as string).searchParams);
    const cookie = `${STATE_COOKIE}=${browser.cookie(STATE_COOKIE)}`;
    // A server with another secret, and one with none, cannot open it.
    expectFailed(await callback(appAt(secret()), query, cookie), 400);
    expectFailed(await callback(app, query, cookie), 400);
    expect(refreshOf(await callback(appAt(ours), query, cookie))).toBe('/admin');
  });
});

describe('where it goes back to', () => {
  it('is a path under /admin, or /admin', () => {
    for (const value of [
      undefined,
      '',
      'https://evil.example',
      'https://evil.example/admin',
      '//evil',
      '//evil/admin',
      '/\\evil.example',
      '/admin/../v1',
      '/admin/%2e%2e/v1',
      '/admin%2F..%2Fv1',
      '/administrator',
      '/ADMIN/people',
      'javascript:alert(1)',
      'admin/people',
      `/admin/${'a'.repeat(600)}`,
    ]) {
      expect([value, adminReturn(value)]).toEqual([value, '/admin']);
    }
    expect(adminReturn('/admin')).toBe('/admin');
    expect(adminReturn('/admin/keys?workspace=kenso')).toBe('/admin/keys?workspace=kenso');
    expect(adminReturn('/admin/people#top')).toBe('/admin/people');
    // onPagesUrl's mark says how they came, not what they asked for.
    expect(adminReturn('/admin?moved=1')).toBe('/admin');
    expect(adminReturn('/admin/keys?q=a%20b&moved=1')).toBe('/admin/keys?q=a+b');
  });

  it('sends a sign-in that asked for another place to /admin', async () => {
    for (const asked of [
      'https://evil.example',
      'https://evil.example/admin/decide',
      '//evil',
      '//evil.example/admin/decide',
      '/\\evil.example/admin',
      '\\\\evil.example/admin',
      '%2F%2Fevil.example/admin',
      '/%61dmin/decide',
      '/admin%2Fdecide',
      '/admin/../v1',
      '/admin/%2e%2e/v1',
      '/admin\\..\\v1',
      '/join/x',
    ]) {
      const back = await new Browser(app).signIn('owner@test', asked);
      expect([asked, refreshOf(back)]).toEqual([asked, '/admin']);
    }
  });
});

describe('when the provider fails', () => {
  it('says so when the provider cannot be reached at the start', async () => {
    const gone = await startTestIssuer({ redirectOrigins: [ORIGIN] });
    await gone.stop();
    const response = await appAt(providerOf(gone)).request(`${ORIGIN}/signin`);
    const page = { url: '', status: response.status, body: await response.text() };
    expectFailed({ ...page, headers: response.headers }, 502);
    expect(response.headers.getSetCookie()).toEqual([]);
  });

  it('logs a provider that cannot be reached once a minute, however many ask', async () => {
    const warn = vi.spyOn(log, 'warn');
    const gone = await fakeProvider();
    await gone.stop();
    const on = appAt(gone.settings);
    vi.useFakeTimers({ toFake: ['Date'] });
    for (let i = 0; i < 3; i += 1) {
      expect((await on.request(`${ORIGIN}/signin`)).status).toBe(502);
    }
    expect(signInLogs(warn)).toEqual([{ code: 'discovery' }]);
    vi.setSystemTime(Date.now() + 61_000);
    expect((await on.request(`${ORIGIN}/signin`)).status).toBe(502);
    expect(signInLogs(warn)).toEqual([{ code: 'discovery' }, { code: 'discovery' }]);
  });

  it("sends nobody, and no code, to an endpoint off the issuer's own origin", async () => {
    for (const name of ['authorization_endpoint', 'token_endpoint']) {
      const provider = await fakeProvider({ metadata: { [name]: 'https://evil.example/x' } });
      try {
        const response = await appAt(provider.settings).request(`${ORIGIN}/signin`);
        expect([name, response.status]).toEqual([name, 502]);
        expect(response.headers.get('location')).toBeNull();
        expect(response.headers.getSetCookie()).toEqual([]);
      } finally {
        await provider.stop();
      }
    }
  });

  it('says so when the code exchange fails, and logs the error code only', async () => {
    const warn = vi.spyOn(log, 'warn');
    const down = await startTestIssuer({ redirectOrigins: [ORIGIN] });
    const browser = new Browser(appAt(providerOf(down)));
    const back = await browser.signIn('owner@test', '/admin', false);
    const callback = new URL(back.headers.get('location') as string);
    const code = callback.searchParams.get('code') as string;
    callback.searchParams.set('code', 'not-the-code');
    expectFailed(await browser.go(callback.href, down.issuer), 502);
    expect(signInLogs(warn)).toEqual([{ code: 'invalid_grant' }]);

    const other = new Browser(browser.on);
    const again = await other.signIn('owner@test', '/admin', false);
    await down.stop();
    expectFailed(await other.go(again.headers.get('location') as string, down.issuer), 502);
    expect(signInLogs(warn)).toEqual([{ code: 'invalid_grant' }, { code: 'unreachable' }]);
    const logged = JSON.stringify(warn.mock.calls);
    for (const secret of [code, callback.searchParams.get('state') as string]) {
      expect(logged).not.toContain(secret);
    }
  });

  it('gives the exchange 5 seconds', async () => {
    const warn = vi.spyOn(log, 'warn');
    const silent = await fakeProvider();
    try {
      const on = appAt(silent.settings);
      const { state, cookie } = await started(on);
      // The limit it asks for, cut to 200 ms so the test does not wait for it.
      const timeout = AbortSignal.timeout.bind(AbortSignal);
      const limits = vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => timeout(200));
      expectFailed(await callback(on, { code: 'x', state }, cookie), 502);
      expect(limits.mock.calls).toEqual([[5_000]]);
      expect(signInLogs(warn)).toEqual([{ code: 'timeout' }]);
    } finally {
      await silent.stop();
    }
  });

  it('follows no redirect of the token endpoint: the code goes nowhere else', async () => {
    const warn = vi.spyOn(log, 'warn');
    const provider = await fakeProvider({
      token: (res) => res.writeHead(307, { Location: '/elsewhere' }).end(),
    });
    try {
      const on = appAt(provider.settings);
      const { state, cookie } = await started(on);
      expectFailed(await callback(on, { code: 'x', state }, cookie), 502);
      expect(provider.asked).toContain('/token');
      expect(provider.asked).not.toContain('/elsewhere');
      expect(signInLogs(warn)).toEqual([{ code: 'unreachable' }]);
    } finally {
      await provider.stop();
    }
  });

  it("takes only this sign-in's ID token: its nonce, this client, this issuer", async () => {
    const warn = vi.spyOn(log, 'warn');
    const fetched = globalThis.fetch;
    // The issuer's own answer, access token included, with the ID token's claims changed.
    const signInWith = async (change: Record<string, unknown>) => {
      const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        const response = await fetched(input, init);
        if (String(input) !== `${issuer.issuer}/token`) return response;
        const reply = (await response.json()) as { id_token: string };
        const part = reply.id_token.split('.')[1] as string;
        const claims = { ...JSON.parse(Buffer.from(part, 'base64url').toString()), ...change };
        const body = Buffer.from(JSON.stringify(claims)).toString('base64url');
        return Response.json({ ...reply, id_token: `e30.${body}.x` });
      });
      const browser = new Browser(app);
      const page = await browser.signIn('owner@test');
      spy.mockRestore();
      return { page, session: browser.cookie(SESSION_COOKIE) };
    };
    // Changed in nothing that counts, it signs in: what refuses the others is the claim.
    const fine = await signInWith({ aud: ['another-client', issuer.clientId] });
    expect([fine.page.status, refreshOf(fine.page)]).toEqual([200, '/admin']);
    const wrong = [
      { nonce: 'of-another-sign-in' },
      { nonce: undefined },
      { aud: 'another-client' },
      { iss: 'https://evil.example' },
    ];
    for (const change of wrong) {
      const { page, session } = await signInWith(change);
      expectFailed(page, 502);
      expect(session).toBeUndefined();
    }
    expect(signInLogs(warn)).toEqual(wrong.map(() => ({ code: 'bad_id_token' })));
  });

  it('says so when the provider sends the person back with an error', async () => {
    const browser = new Browser(app);
    const back = await browser.signIn('owner@test', '/admin', false);
    const callback = new URL(back.headers.get('location') as string);
    callback.searchParams.delete('code');
    callback.searchParams.set('error', 'access_denied');
    expectFailed(await browser.go(callback.href, issuer.issuer), 400);
  });

  it('logs an error code from the address only when it is one a provider sends', async () => {
    const warn = vi.spyOn(log, 'warn');
    for (const error of ['access_denied', 'any_word_i_like', '']) {
      const { state, cookie } = await started(app);
      expectFailed(await callback(app, { error, state }, cookie), 400);
    }
    expect(signInLogs(warn)).toEqual([
      { code: 'access_denied' },
      { code: 'unknown_error' },
      { code: 'unknown_error' },
    ]);
  });
});

describe('the count per address', () => {
  it('takes every callback of a started sign-in, before anything is logged', async () => {
    const warn = vi.spyOn(log, 'warn');
    const on = appAt({ ...providerOf(issuer), RATE_LIMIT_SESSION_PER_MINUTE: 2 });
    const from = { 'CF-Connecting-IP': '192.0.2.40' };
    const error = 'access_denied';
    const answers: Page[] = [];
    for (let i = 0; i < 3; i += 1) {
      const { state, cookie } = await started(on);
      answers.push(await callback(on, { error, state }, cookie, from));
    }
    expect(answers.map((page) => page.status)).toEqual([400, 400, 429]);
    expect(signInLogs(warn)).toEqual([{ code: error }, { code: error }]);
    const refused = answers[2] as Page;
    expect(Number(refused.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(refused.headers.get('content-type')).toContain('text/html');
    // A good code is refused too, and only from that address.
    const browser = new Browser(on);
    const back = await browser.signIn('owner@test', '/admin', false);
    const query = Object.fromEntries(new URL(back.headers.get('location') as string).searchParams);
    const cookie = `${STATE_COOKIE}=${browser.cookie(STATE_COOKIE)}`;
    const over = await callback(on, query, cookie, from);
    expect(over.status).toBe(429);
    expect(over.headers.getSetCookie().join('\n')).not.toContain(`${SESSION_COOKIE}=`);
    const other = await started(on);
    const elsewhere = { 'CF-Connecting-IP': '192.0.2.41' };
    const page = await callback(on, { error, state: other.state }, other.cookie, elsewhere);
    expect(page.status).toBe(400);
  });
});

describe('a person the team has not invited', () => {
  it('is told who they are signed in as, and that an admin has to invite that address', async () => {
    const browser = new Browser(app);
    const page = await browser.signIn('stranger@test');
    expect(page.status).toBe(403);
    expect(page.body).toContain('stranger@test');
    expect(page.body).toMatch(/admin of your team has to invite that address/);
    expect(page.body).toContain('<form method="post" action="/signout">');
    expect(page.body).not.toMatch(/kenso/i);
    expect(browser.cookie(SESSION_COOKIE)).toBeUndefined();
  });

  it('is told the same, and to verify it, for an address the provider has not verified', async () => {
    const browser = new Browser(app);
    const page = await browser.signIn('new+unverified@test');
    expect(page.status).toBe(403);
    expect(page.body).toContain('new+unverified@test');
    expect(page.body).toMatch(/not verified/);
    expect(page.body).toMatch(/admin of your team has to invite that address/);
    expect(browser.cookie(SESSION_COOKIE)).toBeUndefined();
  });
});

describe('signing out', () => {
  it('takes a sign-out only from a page of this server', async () => {
    const browser = new Browser(app);
    const back = await browser.signIn('owner@test');
    const session = browser.cookie(SESSION_COOKIE) as string;
    const response = await app.request(`${ORIGIN}/signout`, {
      method: 'POST',
      headers: {
        Origin: 'https://evil.example',
        'Sec-Fetch-Site': 'cross-site',
        Cookie: `${SESSION_COOKIE}=${session}`,
      },
    });
    expect(response.status).toBe(403);
    expect(response.headers.getSetCookie()).toEqual([]);
    const people = await browser.go(`${ORIGIN}/admin/people`, back.url);
    expect(people.body).toContain(`<h1>${PEOPLE}</h1>`);
  });

  it('opens To decide for a member who is no admin, and offers a way out where they are refused', async () => {
    const api = stack.api(await stack.token('owner@test'));
    const added = await api.POST('/v1/workspaces/{workspace}/members', {
      params: { path: { workspace: 'kenso' } },
      body: { email: 'member@test', role: 'editor' },
    });
    expect(added.response.status).toBe(201);
    const browser = new Browser(app);
    const back = await browser.signIn('member@test');
    const opened = await browser.go(new URL(refreshOf(back) as string, back.url).href, back.url);
    expect([opened.status, opened.url]).toEqual([200, `${ORIGIN}/admin/decide`]);
    const refused = await browser.go(`${ORIGIN}/admin/people`, opened.url);
    expect(refused.status).toBe(403);
    expect(refused.body).toContain('Only an admin of this team can open this page');
    expect(refused.body).toContain('<form method="post" action="/signout">');
    expect(refused.body).not.toContain('<a href="/admin'); // each would lead to the same refusal
    const out = await browser.go(`${ORIGIN}/signout`, refused.url, {});
    expect(out.status).toBe(200);
    expect(browser.cookie(SESSION_COOKIE)).toBeUndefined();
  });

  it('refuses more session cookies than a browser sends, and ends none', async () => {
    const browser = new Browser(app);
    const back = await browser.signIn('owner@test');
    const live = `${SESSION_COOKIE}=${browser.cookie(SESSION_COOKIE)}`;
    const response = await app.request(`${ORIGIN}/signout`, {
      method: 'POST',
      headers: {
        Origin: ORIGIN,
        'Sec-Fetch-Site': 'same-origin',
        Cookie: [live, `${SESSION_COOKIE}=b`, `${SESSION_COOKIE}=c`].join('; '),
      },
    });
    expect(response.status).toBe(401);
    expect(response.headers.getSetCookie()).toEqual([]);
    const people = await browser.go(`${ORIGIN}/admin/people`, back.url);
    expect(people.body).toContain(`<h1>${PEOPLE}</h1>`);
  });

  it.each([
    ['has no end-session address', undefined],
    ['names one off its own origin', { end_session_endpoint: 'https://evil.example/logout' }],
  ])('ends the session here where the provider %s', async (_, metadata) => {
    const browser = new Browser(app);
    await browser.signIn('owner@test');
    const session = browser.cookie(SESSION_COOKIE) as string;
    const silent = await fakeProvider({ metadata });
    try {
      const response = await appAt(silent.settings).request(`${ORIGIN}/signout`, {
        method: 'POST',
        headers: {
          Origin: ORIGIN,
          'Sec-Fetch-Site': 'same-origin',
          Cookie: `${SESSION_COOKIE}=${session}`,
        },
      });
      expect(response.status).toBe(200);
      expect(response.headers.getSetCookie()).toEqual([
        `${SESSION_COOKIE}=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Strict`,
        '__Host-ob_signed_out=1; Max-Age=31536000; Path=/; HttpOnly; Secure; SameSite=Lax',
      ]);
      const body = await response.text();
      expect(body).toContain('<h1>Signed out</h1>');
      expect(body).not.toContain('http-equiv');
    } finally {
      await silent.stop();
    }
    const kept = await app.request(`${ORIGIN}/admin/people`, {
      headers: { Cookie: `${SESSION_COOKIE}=${session}` },
    });
    expect(await kept.text()).toContain('<h1>Sign in</h1>');
  });
});

describe('a GitHub account', () => {
  it('that nobody added is told what to ask for, and comes in once an admin links it', async () => {
    const browser = new Browser(app);
    const refused = await browser.signIn('ana+github42@test');
    expect(refused.status).toBe(403);
    expect(refused.body).toContain('<h1>Not invited yet</h1>');
    expect(refused.body).toContain(
      'You are signed in with the GitHub account <strong>@ana</strong>, and no team',
    );
    expect(refused.body).toContain(
      'Ask an admin of your team to add <strong>@ana</strong> under People and groups, or the address <strong>ana+github42@test</strong>',
    );
    expect(refused.body).toContain('action="/signout"');
    await stack.adminSql`
      insert into github_accounts (principal_id, github_id, login, linked_in)
      select m.principal_id, 42, 'ana', m.workspace_id from workspace_members m
        join principals p on p.id = m.principal_id where p.email = 'owner@test'`;
    try {
      const back = await new Browser(app).signIn('ana+github42@test');
      expect(refreshOf(back)).toBe('/admin');
    } finally {
      await stack.adminSql`delete from github_accounts where github_id = 42`;
    }
  });
});

describe('the sign-in after a sign-out', () => {
  type Metadata = Record<string, unknown>;
  /** The app, at a provider whose metadata is what `read` makes of it. */
  function appReading(read: (document: Metadata) => Metadata): App {
    const ctx = stack.ctx as Ctx;
    const env = { ...ctx.env, PUBLIC_URL: ORIGIN, ...providerOf(issuer) };
    const identity = createOidcIdentityProvider(env);
    const authorizationServer = async () => read(await identity.authorizationServer());
    return createApp({ ctx: { ...ctx, env, identity: { ...identity, authorizationServer } } });
  }
  /** The app, at a provider whose metadata names no address to sign out at. */
  const withoutSignOut = () =>
    appReading(({ end_session_endpoint: _none, ...document }) => document);
  /** The provider sends this browser's next sign-in back with `error`. */
  const sentBack = async (browser: Browser, error: string) => {
    const asked = await browser.go(`${ORIGIN}/signin`, ORIGIN, undefined, false);
    const { searchParams } = new URL(asked.headers.get('location') as string);
    const answer = new URLSearchParams({ error, state: searchParams.get('state') as string });
    return browser.go(`${ORIGIN}/auth/callback?${answer}`, issuer.issuer);
  };
  /** The prompt the sign-in asks the provider for, with the cookies this browser has. */
  const promptOf = async (browser: Browser) => {
    const response = await browser.go(`${ORIGIN}/signin`, ORIGIN, undefined, false);
    return new URL(response.headers.get('location') as string).searchParams.get('prompt');
  };

  it('asks for a login where the provider could not be signed out of, until one is done', async () => {
    const browser = new Browser(withoutSignOut());
    expect(await promptOf(browser)).toBeNull();
    const wrong = await browser.signIn('wrong@test');
    expect(wrong.body).toContain('<h1>Not invited yet</h1>');
    expect(await promptOf(browser)).toBeNull();
    const out = await browser.go(`${ORIGIN}/signout`, wrong.url, {});
    expect(out.body).toContain('<h1>Signed out</h1>');
    // The provider still has a session of wrong@test, and would send them straight back.
    expect(await promptOf(browser)).toBe('login');
    const again = await browser.signIn('wrong@test');
    expect(again.body).toContain('<h1>Not invited yet</h1>');
    expect(await promptOf(browser)).toBe('login'); // that was no sign-in here
    const back = await browser.signIn('owner@test');
    expect(refreshOf(back)).toBe('/admin');
    expect(await promptOf(browser)).toBeNull();
  });

  it('asks for it no more once the provider answered with an error: it may not know the word', async () => {
    const browser = new Browser(withoutSignOut());
    const back = await browser.signIn('owner@test');
    await browser.go(`${ORIGIN}/signout`, back.url, {});
    const asked = await browser.go(`${ORIGIN}/signin`, ORIGIN, undefined, false);
    const { searchParams } = new URL(asked.headers.get('location') as string);
    expect(searchParams.get('prompt')).toBe('login');
    const answer = (state: string) =>
      browser.go(
        `${ORIGIN}/auth/callback?${new URLSearchParams({ error: 'invalid_request', state })}`,
        issuer.issuer,
      );
    // An answer to no sign-in of this browser's changes nothing: anyone can write that address.
    expectFailed(await answer('another'), 400);
    expect(browser.cookie('__Host-ob_signed_out')).toBe('1');
    expectFailed(await answer(searchParams.get('state') as string), 400);
    expect(browser.cookie('__Host-ob_signed_out')).toBeUndefined();
    expect(await promptOf(browser)).toBeNull();
    // The provider's own session, which it would not end, signs them in again: nobody is locked out.
    expect(refreshOf(await browser.go(`${ORIGIN}/signin`, ORIGIN))).toBe('/admin');
  });

  it('goes on asking for it after somebody cancelled at the provider', async () => {
    const browser = new Browser(withoutSignOut());
    const back = await browser.signIn('owner@test');
    await browser.go(`${ORIGIN}/signout`, back.url, {});
    const asked = await browser.go(`${ORIGIN}/signin`, ORIGIN, undefined, false);
    const { searchParams } = new URL(asked.headers.get('location') as string);
    const state = searchParams.get('state') as string;
    const cancelled = new URLSearchParams({ error: 'access_denied', state });
    expectFailed(await browser.go(`${ORIGIN}/auth/callback?${cancelled}`, issuer.issuer), 400);
    // The provider showed its login, so it knows the word, and still has the session of before.
    expect(browser.cookie('__Host-ob_signed_out')).toBe('1');
    expect(await promptOf(browser)).toBe('login');
  });

  it.each(['server_error', 'temporarily_unavailable', 'login_required', 'Access_Denied', ''])(
    'goes on asking for it after the error "%s": that says nothing of the word',
    async (error) => {
      const browser = new Browser(withoutSignOut());
      const back = await browser.signIn('owner@test');
      await browser.go(`${ORIGIN}/signout`, back.url, {});
      expectFailed(await sentBack(browser, error), 400);
      expect(browser.cookie('__Host-ob_signed_out')).toBe('1');
      expect(await promptOf(browser)).toBe('login');
    },
  );

  it.each(['server_error', 'access_denied'])(
    'ends each of five times "%s" in a row on a page with a link: nothing goes round by itself',
    async (error) => {
      const browser = new Browser(withoutSignOut());
      const back = await browser.signIn('owner@test');
      await browser.go(`${ORIGIN}/signout`, back.url, {});
      for (let i = 0; i < 5; i += 1) {
        const page = await sentBack(browser, error);
        expectFailed(page, 400);
        expect(page.url).toMatch(new RegExp(`^${ORIGIN}/auth/callback\\?`)); // followed no redirect
        expect(refreshOf(page)).toBeUndefined();
        expect(page.body).toContain('href="/signin?return=/admin">Try again</a>');
      }
      expect(await promptOf(browser)).toBe('login');
      // Whoever does sign in at the login they are shown is in, and asked no more.
      expect(refreshOf(await browser.signIn('owner@test'))).toBe('/admin');
      expect(await promptOf(browser)).toBeNull();
    },
  );

  it('asks for it after a sign-out while the provider could not be read, though it signs people out', async () => {
    let down = false;
    const on = appReading((document) => {
      if (down) throw new Error('the provider cannot be reached');
      return document;
    });
    const browser = new Browser(on);
    const back = await browser.signIn('owner@test');
    down = true;
    const out = await browser.go(`${ORIGIN}/signout`, back.url, {});
    expect(out.body).toContain('<h1>Signed out</h1>');
    down = false;
    // Its session of owner@test was not ended, and would sign them straight back in.
    expect(await promptOf(browser)).toBe('login');
    expect(refreshOf(await browser.signIn('owner@test'))).toBe('/admin');
    expect(await promptOf(browser)).toBeNull();
  });

  it('asks for none where the provider signs people out itself', async () => {
    const browser = new Browser(app);
    const back = await browser.signIn('owner@test');
    const out = await browser.go(`${ORIGIN}/signout`, back.url, {});
    expect(out.body).toContain('<h1>Signing out</h1>');
    expect(browser.cookie('__Host-ob_signed_out')).toBeUndefined();
    expect(await promptOf(browser)).toBeNull();
    // Left by a sign-out that did not reach it: whose session it still has, nobody here can tell.
    browser.setCookie('__Host-ob_signed_out', '1');
    expect(await promptOf(browser)).toBe('login');
  });
});

describe('who signs people in', () => {
  it('signs in from /admin to /admin, whatever a leftover WEB_DIST says', async () => {
    const dist = mkdtempSync(join(tmpdir(), 'onebrain-web-'));
    writeFileSync(join(dist, 'index.html'), '<!doctype html><title>The web app</title>');
    const left = { ...providerOf(issuer), WEB_DIST: dist } as Partial<Ctx['env']>;
    const browser = new Browser(appAt(left));
    const signedOut = await browser.go(`${ORIGIN}/`, null);
    expect(signedOut.url).toBe(`${ORIGIN}/admin`);
    expect(signedOut.body).toContain('href="/signin?return=/admin"');
    const back = await browser.signIn('owner@test');
    const people = await browser.go(new URL(refreshOf(back) as string, back.url).href, back.url);
    expect(people.url).toBe(`${ORIGIN}/admin/people`);
    expect(people.body).toContain(`<h1>${PEOPLE}</h1>`);
    expect(people.body).toContain('action="/signout"');
  });

  it('explains page links where there is no provider', async () => {
    const bare = appAt({ ...providerOf(issuer), OIDC_ISSUER: undefined });
    const response = await bare.request(`${ORIGIN}/signin?return=/admin`);
    expect(response.status).toBe(200);
    expect(response.headers.get('location')).toBeNull();
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(response.headers.get('content-security-policy')).toBe(CSP);
    const body = await response.text();
    expect(body).toContain('<code>onebrain server link</code>');
    expect(body).toMatch(/an admin/i);
    expect(body).toContain('To decide, run <code>onebrain page</code> on your own computer');
    // And straight away, not behind a button that says Sign in.
    const page = await (await bare.request(`${ORIGIN}/admin/keys`)).text();
    expect(page).toContain('<code>onebrain server link</code>');
    expect(page).toContain('<a href="/admin/keys">Try again</a>');
    expect(page).not.toContain('/signin');
  });

  it('sends people to a page link exactly where the page links work', async () => {
    const at = async (settings: Partial<Ctx['env']>) => {
      const on = appAt({ ...providerOf(issuer), ...settings });
      const signin = await on.request(`${ORIGIN}/signin`);
      const entry = await on.request(`${ORIGIN}/admin/enter/${'A'.repeat(43)}`);
      return {
        signin: signin.status,
        namesLinks: (await signin.text()).includes('onebrain server link'),
        links: entry.status,
      };
    };
    expect(await at({})).toEqual({ signin: 302, namesLinks: false, links: 404 });
    expect(await at({ OIDC_ISSUER: undefined })).toEqual({
      signin: 200,
      namesLinks: true,
      links: 200,
    });
    // An issuer without the rest: the links are off, so the page names the settings instead.
    for (const missing of ['OIDC_WEB_CLIENT_ID', 'OIDC_AUDIENCE'] as const) {
      const answers = { signin: 503, namesLinks: false, links: 404 };
      expect(await at({ [missing]: undefined }), missing).toEqual(answers);
      const page = await appAt({ ...providerOf(issuer), [missing]: undefined }).request(
        `${ORIGIN}/signin`,
      );
      expect(await page.text()).toContain(`<code>${missing}</code>`);
    }
  });
});
