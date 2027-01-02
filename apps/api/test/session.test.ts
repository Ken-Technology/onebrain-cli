// The web app's server session (DEV-15110): POST /v1/session, /v1/session/exchange and
// /v1/session/revoke, and the bearer an exchange hands out, on the real sign-in and a real
// database. Requests are made in process, so a test sets the Origin and the cookie a browser would.
import { createHash, randomBytes } from 'node:crypto';
import type { Ctx } from '@onebrain/domain';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.ts';
import { isOwnOrigin, SESSION_COOKIE, SESSION_HEADER } from '../src/routes/session.ts';
import { type Stack, startStack } from './acceptance/helpers.ts';
import { TEST_CLI_CLIENT_ID } from './issuer.ts';

const ORIGIN = 'https://app.onebrain.test';
/** What the web app's own page sends with every session request. */
const OWN = { Origin: ORIGIN, [SESSION_HEADER]: '1', 'Sec-Fetch-Site': 'same-origin' };
const DAY = 86_400;

let stack: Stack;
let app: ReturnType<typeof createApp>;
let owner: string; // the issuer's token of the workspace's owner, as the web app holds it
let member: string;

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
const cookieOf = (value: string) => ({ Cookie: `${SESSION_COOKIE}=${value}` });
const post = (path: string, headers: Record<string, string>) =>
  app.request(`${ORIGIN}${path}`, { method: 'POST', headers });
const get = (path: string, headers: Record<string, string>) =>
  app.request(`${ORIGIN}${path}`, { headers });

/** The session cookie a reply sets: its value and its attributes, lower case. */
function setCookie(response: Response): { value: string; attributes: string[] } | null {
  const header = response.headers.get('set-cookie');
  if (!header) return null;
  const [pair, ...attributes] = header.split(';').map((part) => part.trim());
  expect(pair?.startsWith(`${SESSION_COOKIE}=`)).toBe(true);
  return {
    value: (pair ?? '').slice(SESSION_COOKIE.length + 1),
    attributes: attributes.map((attribute) => attribute.toLowerCase()),
  };
}

/**
 * A session started as the web app starts one: the cookie's value. `who` is an email, for a token
 * the issuer gives that person now (a token starts one session only), or the token itself.
 */
async function start(who: string, headers: Record<string, string> = {}): Promise<string> {
  const token = who.includes('@') ? await stack.token(who) : who;
  const response = await post('/v1/session', { ...OWN, ...bearer(token), ...headers });
  expect(response.status).toBe(204);
  return setCookie(response)?.value as string;
}

type Exchange = { token: string; expiresIn: number; me: { principal: { email: string } } };
/** An exchange that is expected to succeed. */
async function exchange(cookie: string): Promise<Exchange> {
  const response = await post('/v1/session/exchange', { ...OWN, ...cookieOf(cookie) });
  expect(response.status).toBe(200);
  return (await response.json()) as Exchange;
}

/** An exchange that is expected to be refused as no session: 401, and the cookie leaves. */
async function expectNoSession(cookie: string): Promise<void> {
  const response = await post('/v1/session/exchange', { ...OWN, ...cookieOf(cookie) });
  expect(response.status).toBe(401);
  expect(((await response.json()) as { error: { code: string } }).error.code).toBe('unauthorized');
  expect(setCookie(response)).toMatchObject({
    value: '',
    attributes: expect.arrayContaining(['max-age=0']),
  });
}

const sessions = () => stack.adminSql`select * from web_sessions order by created_at`;
const credentials = () => stack.adminSql`select * from web_session_credentials`;

beforeAll(async () => {
  stack = await startStack();
  await stack.bootstrap('Kenso', 'owner@test', 'kenso');
  app = createApp({ ctx: stack.ctx as Ctx });
  owner = await stack.token('owner@test');
  const added = await stack.api(owner).POST('/v1/workspaces/{workspace}/members', {
    params: { path: { workspace: 'kenso' } },
    body: { email: 'member@test', role: 'editor' },
  });
  expect(added.response.status).toBe(201);
  member = await stack.token('member@test');
  expect((await get('/v1/me', bearer(member))).status).toBe(200); // claims the person
});
afterAll(() => stack?.stop());
beforeEach(async () => {
  await stack.adminSql`delete from web_sessions`;
});

describe('POST /v1/session', () => {
  it("starts a session from the issuer's token for the web app, and keeps only a hash", async () => {
    const response = await post('/v1/session', { ...OWN, ...bearer(owner) });
    expect(response.status).toBe(204);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const cookie = setCookie(response);
    // 256 random bits, and every attribute the browser needs to keep it to this host and away
    // from scripts and other sites. No Domain: `__Host-` allows none.
    expect(cookie?.value).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(SESSION_COOKIE.startsWith('__Host-')).toBe(true);
    expect(cookie?.attributes).toEqual(
      expect.arrayContaining(['path=/', 'httponly', 'secure', 'samesite=strict']),
    );
    expect(cookie?.attributes.some((attribute) => attribute.startsWith('domain'))).toBe(false);
    const maxAge = Number(cookie?.attributes.find((a) => a.startsWith('max-age='))?.slice(8));
    expect(maxAge).toBeGreaterThan(30 * DAY - 60);
    expect(maxAge).toBeLessThanOrEqual(30 * DAY);

    const [row, ...more] = await sessions();
    expect(more).toEqual([]);
    expect(row?.token_hash).toBe(sha256(cookie?.value as string));
    expect(JSON.stringify(row)).not.toContain(cookie?.value);
    expect(row?.subject).toBe('test|owner@test');
    expect(row?.revoked_at).toBeNull();
    // 30 days from its start.
    const [{ life } = { life: null }] = await stack.adminSql`
      select extract(epoch from expires_at - created_at)::int as life from web_sessions`;
    expect(life).toBe(30 * DAY);
  });

  it('starts none without a token the issuer gave the web app', async () => {
    const cli = await stack.token('owner@test', { client: TEST_CLI_CLIENT_ID });
    const none = await stack.token('owner@test', { client: null });
    const stranger = await stack.token('nobody@test');
    const cookie = await start('owner@test');
    const { token: sessionBearer } = await exchange(cookie);
    const refusals: [headers: Record<string, string>, status: number][] = [
      [{}, 401], // no token at all
      [bearer('not-a-token'), 401],
      [bearer(`ob_${'a'.repeat(12)}_${'b'.repeat(40)}`), 401], // the shape of an agent key
      [bearer(sessionBearer), 401], // a session's own bearer starts no session
      [cookieOf(cookie), 401], // nor does its cookie
      [bearer(cli), 403], // the CLI's sign-in is not a browser session
      [bearer(none), 403],
      [bearer(stranger), 403], // not invited
    ];
    for (const [headers, status] of refusals) {
      const response = await post('/v1/session', { ...OWN, ...headers });
      expect([Object.keys(headers), response.status]).toEqual([Object.keys(headers), status]);
      expect(response.headers.get('set-cookie')).toBeNull();
    }
    expect(await sessions()).toHaveLength(1);
  });

  it("starts none from an issuer's token issued more than 5 minutes ago, or ahead of the clock", async () => {
    const at = (secondsAgo: number) =>
      stack.token('owner@test', { issuedAt: Math.floor(Date.now() / 1000) - secondsAgo });
    const invalid = await post('/v1/session', { ...OWN, ...bearer('not-a-token') });
    const refusedBody = await invalid.json();
    // An older token, kept or stolen, still works on the other routes until it expires, but it
    // turns into no 30-day session.
    // Each is minted before the loop sends it, so the clock moves on in between: the one
    // ahead of the clock leaves 10 seconds over the 60 allowed, not 1, or a slow run lets it in.
    for (const old of [await at(301), await at(3000), await at(-70), await at(-600)]) {
      expect((await get('/v1/me', bearer(old))).status).toBe(200);
      const response = await post('/v1/session', { ...OWN, ...bearer(old) });
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual(refusedBody);
      expect(response.headers.get('set-cookie')).toBeNull();
    }
    expect(await sessions()).toEqual([]);
    // Inside the 5 minutes, or a little ahead of this clock: a session.
    for (const fresh of [await at(290), await at(-50)]) await start(fresh);
    expect(await sessions()).toHaveLength(2);
  });

  it('starts one session from a token, never a second: not again, not at once, not after a sign-out', async () => {
    const refusedBody = await (await post('/v1/session', { ...OWN, ...bearer('x') })).json();
    const token = await stack.token('owner@test');
    const cookie = await start(token);
    const again = await post('/v1/session', { ...OWN, ...bearer(token) });
    expect(again.status).toBe(401);
    expect(await again.json()).toEqual(refusedBody);
    expect(again.headers.get('set-cookie')).toBeNull();
    // Signed out: the token still starts nothing.
    expect((await post('/v1/session/revoke', { ...OWN, ...cookieOf(cookie) })).status).toBe(204);
    expect((await post('/v1/session', { ...OWN, ...bearer(token) })).status).toBe(401);
    // Two starts of one token at the same moment: one session.
    const both = await stack.token('owner@test');
    const replies = await Promise.all(
      [1, 2].map(() => post('/v1/session', { ...OWN, ...bearer(both) })),
    );
    expect(replies.map((reply) => reply.status).sort()).toEqual([204, 401]);
    // What is kept is the SHA-256 of what the issuer signed (header and payload), never the
    // token. It still works on the other routes.
    const signed = (jwt: string) => jwt.split('.', 2).join('.');
    const rows = await sessions();
    expect(rows.map((row) => row.start_hash)).toEqual([
      sha256(signed(token)),
      sha256(signed(both)),
    ]);
    expect(JSON.stringify(rows)).not.toContain(token);
    expect((await get('/v1/me', bearer(token))).status).toBe(200);
  });

  it('starts one session from a token however its signature is written', async () => {
    const token = await stack.token('owner@test');
    const signature = token.split('.')[2] as string;
    // RS256 with a 2048-bit key: 256 bytes in 342 characters, so the last one carries 2 bits and
    // its low 4 are ignored when decoding. Another character with the same top bits is the same
    // signature written another way.
    expect(signature).toHaveLength(342);
    const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    const last = ALPHABET.indexOf(signature.at(-1) as string);
    const variant = `${token.slice(0, -1)}${ALPHABET[last ^ 1]}`;
    expect(variant).not.toBe(token);
    expect((await get('/v1/me', bearer(variant))).status).toBe(200); // it verifies
    await start(token);
    const again = await post('/v1/session', { ...OWN, ...bearer(variant) });
    expect(again.status).toBe(401);
    expect(again.headers.get('set-cookie')).toBeNull();
    expect(await sessions()).toHaveLength(1);
  });

  it("holds a person to 20 live sessions: a start beyond that ends their oldest, and nobody else's", async () => {
    const first = await start('owner@test');
    const { token } = await exchange(first);
    const theirs = await start('member@test');
    for (let n = 0; n < 19; n += 1) await start('owner@test');
    expect((await exchange(first)).me.principal.email).toBe('owner@test'); // 20: all live
    const { token: newer } = await exchange(first);
    await start('owner@test'); // the 21st
    await expectNoSession(first);
    for (const dead of [token, newer]) expect((await get('/v1/me', bearer(dead))).status).toBe(401);
    const live = await stack.adminSql`
      select count(*)::int as n from web_sessions s join principals p on p.id = s.principal_id
       where p.email = 'owner@test' and s.revoked_at is null`;
    expect(live[0]?.n).toBe(20);
    expect((await exchange(theirs)).me.principal.email).toBe('member@test');
  });

  it('ends the session whose cookie the sign-in still carried', async () => {
    const first = await start('owner@test');
    const { token } = await exchange(first);
    // Another person signs in on the same browser: the first person's session is over.
    const second = await start('member@test', cookieOf(first));
    expect(second).not.toBe(first);
    await expectNoSession(first);
    expect((await get('/v1/me', bearer(token))).status).toBe(401);
    expect((await exchange(second)).me.principal.email).toBe('member@test');
    const rows = await sessions();
    expect(rows.map((row) => row.revoked_at !== null)).toEqual([true, false]);
  });
});

describe('POST /v1/session/exchange', () => {
  it('answers a live session with the person and a bearer for the other routes', async () => {
    const cookie = await start('member@test');
    const response = await post('/v1/session/exchange', { ...OWN, ...cookieOf(cookie) });
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('set-cookie')).toBeNull(); // the cookie stays as it is
    const body = (await response.json()) as Exchange;
    // What GET /v1/me answers the issuer's token, so the page needs no second trip for it.
    expect(body.me).toEqual(await (await get('/v1/me', bearer(member))).json());
    expect(body.token).toMatch(/^obw_[A-Za-z0-9_-]{43}$/);
    expect(body.expiresIn).toBeGreaterThan(590);
    expect(body.expiresIn).toBeLessThanOrEqual(600);

    // The bearer signs the person in as the issuer's token does, workspace by workspace.
    const viaSession = await get('/v1/workspaces/kenso/members', bearer(body.token));
    expect(viaSession.status).toBe(200);
    expect(await viaSession.json()).toEqual(
      await (await get('/v1/workspaces/kenso/members', bearer(member))).json(),
    );
    expect((await get('/v1/workspaces/elsewhere/tree', bearer(body.token))).status).toBe(404);

    // Only its hash is kept, and each exchange hands out a new one.
    const [kept] = await credentials();
    expect(kept?.secret_hash).toBe(sha256(body.token));
    expect(JSON.stringify(kept)).not.toContain(body.token.slice(4));
    expect((await exchange(cookie)).token).not.toBe(body.token);
  });

  it('refuses a session idle for 3 days, and one 30 days old', async () => {
    const idle = await start('owner@test');
    await stack.adminSql`
      update web_sessions set last_used_at = now() - interval '3 days 1 second'
       where token_hash = ${sha256(idle)}`;
    await expectNoSession(idle);

    const old = await start('owner@test');
    await stack.adminSql`
      update web_sessions set expires_at = now() - interval '1 second'
       where token_hash = ${sha256(old)}`;
    await expectNoSession(old);

    // Used within its 3 days it goes on, and each exchange counts as a use.
    const used = await start('owner@test');
    await stack.adminSql`
      update web_sessions set last_used_at = now() - interval '2 days 23 hours'
       where token_hash = ${sha256(used)}`;
    await exchange(used);
    const [row] = await stack.adminSql`
      select now() - last_used_at < interval '1 minute' as fresh from web_sessions
       where token_hash = ${sha256(used)}`;
    expect(row?.fresh).toBe(true);
  });

  it('refuses a revoked, an unknown and a malformed cookie alike', async () => {
    const revoked = await start('owner@test');
    await stack.adminSql`update web_sessions set revoked_at = now()`;
    await expectNoSession(revoked);
    await expectNoSession(randomBytes(32).toString('base64url')); // well formed, never issued
    for (const malformed of ['x', 'a'.repeat(42), 'a'.repeat(44), `${'a'.repeat(42)}%27`]) {
      await expectNoSession(malformed);
    }
    // No cookie at all: the same answer, and nothing to clear.
    const none = await post('/v1/session/exchange', OWN);
    expect(none.status).toBe(401);
    expect(none.headers.get('set-cookie')).toBeNull();
    expect(await credentials()).toEqual([]);
  });

  it('refuses a request the web app did not make, and leaves the session as it was', async () => {
    const cookie = await start('owner@test');
    const [before] = await sessions();
    const { [SESSION_HEADER]: _header, ...noHeader } = OWN;
    const { Origin: _origin, ...noOrigin } = OWN;
    const foreign: Record<string, string>[] = [
      noHeader, // a form post, or a script that may send no custom header
      { ...OWN, [SESSION_HEADER]: 'true' },
      noOrigin,
      { ...OWN, Origin: 'https://evil.test' },
      { ...OWN, Origin: 'https://app.onebrain.test.evil.test' },
      { ...OWN, Origin: 'null' },
      // Not the bare origin of an HTTPS page on this host and port.
      { ...OWN, Origin: 'http://app.onebrain.test' },
      { ...OWN, Origin: 'https://app.onebrain.test:8443' },
      { ...OWN, Origin: 'https://app.onebrain.test/' },
      { ...OWN, Origin: 'https://app.onebrain.test/v1/session' },
      { ...OWN, Origin: 'https://someone@app.onebrain.test' },
      { ...OWN, Origin: 'https://APP.onebrain.test' },
      { ...OWN, 'Sec-Fetch-Site': 'cross-site' },
      { ...OWN, 'Sec-Fetch-Site': 'same-site' }, // another host of the same site
    ];
    for (const path of ['/v1/session/exchange', '/v1/session/revoke', '/v1/session']) {
      for (const headers of foreign) {
        const response = await post(path, { ...headers, ...cookieOf(cookie), ...bearer(owner) });
        expect([path, headers, response.status]).toEqual([path, headers, 403]);
        expect(response.headers.get('set-cookie')).toBeNull();
        expect(await response.text()).not.toContain('obw_');
      }
    }
    // Not a POST: the cookie signs nobody in, and the bearer check answers.
    for (const method of ['GET', 'PUT', 'DELETE']) {
      const response = await app.request(`${ORIGIN}/v1/session/exchange`, {
        method,
        headers: { ...OWN, ...cookieOf(cookie) },
      });
      expect([method, response.status]).toEqual([method, 401]);
    }
    expect(await sessions()).toEqual([before]);
    expect(await credentials()).toEqual([]);
  });

  it("takes a page's origin over HTTPS, or over HTTP on this machine only", () => {
    const own: [origin: string, url: string][] = [
      ['https://app.onebrain.test', 'http://app.onebrain.test/v1/session'], // TLS ends at a proxy
      ['https://app.onebrain.test:8443', 'https://app.onebrain.test:8443/v1/session'],
      ['http://localhost:5173', 'http://localhost:5173/v1/session/exchange'],
      ['http://127.0.0.1:18787', 'http://127.0.0.1:18787/v1/session/exchange'],
      ['http://[::1]:3000', 'http://[::1]:3000/v1/session/revoke'],
    ];
    for (const [origin, url] of own)
      expect([origin, isOwnOrigin(origin, url)]).toEqual([origin, true]);
    const other: [origin: string | undefined, url: string][] = [
      [undefined, 'https://app.onebrain.test/v1/session'],
      ['', 'https://app.onebrain.test/v1/session'],
      ['http://app.onebrain.test', 'http://app.onebrain.test/v1/session'],
      ['http://10.0.0.5:3000', 'http://10.0.0.5:3000/v1/session'],
      ['https://localhost:5174', 'http://localhost:5173/v1/session'],
      ['https://app.onebrain.test', 'https://api.onebrain.test/v1/session'],
      ['https://app.onebrain.test?', 'https://app.onebrain.test/v1/session'],
      ['https://app.onebrain.test#x', 'https://app.onebrain.test/v1/session'],
      ['ftp://app.onebrain.test', 'https://app.onebrain.test/v1/session'],
    ];
    for (const [origin, url] of other) {
      expect([origin, isOwnOrigin(origin, url)]).toEqual([origin, false]);
    }
  });

  it('refuses a request that carries the session cookie twice, and leaves both sessions as they were', async () => {
    const mine = await start('owner@test');
    const theirs = await start('member@test');
    const twice = { Cookie: `${SESSION_COOKIE}=${mine}; other=1; ${SESSION_COOKIE}=${theirs}` };
    const exchanged = await post('/v1/session/exchange', { ...OWN, ...twice });
    expect(exchanged.status).toBe(401);
    expect(exchanged.headers.get('set-cookie')).toBeNull();
    expect(await exchanged.text()).not.toContain('obw_');
    const started = await post('/v1/session', { ...OWN, ...bearer(owner), ...twice });
    expect(started.status).toBe(401);
    expect(started.headers.get('set-cookie')).toBeNull();
    expect((await sessions()).map((row) => row.revoked_at)).toEqual([null, null]);
    expect(await credentials()).toEqual([]);
    // Each alone still works.
    expect((await exchange(mine)).me.principal.email).toBe('owner@test');
    expect((await exchange(theirs)).me.principal.email).toBe('member@test');
    // Sign-out is never refused: it ends both.
    const revoked = await post('/v1/session/revoke', { ...OWN, ...twice });
    expect(revoked.status).toBe(204);
    await expectNoSession(mine);
    await expectNoSession(theirs);
  });

  it('refuses a revoke with more session cookies than a browser sends, before any of them is read', async () => {
    const [a, b, c] = [
      await start('owner@test'),
      await start('owner@test'),
      await start('owner@test'),
    ];
    const thrice = {
      Cookie: `${SESSION_COOKIE}=${a}; ${SESSION_COOKIE}=${b}; ${SESSION_COOKIE}=${c}`,
    };
    const refused = await post('/v1/session/revoke', { ...OWN, ...thrice });
    expect(refused.status).toBe(401);
    expect(refused.headers.get('set-cookie')).toBeNull();
    // Nothing was ended: each still exchanges.
    for (const cookie of [a, b, c]) {
      expect((await exchange(cookie)).me.principal.email).toBe('owner@test');
    }
  });

  it('gives no other origin a way in: no CORS grant, and the cookie alone opens no other route', async () => {
    const cookie = await start('owner@test');
    for (const path of ['/v1/session', '/v1/session/exchange', '/v1/session/revoke', '/v1/me']) {
      const preflight = await app.request(`${ORIGIN}${path}`, {
        method: 'OPTIONS',
        headers: {
          Origin: 'https://evil.test',
          'Access-Control-Request-Method': 'POST',
          'Access-Control-Request-Headers': 'x-onebrain-session',
        },
      });
      expect(preflight.ok).toBe(false);
      expect(preflight.headers.get('access-control-allow-origin')).toBeNull();
      expect(preflight.headers.get('access-control-allow-credentials')).toBeNull();
    }
    // Every other route asks for a bearer, with or without the cookie.
    for (const path of ['/v1/me', '/v1/workspaces/kenso/tree']) {
      expect((await get(path, { ...OWN, ...cookieOf(cookie) })).status).toBe(401);
    }
    const exchanged = await post('/v1/session/exchange', { ...OWN, ...cookieOf(cookie) });
    expect(exchanged.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('checks the person again at every exchange and on every request', async () => {
    const cookie = await start('member@test');
    const { token } = await exchange(cookie);
    const [person] = await stack.adminSql`
      select id, subject from principals where email = 'member@test'`;

    // Out of the workspace: the next request finds none, with the same bearer.
    await stack.adminSql`delete from workspace_members where principal_id = ${person?.id}`;
    expect((await get('/v1/workspaces/kenso/tree', bearer(token))).status).toBe(404);
    expect((await get('/v1/me', bearer(token))).status).toBe(200);
    expect((await exchange(cookie)).me).toMatchObject({ workspaces: [] });

    // Bound to another sign-in at the issuer: the session was not started by it.
    await stack.adminSql`update principals set subject = 'test|someone-else' where id = ${person?.id}`;
    expect((await get('/v1/me', bearer(token))).status).toBe(401);
    await expectNoSession(cookie);
    await stack.adminSql`update principals set subject = ${person?.subject} where id = ${person?.id}`;

    // Deleted: no exchange, and the bearer handed out before stops at once.
    const again = await start('member@test');
    const { token: later } = await exchange(again);
    await stack.adminSql`update principals set deleted_at = now() where id = ${person?.id}`;
    expect((await get('/v1/me', bearer(later))).status).toBe(401);
    await expectNoSession(again);
    expect((await post('/v1/session', { ...OWN, ...bearer(member) })).status).not.toBe(204);
    await stack.adminSql`update principals set deleted_at = null where id = ${person?.id}`;
    await stack.adminSql`
      insert into workspace_members (workspace_id, principal_id, role)
      select id, ${person?.id}, 'editor' from workspaces where slug = 'kenso'`;
  });

  it('holds a session to 5 live bearers: a sixth exchange ends the oldest', async () => {
    const cookie = await start('owner@test');
    const bearers: string[] = [];
    for (let n = 0; n < 6; n += 1) bearers.push((await exchange(cookie)).token);
    expect(await credentials()).toHaveLength(5);
    const [oldest, ...rest] = bearers;
    expect((await get('/v1/me', bearer(oldest as string))).status).toBe(401);
    for (const live of rest) expect((await get('/v1/me', bearer(live))).status).toBe(200);
    // The tab that held the oldest renews it with one more exchange, as on any 401.
    expect((await exchange(cookie)).token).toMatch(/^obw_/);
    expect(await credentials()).toHaveLength(5);
  });

  it('hands out a bearer for 10 minutes, never past the end of its session', async () => {
    const cookie = await start('owner@test');
    const { token } = await exchange(cookie);
    expect((await get('/v1/me', bearer(token))).status).toBe(200);
    await stack.adminSql`
      update web_session_credentials set expires_at = now() - interval '1 second'`;
    expect((await get('/v1/me', bearer(token))).status).toBe(401);
    // The next exchange drops what ran out.
    await exchange(cookie);
    expect(await credentials()).toHaveLength(1);

    await stack.adminSql`update web_sessions set expires_at = now() + interval '90 seconds'`;
    const short = await exchange(cookie);
    expect(short.expiresIn).toBeLessThanOrEqual(90);
    expect(short.expiresIn).toBeGreaterThan(60);
    // A bearer that is malformed is refused before any lookup.
    for (const bad of ['obw_', 'obw_short', `obw_${'a'.repeat(44)}`]) {
      expect((await get('/v1/me', bearer(bad))).status).toBe(401);
    }
  });
});

describe('POST /v1/session/revoke', () => {
  it('ends the session, clears the cookie and kills the bearer it handed out', async () => {
    const cookie = await start('owner@test');
    const other = await start('member@test'); // another browser's session stays
    const { token } = await exchange(cookie);
    const { token: second } = await exchange(cookie); // a second tab's
    expect((await get('/v1/me', bearer(token))).status).toBe(200);

    const response = await post('/v1/session/revoke', { ...OWN, ...cookieOf(cookie) });
    expect(response.status).toBe(204);
    expect(setCookie(response)).toMatchObject({
      value: '',
      attributes: expect.arrayContaining([
        'max-age=0',
        'path=/',
        'httponly',
        'secure',
        'samesite=strict',
      ]),
    });
    for (const dead of [token, second]) {
      expect((await get('/v1/me', bearer(dead))).status).toBe(401);
      expect((await get('/v1/workspaces/kenso/tree', bearer(dead))).status).toBe(401);
    }
    await expectNoSession(cookie);
    const [row] = await stack.adminSql`
      select revoked_at from web_sessions where token_hash = ${sha256(cookie)}`;
    expect(row?.revoked_at).not.toBeNull();
    expect((await exchange(other)).me.principal.email).toBe('member@test');

    // With no session, or none it knows: the same answer.
    for (const headers of [{}, cookieOf(cookie), cookieOf('junk')]) {
      const again = await post('/v1/session/revoke', { ...OWN, ...headers });
      expect(again.status).toBe(204);
      expect(setCookie(again)?.value).toBe('');
    }
  });
});

describe('POST /v1/session/revoke when it fails', () => {
  /** The app on a database whose execute is `execute`, and a revoke sent to it with `cookie`. */
  const revokeOn = (execute: (query: unknown) => Promise<unknown>, cookie: string) =>
    createApp({ ctx: { ...stack.ctx, db: { execute } } as unknown as Ctx }).request(
      `${ORIGIN}/v1/session/revoke`,
      { method: 'POST', headers: { ...OWN, ...cookieOf(cookie) } },
    );
  const real = (query: unknown) => (stack.ctx as Ctx).db.execute(query as never);
  /** An error as postgres.js gives one: a code, under a Drizzle error's cause. */
  const failure = (code: string) =>
    Object.assign(new Error('Failed query'), { cause: Object.assign(new Error(code), { code }) });

  it('keeps the cookie when the database fails, so the next try with it ends the session', async () => {
    const cookie = await start('owner@test');
    const response = await revokeOn(async () => {
      throw new Error('the database is down');
    }, cookie);
    expect(response.status).toBe(500);
    // The cookie stays in the browser: nothing in the answer clears it.
    expect(response.headers.get('set-cookie')).toBeNull();
    // The session lives on at the API until the page's next try (ob-session-end), which carries
    // the cookie and ends it.
    expect((await exchange(cookie)).me.principal.email).toBe('owner@test');
    const retried = await post('/v1/session/revoke', { ...OWN, ...cookieOf(cookie) });
    expect(retried.status).toBe(204);
    expect(setCookie(retried)).toMatchObject({
      value: '',
      attributes: expect.arrayContaining(['max-age=0', 'path=/', 'httponly', 'secure']),
    });
    await expectNoSession(cookie);
  });

  it('tries again within the request on a dropped connection or a busy database, up to 3 times', async () => {
    // Two dropped connections, then the database: the session ends in the one request.
    const cookie = await start('owner@test');
    let calls = 0;
    const flaky = async (query: unknown) => {
      calls += 1;
      if (calls === 1) throw failure('CONNECTION_CLOSED');
      if (calls === 2) throw failure('40001');
      return real(query);
    };
    const ended = await revokeOn(flaky, cookie);
    expect(ended.status).toBe(204);
    expect(calls).toBe(3);
    expect(setCookie(ended)?.value).toBe('');
    await expectNoSession(cookie);

    // Busy every time: three tries, then the error, and the cookie stays.
    const kept = await start('owner@test');
    calls = 0;
    const busy = await revokeOn(async () => {
      calls += 1;
      throw failure('40P01');
    }, kept);
    expect(calls).toBe(3);
    expect(busy.status).toBe(503);
    expect(busy.headers.get('set-cookie')).toBeNull();
    // Any other failure is not tried again.
    calls = 0;
    const broken = await revokeOn(async () => {
      calls += 1;
      throw failure('42501');
    }, kept);
    expect([calls, broken.status, broken.headers.get('set-cookie')]).toEqual([1, 500, null]);
    expect((await exchange(kept)).me.principal.email).toBe('owner@test');
  });
});

describe('the limit per client address', () => {
  const limited = () =>
    createApp({
      ctx: { ...stack.ctx, env: { ...stack.ctx?.env, RATE_LIMIT_SESSION_PER_MINUTE: 3 } } as Ctx,
    });
  const from = (address: string) => ({ ...OWN, 'CF-Connecting-IP': address });

  it('answers each address 3 requests a minute per route here, then 429 with Retry-After', async () => {
    const app = limited();
    const ask = (address: string, path: string, extra: Record<string, string> = {}) =>
      app.request(`${ORIGIN}${path}`, { method: 'POST', headers: { ...from(address), ...extra } });
    const one = `198.51.100.${10 + Math.floor(Math.random() * 200)}`;
    for (let n = 0; n < 3; n += 1) {
      expect((await ask(one, '/v1/session/exchange')).status).toBe(401);
    }
    const over = await ask(one, '/v1/session/exchange');
    expect(over.status).toBe(429);
    expect(Number(over.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(((await over.json()) as { error: { code: string } }).error.code).toBe(
      'too_many_requests',
    );
    // Another address, and another route from the same one, are counted apart.
    expect((await ask(`${one}1`, '/v1/session/exchange')).status).toBe(401);
    expect((await ask(one, '/v1/session')).status).toBe(401);

    // A start over the limit sets no cookie.
    for (let n = 0; n < 2; n += 1) await ask(one, '/v1/session', bearer('x'));
    const token = await stack.token('owner@test');
    const refused = await ask(one, '/v1/session', bearer(token));
    expect(refused.status).toBe(429);
    expect(refused.headers.get('set-cookie')).toBeNull();
  });

  it('never refuses a sign-out: revoke is not counted, and ends the session past any limit', async () => {
    const app = limited();
    const one = `198.51.100.${10 + Math.floor(Math.random() * 200)}`;
    const cookie = await start('owner@test');
    for (let n = 0; n < 10; n += 1) {
      const response = await app.request(`${ORIGIN}/v1/session/revoke`, {
        method: 'POST',
        headers: { ...from(one), ...cookieOf('a'.repeat(43)) },
      });
      expect(response.status).toBe(204);
    }
    const signOut = await app.request(`${ORIGIN}/v1/session/revoke`, {
      method: 'POST',
      headers: { ...from(one), ...cookieOf(cookie) },
    });
    expect(signOut.status).toBe(204);
    expect(signOut.headers.get('retry-after')).toBeNull();
    expect(setCookie(signOut)?.value).toBe('');
    await expectNoSession(cookie);
  });

  it("counts only the own page's requests: another site's refused POSTs never lock the address out", async () => {
    const app = limited();
    const address = `203.0.113.${10 + Math.floor(Math.random() * 200)}`;
    const ask = (path: string, headers: Record<string, string>) =>
      app.request(`${ORIGIN}${path}`, {
        method: 'POST',
        headers: { ...headers, 'CF-Connecting-IP': address },
      });
    // What another site the person has open can send: a form, or a fetch with its own Origin.
    const { [SESSION_HEADER]: _header, ...form } = OWN;
    const foreign = [
      { ...form, Origin: 'https://evil.test', 'Sec-Fetch-Site': 'cross-site' },
      { ...OWN, Origin: 'https://evil.test', 'Sec-Fetch-Site': 'cross-site' },
    ];
    for (const path of ['/v1/session', '/v1/session/exchange']) {
      for (let n = 0; n < 10; n += 1) {
        const response = await ask(path, foreign[n % 2] as Record<string, string>);
        expect([path, response.status]).toEqual([path, 403]);
      }
    }
    // The own page from the same address is answered as ever, not 429.
    const token = await stack.token('owner@test');
    const started = await ask('/v1/session', { ...OWN, ...bearer(token) });
    expect(started.status).toBe(204);
    const cookie = setCookie(started)?.value as string;
    expect((await ask('/v1/session/exchange', { ...OWN, ...cookieOf(cookie) })).status).toBe(200);
  });
});

describe('the database', () => {
  it('lets the API role reach a session through the functions only', async () => {
    const app = stack.ctx?.db.$client as Stack['adminSql'];
    for (const table of ['web_sessions', 'web_session_credentials']) {
      await expect(app.unsafe(`select 1 from ${table}`)).rejects.toMatchObject({ code: '42501' });
      await expect(app.unsafe(`delete from ${table}`)).rejects.toMatchObject({ code: '42501' });
    }
    const worker = stack.adminSql;
    const [grants] = await worker`
      select count(*)::int as n from information_schema.role_table_grants
       where table_name in ('web_sessions', 'web_session_credentials')
         and grantee in ('onebrain_app', 'onebrain_worker', 'onebrain_loop', 'PUBLIC')`;
    expect(grants?.n).toBe(0);
  });

  it('drops sessions past their 30 days when the next one starts', async () => {
    const old = await start('owner@test');
    await exchange(old);
    await stack.adminSql`update web_sessions set expires_at = now() - interval '1 second'`;
    await start('member@test');
    const rows = await sessions();
    expect(rows.map((row) => row.subject)).toEqual(['test|member@test']);
    expect(await credentials()).toEqual([]); // gone with their session
  });

  it('sweeps at most 100 ended sessions per start: past 30 days, idle 3 days, revoked a day ago', async () => {
    const [person] = await stack.adminSql`select id from principals where email = 'owner@test'`;
    const ended = async (name: string, count: number, set: string) => {
      await stack.adminSql.unsafe(
        `insert into web_sessions (principal_id, subject, token_hash, start_hash, expires_at,
                                   last_used_at, revoked_at)
         select $1::uuid, 'test|owner@test', $2::text || n, $2::text || 'start-' || n, ${set}
           from generate_series(1, ${count}) n`,
        [person?.id, name],
      );
    };
    const left = async (name: string) =>
      (
        await stack.adminSql`select count(*)::int as n from web_sessions
         where token_hash like ${`${name}%`}`
      )[0]?.n;
    await ended('old-', 150, "now() - interval '1 second', now() - interval '1 hour', null");
    await start('member@test');
    expect(await left('old-')).toBe(50);
    await start('member@test');
    expect(await left('old-')).toBe(0);

    const live = "now() + interval '1 day'";
    await ended('idle-', 1, `${live}, now() - interval '3 days 1 second', null`);
    await ended('revoked-', 1, `${live}, now(), now() - interval '1 day 1 second'`);
    // Revoked an hour ago: kept, and the token that started it is still remembered.
    await ended('recent-', 1, `${live}, now(), now() - interval '1 hour'`);
    await start('member@test');
    expect([await left('idle-'), await left('revoked-'), await left('recent-')]).toEqual([0, 0, 1]);
  });
});
