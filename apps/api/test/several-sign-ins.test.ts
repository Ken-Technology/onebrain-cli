// DEV-38976: one person who signs in with Google and with GitHub, and a server that moved from one
// issuer to another. The subjects are Auth0's: Google's id is the same in every tenant.
import type { Caller } from '@onebrain/db';
import { authenticate, type Ctx } from '@onebrain/domain';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.ts';
import { createOidcIdentityProvider } from '../src/auth.ts';
import { type Stack, startStack } from './acceptance/helpers.ts';
import { startTestIssuer } from './issuer.ts';

let stack: Stack;
let before: Awaited<ReturnType<typeof startTestIssuer>>;
let now: Awaited<ReturnType<typeof startTestIssuer>>;
let app: ReturnType<typeof createApp>;
let ctx: Ctx;

const W = '/v1/workspaces/kenso';
const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
/** Who the token signs in: the person's id, else the status and the reason of the refusal. */
const me = async (token: string) => {
  const response = await app.request('/v1/me', { headers: bearer(token) });
  const body = (await response.json()) as {
    principal?: { id: string };
    error?: { reason?: string };
  };
  return response.ok ? body.principal?.id : [response.status, body.error?.reason ?? null];
};
const invite = async (email: string) => {
  const admin = await before.token('admin@test');
  const added = await app.request(`${W}/members`, {
    method: 'POST',
    headers: { ...bearer(admin), 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, role: 'editor' }),
  });
  expect(added.status, await added.clone().text()).toBe(201);
};
/** A token of `issuer` for this email under this subject. */
const as = (issuer: typeof now, email: string, subject: string) => issuer.token(email, { subject });

beforeAll(async () => {
  stack = await startStack();
  await stack.bootstrap('Kenso', 'admin@test', 'kenso');
  before = await startTestIssuer({ clientId: 'web-before', cliClientId: 'cli-before' });
  now = await startTestIssuer({ clientId: 'web-now', cliClientId: 'cli-now' });
  const theirs = stack.ctx as Ctx;
  const env = {
    ...theirs.env,
    OIDC_ISSUER: now.issuer,
    OIDC_AUDIENCE: now.audience,
    OIDC_WEB_CLIENT_ID: 'web-now',
    OIDC_CLI_CLIENT_ID: 'cli-now',
    OIDC_PREVIOUS_ISSUER: before.issuer,
    OIDC_PREVIOUS_WEB_CLIENT_ID: 'web-before',
    OIDC_PREVIOUS_CLI_CLIENT_ID: 'cli-before',
  };
  ctx = { ...theirs, env, identity: createOidcIdentityProvider(env) };
  app = createApp({ ctx });
}, 120_000);
afterAll(async () => {
  await Promise.all([before?.stop(), now?.stop()]);
  await stack?.stop();
});

describe('one person', () => {
  it('is the same with Google and with GitHub, and a second account of either is refused', async () => {
    await invite('ana@test');
    const id = await me(await as(now, 'ana@test', 'google-oauth2|1'));
    expect(id).toEqual(expect.any(String));
    expect(await me(await as(now, 'ana@test', 'github|1'))).toBe(id);
    expect(await me(await as(now, 'ana@test', 'google-oauth2|1'))).toBe(id);
    for (const other of ['google-oauth2|2', 'github|2', 'no-provider']) {
      expect(await me(await as(now, 'ana@test', other)), other).toEqual([403, null]);
    }
    // The subject says who it is from then on, whatever the address on the account.
    expect(await me(await as(now, 'moved@test', 'github|1'))).toBe(id);
  });

  it('gets no further sign-in by an address the provider has not verified', async () => {
    await invite('bo+unverified@test');
    await stack.adminSql`
      update principals set subject = 'google-oauth2|bo' where email = 'bo+unverified@test'`;
    const refused = await me(await as(now, 'bo+unverified@test', 'github|bo'));
    expect(refused).toEqual([403, 'email_unverified']);
  });

  it('is not whoever has their address after they left, also once it was added again', async () => {
    const remove = async (id: unknown) => {
      const removed = await app.request(`${W}/members/${id}`, {
        method: 'DELETE',
        headers: bearer(await before.token('admin@test')),
      });
      expect(removed.status).toBe(204);
    };
    await invite('eve@test');
    const eve = await me(await as(now, 'eve@test', 'github|eve'));
    expect(eve).toEqual(expect.any(String));
    await remove(eve);
    // The next holder of the address, before and after an admin adds it for them.
    const next = await as(now, 'eve@test', 'google-oauth2|next');
    expect(await me(next)).toEqual([403, null]);
    await invite('eve@test');
    expect(await me(next)).toEqual([403, null]);
    expect(await me(await as(now, 'eve@test', 'github|next'))).toEqual([403, null]);
    // It is Eve's account that was added again, and hers alone.
    expect(await me(await as(now, 'eve@test', 'github|eve'))).toBe(eve);

    await invite('fay@test');
    const fay = await me(await as(now, 'fay@test', 'google-oauth2|fay'));
    expect(await me(await as(now, 'fay@test', 'github|fay'))).toBe(fay);
    await remove(fay);
    await invite('fay@test');
    for (const both of ['google-oauth2|fay', 'github|fay'])
      expect(await me(await as(now, 'fay@test', both)), both).toBe(fay);

    // Nobody ever signed in as Gil, so there is nobody to be taken for.
    await invite('gil@test');
    const [gil] = await stack.adminSql`select id from principals where email = 'gil@test'`;
    await remove(gil?.id);
    await invite('gil@test');
    for (const both of ['google-oauth2|gil', 'github|gil'])
      expect(await me(await as(now, 'gil@test', both)), both).toBe(gil?.id);
  });

  it('counts as joined once, and is out with every sign-in once deleted', async () => {
    await invite('cy@test');
    const member = async () => {
      const listed = await app.request(`${W}/members`, {
        headers: bearer(await before.token('admin@test')),
      });
      const { data } = (await listed.json()) as { data: { email: string; joined: boolean }[] };
      return data.filter(({ email }) => email === 'cy@test').map(({ joined }) => joined);
    };
    expect(await member()).toEqual([false]);
    const tokens = [
      await as(now, 'cy@test', 'google-oauth2|cy'),
      await as(now, 'cy@test', 'github|cy'),
    ];
    for (const token of tokens) expect(await me(token)).toEqual(expect.any(String));
    expect(await member()).toEqual([true]);
    await stack.adminSql`update principals set deleted_at = now() where email = 'cy@test'`;
    for (const token of tokens) expect(await me(token)).toEqual([403, null]);
  });
});

describe('a move to another issuer', () => {
  it('brings Google people along by themselves, and a password, LinkedIn or Microsoft one by email', async () => {
    await invite('dee@test');
    const id = await me(await as(before, 'dee@test', 'google-oauth2|dee'));
    expect(await me(await as(now, 'dee@test', 'google-oauth2|dee'))).toBe(id);

    for (const old of ['auth0', 'linkedin', 'windowslive']) {
      for (const next of ['google-oauth2', 'github']) {
        const who = `${old}-${next}`;
        await invite(`${who}@test`);
        const was = await me(await as(before, `${who}@test`, `${old}|${who}`));
        expect(was).toEqual(expect.any(String));
        expect(await me(await as(now, `${who}@test`, `${next}|${who}`)), who).toBe(was);
        // Until the old issuer goes, the command signed in there goes on as the same person.
        expect(await me(await as(before, `${who}@test`, `${old}|${who}`)), who).toBe(was);
      }
    }
  });

  it("counts a token of the old web client as the web app's, and of the old CLI as the CLI's", async () => {
    const as = async (from: typeof now, client: string) => {
      const token = await from.token('admin@test', { client });
      const { via, scopes } = (await authenticate(ctx, token, 'kenso', 'rest')) as Caller;
      return [via, scopes.includes('agents:admin')];
    };
    expect(await as(before, 'web-before')).toEqual(['rest', true]);
    expect(await as(before, 'cli-before')).toEqual(['api', true]);
    expect(await as(before, 'an-mcp-client')).toEqual(['api', false]);
    expect(await as(before, 'web-now')).toEqual(['api', false]);
    expect(await as(now, 'web-before')).toEqual(['api', false]);
    // A page that signed the person in at the old issuer still starts its session.
    const started = await app.request('https://api.test/v1/session', {
      method: 'POST',
      headers: {
        ...bearer(await before.token('admin@test')),
        'X-OneBrain-Session': '1',
        Origin: 'https://api.test',
      },
    });
    expect(started.status).toBe(204);
  });

  it("names today's issuer and clients alone in the public documents", async () => {
    for (const path of [
      '/.well-known/oauth-protected-resource',
      '/.well-known/oauth-protected-resource/mcp',
    ]) {
      const response = await app.request(path);
      const text = await response.text();
      expect(JSON.parse(text)).toMatchObject({
        authorization_servers: [now.issuer],
        onebrain_cli_client_id: 'cli-now',
        onebrain_web_client_id: 'web-now',
      });
      expect(text).not.toContain('before');
      expect(text).not.toContain(before.issuer);
    }
    const signIn = await app.request('/signin');
    expect(signIn.status).toBe(302);
    expect(signIn.headers.get('location')).toMatch(new RegExp(`^${now.issuer}/authorize\\?`));
  });
});
