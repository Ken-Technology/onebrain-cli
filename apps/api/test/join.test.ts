// DEV-32631: built-in sign-in over HTTP, on a server with no issuer: from an empty database, the
// server's command prints both links, POST /v1/join gives a machine its key, and /admin/enter
// opens the admin page's session. Then the same routes on a server that has an issuer. Requests
// are made in process, each from an address of its own unless a test says otherwise.
import { readFileSync } from 'node:fs';
import type { Ctx } from '@onebrain/domain';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { inviteLink } from '../../../packages/domain/src/invite-link.ts';
import { createApp, MAX_BODY_BYTES } from '../src/app.ts';
import { createOidcIdentityProvider } from '../src/auth.ts';
import { SESSION_COOKIE, SESSION_HEADER } from '../src/routes/session.ts';
import { type Stack, startStack } from './acceptance/helpers.ts';

const ORIGIN = 'https://brain.test';
const GONE = {
  error: {
    code: 'invite_not_valid',
    message: 'This invite link does not work any more. Ask for a new one.',
  },
};
const NO_ROUTE = { error: { code: 'not_found', message: 'No such route' } };

let stack: Stack;
let app: ReturnType<typeof createApp>; // no issuer
let issuerApp: ReturnType<typeof createApp>;
let env: Ctx['env'];
let address = 0;

type Sent = {
  headers?: Record<string, string>;
  body?: unknown;
  form?: Record<string, string>;
  raw?: string;
  signal?: AbortSignal;
};
function send(
  method: string,
  path: string,
  { headers, body, form, raw, signal }: Sent = {},
  to = app,
) {
  address += 1;
  return Promise.resolve(
    to.request(`${ORIGIN}${path}`, {
      method,
      headers: {
        'CF-Connecting-IP': `10.1.${address >> 8}.${address & 255}`,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
        ...headers,
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      ...(form ? { body: new URLSearchParams(form) } : {}),
      ...(raw === undefined ? {} : { body: raw }),
      ...(signal ? { signal } : {}),
    }),
  );
}
const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
const link = (email: string, kind: 'connect' | 'page') =>
  inviteLink({ databaseUrl: stack.adminUrl, env, workspace: 'kenso', email, kind });
const connectSecret = async (email = 'owner@test') =>
  new URL(await link(email, 'connect')).hash.slice(1);
const joinWith = (secret: string, machine = 'mac', headers = {}) =>
  send('POST', '/v1/join', { body: { secret, machine }, headers });
/** What a browser sends with the page's form: no-referrer makes its Origin null. */
const FORM = { Origin: 'null', 'Sec-Fetch-Site': 'same-origin' };
const enterWith = (secret: string, headers: Record<string, string> = FORM) =>
  send('POST', '/admin/enter', { form: { secret }, headers });

beforeAll(async () => {
  stack = await startStack();
  await stack.bootstrap('Kenso', 'owner@test', 'kenso');
  const ctx = stack.ctx as Ctx;
  const { OIDC_ISSUER: _issuer, OIDC_AUDIENCE: _audience, ...rest } = ctx.env;
  env = { ...rest, PUBLIC_URL: ORIGIN };
  app = createApp({ ctx: { ...ctx, env, identity: createOidcIdentityProvider(env) } });
  issuerApp = createApp({ ctx });
});
afterAll(() => stack?.stop());

describe('POST /v1/join', () => {
  it("turns the command's link into a key that searches, once", async () => {
    const url = await link('owner@test', 'connect');
    expect(url).toMatch(/^https:\/\/brain\.test\/join#[A-Za-z0-9_-]{43}$/);
    const secret = new URL(url).hash.slice(1);
    const joined = await joinWith(secret);
    expect(joined.status).toBe(200);
    expect(joined.headers.get('cache-control')).toBe('no-store');
    const device = (await joined.json()) as { key: string };
    expect(device).toEqual({
      url: ORIGIN,
      workspace: 'kenso',
      key: expect.stringMatching(/^ob_/),
      agentId: expect.any(String),
      person: { name: 'owner' },
    });
    const found = await send('POST', '/v1/workspaces/kenso/search', {
      headers: bearer(device.key),
      body: { query: 'renewal' },
    });
    expect(found.status).toBe(200);
    const again = await joinWith(secret);
    expect([again.status, await again.json()]).toEqual([404, GONE]);
  });

  it('answers every link that does not work alike', async () => {
    const [used, ended, revoked] = [
      await connectSecret(),
      await connectSecret(),
      await connectSecret(),
    ];
    expect((await joinWith(used)).status).toBe(200);
    const hashed = (secret: string) => stack.adminSql`encode(sha256(${secret}::bytea), 'hex')`;
    await stack.adminSql`
      update invites set expires_at = now() where secret_hash = ${hashed(ended)}`;
    await stack.adminSql`
      update invites set revoked_at = now() where secret_hash = ${hashed(revoked)}`;
    const page = (await link('owner@test', 'page')).split('/').at(-1) as string;
    const answers = [];
    for (const secret of [used, ended, revoked, page, 'A'.repeat(43), '', 'not a secret\u0000']) {
      const response = await joinWith(secret);
      answers.push([response.status, await response.text(), [...response.headers.keys()].sort()]);
    }
    expect(JSON.parse(answers[0]?.[1] as string)).toEqual(GONE);
    expect(answers[0]?.[0]).toBe(404);
    expect(new Set(answers.map((answer) => JSON.stringify(answer))).size).toBe(1);
  });

  it('takes 10 tries a minute from one address', async () => {
    const from = (ip: string) => joinWith('A'.repeat(43), 'mac', { 'CF-Connecting-IP': ip });
    const statuses = [];
    for (let n = 0; n < 11; n += 1) statuses.push((await from('192.0.2.1')).status);
    expect(statuses).toEqual([...new Array(10).fill(404), 429]);
    const refused = await from('192.0.2.1');
    expect(Number(refused.headers.get('retry-after'))).toBeGreaterThan(0);
    expect((await from('192.0.2.2')).status).toBe(404);
  });
});

describe('/v1/device', () => {
  it('tells a device key about itself, and revokes it', async () => {
    const { key, agentId } = (await (await joinWith(await connectSecret(), 'desk')).json()) as {
      key: string;
      agentId: string;
    };
    const about = await send('GET', '/v1/device', { headers: bearer(key) });
    const cli = new URL('../../cli/package.json', import.meta.url);
    expect([about.status, await about.json()]).toEqual([
      200,
      {
        workspace: 'kenso',
        agent: { id: agentId, name: 'owner@desk' },
        person: { name: 'owner' },
        cliVersion: JSON.parse(readFileSync(cli, 'utf8')).version,
      },
    ]);
    const asked = await send('POST', '/v1/device', {
      headers: bearer(key),
      body: { machine: 'x' },
    });
    expect(asked.status).toBe(403); // an agent makes no other key, not an admin's either
    expect((await send('DELETE', '/v1/device', { headers: bearer(key) })).status).toBe(204);
    expect((await send('GET', '/v1/device', { headers: bearer(key) })).status).toBe(401);
  });

  it('gives a person signed in at the issuer a key for their current workspace', async () => {
    for (const client of [undefined, null]) {
      const token = await stack.token('owner@test', client === null ? { client } : {});
      const body = { machine: 'work' };
      const made = await send('POST', '/v1/device', { headers: bearer(token), body }, issuerApp);
      expect(made.status).toBe(201);
      const { key } = (await made.json()) as { key: string };
      const me = await send('GET', '/v1/device', { headers: bearer(key) }, issuerApp);
      expect(await me.json()).toMatchObject({ person: { name: 'owner' }, workspace: 'kenso' });
      const asked = await send('POST', '/v1/device', { headers: bearer(key), body }, issuerApp);
      expect(asked.status).toBe(403);
    }
  });
});

describe('/admin/enter', () => {
  const HEADERS = {
    'cache-control': 'no-store, no-transform',
    'referrer-policy': 'no-referrer',
    'x-content-type-options': 'nosniff',
    'cross-origin-opener-policy': 'same-origin',
    'strict-transport-security': 'max-age=15552000',
    'content-security-policy': expect.stringMatching(/default-src 'none'.*frame-ancestors 'none'/),
  };

  it("shows one button and uses nothing up, then opens the admin's session once", async () => {
    const url = await link('owner@test', 'page');
    expect(url).toMatch(/^https:\/\/brain\.test\/admin\/enter\/[A-Za-z0-9_-]{43}$/);
    const { pathname } = new URL(url);
    const secret = pathname.split('/').at(-1) as string;
    for (const method of ['GET', 'HEAD', 'GET']) {
      const shown = await send(method, pathname);
      expect(shown.status).toBe(200);
      expect(Object.fromEntries(shown.headers)).toMatchObject(HEADERS);
      const html = await shown.text();
      if (method === 'GET') expect(html.match(/<button/g)).toHaveLength(1);
      expect(html).not.toContain('<script');
    }
    const entered = await enterWith(secret);
    expect([entered.status, entered.headers.get('location')]).toEqual([303, '/admin']);
    expect(Object.fromEntries(entered.headers)).toMatchObject(HEADERS);
    const cookie = entered.headers.get('set-cookie') as string;
    expect(cookie).toMatch(
      new RegExp(
        `^${SESSION_COOKIE}=[A-Za-z0-9_-]{43}; Max-Age=\\d+; Path=/; HttpOnly; Secure; SameSite=Strict$`,
      ),
    );
    // The same cookie as the web app's: an exchange answers who the person is.
    const exchanged = await send('POST', '/v1/session/exchange', {
      headers: { Cookie: cookie.split(';')[0] as string, Origin: ORIGIN, [SESSION_HEADER]: '1' },
    });
    const session = (await exchanged.json()) as { token: string; me: unknown };
    expect(session.me).toMatchObject({ principal: { email: 'owner@test' } });
    const members = await send('GET', '/v1/workspaces/kenso/members', {
      headers: bearer(session.token),
    });
    expect(members.status).toBe(200);
    // The person on the page may have a key for a machine too.
    const made = await send('POST', '/v1/device', {
      headers: bearer(session.token),
      body: { machine: 'page' },
    });
    expect(made.status).toBe(201);
    const again = await enterWith(secret);
    expect(again.status).toBe(404);
    expect(again.headers.get('set-cookie')).toBeNull();
    expect(Object.fromEntries(again.headers)).toMatchObject(HEADERS);
    expect(await again.text()).toContain(GONE.error.message);
  });

  it('never writes what a link holds into its page unless it has the shape of a secret', async () => {
    const shown = await send('GET', `/admin/enter/${encodeURIComponent('"><script>x</script>')}`);
    expect(shown.status).toBe(200);
    expect(await shown.text()).not.toMatch(/<script|&lt;script/);
  });

  it("takes the button's post from its own page only, 10 a minute from one address", async () => {
    const secret = (await link('owner@test', 'page')).split('/').at(-1) as string;
    for (const headers of [
      {},
      { Origin: 'https://evil.test' },
      { Origin: 'null' },
      { Origin: 'null', 'Sec-Fetch-Site': 'cross-site' },
      { Origin: ORIGIN, 'Sec-Fetch-Site': 'same-site' },
    ]) {
      expect((await enterWith(secret, headers as Record<string, string>)).status).toBe(403);
    }
    const from = { ...FORM, 'CF-Connecting-IP': '192.0.2.9' };
    const statuses = [];
    for (let n = 0; n < 11; n += 1) statuses.push((await enterWith('x', from)).status);
    expect(statuses).toEqual([...new Array(10).fill(404), 429]);
    // A browser that sends no Sec-Fetch-Site names its Origin.
    expect((await enterWith(secret, { Origin: ORIGIN })).status).toBe(303);
  });

  it('answers a body that is no form as a link that does not work, with no error line', async () => {
    const secret = (await link('owner@test', 'page')).split('/').at(-1) as string;
    const dead = await enterWith('A'.repeat(43));
    const expected = [dead.status, await dead.text(), [...dead.headers]];
    expect(expected[0]).toBe(404);
    const failed = vi.spyOn(console, 'error').mockImplementation(() => {});
    const printed = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      for (const [type, raw] of [
        ['multipart/form-data', `secret=${secret}`], // names no boundary
        ['multipart/form-data; boundary=x', `--x\r\nsecret=${secret}`],
        ['application/json', JSON.stringify({ secret })],
      ] as const) {
        const sent = { headers: { ...FORM, 'Content-Type': type }, raw };
        const answer = await send('POST', '/admin/enter', sent);
        expect([type, answer.status, await answer.text(), [...answer.headers]]).toEqual([
          type,
          ...expected,
        ]);
      }
      expect([...failed.mock.calls, ...printed.mock.calls]).toEqual([]);
    } finally {
      failed.mockRestore();
      printed.mockRestore();
    }
    expect((await enterWith(secret)).status).toBe(303); // none of them used it up
  });

  it('takes no body over 16 MB, and presses only in a slot of the gate', async () => {
    const secret = (await link('owner@test', 'page')).split('/').at(-1) as string;
    const form = { secret, more: 'a'.repeat(MAX_BODY_BYTES) };
    const tooLarge = await send('POST', '/admin/enter', { form, headers: FORM });
    expect(tooLarge.status).toBe(413);
    // The gate alone looks whether the client left, and then runs nothing (gate.ts): 499.
    const signal = AbortSignal.abort();
    const left = await send('POST', '/admin/enter', { form: { secret }, headers: FORM, signal });
    expect(left.status).toBe(499);
    expect((await enterWith(secret)).status).toBe(303); // neither used it up
  });
});

describe('the sign-in document', () => {
  it('names this server when there is no issuer', async () => {
    for (const path of ['', '/mcp']) {
      const response = await send('GET', `/.well-known/oauth-protected-resource${path}`);
      const document = (await response.json()) as object;
      expect(document).toMatchObject({
        resource: `${ORIGIN}/mcp`,
        authorization_servers: [ORIGIN],
      });
    }
  });
});

describe('a server with an issuer', () => {
  it('answers /v1/join and page links as unknown routes, whatever they are sent', async () => {
    const secret = await connectSecret();
    const page = (await link('owner@test', 'page')).split('/').at(-1) as string;
    for (const [method, path, sent] of [
      ['POST', '/v1/join', { body: { secret, machine: 'mac' } }],
      ['POST', '/v1/join', { body: { nothing: true } }],
    ] as [string, string, Sent][]) {
      const response = await send(method, path, sent, issuerApp);
      expect([path, response.status, await response.json()]).toEqual([path, 404, NO_ROUTE]);
    }
    // Under /admin an unknown route answers a page (admin/index.ts), and these answer that page.
    const unknown = await send('GET', '/admin/nothing', {}, issuerApp);
    const nothing = await unknown.text();
    expect([unknown.status, nothing]).toEqual([
      404,
      expect.stringContaining('There is no such page'),
    ]);
    for (const [method, path, sent] of [
      ['GET', `/admin/enter/${page}`, { headers: { Accept: 'text/html' } }],
      ['POST', '/admin/enter', { form: { secret: page }, headers: FORM }],
      ['GET', `/admin/enter/decide/${page}`, { headers: { Accept: 'text/html' } }],
      ['POST', '/admin/enter', { form: { kind: 'decide', secret: page }, headers: FORM }],
    ] as [string, string, Sent][]) {
      const response = await send(method, path, sent, issuerApp);
      expect([path, response.status, await response.text()]).toEqual([path, 404, nothing]);
      expect(response.headers.get('set-cookie')).toBeNull();
    }
    expect((await joinWith(secret)).status).toBe(200); // neither link was used up
    expect((await enterWith(page)).status).toBe(303);
  });

  it("answers a page link's address as any unknown one", async () => {
    const page = (await link('owner@test', 'page')).split('/').at(-1) as string;
    const large = { form: { secret: page, more: 'a'.repeat(MAX_BODY_BYTES) }, headers: FORM };
    for (const [method, rest, sent] of [
      ['GET', `/${page}`, { headers: { Accept: 'text/html' } }],
      ['GET', `/${page}`, {}],
      ['HEAD', `/${page}`, { headers: { Accept: 'text/html' } }],
      ['POST', `/${page}`, { form: { secret: page }, headers: FORM }],
      ['GET', '', { headers: { Accept: 'text/html' } }],
      ['POST', '', { form: { secret: page }, headers: FORM }],
      ['POST', '', { form: { secret: page } }],
      ['POST', '', large],
    ] as [string, string, Sent][]) {
      const answer = async (path: string) => {
        const response = await send(method, path + rest, sent, issuerApp);
        return [method, rest, response.status, await response.text(), [...response.headers]];
      };
      expect(await answer('/admin/enter')).toEqual(await answer('/admin/nothing'));
    }
    const shown = await send(
      'GET',
      `/admin/enter/${page}`,
      { headers: { Accept: 'text/html' } },
      issuerApp,
    );
    // The admin page's own 404, not the page for old addresses (web.ts).
    expect([shown.status, await shown.text()]).toEqual([
      404,
      expect.stringContaining('There is no such page'),
    ]);
  });

  it('ends the session a page link started, and its bearer, with the answer of an ended one', async () => {
    // An admin no issuer has signed in: the owner has the issuer's subject from a test above.
    const [lee] = await stack.adminSql`
      insert into principals (kind, display_name, email) values ('user', 'lee', 'lee@test')
      returning id`;
    await stack.adminSql`
      insert into workspace_members (workspace_id, principal_id, role)
      select id, ${lee?.id}, 'admin' from workspaces where slug = 'kenso'`;
    const page = (await link('lee@test', 'page')).split('/').at(-1) as string;
    const cookie = (await enterWith(page)).headers.get('set-cookie')?.split(';')[0] as string;
    const exchange = (Cookie: string, to: typeof app) =>
      send(
        'POST',
        '/v1/session/exchange',
        { headers: { Cookie, Origin: ORIGIN, [SESSION_HEADER]: '1' } },
        to,
      );
    const members = (token: string, to: typeof app) =>
      send('GET', '/v1/workspaces/kenso/members', { headers: bearer(token) }, to);
    const all = async (response: Response) => [
      response.status,
      await response.text(),
      [...response.headers],
    ];
    const { token } = (await (await exchange(cookie, app)).json()) as { token: string };
    expect((await members(token, app)).status).toBe(200);
    const never = 'A'.repeat(43);
    const refused = await all(await exchange(cookie, issuerApp));
    expect(refused[0]).toBe(401);
    expect(refused).toEqual(await all(await exchange(`${SESSION_COOKIE}=${never}`, issuerApp)));
    const shut = await all(await members(token, issuerApp));
    expect(shut[0]).toBe(401);
    expect(shut).toEqual(await all(await members(`obw_${never}`, issuerApp)));
  });
});
