// DEV-32584: the board of a self-hosted server signs a person in with a device code. The test does
// what the board does over the wire, and presses the button of the page as a browser would. Then
// each way in that must stay shut. Requests are made in process, each from its own address.
import { createHash } from 'node:crypto';
import { type Ctx, decideBoardCode } from '@onebrain/domain';
import { type SQL, sql } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { inviteLink } from '../../../packages/domain/src/invite-link.ts';
import { recordingDb } from '../../../packages/domain/test/loop/helpers.ts';
import { createApp } from '../src/app.ts';
import { createOidcIdentityProvider } from '../src/auth.ts';
import { type Json, type Rest, rest, type Stack, startStack } from './acceptance/helpers.ts';

const ORIGIN = 'https://brain.test';
const BOARD_URL = 'https://brain.test:8446';
const OWN = { Origin: ORIGIN, 'Sec-Fetch-Site': 'same-origin' };
const DEVICE = 'urn:ietf:params:oauth:grant-type:device_code';
const BOARD = { client_id: 'onebrain-board' };
const none = { OIDC_ISSUER: undefined, OIDC_AUDIENCE: undefined, OIDC_WEB_CLIENT_ID: undefined };

let stack: Stack;
let app: ReturnType<typeof createApp>; // no issuer, and a board
let plain: ReturnType<typeof createApp>; // neither
let issuerApp: ReturnType<typeof createApp>; // both
let at: (more: Partial<Ctx['env']>, db?: Ctx['db']) => { ctx: Ctx; app: typeof app };
let session: string; // the owner's, from a page link
let owner: Rest; // the owner themselves, at the provider's sign-in: an admin
let address = 0;
/**
 * How often a removal meets the board's requests with nothing to hold them in place. The database's
 * own test does it 200 times (packages/db/test/board-sign-in.test.ts); a round here is ten requests.
 */
const ROUNDS = 40;

const send = (path: string, init: RequestInit = {}, to = app): Promise<Response> => {
  address += 1;
  const headers = new Headers(init.headers);
  if (!headers.has('CF-Connecting-IP')) {
    headers.set('CF-Connecting-IP', `10.2.${address >> 8}.${address & 255}`);
  }
  return Promise.resolve(to.request(new URL(path, ORIGIN).href, { ...init, headers }));
};
const get = (path: string, cookie = session) =>
  send(path, { headers: cookie ? { Cookie: cookie } : {} });
const postForm = (path: string, form: Record<string, string>, headers = {}, to = app) =>
  send(path, { method: 'POST', body: new URLSearchParams(form), headers }, to);

/** The session a page link starts for this admin: its Cookie header. */
async function enter(email: string): Promise<string> {
  const env = { ...(stack.ctx as Ctx).env, OIDC_ISSUER: undefined, PUBLIC_URL: ORIGIN };
  const link = await inviteLink({
    databaseUrl: stack.adminUrl,
    env,
    workspace: 'kenso',
    email,
    kind: 'page',
  });
  const secret = link.split('/').at(-1) as string;
  const entered = await postForm('/admin/enter', { secret }, OWN);
  return entered.headers.get('set-cookie')?.split(';')[0] as string;
}

type Began = Record<'device_code' | 'user_code' | 'verification_uri_complete', string>;
const begin = async (): Promise<Began> => {
  const answer = await postForm('/oauth/device_authorization', {
    ...BOARD,
    scope: 'openid email profile offline_access',
  });
  expect(answer.status).toBe(200);
  expect(answer.headers.get('cache-control')).toBe('no-store');
  return (await answer.json()) as Began;
};
const ask = async (form: Record<string, string>, to = app) => {
  const answer = await postForm('/oauth/token', { ...BOARD, ...form }, {}, to);
  return { status: answer.status, body: (await answer.json()) as Record<string, string> };
};
const poll = (device_code: string) => ask({ grant_type: DEVICE, device_code });
const refresh = (refresh_token: string) => ask({ grant_type: 'refresh_token', refresh_token });
/** Sends the page's form, as its own button does unless `headers` says otherwise. */
const press = (form: Record<string, string>, headers: Record<string, string> = OWN) =>
  postForm('/oauth/device', form, { Cookie: session, ...headers });
/** `allow`: how the person says yes, the owner on the page unless given. */
const connect = async (
  allow = async (user_code: string) =>
    (await press({ user_code, decision: 'allow' })).status === 200,
) => {
  const { device_code, user_code } = await begin();
  expect(await allow(user_code)).toBe(true);
  const { status, body } = await poll(device_code);
  expect(status, JSON.stringify(body)).toBe(200);
  return body as Record<'access_token' | 'refresh_token', string>;
};
const as = (token: string, path: string, init: RequestInit = {}) =>
  send(path, { ...init, headers: { Authorization: `Bearer ${token}`, ...init.headers } });
const works = async (token: string) => (await as(token, '/v1/me')).status === 200;
/** A tool of /mcp called with this token. */
const callTool = (token: string, name: string, args: unknown, to = app) =>
  send(
    '/mcp',
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name, arguments: args },
      }),
    },
    to,
  );
const tool = async (token: string, name: string, args: unknown, to = app) => {
  const answer = await callTool(token, name, args, to);
  expect([name, answer.status]).toEqual([name, 200]);
  const { result } = (await answer.json()) as { result: { isError?: boolean } };
  return { failed: result.isError ?? false, says: JSON.stringify(result) };
};
const MEMORIES = '/v1/workspaces/kenso/memories';
const TALKS = '/v1/workspaces/kenso/agent-board/talks';
/** Each way in that a board's token opens, asked with this one. */
const WAYS: Record<string, (token: string, to?: typeof app) => Promise<Response>> = {
  '/v1/me': (token, to) => send('/v1/me', bearer(token), to),
  memories: (token, to) => send(MEMORIES, bearer(token), to),
  'the message board': (token, to) => send(TALKS, bearer(token), to),
  '/mcp': (token, to) => callTool(token, 'list', {}, to),
};
const bearer = (token: string) => ({ headers: { Authorization: `Bearer ${token}` } });
const statuses = async (token: string) =>
  Object.fromEntries(
    await Promise.all(
      Object.entries(WAYS).map(async ([way, open]) => [way, (await open(token)).status]),
    ),
  );
const every = (status: number) => Object.fromEntries(Object.keys(WAYS).map((way) => [way, status]));
const made = async (reply: ReturnType<Rest['post']>): Promise<Json> => {
  const { status, body } = await reply;
  expect(status, JSON.stringify(body)).toBeLessThan(300);
  return body;
};
const messagesOn = () => made(owner.patch('/v1/workspaces/kenso', { agentMessages: true }));

beforeAll(async () => {
  stack = await startStack();
  await stack.bootstrap('Kenso', 'owner@test', 'kenso');
  const ctx = stack.ctx as Ctx;
  at = (more, db = ctx.db) => {
    const env = { ...ctx.env, PUBLIC_URL: ORIGIN, ...more };
    const own = { ...ctx, db, env, identity: createOidcIdentityProvider(env) };
    return { ctx: own, app: createApp({ ctx: own }) };
  };
  app = at({ ...none, BOARD_URL }).app;
  plain = at(none).app;
  issuerApp = at({ BOARD_URL }).app;
  // First: a page link's session ends when its person signs in at the provider for the first time.
  owner = rest(stack, await stack.token('owner@test'));
  expect((await owner.get('/v1/me')).status).toBe(200);
  session = await enter('owner@test');
});
afterAll(() => stack?.stop());

it('leads the board from the address alone to a sign-in as the person', async () => {
  const resource = await (await send('/.well-known/oauth-protected-resource')).json();
  expect(resource).toMatchObject({
    authorization_servers: [ORIGIN],
    onebrain_board_client_id: 'onebrain-board',
  });
  expect(resource).not.toHaveProperty('onebrain_cli_client_id');
  const found = await (await send('/.well-known/openid-configuration')).json();
  expect(found).toMatchObject({
    issuer: ORIGIN,
    device_authorization_endpoint: `${ORIGIN}/oauth/device_authorization`,
    token_endpoint: `${ORIGIN}/oauth/token`,
    revocation_endpoint: `${ORIGIN}/oauth/revoke`,
    grant_types_supported: ['authorization_code', 'refresh_token', DEVICE],
  });
  const began = await begin();
  expect(began).toEqual({
    device_code: expect.stringMatching(/^[\w-]{43}$/),
    user_code: expect.stringMatching(/^[A-Z]{4}-[A-Z]{4}$/),
    verification_uri: `${ORIGIN}/oauth/device`,
    verification_uri_complete: `${ORIGIN}/oauth/device?user_code=${began.user_code}`,
    expires_in: 600,
    interval: 5,
  });
  expect(await poll(began.device_code)).toMatchObject({
    status: 400,
    body: { error: 'authorization_pending' },
  });
  // Typed by hand on the start page, it still reads as the board shows it.
  const typed = `/oauth/device?user_code=${began.user_code.toLowerCase().replace('-', '+')}`;
  for (const path of [began.verification_uri_complete, typed]) {
    const page = await get(path);
    const html = await page.text();
    for (const text of [began.user_code, BOARD_URL, 'owner@test']) expect(html).toContain(text);
    expect(html).not.toContain('<script');
    // Nothing waits for this page in a window of its own, so it cuts off whoever opened it.
    expect(page.headers.get('cross-origin-opener-policy')).toBe('same-origin');
    expect(page.headers.get('content-security-policy')).toMatch(/form-action 'self'; frame-anc/);
  }
  expect((await press({ user_code: began.user_code, decision: 'allow' })).status).toBe(200);
  const { body } = await poll(began.device_code);
  expect(body).toEqual({
    access_token: expect.stringMatching(/^obb_[\w-]{43}$/),
    token_type: 'Bearer',
    expires_in: 3600,
    refresh_token: expect.stringMatching(/^obb_[\w-]{43}$/),
  });
  const me = await (await as(body.access_token as string, '/v1/me')).json();
  expect(me).toMatchObject({ principal: { kind: 'user', email: 'owner@test' } });
  expect((await poll(began.device_code)).body.error).toBe('expired_token'); // one use
});

it('opens what the board uses and nothing else', async () => {
  const { access_token: token } = await connect();
  for (const path of ['/v1/me', '/v1/workspaces/kenso/memories?source=x']) {
    expect([path, (await as(token, path)).status]).toEqual([path, 200]);
  }
  // Messages are off in a new workspace, which the route says itself: it was let through to it.
  for (const path of ['', '/talks', '/jobs', '/brief']) {
    const said = await as(token, `/v1/workspaces/kenso/agent-board${path}`);
    expect([path, said.status, await said.json()]).toMatchObject([
      path,
      404,
      { error: { message: 'Agent messages are off' } },
    ]);
  }
  // The memory, as the person.
  for (const [name, args] of [
    ['remember', { text: 'The board saves this as its person.' }],
    ['search', { query: 'board' }],
  ] as const) {
    const { failed, says } = await tool(token, name, args);
    expect([name, failed], says).toEqual([name, false]);
  }

  const refused: [string, string][] = [
    ['GET', '/v1/workspaces/kenso/agents'],
    ['POST', '/v1/workspaces/kenso/agents'],
    ['POST', '/v1/workspaces/kenso/members'],
    ['POST', '/v1/workspaces/kenso/access-rules'],
    ['POST', '/v1/workspaces/kenso/memories'],
    ['GET', '/v1/workspaces/kenso/memories/x'],
    ['GET', '/v1/workspaces/kenso/files'],
    ['GET', '/v1/workspaces/kenso/agent-boards'],
    ['GET', '/v1/workspaces/kenso/agent-pools'],
    ['GET', '/v1/workspaces/kenso/agent-pools/desk'],
    ['PUT', '/v1/workspaces/kenso/agent-pools/desk/members/x'],
    ['DELETE', '/v1/workspaces/kenso/agent-pools/desk/members/x'],
    ['DELETE', '/v1/workspaces/kenso/agent-board'],
    ['GET', '/v1/workspaces/kenso/agent-board/../agents'],
    ['GET', '/v1/workspaces/kenso%2Fagent-board/agents'],
    ['PATCH', '/v1/me'],
    ['PUT', '/v1/me/workspace'],
    ['POST', '/v1/device'],
    ['POST', '/v1/organizations'],
  ];
  for (const [method, path] of refused) {
    const said = await as(token, path, { method });
    expect([method, path, said.status, await said.json()]).toMatchObject([
      method,
      path,
      403,
      { error: { message: "The board's sign-in does not open this" } },
    ]);
  }
  // It starts no web session, and it is no cookie of one.
  const own = { ...OWN, 'X-OneBrain-Session': '1' };
  expect((await as(token, '/v1/session', { method: 'POST', headers: own })).status).toBe(401);
  const page = await get('/oauth/device', `__Host-ob_session=${token}`);
  expect(await page.text()).toContain('Sign in first');
});

it('takes the button of its own page alone', async () => {
  const { user_code, device_code } = await begin();
  // The board and the pages agents write are on this very host, on other ports, and the browser
  // sends them this server's cookie: only the Origin tells them apart.
  const others: Record<string, string>[] = [
    { Origin: BOARD_URL },
    { Origin: 'https://brain.test:8448', 'Sec-Fetch-Site': 'same-site' },
    { Origin: 'null' },
    { 'Sec-Fetch-Site': 'same-origin' },
  ];
  for (const headers of others) {
    for (const decision of ['allow', 'end']) {
      const { status } = await press({ user_code, decision }, headers);
      expect(status, JSON.stringify(headers)).toBe(403);
    }
  }
  // No session: the page to sign in, which leads back to this code, and nothing decided.
  const out = await (await press({ user_code, decision: 'allow' }, { ...OWN, Cookie: '' })).text();
  expect(out).toContain('Sign in first');
  expect(out).toContain('onebrain server link');
  expect(out).toContain(`href="/oauth/device?user_code=${user_code}"`);
  expect(out).toContain('only an admin can connect the board');
  expect(out).not.toContain('<form');
  expect((await poll(device_code)).body.error).toBe('authorization_pending');
});

it('says no, shows no code it does not know, and escapes what a link holds', async () => {
  const { user_code, device_code } = await begin();
  expect((await press({ user_code, decision: 'deny' })).status).toBe(200);
  expect((await poll(device_code)).body.error).toBe('access_denied');
  expect((await press({ user_code, decision: 'allow' })).status).toBe(400); // decided once
  for (const code of ['<b>x</b>', 'BCDF-GHJK', user_code]) {
    const page = await get(`/oauth/device?user_code=${encodeURIComponent(code)}`);
    expect([code, page.status]).toEqual([code, 400]);
    const html = await page.text();
    expect(html).not.toContain(code);
    expect(html).toContain('press Connect there again');
  }
  const link = encodeURIComponent('"><b>x</b>');
  expect(await (await get(`/oauth/device?user_code=${link}`, '')).text()).not.toContain('<b>x');
  const start = await get('/oauth/device'); // a field for the code, and the End button
  expect(start.status).toBe(200);
  expect(await start.text()).toMatch(/name="user_code"[\s\S]*value="end"/);
});

it('renews once, ends on a second use, on Disconnect and on the page', async () => {
  const first = await connect();
  const next = await refresh(first.refresh_token);
  expect(next.status).toBe(200);
  expect(await works(next.body.access_token as string)).toBe(true);
  expect((await refresh(first.refresh_token)).body.error).toBe('invalid_grant');
  expect(await works(next.body.access_token as string)).toBe(false);
  const second = await connect();
  const ended = await postForm('/oauth/revoke', {
    ...BOARD,
    token: second.refresh_token,
    token_type_hint: 'refresh_token',
  });
  expect([ended.status, await ended.json()]).toEqual([200, {}]);
  expect((await postForm('/oauth/revoke', { ...BOARD, token: 'x' })).status).toBe(200);
  expect(await works(second.access_token)).toBe(false);
  const third = await connect();
  expect((await press({ decision: 'end' })).status).toBe(200);
  expect(await works(third.access_token)).toBe(false);
  expect((await refresh(third.refresh_token)).body.error).toBe('invalid_grant');
});

it('answers the one client of this flow, in words a client acts on', async () => {
  for (const path of ['/oauth/device_authorization', '/oauth/revoke']) {
    const other = await postForm(path, { client_id: 'A'.repeat(43), token: 'x' });
    expect([path, other.status, await other.json()]).toMatchObject([
      path,
      401,
      { error: 'invalid_client' },
    ]);
    const statuses: number[] = [];
    for (let n = 0; n < 31; n += 1) {
      statuses.push((await postForm(path, {}, { 'CF-Connecting-IP': '192.0.2.7' })).status);
    }
    expect(statuses).toEqual([...new Array(30).fill(400), 429]);
  }
  for (const grant_type of ['authorization_code', 'password']) {
    const { status, body } = await ask({ grant_type, code: 'x' });
    expect([status, body.error]).toEqual([400, 'unsupported_grant_type']);
  }
  expect((await poll('x')).body.error).toBe('expired_token');
});

it('is nowhere on a server that names no board, or that has an issuer', async () => {
  const { access_token: token } = await connect();
  for (const to of [plain, issuerApp]) {
    for (const [method, path] of [
      ['POST', '/oauth/device_authorization'],
      ['GET', '/oauth/device'],
      ['POST', '/oauth/device'],
      ['POST', '/oauth/revoke'],
      ['GET', '/.well-known/openid-configuration'],
    ] as const) {
      const said = await send(path, { method }, to);
      expect([path, said.status, await said.json()]).toEqual([
        path,
        404,
        { error: { code: 'not_found', message: 'No such route' } },
      ]);
    }
    const document = await (await send('/.well-known/oauth-protected-resource', {}, to)).json();
    expect(document).not.toHaveProperty('onebrain_board_client_id');
    // A token like any other that does not work, also where a board's would not open the route.
    for (const path of ['/v1/me', '/v1/workspaces/kenso/agents']) {
      const said = await send(path, { headers: { Authorization: `Bearer ${token}` } }, to);
      expect([path, said.status]).toEqual([path, 401]);
    }
  }
  // There the board is a client nobody knows.
  const device = await ask({ grant_type: DEVICE, device_code: 'A'.repeat(43) }, plain);
  expect([device.status, device.body.error]).toEqual([400, 'unsupported_grant_type']);
  const renewed = await ask({ grant_type: 'refresh_token', refresh_token: token }, plain);
  expect([renewed.status, renewed.body.error]).toEqual([401, 'invalid_client']);
});

it("answers an admin's board as an editor on each way in, at a restricted folder too", async () => {
  await messagesOn();
  await made(owner.post('folders', { path: 'vault', access: 'restricted' }));
  await made(owner.post('folders', { path: 'open' }));
  const save = async (folder: string, text: string) =>
    (await made(owner.post('memories', { text, folder }))).id as string;
  const kept = await save('vault', 'The zirconium price is only for admins.');
  const shared = await save('open', 'The zirconium supplier delivers on Mondays.');
  const plan = { path: 'vault/plan.md', body: 'Buy the zirconium mine.', baseVersion: 0 };
  await made(owner.put('files', plan));
  await stack.runJobs();
  const { principalId } = await made(
    owner.post('members', { email: 'editor@test', role: 'editor' }),
  );

  // The admin themselves, at the provider's sign-in, reads all of it.
  const admin = await stack.token('owner@test');
  const listed = async (token: string, to = app) => {
    const { data } = (await (await send(MEMORIES, bearer(token), to)).json()) as Json;
    return data.map(({ id }: { id: string }) => id).sort();
  };
  expect(await listed(admin, issuerApp)).toEqual(expect.arrayContaining([kept, shared]));
  expect((await tool(admin, 'read', { path: plan.path }, issuerApp)).says).toContain('mine');
  expect((await tool(admin, 'search', { query: 'zirconium' }, issuerApp)).says).toContain('admins');

  const board = (await connect()).access_token;
  // An editor has no page to say yes on yet, so theirs is said for them.
  const { ctx } = at({ ...none, BOARD_URL });
  const theirs = (await connect((code) => decideBoardCode(ctx, principalId, code, true)))
    .access_token;
  for (const token of [board, theirs]) {
    const me = (await (await as(token, '/v1/me')).json()) as Json;
    expect(me.workspaces).toMatchObject([{ slug: 'kenso', role: 'editor' }]);
    const ids = await listed(token);
    expect(ids).toContain(shared);
    expect(ids).not.toContain(kept);
    expect((await as(token, `${MEMORIES}?folder=vault`)).status).toBe(404);
    const found = await tool(token, 'search', { query: 'zirconium' });
    expect(found.says).toContain('Mondays');
    expect(found.says).not.toMatch(/admins|mine|vault/);
    expect((await tool(token, 'list', {})).says).not.toContain('vault');
    for (const [name, args] of [
      ['read', { path: plan.path }],
      ['read', { id: kept }],
      ['list', { path: 'vault' }],
      ['remember', { text: 'A note about the mine.', folder: 'vault' }],
      ['write', { path: 'vault/new.md', body: 'A new page.' }],
      ['write', { ...plan, body: 'Sell it.', baseVersion: 1 }],
      ['forget', { id: kept, reason: 'Wrong' }],
      ['move_memories', { ids: [shared], to: 'vault' }],
    ] as const) {
      const { failed, says } = await tool(token, name, args);
      expect([name, args, failed], says).toEqual([name, args, true]);
    }
  }
  expect((await listed(board)).includes(shared)).toBe(true); // it did not move
});

// DEV-34831: a person may stand in a pool of agents with their own fixed address. Their board has no
// pool: at the tool it neither takes them out of theirs with busy_until, nor finds one, nor sends to it.
it('has no pool of agents at the tool, its person’s own neither', async () => {
  await messagesOn();
  const { principal } = await made(owner.get('/v1/me'));
  await made(owner.put(`members/${principal.id}/address`, { address: 'owner-desk' }));
  await made(owner.put(`agent-pools/help-desk/members/${principal.id}`, {}));
  // And an agent of theirs, as nobody finds themselves.
  const helper = await made(owner.post('agents', { name: 'helper', owner: 'owner@test' }));
  await made(owner.post(`agents/${helper.id}/keys`, {}));
  await made(owner.put(`agents/${helper.id}/address`, { address: 'help-desk-1' }));
  await made(owner.put(`agent-pools/help-desk/members/${helper.id}`, {}));
  const agent = await made(owner.post('agents', { name: 'asker' }));
  const { key } = await made(owner.post(`agents/${agent.id}/keys`, {}));
  const asks = rest(stack, key);
  const from = await made(
    asks.put('agent-sessions', { harness: 'claude-code', session: 'asks', state: 'working' }),
  );
  const question = { from: from.address, to: 'owner-desk', text: 'Ready?', needsReply: true };
  const { ref } = (await made(asks.post('agent-messages', question))).data[0];
  const busyUntil = async () =>
    (
      await stack.adminSql`
        select count(*)::int as n, count(busy_until)::int as busy from agent_pool_members`
    )[0];

  const { access_token: token } = await connect();
  const hour = new Date(Date.now() + 3_600_000).toISOString();
  // Refused before the answer it goes with is sent, so nothing is answered twice.
  for (const args of [
    { take: true, busy_until: hour },
    { reply_to: ref, text: 'Yes', busy_until: hour },
  ]) {
    const { failed, says } = await tool(token, 'message', args);
    expect([failed, says]).toEqual([true, expect.stringContaining('A board changes no pool')]);
  }
  expect(await busyUntil()).toEqual({ n: 2, busy: 0 });
  const found = await tool(token, 'message', { find: 'desk' });
  expect([found.failed, found.says]).toEqual([false, expect.stringContaining('help-desk-1')]);
  expect(found.says).not.toContain('one of 1');
  const sent = await tool(token, 'message', { to: 'help-desk', text: 'Hello' });
  expect([sent.failed, sent.says]).toEqual([true, expect.stringContaining('No such agent')]);
  // Its person, signed in themselves, has all of it.
  const person = await stack.token('owner@test');
  const seen = await tool(person, 'message', { find: 'desk' }, issuerApp);
  expect([seen.failed, seen.says]).toEqual([false, expect.stringContaining('one of 1')]);
  const answered = await tool(
    person,
    'message',
    { reply_to: ref, text: 'Yes', busy_until: hour },
    issuerApp,
  );
  expect(answered.failed, answered.says).toBe(false);
  expect(await busyUntil()).toEqual({ n: 2, busy: 1 });
  for (const { id } of [principal, helper]) {
    expect((await owner.del(`agent-pools/help-desk/members/${id}`)).status).toBe(200);
  }
  expect((await owner.del(`members/${principal.id}/address`)).status).toBe(200);
});

it('tells the database on each way in that the caller is a board', async () => {
  await messagesOn();
  const { access_token: token } = await connect();
  const { db, statements } = recordingDb((stack.ctx as Ctx).db);
  const watched = at({ ...none, BOARD_URL }, db).app;
  const ways = { ...WAYS };
  for (const path of ['', '/jobs', '/brief']) {
    ways[`agent-board${path}`] = (one, to) =>
      send(`/v1/workspaces/kenso/agent-board${path}`, bearer(one), to);
  }
  ways['agent-board/search'] = (one, to) => {
    const headers = { ...bearer(one).headers, 'Content-Type': 'application/json' };
    const body = JSON.stringify({ q: 'rate' });
    return send('/v1/workspaces/kenso/agent-board/search', { method: 'POST', headers, body }, to);
  };
  for (const [way, open] of Object.entries(ways)) {
    statements.length = 0;
    expect([way, (await open(token, watched)).status]).toEqual([way, 200]);
    const scoped = statements.filter(({ sql: asked }) => asked.includes("'app.principal_id'"));
    const unmarked = scoped.filter(({ sql: asked }) => !asked.includes("'app.board', 'on'"));
    // The sign-in reads the person's own name before there is a caller to mark: /mcp signs in twice,
    // for the person and then for their team.
    expect([way, unmarked.length]).toEqual([way, way === '/mcp' ? 2 : 1]);
    expect(scoped.length, way).toBeGreaterThan(unmarked.length);
  }
});

it('refuses a removed member at once on each way in', async () => {
  await messagesOn();
  const { principalId } = await made(
    owner.post('members', { email: 'leaver@test', role: 'admin' }),
  );
  const cookie = await enter('leaver@test');
  const tokens = await connect(async (user_code) => {
    const headers = { ...OWN, Cookie: cookie };
    return (await press({ user_code, decision: 'allow' }, headers)).status === 200;
  });
  expect(await statuses(tokens.access_token)).toEqual(every(200));
  expect((await owner.del(`members/${principalId}`)).status).toBe(204);
  expect(await statuses(tokens.access_token)).toEqual(every(401));
  expect((await refresh(tokens.refresh_token)).body.error).toBe('invalid_grant');
  // In no team, with the page session of before: no yes of theirs counts, on the page or behind it.
  const late = await begin();
  const headers = { ...OWN, Cookie: cookie };
  const pressed = await press({ user_code: late.user_code, decision: 'allow' }, headers);
  expect(await pressed.text()).not.toContain('Connected');
  const { ctx } = at({ ...none, BOARD_URL });
  expect(await decideBoardCode(ctx, principalId, late.user_code, true)).toBe(false);
  expect((await poll(late.device_code)).body.error).toBe('authorization_pending');
  // Added again, they are a member with no board: that takes a new yes.
  await made(owner.post('members', { email: 'leaver@test', role: 'admin' }));
  expect(await statuses(tokens.access_token)).toEqual(every(401));
});

it('gives the role its person has at the yes and at each request, and no role above a member in an organization', async () => {
  await messagesOn();
  const { principalId } = await made(
    owner.post('members', { email: 'demoted@test', role: 'admin' }),
  );
  // The page session began as an admin's. The yes is said as a viewer.
  const cookie = await enter('demoted@test');
  const now = (role: string) => made(owner.patch(`members/${principalId}`, { role }));
  await now('viewer');
  const { access_token: token } = await connect(async (user_code) => {
    const headers = { ...OWN, Cookie: cookie };
    return (await press({ user_code, decision: 'allow' }, headers)).status === 200;
  });
  const me = async (one: string) => (await (await as(one, '/v1/me')).json()) as Json;
  let pages = 0;
  const writes = async () => {
    pages += 1;
    return !(await tool(token, 'write', { path: `demoted-${pages}.md`, body: 'A page.' })).failed;
  };
  expect((await me(token)).workspaces).toMatchObject([{ slug: 'kenso', role: 'viewer' }]);
  expect(await writes()).toBe(false);
  // The same token at later requests: the role of the day, an editor at most.
  for (const [role, shown] of [
    ['editor', 'editor'],
    ['admin', 'editor'],
    ['viewer', 'viewer'],
  ] as const) {
    await now(role);
    expect((await me(token)).workspaces).toMatchObject([{ slug: 'kenso', role: shown }]);
    expect([role, await writes()]).toEqual([role, shown === 'editor']);
  }

  // The owner of the organization is one on any other way in, and a member through a board.
  const theirs = (await owner.get('/v1/me')).body;
  expect(theirs.workspaces).toMatchObject([{ slug: 'kenso', role: 'admin', orgRole: 'owner' }]);
  expect(theirs.organizations).toMatchObject([{ role: 'owner' }]);
  const shown = await me((await connect()).access_token);
  expect(shown.workspaces).toMatchObject([{ slug: 'kenso', role: 'editor', orgRole: 'member' }]);
  expect(shown.organizations).toEqual([{ ...theirs.organizations[0], role: 'member' }]);
});

it('keeps the code a person has opened while many addresses ask for more than may wait', async () => {
  const { user_code, device_code, verification_uri_complete: link } = await begin();
  const page = await get(link.slice(ORIGIN.length));
  expect([page.status, (await page.text()).includes(user_code)]).toEqual([200, true]);
  const unopened = await begin();
  // Each from an address of its own, so no limit per address holds them back.
  for (let asked = 0; asked < 1010; asked += 10) {
    const ten = Array.from({ length: 10 }, () => postForm('/oauth/device_authorization', BOARD));
    for (const { status } of await Promise.all(ten)) expect(status).toBe(200);
  }
  expect((await poll(unopened.device_code)).body.error).toBe('expired_token');
  expect((await press({ user_code, decision: 'allow' })).status).toBe(200);
  expect((await poll(device_code)).status).toBe(200);
});

it('keeps the code a person compares while one address asks for many', async () => {
  const { user_code, device_code } = await begin();
  const started = Date.now();
  const clock = vi.spyOn(Date, 'now');
  try {
    // As long as a code waits, and the minute it began in: 1,210 requests.
    for (let minute = 0; minute <= 10; minute += 1) {
      clock.mockReturnValue(started + minute * 60_000);
      const said: number[] = [];
      while (said.length < 110) {
        const ten = Array.from({ length: 10 }, () =>
          postForm('/oauth/device_authorization', BOARD, { 'CF-Connecting-IP': '192.0.2.8' }),
        );
        said.push(...(await Promise.all(ten)).map(({ status }) => status));
      }
      const count = (status: number) => said.filter((one) => one === status).length;
      expect([minute, count(200), count(429)]).toEqual([minute, 30, 80]);
    }
  } finally {
    clock.mockRestore();
  }
  expect((await press({ user_code, decision: 'allow' })).status).toBe(200);
  expect((await poll(device_code)).status).toBe(200);
});

it('keeps Connect working for everyone else while one person has opened more codes than may wait', async () => {
  const me = (await owner.get('/v1/me')).body.principal.id as string;
  await stack.adminSql`delete from board_codes`;
  await stack.adminSql`
    insert into board_codes (device_hash, user_hash, expires_at, created_at, principal_id)
    select 'pile-d' || i, 'pile-u' || i, now() + interval '10 minutes',
           now() - i * interval '1 second', ${me}
      from generate_series(1, 1000) i`;
  const piled = async () =>
    (
      await stack.adminSql`select count(*)::int as n from board_codes where user_hash like 'pile-%'`
    )[0]?.n;
  // Somebody else presses Connect, and then more boards ask: their code is still there.
  await made(owner.post('members', { email: 'other@test', role: 'admin' }));
  const mine = { ...OWN, Cookie: await enter('other@test') };
  const { device_code, user_code } = await begin();
  for (let asked = 0; asked < 30; asked += 1) await begin();
  expect(await piled()).toBe(969); // the pile is what shrank, a code for each new one
  expect((await poll(device_code)).body.error).toBe('authorization_pending');
  expect((await press({ user_code, decision: 'allow' }, mine)).status).toBe(200);
  expect((await poll(device_code)).status).toBe(200);
});

it('fails no request and leaves no sign-in when a removal meets a refresh, a yes and a fetch', async () => {
  const add = () => made(owner.post('members', { email: 'racer@test', role: 'admin' }));
  const { principalId } = await add();
  const signIns = async () =>
    (
      await stack.adminSql`
        select count(*)::int as n from board_sign_ins where principal_id = ${principalId}`
    )[0]?.n;
  for (let round = 0; round < ROUNDS; round += 1) {
    // A new page session each time: a removal ends the one before.
    const mine = { ...OWN, Cookie: await enter('racer@test') };
    const allow = (user_code: string) => press({ user_code, decision: 'allow' }, mine);
    const tokens = await connect(async (code) => (await allow(code)).status === 200);
    const second = await begin();
    // All at once: the removal, a refresh, and a yes sent to the form with its fetch behind it.
    const [gone, renewed, fetched] = await Promise.all([
      owner.del(`members/${principalId}`),
      refresh(tokens.refresh_token),
      allow(second.user_code).then(async (pressed) => ({
        pressed: pressed.status,
        ...(await poll(second.device_code)),
      })),
    ]);
    // Each got an answer of its own kind: the removal went through, and no other is a 503.
    expect(gone.status, `round ${round}`).toBe(204);
    for (const status of [renewed.status, fetched.pressed, fetched.status]) {
      expect([200, 400], `round ${round}`).toContain(status);
    }
    expect(await signIns(), `round ${round}`).toBe(0);
    // Added again at once: nothing from before works, and the code gives no token.
    await add();
    expect((await poll(second.device_code)).status, `round ${round}`).toBe(400);
    expect((await refresh(tokens.refresh_token)).body.error).toBe('invalid_grant');
    expect(await signIns(), `round ${round}`).toBe(0);
  }
}, 120_000);

it('puts no token, code or hash in an answer, a header, a log line or the audit log', async () => {
  await messagesOn();
  const lines: string[] = [];
  const spies = (['log', 'warn', 'error'] as const).map((to) =>
    vi.spyOn(console, to).mockImplementation((...said: unknown[]) => {
      lines.push(said.join(' '));
    }),
  );
  const answers: string[] = [];
  const keep = async (answer: Response) => {
    answers.push(`${JSON.stringify([...answer.headers])} ${await answer.text()}`);
    return answer.status;
  };
  const { device_code, user_code } = await begin();
  try {
    await press({ user_code, decision: 'allow' });
    const { body } = await poll(device_code);
    const [token, again] = [body.access_token as string, body.refresh_token as string];
    for (const open of Object.values(WAYS)) expect(await keep(await open(token))).toBe(200);
    const note = { text: 'The board keeps this for the audit log.' };
    expect(await keep(await callTool(token, 'remember', note))).toBe(200);
    expect(await keep(await callTool(token, 'read', { path: 'nowhere.md' }))).toBe(200);
    expect(await keep(await as(token, '/v1/workspaces/kenso/agents'))).toBe(403);
    expect(await keep(await as(token, '/v1/workspaces/nowhere/memories'))).toBe(404);
    // A database that refuses: its own error holds the statement's parameters, the hash among them.
    const { db } = stack.ctx as Ctx;
    const failing = new Proxy(db, {
      get: (target, prop, receiver) =>
        prop === 'execute'
          ? (query: SQL) => target.execute(sql`${query} from nowhere`)
          : Reflect.get(target, prop, receiver),
    });
    const broken = at({ ...none, BOARD_URL }, failing).app;
    for (const open of Object.values(WAYS)) expect(await keep(await open(token, broken))).toBe(500);
    const renew = { ...BOARD, grant_type: 'refresh_token', refresh_token: again };
    const trade = { ...BOARD, grant_type: DEVICE, device_code };
    for (const form of [renew, trade]) {
      expect(await keep(await postForm('/oauth/token', form, {}, broken))).toBe(500);
    }
    expect(await keep(await postForm('/oauth/token', trade))).toBe(400); // used up
    expect(await keep(await postForm('/oauth/revoke', { ...BOARD, token }))).toBe(200);
    for (const open of Object.values(WAYS)) expect(await keep(await open(token))).toBe(401);
    expect(await keep(await postForm('/oauth/token', renew))).toBe(400);

    const rows = await stack.adminSql`select * from audit_events`;
    const audit = rows.map((row) => JSON.stringify(row));
    expect(audit.some((row) => row.includes('memory.'))).toBe(true);
    expect(lines.filter((line) => line.includes('Unhandled error'))).toHaveLength(6);
    const letters = user_code.replace('-', '');
    for (const secret of [token, again, device_code, user_code, letters]) {
      const hash = createHash('sha256').update(secret).digest('hex');
      for (const [where, texts] of Object.entries({ answers, lines, audit })) {
        const held = texts.filter((text) => text.includes(secret) || text.includes(hash));
        expect([where, held]).toEqual([where, []]);
      }
    }
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
});

const AGAIN_SOON = 'The database was busy with another change. Send the request again in a second.';
/**
 * How many backends of the stack's database wait for a lock. From pg_locks, which every role
 * reads; a wait for a row names no database, so a backend counts by what it holds in this one.
 */
const waiting = async () =>
  (
    await stack.adminSql`
      select count(distinct w.pid)::int as n from pg_locks w
       where not w.granted
         and w.pid in (select l.pid from pg_locks l
                        where l.database = (select oid from pg_database
                                             where datname = current_database()))`
  )[0]?.n as number;

it('answers 503 with nothing done when Postgres ends a board request in the deadlock of two admins, and the same request then works', async () => {
  // DEV-37661, older than the board: an admin who is removed while another admin of the team
  // leaves each wait for the other's row, and Postgres ends one of the two. A board request of
  // the removed admin waits for their row as well, and the leave stands in line behind it: so
  // the request is in that circle, and is the one Postgres ends when it has waited longest.
  const [timeout] = await stack.adminSql`
    select extract(epoch from current_setting('deadlock_timeout')::interval) * 1000 as ms`;
  const rows = async () => ({
    codes: [...(await stack.adminSql`select * from board_codes order by id`)],
    signIns: [...(await stack.adminSql`select * from board_sign_ins order by id`)],
    tokens: [...(await stack.adminSql`select * from board_tokens order by id`)],
  });
  for (const kind of ['yes', 'open', 'fetch', 'refresh'] as const) {
    let ended = false;
    for (let round = 0; round < 5 && !ended; round += 1) {
      const [goes, leaves] = [`goes-${kind}-${round}@test`, `leaves-${kind}-${round}@test`];
      const { principalId } = await made(owner.post('members', { email: goes, role: 'admin' }));
      await made(owner.post('members', { email: leaves, role: 'admin' }));
      const leaver = rest(stack, await stack.token(leaves));
      const mine = { ...OWN, Cookie: await enter(goes) };
      const allow = (user_code: string) => press({ user_code, decision: 'allow' }, mine);
      // What the board holds when its request comes: a sign-in for a refresh, a yes for a fetch.
      const tokens =
        kind === 'refresh'
          ? await connect(async (code) => (await allow(code)).status === 200)
          : undefined;
      const begun = await begin();
      if (kind === 'fetch') expect((await allow(begun.user_code)).status).toBe(200);
      const ask = {
        yes: () => allow(begun.user_code),
        open: () => get(`/oauth/device?user_code=${begun.user_code}`, mine.Cookie),
        fetch: () =>
          postForm('/oauth/token', {
            ...BOARD,
            grant_type: DEVICE,
            device_code: begun.device_code,
          }),
        refresh: () =>
          postForm('/oauth/token', {
            ...BOARD,
            grant_type: 'refresh_token',
            refresh_token: tokens?.refresh_token ?? '',
          }),
      }[kind];
      const before = await rows();

      let answered = 0;
      const later = <T>(answer: Promise<T>) => {
        const counted = () => {
          answered += 1;
        };
        answer.then(counted, counted);
        return answer;
      };
      const lined = async (n: number) => {
        for (let tried = 0; tried < 500; tried += 1) {
          if ((await waiting()) + answered >= n) return;
          await new Promise((done) => setTimeout(done, 20));
        }
        throw new Error(`${n} should wait for a lock or be over, ${answered} are over`);
      };
      // Somebody holds the row of the admin who goes. The removal is the first in line for it,
      // the board's request the second, and the leave, which has its own row by then, the third.
      let free: () => void = () => {};
      await new Promise<void>((taken) => {
        void stack.adminSql.begin(async (tx) => {
          await tx`select 1 from workspace_members where principal_id = ${principalId} for update`;
          taken();
          await new Promise<void>((done) => {
            free = done;
          });
        });
      });
      const removal = later(owner.del(`members/${principalId}`));
      await lined(1);
      const asked = later(ask());
      await lined(2);
      const leaving = later(leaver.post('leave'));
      await lined(3);
      // Each has looked for a deadlock once and found none. From here on only a new wait looks
      // again: the board's, for the removal that now has the row, and then the removal's, for
      // the row of the admin who leaves.
      await new Promise((done) => setTimeout(done, Number(timeout?.ms) + 500));
      free();
      const [gone, answer, left] = await Promise.all([removal, asked, leaving]);
      // The older deadlock itself: one of the two admins' requests is ended, never both.
      expect([gone.status, left.status].sort(), `${kind} ${round}`).toEqual([204, 503]);
      // When the removal reached its wait too late, the board's request waited and answered.
      if (answer.status !== 503) continue;
      ended = true;
      expect(answer.headers.get('retry-after'), kind).toBe('1');
      // The board reads a code it sends again on; the person reads a page that says so.
      const said = await answer.text();
      if (kind === 'yes' || kind === 'open') expect(said, kind).toContain(AGAIN_SOON);
      else expect(JSON.parse(said), kind).toMatchObject({ error: { code: 'busy' } });
      const signIns = (
        await stack.adminSql`
          select count(*)::int as n from board_sign_ins where principal_id = ${principalId}`
      )[0]?.n;
      if (gone.status === 503) {
        // The removal was ended as well, so the person is an admin still. Nothing changed: no
        // yes was lost, no code was spent, no token was used up.
        expect(await rows(), kind).toEqual(before);
        // And the same request, sent again, does what it was sent for.
        const again = await ask();
        expect(again.status, kind).toBe(200);
        if (kind === 'yes' || kind === 'open') {
          if (kind === 'open') expect((await allow(begun.user_code)).status).toBe(200);
          expect((await poll(begun.device_code)).status, kind).toBe(200);
        } else {
          const got = (await again.json()) as Record<'access_token', string>;
          expect(await works(got.access_token), kind).toBe(true);
        }
      } else {
        // The removal went through: nothing of theirs is left, as after any removal.
        expect(signIns, kind).toBe(0);
        expect((await poll(begun.device_code)).status, kind).toBe(400);
        if (tokens) expect((await refresh(tokens.refresh_token)).status, kind).toBe(400);
      }
    }
    expect(ended, `a ${kind} that Postgres ended`).toBe(true);
  }
}, 120_000);
