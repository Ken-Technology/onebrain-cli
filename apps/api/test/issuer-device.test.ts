// Stage 4, task 80c: the test issuer's device flow (RFC 8628), which onebrain login, the Mac
// app's Rust helper and their tests sign in with. No database.
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { deviceLogin } from '../../cli/src/commands/login.ts';
import { refreshLogin, type StoredLogin } from '../../cli/src/credentials.ts';
import { startTestIssuer, TEST_CLI_CLIENT_ID, TEST_WEB_CLIENT_ID } from './issuer.ts';

const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';
/** What POST /device/code answers. */
type DeviceCode = {
  device_code: string;
  user_code: string;
  verification_uri: string;
  verification_uri_complete: string;
  expires_in: number;
  interval: number;
};
/** What /token answers once the code is approved. */
type Tokens = { access_token: string; id_token: string; refresh_token: string };
const form = (fields: Record<string, string>) => ({
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams(fields).toString(),
});
const ask = (issuer: string) =>
  fetch(
    `${issuer}/device/code`,
    form({
      client_id: TEST_CLI_CLIENT_ID,
      scope: 'openid email profile offline_access',
      audience: 'onebrain-test',
    }),
  );
const start = async (issuer: string) => (await (await ask(issuer)).json()) as DeviceCode;
const poll = (issuer: string, deviceCode: string, clientId = TEST_CLI_CLIENT_ID) =>
  fetch(
    `${issuer}/token`,
    form({ grant_type: DEVICE_GRANT, device_code: deviceCode, client_id: clientId }),
  );
const approve = (issuer: string, userCode: string, email = 'a@test') =>
  fetch(`${issuer}/device/approve`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ user_code: userCode, email }),
  });
const reply = async (response: Response) => [response.status, await response.json()];

describe("the test issuer's device flow", () => {
  let issuer: Awaited<ReturnType<typeof startTestIssuer>>;
  beforeAll(async () => {
    issuer = await startTestIssuer({ deviceIntervalSeconds: 0 });
  });
  afterAll(() => issuer?.stop());

  it('publishes its device endpoint and its CLI client id', async () => {
    const response = await fetch(`${issuer.issuer}/.well-known/openid-configuration`);
    const doc = (await response.json()) as { device_authorization_endpoint?: string };
    expect(doc.device_authorization_endpoint).toBe(`${issuer.issuer}/device/code`);
    expect(issuer.cliClientId).toBe(TEST_CLI_CLIENT_ID);
  });

  it('gives a device code to the CLI client id only', async () => {
    const refused = await fetch(
      `${issuer.issuer}/device/code`,
      form({ client_id: TEST_WEB_CLIENT_ID, scope: 'openid' }),
    );
    expect(await reply(refused)).toEqual([400, { error: 'unauthorized_client' }]);
  });

  it('answers authorization_pending until the code is approved, then tokens once', async () => {
    const started = await ask(issuer.issuer);
    expect(started.headers.get('cache-control')).toBe('no-store');
    const grant = (await started.json()) as DeviceCode;
    expect(grant).toMatchObject({
      device_code: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
      user_code: expect.stringMatching(/^[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}$/),
      verification_uri: `${issuer.issuer}/device`,
      verification_uri_complete: `${issuer.issuer}/device?user_code=${grant.user_code}`,
      expires_in: 600,
      interval: 0,
    });
    expect(await reply(await poll(issuer.issuer, grant.device_code))).toEqual([
      400,
      { error: 'authorization_pending' },
    ]);
    expect((await approve(issuer.issuer, grant.user_code.toLowerCase())).status).toBe(200);
    const done = await poll(issuer.issuer, grant.device_code);
    const body = (await done.json()) as Tokens;
    expect(done.status).toBe(200);
    expect(done.headers.get('cache-control')).toBe('no-store');
    expect(body).toMatchObject({
      token_type: 'Bearer',
      refresh_token: expect.any(String),
      id_token: expect.any(String),
    });
    const jwks = createRemoteJWKSet(new URL(`${issuer.issuer}/jwks`));
    const access = await jwtVerify(body.access_token, jwks, {
      issuer: issuer.issuer,
      audience: 'onebrain-test',
    });
    expect(access.payload.sub).toBe('test|a@test');
    const id = await jwtVerify(body.id_token, jwks, {
      issuer: issuer.issuer,
      audience: TEST_CLI_CLIENT_ID,
    });
    expect(id.payload.email).toBe('a@test');
    expect(await reply(await poll(issuer.issuer, grant.device_code))).toEqual([
      400,
      { error: 'invalid_grant' },
    ]);
    expect(await reply(await approve(issuer.issuer, grant.user_code))).toEqual([
      404,
      { error: 'invalid_user_code' },
    ]);
  });

  it('refuses the device grant to another client id, and an approval without an email', async () => {
    const grant = await start(issuer.issuer);
    expect(await reply(await poll(issuer.issuer, grant.device_code, TEST_WEB_CLIENT_ID))).toEqual([
      400,
      { error: 'invalid_grant' },
    ]);
    expect(await reply(await approve(issuer.issuer, grant.user_code, ''))).toEqual([
      400,
      { error: 'invalid_request' },
    ]);
    expect(await reply(await approve(issuer.issuer, 'BBBB-BBBB'))).toEqual([
      404,
      { error: 'invalid_user_code' },
    ]);
    // An approved code waiting for its poll is not approved a second time, for anyone else.
    expect((await approve(issuer.issuer, grant.user_code)).status).toBe(200);
    expect(await reply(await approve(issuer.issuer, grant.user_code, 'b@test'))).toEqual([
      404,
      { error: 'invalid_user_code' },
    ]);
    // A body that is not JSON, or not an object, names no code and no email.
    for (const body of ['not json', 'null', '[]']) {
      const sent = await fetch(`${issuer.issuer}/device/approve`, { method: 'POST', body });
      expect(await reply(sent)).toEqual([400, { error: 'invalid_request' }]);
    }
  });

  it('answers slow_down to a poll inside the interval, and expired_token once the code expired', async () => {
    const slow = await startTestIssuer({ deviceIntervalSeconds: 1, deviceExpiresSeconds: 1 });
    try {
      const grant = await start(slow.issuer);
      expect(await reply(await poll(slow.issuer, grant.device_code))).toEqual([
        400,
        { error: 'authorization_pending' },
      ]);
      expect(await reply(await poll(slow.issuer, grant.device_code))).toEqual([
        400,
        { error: 'slow_down' },
      ]);
      await new Promise((resolve) => setTimeout(resolve, 1_100));
      expect(await reply(await poll(slow.issuer, grant.device_code))).toEqual([
        400,
        { error: 'expired_token' },
      ]);
      expect((await approve(slow.issuer, grant.user_code)).status).toBe(404);
    } finally {
      await slow.stop();
    }
  });

  it("signs in with the CLI's own device flow and refreshes twice; an old refresh token ends the sign-in", async () => {
    const tokens = await deviceLogin({
      issuer: issuer.issuer,
      clientId: TEST_CLI_CLIENT_ID,
      audience: issuer.audience,
      fetch,
      sleep: () => new Promise((resolve) => setTimeout(resolve, 10)),
      show: (_uri, code) => {
        void approve(issuer.issuer, code);
      },
    });
    const login: StoredLogin = {
      url: 'http://127.0.0.1:9',
      issuer: issuer.issuer,
      clientId: TEST_CLI_CLIENT_ID,
      audience: issuer.audience,
      ...tokens,
    };
    const first = await refreshLogin(login, fetch);
    const second = first ? await refreshLogin(first, fetch) : null;
    expect(first?.refreshToken).toEqual(expect.any(String));
    expect(first?.refreshToken).not.toBe(login.refreshToken);
    expect(second?.refreshToken).not.toBe(first?.refreshToken);
    // Rotation as Auth0 does it: the first token coming back ends the whole sign-in.
    expect(await refreshLogin(login, fetch)).toBeNull();
    expect(second && (await refreshLogin(second, fetch))).toBeNull();
  });

  it('refreshes a sign-in only with the client id it was given to', async () => {
    const grant = await start(issuer.issuer);
    await approve(issuer.issuer, grant.user_code);
    const answer = await poll(issuer.issuer, grant.device_code);
    const { refresh_token } = (await answer.json()) as Tokens;
    const refresh = (clientId: string) =>
      fetch(
        `${issuer.issuer}/token`,
        form({ grant_type: 'refresh_token', refresh_token, client_id: clientId }),
      );
    expect(await reply(await refresh(TEST_WEB_CLIENT_ID))).toEqual([
      400,
      { error: 'invalid_grant' },
    ]);
    expect((await refresh(TEST_CLI_CLIENT_ID)).status).toBe(200);
  });

  it('serves a page with no script that approves a code by its form', async () => {
    const grant = await start(issuer.issuer);
    const page = await fetch(grant.verification_uri_complete);
    const html = await page.text();
    expect(page.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(page.headers.get('content-security-policy')).toBe(
      "default-src 'none'; frame-ancestors 'none'",
    );
    expect(page.headers.get('cache-control')).toBe('no-store');
    expect(html).not.toContain('<script');
    expect(html).toContain(`value="${grant.user_code}"`);
    expect(html).toContain('action="/device/approve"');
    // The code in the address is text, never markup.
    const hostile = await (
      await fetch(`${issuer.issuer}/device?user_code=${encodeURIComponent('"><b>')}`)
    ).text();
    expect(hostile).not.toContain('<b>');
    const sent = await fetch(
      `${issuer.issuer}/device/approve`,
      form({ user_code: grant.user_code, email: 'b@test' }),
    );
    expect([sent.status, await sent.text()]).toEqual([200, 'Approved. Go back to the app.']);
    expect(sent.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    expect((await poll(issuer.issuer, grant.device_code)).status).toBe(200);
  });
});
