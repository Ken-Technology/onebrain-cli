// DEV-32636: a server with built-in sign-in is the authorization server of its own MCP clients. The
// official client library connects from the address alone, the test pressing the browser's button.
// Then each way in that must stay shut. Requests are made in process, each from its own address.
import { createHash, randomBytes } from 'node:crypto';
import dns from 'node:dns/promises';
import { EventEmitter } from 'node:events';
import https from 'node:https';
import { Readable } from 'node:stream';
import {
  type OAuthClientProvider,
  UnauthorizedError,
} from '@modelcontextprotocol/sdk/client/auth.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Ctx } from '@onebrain/domain';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { inviteLink } from '../../../packages/domain/src/invite-link.ts';
import { createApp } from '../src/app.ts';
import { createOidcIdentityProvider } from '../src/auth.ts';
import { type Stack, startStack } from './acceptance/helpers.ts';

const ORIGIN = 'https://brain.test';
const RESOURCE = `${ORIGIN}/mcp`;
const BACK = 'http://localhost:3118/callback';
const DOCUMENT = 'https://claude.test/oauth/client-metadata';
const OWN = { Origin: ORIGIN, 'Sec-Fetch-Site': 'same-origin' };

let stack: Stack;
let app: ReturnType<typeof createApp>; // no issuer
let issuerApp: ReturnType<typeof createApp>;
let session: string; // the owner's, from a page link
let address = 0;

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
const postForm = (path: string, form: Record<string, string>, headers = {}) =>
  send(path, { method: 'POST', body: new URLSearchParams(form), headers });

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

const register = (body: unknown) =>
  send('/oauth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
async function newClient(redirect = BACK, name = 'Test App'): Promise<string> {
  const response = await register({ client_name: name, redirect_uris: [redirect] });
  expect(response.status).toBe(201);
  return ((await response.json()) as { client_id: string }).client_id;
}

const pkce = () => {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
};
/** What a client sends the browser with. A value of undefined leaves the parameter out. */
function asking(
  clientId: string,
  challenge: string,
  more: Record<string, string | undefined> = {},
) {
  const all: Record<string, string | undefined> = {
    response_type: 'code',
    client_id: clientId,
    redirect_uri: BACK,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state: 'a state & more',
    resource: RESOURCE,
    ...more,
  };
  return Object.fromEntries(
    Object.entries(all).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );
}
const at = (asked: Record<string, string>) => `/oauth/authorize?${new URLSearchParams(asked)}`;

/** The fields of the page's one form, as a browser without scripts would send them. */
function fieldsOf(html: string): Record<string, string> {
  const plain = (text: string) =>
    text.replaceAll('&quot;', '"').replaceAll('&#39;', "'").replaceAll('&amp;', '&');
  const inputs = html.matchAll(/<input type="hidden" name="([^"]*)" value="([^"]*)">/g);
  return Object.fromEntries([...inputs].map((one) => [one[1], plain(one[2] as string)]));
}
/** Opens the page, presses its button, and answers where the browser is sent. */
async function decide(asked: Record<string, string>, decision = 'allow', cookie = session) {
  const page = await get(at(asked), cookie);
  const html = await page.text();
  expect(page.status, html).toBe(200);
  const sent = await postForm(
    '/oauth/authorize',
    { workspace: 'kenso', ...fieldsOf(html), decision },
    { ...OWN, Cookie: cookie },
  );
  expect(sent.status, await sent.clone().text()).toBe(303);
  return new URL(sent.headers.get('location') as string);
}
const codeFor = async (clientId: string, challenge: string, more = {}) =>
  (await decide(asking(clientId, challenge, more))).searchParams.get('code') as string;

type Answer = { status: number; body: Record<string, string>; headers: Headers };
async function token(form: Record<string, string>): Promise<Answer> {
  const response = await postForm('/oauth/token', form);
  const body = (await response.json()) as Record<string, string>;
  return { status: response.status, body, headers: response.headers };
}
const trade = (clientId: string, code: string, verifier: string, more = {}) =>
  token({
    grant_type: 'authorization_code',
    client_id: clientId,
    code,
    code_verifier: verifier,
    redirect_uri: BACK,
    resource: RESOURCE,
    ...more,
  });
const refresh = (clientId: string, value: string, more = {}) =>
  token({ grant_type: 'refresh_token', client_id: clientId, refresh_token: value, ...more });
/** A client, a code and what it was traded for. */
async function connected(name = 'Test App') {
  const clientId = await newClient(BACK, name);
  const { verifier, challenge } = pkce();
  const code = await codeFor(clientId, challenge);
  const { status, body } = await trade(clientId, code, verifier);
  expect(status, JSON.stringify(body)).toBe(200);
  return {
    clientId,
    code,
    verifier,
    key: body.access_token as string,
    next: body.refresh_token as string,
  };
}
const works = async (key: string) =>
  (await send('/v1/device', { headers: { Authorization: `Bearer ${key}` } })).status === 200;

beforeAll(async () => {
  stack = await startStack();
  await stack.bootstrap('Kenso', 'owner@test', 'kenso');
  const ctx = stack.ctx as Ctx;
  const none = { OIDC_ISSUER: undefined, OIDC_AUDIENCE: undefined, OIDC_WEB_CLIENT_ID: undefined };
  const env = { ...ctx.env, ...none, PUBLIC_URL: ORIGIN };
  app = createApp({ ctx: { ...ctx, env, identity: createOidcIdentityProvider(env) } });
  issuerApp = createApp({ ctx });
  session = await enter('owner@test');
});
afterAll(() => stack?.stop());
afterEach(() => vi.restoreAllMocks());

/** What a client of the official library keeps, in memory. */
class Provider implements OAuthClientProvider {
  saved: Record<string, unknown> = {};
  opened: URL | null = null;
  redirectUrl = BACK;
  clientMetadata = { client_name: 'Claude Code', redirect_uris: [BACK] };
  clientInformation = () => this.saved.client as never;
  saveClientInformation = (client: unknown) => {
    this.saved.client = client;
  };
  tokens = () => this.saved.tokens as never;
  saveTokens = (tokens: unknown) => {
    this.saved.tokens = tokens;
  };
  codeVerifier = () => this.saved.verifier as string;
  saveCodeVerifier = (verifier: string) => {
    this.saved.verifier = verifier;
  };
  state = () => 'the state';
  redirectToAuthorization = (url: URL) => {
    this.opened = url;
  };
}

describe('the official MCP client library', () => {
  it('connects from only the address, searches, and renews its key', async () => {
    const provider = new Provider();
    const transport = () =>
      new StreamableHTTPClientTransport(new URL(RESOURCE), {
        authProvider: provider,
        fetch: (url, init) => send(String(url), init as RequestInit),
      });
    const first = transport();
    const client = () => new Client({ name: 'test', version: '1' });
    await expect(client().connect(first)).rejects.toThrow(UnauthorizedError);
    const opened = provider.opened as URL;
    expect(opened.origin + opened.pathname).toBe(`${ORIGIN}/oauth/authorize`);

    const back = await decide(Object.fromEntries(opened.searchParams));
    expect(back.origin + back.pathname).toBe(BACK);
    expect(Object.fromEntries(back.searchParams)).toEqual({
      code: expect.any(String),
      state: 'the state',
      iss: ORIGIN,
    });
    await first.finishAuth(back.searchParams.get('code') as string);

    const search = async () => {
      const connection = client();
      await connection.connect(transport());
      return connection.callTool({ name: 'search', arguments: { query: 'renewal' } });
    };
    expect((await search()).isError).toBeFalsy();

    // The key is over: the library trades its refresh token for the next one by itself.
    const old = (provider.saved.tokens as { access_token: string }).access_token;
    await stack.adminSql`update agent_keys set expires_at = now() where key_id = ${old.slice(3, 15)}`;
    expect((await search()).isError).toBeFalsy();
    expect((provider.saved.tokens as { access_token: string }).access_token).not.toBe(old);
  });
});

describe('the documents', () => {
  // The scopes over the coding agents are in neither: a client asks for each one that is listed.
  it('name this server and describe it', async () => {
    for (const path of ['', '/mcp']) {
      const resource = await send(`/.well-known/oauth-protected-resource${path}`);
      expect(await resource.json()).toEqual({
        resource: RESOURCE,
        authorization_servers: [ORIGIN],
        scopes_supported: ['read', 'remember', 'write'],
        bearer_methods_supported: ['header'],
        resource_name: 'One Brain',
      });
      const server = await send(`/.well-known/oauth-authorization-server${path}`);
      expect(server.headers.get('access-control-allow-origin')).toBe('*');
      expect(await server.json()).toEqual({
        issuer: ORIGIN,
        authorization_endpoint: `${ORIGIN}/oauth/authorize`,
        token_endpoint: `${ORIGIN}/oauth/token`,
        registration_endpoint: `${ORIGIN}/oauth/register`,
        scopes_supported: ['read', 'remember', 'write'],
        response_types_supported: ['code'],
        response_modes_supported: ['query'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        token_endpoint_auth_methods_supported: ['none'],
        code_challenge_methods_supported: ['S256'],
        client_id_metadata_document_supported: true,
        authorization_response_iss_parameter_supported: true,
      });
    }
  });

  it('change nothing on a server with an issuer, which has none of the routes', async () => {
    const { issuer } = (stack.ctx as Ctx).identity.metadata();
    const document = await send('/.well-known/oauth-protected-resource', {}, issuerApp);
    expect(await document.json()).toMatchObject({
      authorization_servers: [issuer],
      scopes_supported: ['openid', 'email', 'profile', 'offline_access'],
    });
    const none = { error: { code: 'not_found', message: 'No such route' } };
    for (const [method, path] of [
      ['GET', '/oauth/authorize'],
      ['POST', '/oauth/authorize'],
      ['POST', '/oauth/token'],
      ['POST', '/oauth/register'],
    ] as const) {
      const response = await send(path, { method }, issuerApp);
      expect([path, response.status, await response.json()]).toEqual([path, 404, none]);
    }
  });
});

describe('the page', () => {
  it('says which app, where it goes back to, which team and what it may do', async () => {
    const clientId = await newClient(BACK, '<b>Claude</b>\u202e Code');
    const page = await get(at(asking(clientId, pkce().challenge)));
    const html = await page.text();
    expect(page.status).toBe(200);
    expect(html).toContain('&lt;b&gt;Claude&lt;/b&gt; Code');
    for (const text of [BACK, 'localhost:3118', 'Kenso', 'owner@test', 'read and save']) {
      expect(html).toContain(text);
    }
    expect(html).toContain('did not check'); // it named itself
    expect(html).not.toContain('<script');
    expect(page.headers.get('cache-control')).toBe('no-store, no-transform');
    // An app that opened the page in a window of its own still hears from it afterwards.
    expect(page.headers.get('cross-origin-opener-policy')).toBe('unsafe-none');
    expect(page.headers.get('content-security-policy')).toMatch(
      /default-src 'none'.*form-action 'self' http:\/\/localhost:3118;.*frame-ancestors 'none'/,
    );
  });

  it('says an app that asks to read only reads', async () => {
    const asked = asking(await newClient(), pkce().challenge, { scope: 'read' });
    const html = await (await get(at(asked))).text();
    expect(html).toContain('wants to read your memories');
    expect(html).toContain('It sees what you can');
  });

  it('says how to get a session when there is none, and looks nothing up', async () => {
    const lookup = vi.spyOn(dns, 'lookup');
    for (const clientId of ['A'.repeat(43), DOCUMENT]) {
      const page = await get(at(asking(clientId, pkce().challenge)), '');
      const html = await page.text();
      expect(page.status).toBe(200);
      expect(html).toContain('onebrain server link');
      expect(html).toContain('onebrain connect'); // for a member, who gets no page link
      expect(html).toContain('href="/oauth/authorize?'); // the way back here once signed in
      expect(html).not.toContain('<form');
    }
    expect(lookup).not.toHaveBeenCalled();
  });

  it('sends the browser back with access_denied, the state and the issuer when refused', async () => {
    const back = await decide(asking(await newClient(), pkce().challenge), 'deny');
    expect(Object.fromEntries(back.searchParams)).toEqual({
      error: 'access_denied',
      state: 'a state & more',
      iss: ORIGIN,
    });
  });

  it("takes the button's form from its own page only", async () => {
    const asked = asking(await newClient(), pkce().challenge);
    const codes = () => stack.adminSql`select count(*)::int as n from oauth_codes`;
    const [before] = await codes();
    for (const headers of [
      {},
      { Origin: 'https://evil.test' },
      { Origin: 'null' },
      { Origin: ORIGIN, 'Sec-Fetch-Site': 'cross-site' },
      { Origin: ORIGIN, 'Sec-Fetch-Site': 'same-site' },
    ]) {
      const form = { ...asked, workspace: 'kenso', decision: 'allow' };
      const sent = await postForm('/oauth/authorize', form, { ...headers, Cookie: session });
      expect([sent.status, sent.headers.get('location')]).toEqual([403, null]);
    }
    // From its own page, without a session: the page that says how to get one.
    const form = { ...asked, workspace: 'kenso', decision: 'allow' };
    const out = await postForm('/oauth/authorize', form, OWN);
    expect([out.headers.get('location'), await out.text()]).toEqual([
      null,
      expect.stringContaining('onebrain server link'),
    ]);
    // A team the person is not in is no team at all.
    const other = await postForm(
      '/oauth/authorize',
      { ...form, workspace: 'elsewhere' },
      { ...OWN, Cookie: session },
    );
    expect([other.status, other.headers.get('location')]).toEqual([404, null]);
    expect((await codes())[0]?.n).toBe(before?.n);
  });

  it('sends nobody anywhere for a request that is not right', async () => {
    const clientId = await newClient();
    const { challenge } = pkce();
    const wrong: Record<string, Record<string, string | undefined>> = {
      'another redirect': { redirect_uri: 'https://evil.test/callback' },
      'another path': { redirect_uri: 'http://localhost:3118/other' },
      'another loopback name': { redirect_uri: 'http://127.0.0.1:3118/callback' },
      'no redirect': { redirect_uri: undefined },
      'an unknown client': { client_id: 'A'.repeat(43) },
      'a client id of no shape': { client_id: 'nobody\u0000' },
      'no PKCE': { code_challenge: undefined, code_challenge_method: undefined },
      'no method, which means plain': { code_challenge_method: undefined },
      plain: { code_challenge_method: 'plain' },
      'a wrong resource': { resource: 'https://evil.test/mcp' },
      'no resource': { resource: undefined },
      'another response type': { response_type: 'token' },
    };
    for (const [what, more] of Object.entries(wrong)) {
      const asked = asking(clientId, challenge, more);
      const page = await get(at(asked));
      expect([what, page.status, page.headers.get('location')]).toEqual([what, 400, null]);
      expect(page.headers.get('content-type')).toContain('text/html');
      const form = { ...asked, workspace: 'kenso', decision: 'allow' };
      const sent = await postForm('/oauth/authorize', form, { ...OWN, Cookie: session });
      expect([what, sent.status, sent.headers.get('location')]).toEqual([what, 400, null]);
    }
    const twice = `${at(asking(clientId, challenge))}&redirect_uri=https%3A%2F%2Fevil.test`;
    expect((await get(twice)).status).toBe(400);
  });

  it('lets only the port of a loopback address differ, as an app picks one each time', async () => {
    const clientId = await newClient('http://localhost/callback');
    const { verifier, challenge } = pkce();
    const code = await codeFor(clientId, challenge);
    expect((await trade(clientId, code, verifier)).status).toBe(200);
    const web = await newClient('https://claude.test/callback');
    const other = { redirect_uri: 'https://claude.test:8443/callback' };
    expect((await get(at(asking(web, challenge, other)))).status).toBe(400);
  });
});

describe('the scopes over the coding agents', () => {
  const AGENTS = 'agents:read agents:control agents:admin';
  /** What the page says to a person, without its tags. */
  const said = async (scope: string | undefined, cookie = session) => {
    const page = await get(at(asking(await newClient(), pkce().challenge, { scope })), cookie);
    const text = (await page.text())
      .replace(/<[^>]*>/g, ' ')
      .replaceAll('&#39;', "'")
      .replace(/\s+/g, ' ');
    return { status: page.status, text };
  };
  /** What an app that asks for `scope` gets once its person said yes, and the scopes of its key. */
  const given = async (scope: string | undefined) => {
    const clientId = await newClient();
    const { verifier, challenge } = pkce();
    const code = await codeFor(clientId, challenge, { scope });
    const { body } = await trade(clientId, code, verifier);
    const [row] = await stack.adminSql`
      select array(select unnest(scopes) order by 1) as scopes
        from agent_keys where key_id = ${(body.access_token as string).slice(3, 15)}`;
    return { clientId, body, scopes: row?.scopes };
  };

  it('are asked for in plain words, each by its own, next to what the app does with memories', async () => {
    const all = await said(`read write ${AGENTS}`);
    expect(all.text).toContain('wants to read and save your memories in One Brain');
    expect(all.text).toContain("wants to work with the coding agents on your team's servers");
    for (const words of [
      'See coding agents',
      'Start and steer coding agents',
      'Manage servers, accounts and full access',
    ]) {
      expect(all.text).toContain(words);
    }
    const one = await said('read agents:read');
    expect(one.text).toContain('wants to read your memories in One Brain');
    expect(one.text).toContain('See coding agents');
    expect(one.text).not.toContain('Start and steer');
    expect(one.text).not.toContain('Manage servers');
    expect(one.text).not.toContain('It sees and changes');
  });

  it('do not promise memories to an app that asks for agents alone', async () => {
    const { text } = await said('agents:control');
    expect(text).toContain('Start and steer coding agents');
    expect(text).not.toContain('memories');
    expect(text).not.toContain('It sees');
  });

  it('are neither shown nor given to an app that names no scope, or none that is there', async () => {
    for (const scope of [undefined, 'openid agents', 'agents:* agents:write']) {
      expect([scope, (await said(scope)).text.includes('coding agents')]).toEqual([scope, false]);
      const { body, scopes } = await given(scope);
      expect([scope, body.scope]).toEqual([scope, 'read remember write']);
      expect(scopes).toEqual(['read', 'remember', 'write']);
    }
  });

  it('are given by name, and the renewed key has the same', async () => {
    const { clientId, body, scopes } = await given('agents:control read agents:read');
    expect(body.scope).toBe('read agents:read agents:control');
    expect(scopes).toEqual(['agents:control', 'agents:read', 'read']);
    const next = await refresh(clientId, body.refresh_token as string);
    expect(next.body.scope).toBe('read agents:read agents:control');
  });

  it('are given to steer or manage by a team of which the person is an admin, and by no other', async () => {
    await stack.bootstrap('Third', 'third@test', 'third');
    const [owner] = await stack.adminSql`select id from principals where email = 'owner@test'`;
    await stack.adminSql`
      insert into workspace_members (workspace_id, principal_id, role)
      select id, ${owner?.id}, 'editor' from workspaces where slug = 'third'`;
    try {
      const teams = async (scope: string) => {
        const asked = asking(await newClient(), pkce().challenge, { scope });
        const html = await (await get(at(asked))).text();
        return { asked, lists: html.includes('Third'), fields: fieldsOf(html) };
      };
      expect((await teams('agents:read')).lists).toBe(true);
      const steer = await teams('agents:control');
      expect(steer.lists).toBe(false);
      const allow = (asked: Record<string, string>) =>
        postForm(
          '/oauth/authorize',
          { ...asked, workspace: 'third', decision: 'allow' },
          { ...OWN, Cookie: session },
        );
      const forced = await allow(steer.asked);
      expect([forced.status, forced.headers.get('location')]).toEqual([403, null]);

      // An admin of no team is told, and gets no button.
      await stack.adminSql`
        update workspace_members set role = 'editor' where principal_id = ${owner?.id}`;
      const { status, text } = await said('agents:admin');
      expect(status).toBe(400);
      expect(text).toContain('Only an admin of a team can let an app');
      expect((await said('agents:read')).status).toBe(200);
    } finally {
      await stack.adminSql`
        update workspace_members set role = 'admin' where principal_id = ${owner?.id}
           and workspace_id <> (select id from workspaces where slug = 'third')`;
      await stack.adminSql`
        delete from workspace_members where principal_id = ${owner?.id}
           and workspace_id = (select id from workspaces where slug = 'third')`;
    }
  });

  it('are gone with the admin who gave them: the code gives nothing, and the key loses them', async () => {
    const clientId = await newClient();
    const { verifier, challenge } = pkce();
    const code = await codeFor(clientId, challenge, { scope: 'read agents:control' });
    const connected = await given('read agents:control');
    const role = (to: string) => stack.adminSql`
      update workspace_members m set role = ${to} from principals p
       where p.id = m.principal_id and p.email = 'owner@test'`;
    await role('editor');
    try {
      const late = await trade(clientId, code, verifier);
      expect([late.status, late.body.error]).toEqual([400, 'invalid_grant']);
      const next = await refresh(connected.clientId, connected.body.refresh_token as string);
      expect([next.status, next.body.scope]).toEqual([200, 'read']);
    } finally {
      await role('admin');
    }
  });
});

describe('a code', () => {
  it('gives a key named after the app, of the person, for 30 days', async () => {
    const { key } = await connected('Claude Code');
    const about = await send('/v1/device', { headers: { Authorization: `Bearer ${key}` } });
    expect(await about.json()).toMatchObject({
      workspace: 'kenso',
      agent: { name: expect.stringMatching(/^owner@Claude-Code/) },
      person: { name: 'owner' },
    });
    const [row] = await stack.adminSql`
      select round(extract(epoch from expires_at - now()) / 86400)::int as days,
             array(select unnest(scopes) order by 1) as scopes
        from agent_keys where key_id = ${key.slice(3, 15)}`;
    expect({ ...row }).toEqual({ days: 30, scopes: ['read', 'remember', 'write'] });
  });

  it('answers what the token answer should be, kept by no cache', async () => {
    const clientId = await newClient();
    const { verifier, challenge } = pkce();
    const code = await codeFor(clientId, challenge, { scope: 'openid read' });
    const { body, headers } = await trade(clientId, code, verifier);
    expect(headers.get('cache-control')).toBe('no-store');
    expect(body).toEqual({
      access_token: expect.stringMatching(/^ob_/),
      token_type: 'Bearer',
      expires_in: 30 * 86_400,
      refresh_token: expect.any(String),
      scope: 'read', // the one asked for that a key can have
    });
  });

  it('works once, and a second use ends what the first one gave', async () => {
    const { clientId, code, verifier, key, next } = await connected();
    expect(await works(key)).toBe(true);
    const again = await trade(clientId, code, verifier);
    expect([again.status, again.body.error]).toEqual([400, 'invalid_grant']);
    expect(await works(key)).toBe(false);
    expect((await refresh(clientId, next)).body.error).toBe('invalid_grant');
  });

  it('has one winner of two uses at once, and then none', async () => {
    const clientId = await newClient();
    const { verifier, challenge } = pkce();
    const code = await codeFor(clientId, challenge);
    const both = await Promise.all([
      trade(clientId, code, verifier),
      trade(clientId, code, verifier),
    ]);
    expect(both.map((one) => one.status).sort()).toEqual([200, 400]);
    const won = both.find((one) => one.status === 200) as Answer;
    expect(await works(won.body.access_token as string)).toBe(false);
  });

  it('is used up by a wrong client, verifier or redirect, and is over after 60 seconds', async () => {
    const other = await newClient();
    const answers = new Set<string>();
    for (const [what, spoil] of Object.entries({
      client: (form: Record<string, string>) => ({ ...form, client_id: other }),
      verifier: (form: Record<string, string>) => ({ ...form, code_verifier: pkce().verifier }),
      redirect: (form: Record<string, string>) => ({ ...form, redirect_uri: `${BACK}2` }),
    })) {
      const clientId = await newClient();
      const { verifier, challenge } = pkce();
      const code = await codeFor(clientId, challenge);
      const good = {
        grant_type: 'authorization_code',
        client_id: clientId,
        code,
        code_verifier: verifier,
        redirect_uri: BACK,
      };
      const spoiled = await token(spoil(good));
      expect([what, spoiled.status]).toEqual([what, 400]);
      answers.add(JSON.stringify(spoiled.body));
      expect([what, (await token(good)).status]).toEqual([what, 400]);
    }
    const clientId = await newClient();
    const { verifier, challenge } = pkce();
    const code = await codeFor(clientId, challenge);
    const [row] = await stack.adminSql`
      update oauth_codes set expires_at = now()
       where code_hash = ${createHash('sha256').update(code).digest('hex')}
      returning round(extract(epoch from now() - created_at))::int as age`;
    expect(row?.age).toBeLessThan(5);
    answers.add(JSON.stringify((await trade(clientId, code, verifier)).body));
    answers.add(JSON.stringify((await trade(clientId, 'A'.repeat(43), verifier)).body));
    expect([...answers]).toHaveLength(1); // which of them it was stays unsaid
  });

  it('refuses a wrong resource, another grant and a client nobody knows', async () => {
    const clientId = await newClient();
    const { verifier, challenge } = pkce();
    const code = await codeFor(clientId, challenge);
    const wrong = await trade(clientId, code, verifier, { resource: 'https://evil.test/mcp' });
    expect([wrong.status, wrong.body.error]).toEqual([400, 'invalid_target']);
    const grant = await token({ grant_type: 'password', client_id: clientId });
    expect([grant.status, grant.body.error]).toEqual([400, 'unsupported_grant_type']);
    // A client that was cleaned up registers again on this one.
    const unknown = await trade('A'.repeat(43), code, verifier);
    expect([unknown.status, unknown.body.error]).toEqual([401, 'invalid_client']);
    expect((await trade(clientId, code, verifier)).status).toBe(200);
  });
});

describe('the resource', () => {
  it('is this server however its address is written, and nothing else', async () => {
    const clientId = await newClient();
    const { verifier, challenge } = pkce();
    const resource = 'HTTPS://Brain.Test:443/mcp';
    const code = await codeFor(clientId, challenge, { resource });
    expect((await trade(clientId, code, verifier, { resource })).status).toBe(200);
    for (const other of [
      'https://brain.test/',
      'https://brain.test/MCP',
      'https://brain.test/mcp/',
      'https://brain.test/mcp?a=1',
      'https://brain.test/mcp#a',
      'https://brain.test:8443/mcp',
      'http://brain.test/mcp',
      'https://a@brain.test/mcp',
      'https://brain.test.evil.test/mcp',
      'brain.test/mcp',
    ]) {
      const page = await get(at(asking(clientId, challenge, { resource: other })));
      expect([other, page.status]).toEqual([other, 400]);
    }
  });

  it('is found when PUBLIC_URL itself is written another way', async () => {
    const ctx = stack.ctx as Ctx;
    const none = { OIDC_ISSUER: undefined, OIDC_AUDIENCE: undefined };
    const env = { ...ctx.env, ...none, PUBLIC_URL: 'https://Brain.Test:443' };
    const loud = createApp({ ctx: { ...ctx, env, identity: createOidcIdentityProvider(env) } });
    const asked = asking(await newClient(), pkce().challenge);
    for (const resource of [RESOURCE, 'https://Brain.Test:443/mcp']) {
      const page = await send(at({ ...asked, resource }), { headers: { Cookie: session } }, loud);
      expect([resource, page.status]).toEqual([resource, 200]);
    }
  });
});

describe('a refresh token', () => {
  it('changes with each use, and its key with it', async () => {
    const { clientId, key, next } = await connected();
    const first = await refresh(clientId, next, { resource: RESOURCE });
    expect(first.status).toBe(200);
    expect(first.body.refresh_token).not.toBe(next);
    expect([await works(key), await works(first.body.access_token as string)]).toEqual([
      false,
      true,
    ]);
    const second = await refresh(clientId, first.body.refresh_token as string);
    expect(await works(second.body.access_token as string)).toBe(true);
  });

  it('ends the whole grant when used twice, one after the other or at once', async () => {
    const { clientId, next } = await connected();
    const given = await refresh(clientId, next);
    const again = await refresh(clientId, next);
    expect([again.status, again.body.error]).toEqual([400, 'invalid_grant']);
    expect(await works(given.body.access_token as string)).toBe(false);
    expect((await refresh(clientId, given.body.refresh_token as string)).status).toBe(400);
    const [event] = await stack.adminSql`
      select action from audit_events where action <> 'access.change' order by seq desc limit 1`;
    expect(event?.action).toBe('key.revoke');

    const race = await connected();
    const both = await Promise.all([
      refresh(race.clientId, race.next),
      refresh(race.clientId, race.next),
    ]);
    expect(both.map((one) => one.status).sort()).toEqual([200, 400]);
    const won = both.find((one) => one.status === 200) as Answer;
    expect(await works(won.body.access_token as string)).toBe(false);
  });

  it('is of its own client, and refuses a wrong resource', async () => {
    const { clientId, next } = await connected();
    const other = await refresh(await newClient(), next);
    expect([other.status, other.body.error]).toEqual([400, 'invalid_grant']);
    const wrong = await refresh(clientId, next, { resource: 'https://evil.test/mcp' });
    expect([wrong.status, wrong.body.error]).toEqual([400, 'invalid_target']);
    expect((await refresh(clientId, next)).status).toBe(200);
  });

  it('is over once an admin revokes the key, which the admin page lists as a machine', async () => {
    const { clientId, key, next } = await connected('Revoked App');
    const list = await (await get('/admin/keys')).text();
    expect(list).toContain('owner@Revoked-App');
    const revoked = await postForm(
      '/admin/keys/revoke',
      { workspace: 'kenso', key: key.slice(3, 15) },
      { ...OWN, Cookie: session },
    );
    expect(revoked.status).toBe(303);
    expect(await works(key)).toBe(false);
    expect((await refresh(clientId, next)).body.error).toBe('invalid_grant');
  });
});

describe('registering', () => {
  it('takes https and loopback addresses only, and gives no secret', async () => {
    const good = await register({
      client_name: 'Cursor',
      redirect_uris: ['https://www.cursor.test/callback', 'http://127.0.0.1:8787/callback'],
      token_endpoint_auth_method: 'client_secret_post',
    });
    expect([good.status, await good.json()]).toEqual([
      201,
      {
        client_id: expect.stringMatching(/^[\w-]{43}$/),
        client_id_issued_at: expect.any(Number),
        client_name: 'Cursor',
        redirect_uris: ['https://www.cursor.test/callback', 'http://127.0.0.1:8787/callback'],
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
      },
    ]);
    for (const uri of [
      'http://evil.test/callback',
      'javascript:alert(1)',
      'cursor://callback',
      'https://claude.test@evil.test/',
      'https://evil.test/#code',
      'https://a;script-src%20*/',
      'https://*.test/',
      'https://evil.test\\@claude.test/',
      'https://evil.test/\r\nSet-Cookie: a=b',
      `https://evil.test/${'a'.repeat(1000)}`,
      '/callback',
    ]) {
      const response = await register({ client_name: 'x', redirect_uris: [uri] });
      const { error } = (await response.json()) as { error: string };
      expect([uri, response.status, error]).toEqual([uri, 400, 'invalid_redirect_uri']);
    }
    for (const body of [null, [], {}, { redirect_uris: [] }, { redirect_uris: 'x' }]) {
      expect((await register(body)).status).toBe(400);
    }
    const large = await register({ redirect_uris: [BACK], client_name: 'a'.repeat(70_000) });
    expect(large.status).toBe(413);
  });

  it('takes 30 a minute from one address, as does the token route', async () => {
    for (const path of ['/oauth/register', '/oauth/token']) {
      const statuses: number[] = [];
      let last: Response | undefined;
      for (let n = 0; n < 31; n += 1) {
        last = await postForm(path, {}, { 'CF-Connecting-IP': '192.0.2.7' });
        statuses.push(last.status);
      }
      expect(statuses).toEqual([...new Array(30).fill(400), 429]);
      expect(Number(last?.headers.get('retry-after'))).toBeGreaterThan(0);
      expect(await last?.json()).toMatchObject({ error: 'too_many_requests' });
    }
  });
});

describe("a client's own document", () => {
  const good = {
    client_id: DOCUMENT,
    client_name: 'Claude Code',
    redirect_uris: ['http://localhost/callback', 'http://127.0.0.1/callback'],
    token_endpoint_auth_method: 'none',
  };
  type Served = { status?: number; headers?: Record<string, string>; body?: string | Readable };
  /** What the name resolves to and what the address answers. Records each request's options. */
  function serve(addresses: string[], { status = 200, headers = {}, body }: Served = {}) {
    const asked: https.RequestOptions[] = [];
    vi.spyOn(dns, 'lookup').mockImplementation((async () =>
      addresses.map((one) => ({ address: one, family: one.includes(':') ? 6 : 4 }))) as never);
    vi.spyOn(https, 'get').mockImplementation(((options: https.RequestOptions) => {
      asked.push(options);
      const request = Object.assign(new EventEmitter(), { destroy: () => stream.destroy() });
      const stream =
        body instanceof Readable ? body : Readable.from([body ?? JSON.stringify(good)]);
      const response = Object.assign(stream, {
        statusCode: status,
        headers: { 'content-type': 'application/json', ...headers },
      });
      options.signal?.addEventListener('abort', () => stream.destroy(new Error('aborted')));
      setImmediate(() => request.emit('response', response));
      return request;
    }) as never);
    return asked;
  }
  const open = (clientId = DOCUMENT) => get(at(asking(clientId, pkce().challenge)));

  it('is read from the address that was checked, and connects the app', async () => {
    const asked = serve(['93.184.216.34']);
    const { verifier, challenge } = pkce();
    const page = await get(at(asking(DOCUMENT, challenge)));
    const html = await page.text();
    expect(html).toContain('Claude Code');
    expect(html).toContain('claude.test');
    expect(asked).toEqual([
      expect.objectContaining({
        host: '93.184.216.34',
        servername: 'claude.test',
        path: '/oauth/client-metadata',
        headers: expect.objectContaining({ Host: 'claude.test' }),
      }),
    ]);
    const code = await codeFor(DOCUMENT, challenge);
    expect((await trade(DOCUMENT, code, verifier)).status).toBe(200);
  });

  it('is never read from a private or local network', async () => {
    for (const addresses of [
      ['127.0.0.1'],
      ['10.0.0.5'],
      ['169.254.169.254'],
      ['192.168.1.1'],
      ['100.64.0.1'],
      ['198.18.0.1'],
      ['224.0.0.1'],
      ['255.255.255.255'],
      ['::1'],
      ['fd00::1'],
      ['fe80::1'],
      ['::ffff:10.0.0.5'],
      ['64:ff9b::a00:5'],
      ['2002:a00:5::1'],
      ['93.184.216.34', '10.0.0.5'], // one public answer opens nothing
      [],
    ]) {
      const asked = serve(addresses);
      const page = await open();
      expect([addresses, page.status, asked.length]).toEqual([addresses, 400, 0]);
    }
  });

  it('follows no redirect and takes no other kind of answer', async () => {
    const inside = { location: 'https://169.254.169.254/latest/meta-data' };
    for (const [what, served] of Object.entries<Served>({
      redirect: { status: 302, headers: inside },
      'not found': { status: 404 },
      html: { headers: { 'content-type': 'text/html' } },
      'not JSON': { body: '<html>' },
      'another client': { body: JSON.stringify({ ...good, client_id: `${DOCUMENT}2` }) },
      'no name': { body: JSON.stringify({ ...good, client_name: undefined }) },
      'no redirects': { body: JSON.stringify({ ...good, redirect_uris: [] }) },
      'another redirect': { body: JSON.stringify({ ...good, redirect_uris: ['https://x.test/'] }) },
      'a signed client only': {
        body: JSON.stringify({ ...good, token_endpoint_auth_method: 'private_key_jwt' }),
      },
      'over 64 KB': { body: JSON.stringify({ ...good, more: 'a'.repeat(64 * 1024) }) },
    })) {
      const asked = serve(['93.184.216.34'], served);
      const page = await open();
      expect([what, page.status, asked.length]).toEqual([what, 400, 1]);
    }
    // ChatGPT names the signed way it prefers and lists both.
    const both = ['none', 'private_key_jwt'];
    const chat = {
      ...good,
      token_endpoint_auth_method: 'private_key_jwt',
      token_endpoint_auth_methods_supported: both,
    };
    serve(['93.184.216.34'], { body: JSON.stringify(chat) });
    expect((await open()).status).toBe(200);
  });

  it('is given 5 seconds', async () => {
    const limit = AbortSignal.timeout.bind(AbortSignal);
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => limit(50));
    serve(['93.184.216.34'], { body: new Readable({ read() {} }) });
    expect((await open()).status).toBe(400);
    expect(timeout).toHaveBeenCalledWith(5000);
  });

  it('is at an https address with a path and a name', async () => {
    const asked = serve(['93.184.216.34']);
    for (const clientId of [
      'http://claude.test/client',
      'https://claude.test/',
      'https://claude.test/a/../client',
      'https://user@claude.test/client',
      'https://claude.test/client#a',
      'https://93.184.216.34/client',
      'https://localhost/client',
    ]) {
      expect([clientId, (await open(clientId)).status]).toEqual([clientId, 400]);
    }
    expect(asked).toEqual([]);
  });
});

describe('a person in two teams', () => {
  it('picks the one the app gets, and it gets no other', async () => {
    await stack.bootstrap('Second', 'owner@test', 'second');
    const clientId = await newClient();
    const { verifier, challenge } = pkce();
    const asked = asking(clientId, challenge);
    const html = await (await get(at(asked))).text();
    for (const [slug, name] of [
      ['kenso', 'Kenso'],
      ['second', 'Second'],
    ]) {
      expect(html).toContain(`<option value="${slug}">${name}</option>`);
    }
    const form = { ...fieldsOf(html), decision: 'allow' };
    // Without a pick nobody is guessed one.
    const none = await postForm('/oauth/authorize', form, { ...OWN, Cookie: session });
    expect([none.status, none.headers.get('location')]).toEqual([400, null]);
    const sent = await postForm(
      '/oauth/authorize',
      { ...form, workspace: 'second' },
      { ...OWN, Cookie: session },
    );
    const code = new URL(sent.headers.get('location') as string).searchParams.get('code') as string;
    const { body } = await trade(clientId, code, verifier);
    const Authorization = `Bearer ${body.access_token}`;
    const about = await send('/v1/device', { headers: { Authorization } });
    expect(await about.json()).toMatchObject({ workspace: 'second' });
    const other = await send('/v1/workspaces/kenso/tree', { headers: { Authorization } });
    expect(other.status).toBe(404);
  });
});
