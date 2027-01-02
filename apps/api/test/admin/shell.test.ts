// The admin page's shell: who gets in, the form protection, the headers and the frame every screen
// shares, on the real sign-in and a real database. Requests are made in process, so a test sets the
// Origin and the cookie a browser would.
import { type Ctx, DomainError } from '@onebrain/domain';
import { html } from 'hono/html';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { screens } from '../../src/admin/index.ts';
import { type AdminScreen, form, table } from '../../src/admin/page.ts';
import { createApp, MAX_BODY_BYTES } from '../../src/app.ts';
import { GATE_RETRY_SECONDS } from '../../src/gate.ts';
import { SESSION_COOKIE, SESSION_HEADER } from '../../src/routes/session.ts';
import { type Stack, startStack } from '../acceptance/helpers.ts';

const ORIGIN = 'https://app.onebrain.test';
const PATHS = ['people', 'rules', 'decide', 'keys', 'status', 'settings'];
const EVIL = '<script>alert(1)</script>';
const CSP =
  "default-src 'none'; style-src 'self'; img-src 'self' data: https://avatars.githubusercontent.com; font-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";
const ONLY_ADMINS = 'Only an admin of this team can open this page';
/** What a browser sends with a form of our own page. */
const OWN = { Origin: ORIGIN, 'Sec-Fetch-Site': 'same-origin' };

let stack: Stack;
let app: ReturnType<typeof createApp>;
let owner: string; // the session cookie of the admin of kenso and of a workspace named EVIL
let solo: string; // of a person who is an admin of kenso and in no other workspace
let member: string; // of an editor of kenso
let agentKey: string;
let ran: string[] = []; // the values the test form's action was called with
let hold: Promise<void> | undefined; // what the action waits for when the name is "slow"

// The test's own forms, on the status screen: each task that fills a screen adds its own like this.
const status = screens.find((screen) => screen.path === 'status') as AdminScreen;
const before = { ...status };
const withForms: Pick<AdminScreen, 'render' | 'actions'> = {
  render: async (c) => html`
    ${form(
      c,
      'try',
      html`<label for="name">Name</label>
        <input id="name" name="name" value="${String(c.refused?.form.get('name') ?? '')}">
        <button>Try</button>`,
    )}
    ${table({ caption: 'Tried', heads: ['Name'], rows: [], empty: 'None yet' })}
    ${table({ caption: 'Kept', heads: ['Name', ''], rows: [[html`Ana`, html`<button>Remove</button>`]], empty: '' })}`,
  actions: {
    'status/try': async (_c, sent) => {
      const name = String(sent.get('name'));
      ran.push(name);
      if (name === 'taken') throw new DomainError('conflict', 'That name is taken: pick another.');
      if (name === 'broken') throw new Error(`secret detail ${name}`);
      if (name === 'slow') await hold;
      if (name === 'key') return { message: 'Copy it now', show: html`<code>${EVIL}</code>` };
      return { message: `Added ${name}` };
    },
  },
};

const cookieOf = (value: string) => ({ Cookie: `${SESSION_COOKIE}=${value}` });
const get = (path: string, headers: Record<string, string> = {}, on = app) =>
  Promise.resolve(on.request(`${ORIGIN}${path}`, { headers }));
const post = (
  path: string,
  fields: Record<string, string>,
  headers: Record<string, string>,
  on = app,
) =>
  Promise.resolve(
    on.request(`${ORIGIN}${path}`, {
      method: 'POST',
      headers,
      body: new URLSearchParams(fields),
    }),
  );

/** The app with other settings, on the same database. */
const appWith = (settings: Partial<Ctx['env']>) => {
  const ctx = stack.ctx as Ctx;
  return createApp({ ctx: { ...ctx, env: { ...ctx.env, ...settings } } });
};

async function start(email: string): Promise<string> {
  const response = await app.request(`${ORIGIN}/v1/session`, {
    method: 'POST',
    headers: {
      ...OWN,
      [SESSION_HEADER]: '1',
      Authorization: `Bearer ${await stack.token(email)}`,
    },
  });
  expect(response.status).toBe(204);
  return /=([^;]+)/.exec(response.headers.get('set-cookie') ?? '')?.[1] as string;
}

/** The page "Sign in", which leads back to the page asked for, `again`, and shows nothing of the team. */
async function expectSignIn(response: Response, again: string): Promise<void> {
  expect(response.status).toBe(200);
  const page = await response.text();
  expect(page).toContain('<h1>Sign in</h1>');
  const signIn = /href="(\/signin\?[^"]+)">Sign in</.exec(page)?.[1] as string;
  expect(new URL(signIn, ORIGIN).searchParams.get('return')).toBe(again);
  expect(page).toContain(`href="${again}"`);
  expect(page).not.toMatch(/kenso/i);
}

/** The refusal of everyone who is no admin: it never says whether the workspace exists. */
async function expectOnlyAdmins(response: Response): Promise<string> {
  expect(response.status).toBe(403);
  const page = await response.text();
  expect(page).toContain(ONLY_ADMINS);
  expect(page).not.toMatch(/kenso|nowhere|<nav|<a href="\/admin/i);
  return page;
}

beforeAll(async () => {
  stack = await startStack();
  await stack.bootstrap('Kenso', 'owner@test', 'kenso');
  app = createApp({ ctx: stack.ctx as Ctx });
  const token = await stack.token('owner@test');
  const api = stack.api(token);
  const path = { workspace: 'kenso' };
  for (const [email, role] of [
    ['solo@test', 'admin'],
    ['member@test', 'editor'],
  ] as const) {
    const added = await api.POST('/v1/workspaces/{workspace}/members', {
      params: { path },
      body: { email, role },
    });
    expect(added.response.status).toBe(201);
  }
  const me = await api.GET('/v1/me');
  const made = await api.POST('/v1/organizations/{organization}/workspaces', {
    params: { path: { organization: me.data?.organizations[0]?.id as string } },
    body: { slug: 'second', name: EVIL },
  });
  expect(made.response.status).toBe(201);
  const agent = await api.POST('/v1/workspaces/{workspace}/agents', {
    params: { path },
    body: { name: 'robot' },
  });
  expect(agent.response.status).toBe(201);
  const key = await api.POST('/v1/workspaces/{workspace}/agents/{id}/keys', {
    params: { path: { ...path, id: agent.data?.id as string } },
    body: { scopes: ['read', 'write', 'remember'] },
  });
  expect(key.response.status).toBe(201);
  agentKey = key.data?.key as string;
  [owner, solo, member] = [
    await start('owner@test'),
    await start('solo@test'),
    await start('member@test'),
  ];
});
afterAll(async () => {
  Object.assign(status, { actions: undefined }, before);
  await stack?.stop();
});

/** The button for the light or the dark colors, in its form, as every screen has it. */
const COLORS =
  '<form method="post"><button class="to-light" formaction="/admin/theme/light">Light colors</button><button class="to-dark" formaction="/admin/theme/dark">Dark colors</button></form>';

describe('the screens', () => {
  it('answers a full page with the same navigation for an admin, and no script', async () => {
    expect(screens.map((screen) => screen.path)).toEqual(PATHS);
    for (const { path, title } of screens) {
      const response = await get(`/admin/${path}`, cookieOf(solo));
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toBe('text/html; charset=UTF-8');
      expect(response.headers.get('cache-control')).toBe('no-store, no-transform');
      expect(response.headers.get('content-security-policy')).toBe(CSP);
      const page = await response.text();
      expect(page).toMatch(/^<!doctype html>/);
      expect(page).toContain(`<h1>${title}</h1>`);
      expect(page).toContain('Kenso');
      for (const other of PATHS) {
        expect(page).toContain(`href="/admin/${other}?workspace=kenso"`);
      }
      expect(page.match(/aria-current="page"/g)).toHaveLength(1);
      expect(page).not.toMatch(/<script|\sstyle=|\son\w+=/i);
    }
  });

  it('leads /admin to the people, and who is no admin to the one page they have', async () => {
    const leads = async (cookie: string, query = '') => {
      const response = await get(`/admin${query}`, cookieOf(cookie));
      return [response.status, response.headers.get('location')];
    };
    expect(await leads(solo)).toEqual([302, '/admin/people']);
    expect(await leads(owner)).toEqual([302, '/admin/people']); // of two teams: it asks which
    expect(await leads(solo, '?workspace=kenso&x=1')).toEqual([
      302,
      '/admin/people?workspace=kenso',
    ]);
    expect(await leads(member)).toEqual([302, '/admin/decide']);
    expect(await leads(member, '?workspace=kenso')).toEqual([302, '/admin/decide?workspace=kenso']);
    await expectSignIn(await get('/admin?workspace=second'), '/admin?workspace=second');
  });

  it('answers a path it does not know as a page of its own, not the one for old addresses', async () => {
    const headers = { ...cookieOf(solo), Accept: 'text/html' };
    const old = await (await get('/people', headers)).text();
    expect(old).toContain('One Brain works inside your agents now.');
    expect(old).not.toMatch(/kenso|solo/i); // it does not look at who asks
    const response = await get('/admin/nothing', headers);
    expect(response.status).toBe(404);
    const unknown = await response.text();
    expect(unknown).toContain('There is no such page');
    expect(unknown).toContain('href="/admin"');
    expect(response.headers.get('content-security-policy')).toBe(CSP);
  });

  it('serves one stylesheet a browser may keep, dark for whoever picked nothing', async () => {
    const response = await get('/admin/style.css');
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/css; charset=utf-8');
    expect(response.headers.get('cache-control')).toBe('public, max-age=3600');
    const css = await response.text();
    expect(css).toContain('color-scheme: dark;');
    expect(css).not.toContain('prefers-color-scheme');
    // The light colors come after it, by the person's cookie, so nothing on the way may keep them.
    const theme = async (headers = {}) => {
      const answer = await get('/admin/theme-style.css', headers);
      expect(answer.headers.get('content-type')).toBe('text/css; charset=utf-8');
      expect(answer.headers.get('cache-control')).toBe('no-store, no-transform');
      return answer.text();
    };
    expect(await theme()).toBe('');
    expect(await theme({ Cookie: '__Host-ob_admin_theme=dark' })).toBe('');
    expect(await theme({ Cookie: 'ob_admin_theme=light' })).toBe('');
    const picked = '__Host-ob_admin_theme=light';
    expect(await theme({ Cookie: picked })).toContain('color-scheme: light;');
    // Whoever asks gets the same: it looks at no session.
    for (const session of [solo, member, agentKey, 'nonsense']) {
      const { Cookie } = cookieOf(session);
      expect(await theme({ Cookie })).toBe('');
      expect(await theme({ Cookie: `${Cookie}; ${picked}` })).toBe(await theme({ Cookie: picked }));
    }
    const page = await (await get('/admin/keys', cookieOf(solo))).text();
    expect(page).toMatch(
      /style\.css\?v=\w{12}">\n<link rel="stylesheet" href="\/admin\/theme-style\.css">/,
    );
  });

  it('has the button for the colors on every screen, for whoever opens it', async () => {
    for (const path of PATHS) {
      const page = await (await get(`/admin/${path}`, cookieOf(solo))).text();
      expect(page.split(COLORS), path).toHaveLength(2);
    }
    const theirs = await (await get('/admin/decide', cookieOf(member))).text();
    expect(theirs.split(COLORS)).toHaveLength(2);
  });

  it('keeps the colors a person picks, and leads back to the page they were on', async () => {
    const pick = (colors: string, headers: Record<string, string>) =>
      post(`/admin/theme/${colors}`, {}, headers);
    const from = (referer: string) => ({ ...OWN, Referer: referer });
    const light = await pick('light', from(`${ORIGIN}/admin/keys?workspace=kenso`));
    expect([light.status, light.headers.get('location')]).toEqual([
      303,
      '/admin/keys?workspace=kenso',
    ]);
    expect(light.headers.get('set-cookie')).toBe(
      '__Host-ob_admin_theme=light; Max-Age=31536000; Path=/; HttpOnly; Secure; SameSite=Strict',
    );
    // An address that is no page of the admin page leads to /admin.
    const other = await pick('dark', from(`${ORIGIN}//evil.test/admin/`));
    expect(other.headers.get('set-cookie')).toContain('__Host-ob_admin_theme=dark;');
    expect(other.headers.get('location')).toBe('/admin');
    expect((await pick('light', OWN)).headers.get('location')).toBe('/admin');
    // The same with any session or none: it sets this one cookie and says nothing of the team.
    for (const session of [solo, member, agentKey, 'nonsense']) {
      const same = await pick('dark', { ...OWN, ...cookieOf(session) });
      expect([same.status, same.headers.get('location'), await same.text()]).toEqual([
        303,
        '/admin',
        '',
      ]);
      expect(same.headers.getSetCookie()).toEqual([other.headers.get('set-cookie')]);
    }
    const none = await pick('blue', OWN);
    expect([none.status, none.headers.get('set-cookie')]).toEqual([404, null]);
    // Another site cannot press the button.
    const foreign = await pick('light', { Origin: 'https://evil.test' });
    expect([foreign.status, foreign.headers.get('set-cookie')]).toEqual([403, null]);
  });

  it('serves its own fonts, for a year, and nothing else beside them', async () => {
    const css = await (await get('/admin/style.css')).text();
    const named = [...css.matchAll(/url\("([^"]+)"\)/g)].map((match) => match[1] as string);
    expect(named).toHaveLength(6);
    for (const path of named) {
      const font = await get(path);
      expect([font.status, font.headers.get('content-type')], path).toEqual([200, 'font/woff2']);
      expect(font.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
      expect(font.headers.get('content-security-policy')).toBe(CSP);
    }
    for (const path of ['/admin/fonts/OFL-inter.txt', '/admin/fonts/..%2Findex.ts']) {
      expect((await get(path)).status, path).toBe(404);
    }
  });
});

describe('who gets in', () => {
  it('shows "Sign in", with a way to try again, without a session or with an old one', async () => {
    const again = '/admin/keys?workspace=second';
    const dead = await start('solo@test');
    await stack.adminSql`update web_sessions set revoked_at = now()
      where token_hash = encode(sha256(${dead}::bytea), 'hex')`;
    for (const headers of [{}, cookieOf('nonsense'), cookieOf(dead)]) {
      await expectSignIn(await get(again, headers), again);
    }
  });

  it('takes no session sent twice', async () => {
    const twice = { Cookie: `${SESSION_COOKIE}=${solo}; ${SESSION_COOKIE}=${solo}` };
    await expectSignIn(await get('/admin/people', twice), '/admin/people');
  });

  it('never lets an agent key in, as a bearer or as the cookie, nor a person by a bearer', async () => {
    const person = await stack.token('solo@test');
    for (const headers of [
      { Authorization: `Bearer ${agentKey}` },
      cookieOf(agentKey),
      { ...cookieOf(agentKey), Authorization: `Bearer ${agentKey}`, 'X-OneBrain-Via': 'cli' },
      { Authorization: `Bearer ${person}` },
    ]) {
      await expectSignIn(await get('/admin/people', headers), '/admin/people');
    }
  });

  it('answers a member who is no admin 403 and records it, as every refused route', async () => {
    const denied = () => stack.adminSql`
      select detail from audit_events where action = 'access.denied' order by seq desc`;
    const count = (await denied()).length;
    await expectOnlyAdmins(await get('/admin/people', cookieOf(member)));
    const rows = await denied();
    expect(rows).toHaveLength(count + 1);
    expect(rows[0]?.detail).toEqual({ method: 'GET', route: '/admin/people', code: 'forbidden' });
  });

  it('answers the same for a workspace of others and for one that is not there', async () => {
    const pages = [];
    for (const slug of ['second', 'nowhere']) {
      const response = await get(`/admin/people?workspace=${slug}`, cookieOf(solo));
      pages.push(await expectOnlyAdmins(response));
    }
    expect(pages[0]).toBe(pages[1]);
  });
});

describe('which workspace', () => {
  it('asks a person with several to pick, then keeps the pick', async () => {
    const picker = await (await get('/admin/rules', cookieOf(owner))).text();
    expect(picker).toContain('href="/admin/rules?workspace=kenso"');
    expect(picker).toContain('href="/admin/rules?workspace=second"');
    const page = await (await get('/admin/rules?workspace=second', cookieOf(owner))).text();
    expect(page).toContain('href="/admin/keys?workspace=second"');
    expect(page).not.toContain('workspace=kenso');
  });

  it('prints a hostile workspace name as text', async () => {
    for (const path of ['/admin/people', '/admin/people?workspace=second']) {
      const page = await (await get(path, cookieOf(owner))).text();
      expect(page).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
      expect(page).not.toContain(EVIL);
    }
    const again = await (await get('/admin/people?workspace="><img src=x>')).text();
    expect(again).not.toContain('<img');
  });
});

describe('the forms', () => {
  beforeAll(() => {
    Object.assign(status, withForms);
    app = createApp({ ctx: stack.ctx as Ctx }); // the routes of the forms are mounted at the start
  });
  const fields = (name: string, workspace = 'kenso') => ({ name, workspace });

  it('posts to its own path, with the workspace in a hidden field', async () => {
    const page = await (await get('/admin/status', cookieOf(solo))).text();
    expect(page).toContain('<form method="post" action="/admin/status/try?workspace=kenso"');
    expect(page).toContain('<input type="hidden" name="workspace" value="kenso">');
    expect(page).toContain('None yet');
  });

  it('names the head of its column on every cell, for the cards a narrow screen shows', async () => {
    const page = await (await get('/admin/status', cookieOf(solo))).text();
    expect(page).toContain('<td data-head="Name">Ana</td>');
    expect(page).toContain('<td data-head=""><button>Remove</button></td>');
  });

  it("keeps the workspace when a form's address is opened again, or its session is over", async () => {
    const path = '/admin/status/try?workspace=second';
    const opened = await get(path, cookieOf(owner));
    expect([opened.status, opened.headers.get('location')]).toEqual([
      302,
      '/admin/status?workspace=second',
    ]);
    await expectSignIn(await post(path, { name: 'Ana' }, OWN), '/admin/status?workspace=second');
    // The address alone is enough, and the form's own field wins over it.
    const headers = { ...OWN, ...cookieOf(owner) };
    const byAddress = await post(path, { name: 'Ana' }, headers);
    expect(byAddress.headers.get('location')).toBe('/admin/status?workspace=second');
    const byField = await post(path, fields('Ana'), headers);
    expect(byField.headers.get('location')).toBe('/admin/status?workspace=kenso');
  });

  it('waits for a request slot as /v1 does, and says when to try again when there is none', async () => {
    const one = appWith({ API_MAX_IN_FLIGHT: 1 });
    const headers = { ...OWN, ...cookieOf(solo) };
    let release = () => {};
    hold = new Promise((resolve) => {
      release = resolve;
    });
    ran = [];
    const slow = post('/admin/status/try', fields('slow'), headers, one);
    await vi.waitFor(() => expect(ran).toEqual(['slow']), 10_000); // it has the one slot
    const busy = await get('/admin/status', cookieOf(solo), one);
    expect(busy.status).toBe(503);
    expect(busy.headers.get('retry-after')).toBe(String(GATE_RETRY_SECONDS));
    expect(busy.headers.get('content-security-policy')).toBe(CSP);
    release();
    expect((await slow).status).toBe(303);
    expect((await get('/admin/status', cookieOf(solo), one)).status).toBe(200);
  });

  it('runs nothing for a form that another page sent', async () => {
    ran = [];
    const refused: Record<string, string>[] = [
      {},
      { Origin: 'null' },
      { Origin: 'https://evil.test' },
      { Origin: 'http://app.onebrain.test' },
      { ...OWN, 'Sec-Fetch-Site': 'cross-site' },
      { ...OWN, 'Sec-Fetch-Site': 'same-site' },
    ];
    for (const headers of refused) {
      const sent = { ...headers, ...cookieOf(solo) };
      const response = await post('/admin/status/try', fields('Ana'), sent);
      expect([headers, response.status]).toEqual([headers, 403]);
      expect(await response.text()).not.toMatch(/kenso/i);
    }
    expect(ran).toEqual([]);
  });

  it('runs nothing for a person who is signed out or no admin', async () => {
    ran = [];
    const out = await post('/admin/status/try', fields('Ana'), OWN);
    await expectSignIn(out, '/admin/status');
    const editor = { ...OWN, ...cookieOf(member) };
    await expectOnlyAdmins(await post('/admin/status/try', fields('Ana'), editor));
    const others = { ...OWN, ...cookieOf(solo) };
    await expectOnlyAdmins(await post('/admin/status/try', fields('Ana', 'second'), others));
    expect(ran).toEqual([]);
  });

  it('goes back to the screen with a message that shows once, and is in no address', async () => {
    const headers = { ...OWN, ...cookieOf(owner) };
    const response = await post('/admin/status/try', fields('<b>Ana</b>', 'second'), headers);
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe('/admin/status?workspace=second');
    const [flash = ''] = response.headers.getSetCookie();
    expect(flash).toMatch(/; Path=\/; HttpOnly; Secure; SameSite=Strict$/);
    const both = { Cookie: `${SESSION_COOKIE}=${owner}; ${flash.split(';')[0]}` };
    const shown = await get('/admin/status?workspace=second', both);
    expect(await shown.text()).toContain('Added &lt;b&gt;Ana&lt;/b&gt;');
    expect(shown.headers.getSetCookie()[0]).toContain('Max-Age=0');
  });

  it('shows a refused form again with what the person typed and why', async () => {
    const headers = { ...OWN, ...cookieOf(solo) };
    const response = await post('/admin/status/try', fields('taken'), headers);
    expect(response.status).toBe(409);
    const page = await response.text();
    expect(page).toContain('That name is taken: pick another.');
    expect(page).toContain('value="taken"');
    expect(page).toContain('aria-current="page"');
    expect(page).not.toContain('/admin/theme/'); // the button would lead away from it
  });

  it('shows what is shown once in the answer itself', async () => {
    const headers = { ...OWN, ...cookieOf(solo) };
    const response = await post('/admin/status/try', fields('key'), headers);
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store, no-transform');
    expect(response.headers.getSetCookie()).toEqual([]);
    const page = await response.text();
    expect(page).toContain('Copy it now');
    expect(page).toContain('<code>&lt;script&gt;alert(1)&lt;/script&gt;</code>');
    expect(page).not.toContain('/admin/theme/'); // the button would lead away from it, for good
  });

  it('answers a fault, and a body that is no form, as a page that names nothing', async () => {
    const headers = { ...OWN, ...cookieOf(solo) };
    const broken = await post('/admin/status/try', fields('broken'), headers);
    expect(broken.status).toBe(500);
    expect(broken.headers.get('content-security-policy')).toBe(CSP);
    const page = await broken.text();
    expect(page).toMatch(/^<!doctype html>/);
    expect(page).not.toContain('secret detail');
    const json = await app.request(`${ORIGIN}/admin/status/try`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(json.status).toBe(400);
  });

  it('refuses a body over the limit, as a page', async () => {
    const response = await app.request(`${ORIGIN}/admin/status/try`, {
      method: 'POST',
      headers: { ...OWN, ...cookieOf(solo), 'Content-Length': String(MAX_BODY_BYTES + 1) },
      body: 'name=x',
    });
    expect(response.status).toBe(413);
    expect(response.headers.get('content-type')).toBe('text/html; charset=UTF-8');
    expect(await response.text()).toContain('The request body is over 16 MB');
  });
});

describe('every answer', () => {
  it('carries the headers, whoever asks', async () => {
    const cases: [path: string, headers: Record<string, string>][] = [
      ['/admin', {}],
      ['/admin/people', {}],
      ['/admin/people', cookieOf(solo)],
      ['/admin/people', cookieOf(owner)],
      ['/admin/people', cookieOf(member)],
      ['/admin/nothing', {}],
    ];
    for (const [path, headers] of cases) {
      const response = await get(path, headers);
      expect(Object.fromEntries(response.headers)).toMatchObject({
        'content-security-policy': CSP,
        'referrer-policy': 'same-origin',
        'cache-control': 'no-store, no-transform',
        'x-content-type-options': 'nosniff',
        'cross-origin-opener-policy': 'same-origin',
      });
      // The test server's address is http with a port: web.ts sends no HSTS there.
      expect(response.headers.get('strict-transport-security')).toBeNull();
    }
    const live = appWith({ PUBLIC_URL: 'https://app.onebrain.test' });
    const response = await get('/admin/people', {}, live);
    expect(response.headers.get('strict-transport-security')).toBe('max-age=15552000');
  });

  it('counts page views of one address, and says when to try again', async () => {
    const limited = appWith({ RATE_LIMIT_SESSION_PER_MINUTE: 2 });
    const from = { ...cookieOf(solo), 'CF-Connecting-IP': '203.0.113.39' };
    const statuses = [];
    for (let n = 0; n < 3; n += 1) {
      statuses.push((await get('/admin/people', from, limited)).status);
    }
    expect(statuses).toEqual([200, 200, 429]);
    const over = await get('/admin/people', from, limited);
    expect(Number(over.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(over.headers.get('content-security-policy')).toBe(CSP);
    // Another site can only make a browser ask without the cookie: that never uses up the count.
    const { Cookie: _, ...bare } = from;
    await expectSignIn(await get('/admin/people', bare, limited), '/admin/people');
    // Counted apart from the web app's own exchange, which its every page load needs.
    const exchange = () =>
      limited.request(`${ORIGIN}/v1/session/exchange`, {
        method: 'POST',
        headers: { ...OWN, ...from, [SESSION_HEADER]: '1' },
      });
    expect((await exchange()).status).toBe(200);
    expect((await exchange()).status).toBe(200);
    expect((await exchange()).status).toBe(429);
  });
});
