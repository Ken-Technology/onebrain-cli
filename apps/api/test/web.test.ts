// What a browser gets where the web app was: / leads to the admin page, and an address no route has
// answers one page that says where One Brain works now. A program gets the JSON 404 as before, and
// every page the server has of its own still opens. Also the sign-in document.
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadEnv, log } from '@onebrain/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ADMIN_CSP } from '../src/admin/index.ts';
import { createApp } from '../src/app.ts';
import { createOidcIdentityProvider } from '../src/auth.ts';
import { testCtx } from './helpers.ts';

const SAYS = 'One Brain works inside your agents now. Admins: open /admin.';
const NOT_FOUND = { error: { code: 'not_found', message: 'No such route' } };
/** What a browser sends when a person opens a page. */
const PAGE = { Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' };
/** What a program sends: nothing, curl's, the SDK's. */
const PROGRAMS: Record<string, string>[] = [{}, { Accept: '*/*' }, { Accept: 'application/json' }];

function app(settings: Record<string, string> = {}) {
  const env = loadEnv({
    PUBLIC_URL: 'https://app.test',
    OIDC_ISSUER: 'https://issuer.test/',
    ...settings,
  });
  return createApp({ ctx: { ...testCtx(), env, identity: createOidcIdentityProvider(env) } });
}

async function expectNotFound(response: Response): Promise<void> {
  expect(response.status).toBe(404);
  expect(response.headers.get('content-security-policy')).toBeNull();
  expect(await response.json()).toEqual(NOT_FOUND);
}

describe('the sign-in document', () => {
  const ROUTES = [
    '/.well-known/oauth-protected-resource/mcp',
    '/.well-known/oauth-protected-resource',
  ];

  it('publishes the web client id when the server has one', async () => {
    const served = app({ OIDC_WEB_CLIENT_ID: 'web-client', OIDC_AUDIENCE: 'https://api.test' });
    for (const path of ROUTES) {
      const response = await served.request(path);
      expect(response.status).toBe(200);
      expect(response.headers.get('access-control-allow-origin')).toBe('*');
      expect(await response.json()).toEqual({
        resource: 'https://app.test/mcp',
        authorization_servers: ['https://issuer.test/'],
        scopes_supported: ['openid', 'email', 'profile', 'offline_access'],
        bearer_methods_supported: ['header'],
        resource_name: 'One Brain',
        onebrain_audience: 'https://api.test',
        onebrain_web_client_id: 'web-client',
      });
    }
  });

  it('has no such member when the setting is unset or empty', async () => {
    const unset: Record<string, string>[] = [{}, { OIDC_WEB_CLIENT_ID: '' }];
    for (const settings of unset) {
      for (const path of ROUTES) {
        const body = (await (await app(settings).request(path)).json()) as object;
        expect(body).not.toHaveProperty('onebrain_web_client_id');
      }
    }
  });
});

describe('/', () => {
  it('leads any client to the admin page, whoever signs people in here', async () => {
    for (const served of [app(), app({ OIDC_ISSUER: '' })]) {
      for (const headers of [PAGE, ...PROGRAMS]) {
        for (const method of ['GET', 'HEAD']) {
          const response = await served.request('/', { method, headers });
          expect([response.status, response.headers.get('location')]).toEqual([302, '/admin']);
        }
      }
      await expectNotFound(await served.request('/', { method: 'POST', headers: PAGE }));
    }
  });
});

describe('an old address of the web app', () => {
  const served = app();
  const OLD = [
    '/w/kenso/files/notes/a.md',
    '/files/notes/a.md',
    // Mails and messages link to these: the web app's addresses start with the workspace's name.
    '/kenso/home',
    '/kenso/digest?week=2026-W51',
    '/kenso/files/a%20b.md',
    '/not-invited',
    '/index.html',
    // Near a path of the server, and not under it.
    '/v1x',
    '/admin-team/home',
    '/%',
  ];

  it('answers a browser one plain page, the same for every address', async () => {
    const pages = new Set<string>();
    for (const path of OLD) {
      const response = await served.request(path, { headers: PAGE });
      expect([path, response.status]).toEqual([path, 404]);
      expect(response.headers.get('content-type')).toMatch(/^text\/html/);
      pages.add(await response.text());
    }
    expect(pages.size).toBe(1);
    const [page = ''] = pages;
    expect(page).toContain(SAYS);
    expect(page).toContain('href="/admin"');
    expect(page).not.toContain('<script');
  });

  it("sends the admin page's headers with it, to a HEAD too", async () => {
    for (const method of ['GET', 'HEAD']) {
      const response = await served.request('/kenso/home', { method, headers: PAGE });
      expect(response.status).toBe(404);
      expect(Object.fromEntries(response.headers)).toMatchObject({
        'content-security-policy': ADMIN_CSP,
        'cache-control': 'no-store, no-transform',
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'same-origin',
        'cross-origin-opener-policy': 'same-origin',
        'strict-transport-security': 'max-age=15552000',
      });
      if (method === 'HEAD') expect(await response.text()).toBe('');
    }
  });

  it('answers a program the JSON 404, and a browser too for anything but opening a page', async () => {
    for (const path of ['/w/kenso/files/a.md', '/files/a.md', '/kenso/home', '/assets/index.js']) {
      for (const headers of PROGRAMS) {
        await expectNotFound(await served.request(path, { headers }));
      }
      for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
        await expectNotFound(await served.request(path, { method, headers: PAGE }));
      }
    }
  });

  it('keeps the JSON answers of the paths the API owns, even for a browser', async () => {
    for (const path of ['/mcp/x', '/.well-known/x', '/healthz/x']) {
      await expectNotFound(await served.request(path, { headers: PAGE }));
    }
    // Under /v1 the auth middleware answers first.
    const v1 = await served.request('/v1/nothing', { headers: PAGE });
    expect(v1.status).toBe(401);
    expect(await v1.json()).toEqual({
      error: { code: 'unauthorized', message: 'Missing bearer token' },
    });
  });
});

describe('HSTS', () => {
  it('goes out only when the public address is https on its own port, and on no JSON answer', async () => {
    // HSTS binds the whole host name on every port: a host One Brain shares with other services
    // (Preview, on a dev server) or plain http gets none.
    for (const [PUBLIC_URL, header, PAGES_URL] of [
      ['http://127.0.0.1:8787', null],
      ['https://dev.test:28443', null],
      ['https://app.test', 'max-age=15552000'],
      ['https://app.test:443', 'max-age=15552000'],
      // The pages' own address, where they have one, is held to the same.
      ['https://app.test', 'max-age=15552000', 'https://pages.test'],
      ['https://app.test', null, 'https://dev.test:28443'],
    ] as const) {
      const served = app({ PUBLIC_URL, ...(PAGES_URL ? { PAGES_URL } : {}) });
      for (const path of ['/', '/kenso/home', '/admin']) {
        const response = await served.request(path, { headers: PAGE });
        expect([PUBLIC_URL, path, response.headers.get('strict-transport-security')]).toEqual([
          PUBLIC_URL,
          path,
          header,
        ]);
      }
      const missing = await served.request('/v1/nothing', { headers: PAGE });
      expect(missing.headers.get('strict-transport-security')).toBeNull();
    }
  });

  it('is judged for the host that answers: a wrong PAGES_URL takes it from no page of PUBLIC_URL', async () => {
    const on = 'max-age=15552000';
    for (const [PUBLIC_URL, PAGES_URL, hosts] of [
      ['https://app.test', 'http://pages.test', { 'app.test': on, 'pages.test': null }],
      [
        'https://app.test',
        'https://pages.test:28443',
        // By name: a proxy may leave the port out, and the header would bind it all the same.
        { 'app.test': on, 'APP.test:443': on, 'pages.test:28443': null, 'pages.test': null },
      ],
      ['https://app.test', 'https://app.test:28443', { 'app.test': on }],
      [
        'https://dev.test:28443',
        'https://pages.test',
        { 'dev.test:28443': null, 'pages.test': on },
      ],
      // Neither's: behind a proxy that rewrites the host it can be a page of either.
      ['https://app.test', 'https://pages.test', { '127.0.0.1:8787': on }],
      ['https://app.test', 'https://pages.test:28443', { '127.0.0.1:8787': null }],
    ] as [string, string, Record<string, string | null>][]) {
      for (const OIDC_ISSUER of ['https://issuer.test/', '']) {
        const served = app({ PUBLIC_URL, PAGES_URL, OIDC_ISSUER });
        for (const [host, header] of Object.entries(hosts)) {
          for (const path of ['/', '/kenso/home', '/admin']) {
            const response = await served.request(`http://${host}${path}`, { headers: PAGE });
            const sent = response.headers.get('strict-transport-security');
            expect([PAGES_URL, host, path, sent]).toEqual([PAGES_URL, host, path, header]);
          }
        }
      }
    }
  });
});

describe('a PAGES_URL that may be a mistake', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });
  /** What the start logs with this PAGES_URL. The server starts whatever it is. */
  const logged = async (settings: Record<string, string>) => {
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
    const served = app(settings);
    const lines = warn.mock.calls.map((call) => call.join(' '));
    warn.mockRestore();
    expect((await served.request('/healthz/x')).status).toBe(404);
    return lines;
  };
  const NO_HTTPS = 'over plain http a browser keeps a sign-in at localhost at most';
  const NO_HSTS = 'pages there go without Strict-Transport-Security';
  const CUT = 'the rest of what it says is left out';

  it.each([
    ['http://pages.test', ['http://pages.test', NO_HTTPS, NO_HSTS]],
    ['https://pages.test:28443', ['https://pages.test:28443', NO_HSTS]],
    ['https://pages.test/admin', ['https://pages.test', CUT]],
    ['https://pages.test/?a=b', ['https://pages.test', CUT]],
    ['https://ops:hunter2@pages.test', ['https://pages.test', CUT]],
    ['http://ops@pages.test:81/x', ['http://pages.test:81', CUT, NO_HTTPS, NO_HSTS]],
    // PUBLIC_URL's own host name sends the header, whatever the port.
    ['https://app.test:28443', ['https://app.test:28443']],
  ])('is one line in the log at the start: %s', async (PAGES_URL, [to, ...does]) => {
    const line = [`PAGES_URL sends people to ${to} to sign in`, ...does].join('; ');
    expect(await logged({ PAGES_URL })).toEqual([line]);
  });

  it('is one line too on a server with no provider, where it does nothing', async () => {
    for (const PAGES_URL of ['https://pages.test', 'http://ops:hunter2@pages.test:81/x']) {
      expect(await logged({ PAGES_URL, OIDC_ISSUER: '' })).toEqual([
        'PAGES_URL sends nobody anywhere here: with no sign-in provider (OIDC_ISSUER) people come in by links, which are on PUBLIC_URL',
      ]);
    }
  });

  it('is no line where it is right, or not set', async () => {
    for (const PAGES_URL of ['https://pages.test', 'https://Pages.test:443/']) {
      expect(await logged({ PAGES_URL })).toEqual([]);
    }
    for (const OIDC_ISSUER of ['https://issuer.test/', '']) {
      expect(await logged({ OIDC_ISSUER })).toEqual([]);
    }
  });
});

describe('the pages the server has of its own', () => {
  const heading = async (served: ReturnType<typeof app>, path: string) => {
    const response = await served.request(path, { headers: PAGE });
    const body = await response.text();
    expect([path, body.includes(SAYS)]).toEqual([path, false]);
    return [path, response.status, /<h1>([^<]*)<\/h1>/.exec(body)?.[1]];
  };
  const SCREENS = ['people', 'rules', 'decide', 'keys', 'status', 'settings'];

  it('still open where a provider signs people in', async () => {
    const served = app();
    for (const [path, status, title] of [
      ['/admin', 200, 'Sign in'],
      ...SCREENS.map((screen) => [`/admin/${screen}?workspace=kenso`, 200, 'Sign in']),
      ['/admin/nothing', 404, 'This did not work'],
      ['/signin?return=/admin', 503, 'Sign in'], // no client id in these settings
      ['/auth/callback?code=x&state=y', 400, 'Could not sign in'],
    ] as [string, number, string][]) {
      expect(await heading(served, path)).toEqual([path, status, title]);
    }
  });

  it('still open where links sign people in: page, decide and connect links, and an app that asks', async () => {
    const served = app({ OIDC_ISSUER: '' });
    const secret = 'A'.repeat(43);
    for (const [path, status, title] of [
      ['/admin', 200, 'Sign in'],
      ...SCREENS.map((screen) => [`/admin/${screen}?workspace=kenso`, 200, 'Sign in']),
      ['/signin', 200, 'Sign in'],
      [`/admin/enter/${secret}`, 200, 'Sign in to One Brain'],
      [`/admin/enter/decide/${secret}`, 200, 'Sign in to One Brain'],
      ['/join', 200, 'Connect your machine'],
      ['/oauth/authorize', 200, 'Sign in first'],
    ] as [string, number, string][]) {
      expect(await heading(served, path)).toEqual([path, status, title]);
    }
  });

  it('answers a link of the other kind of server as any unknown address', async () => {
    const served = app();
    const unknown = await (await served.request('/kenso/home', { headers: PAGE })).text();
    for (const path of ['/join', '/oauth/authorize']) {
      const response = await served.request(path, { headers: PAGE });
      expect([path, response.status, await response.text()]).toEqual([path, 404, unknown]);
    }
  });
});

describe("the desktop app's update feed", () => {
  it('is served as before, and a file that is not there is no page', async () => {
    const DOWNLOADS_DIR = mkdtempSync(join(tmpdir(), 'onebrain-downloads-'));
    mkdirSync(join(DOWNLOADS_DIR, 'desktop'));
    writeFileSync(join(DOWNLOADS_DIR, 'desktop', 'latest.json'), '{"version":"0.1.1"}');
    const served = app({ DOWNLOADS_DIR });
    for (const headers of [PAGE, ...PROGRAMS]) {
      const feed = await served.request('/downloads/desktop/latest.json', { headers });
      expect([feed.status, await feed.json()]).toEqual([200, { version: '0.1.1' }]);
      const missing = await served.request('/downloads/desktop/gone.dmg', { headers });
      expect([missing.status, await missing.json()]).toEqual([
        404,
        { error: { code: 'not_found', message: 'No such file' } },
      ]);
    }
  });
});

describe("a WEB_DIST left in a server's settings", () => {
  it('stops nothing and brings nothing back', async () => {
    const WEB_DIST = mkdtempSync(join(tmpdir(), 'onebrain-web-'));
    writeFileSync(join(WEB_DIST, 'index.html'), '<!doctype html><title>The web app</title>');
    writeFileSync(join(WEB_DIST, 'app-icon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
    for (const left of [WEB_DIST, join(WEB_DIST, 'nowhere')]) {
      const served = app({ WEB_DIST: left });
      expect((await served.request('/', { headers: PAGE })).headers.get('location')).toBe('/admin');
      const old = await served.request('/kenso/home', { headers: PAGE });
      expect(await old.text()).toContain(SAYS);
      await expectNotFound(await served.request('/app-icon.svg'));
      // Sign-in stays the server's own.
      const callback = await served.request('/auth/callback?code=x&state=y', { headers: PAGE });
      expect(callback.status).toBe(400);
    }
  });
});
