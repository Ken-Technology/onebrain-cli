import { loadEnv } from '@onebrain/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createOidcIdentityProvider } from '../src/auth.ts';
import { startTestIssuer, TEST_CLI_CLIENT_ID, TEST_WEB_CLIENT_ID } from './issuer.ts';

let issuer: Awaited<ReturnType<typeof startTestIssuer>>;
let provider: ReturnType<typeof createOidcIdentityProvider>;
// With the trailing slash, as an operator may write it: the resource is still https://api.test/mcp.
const PUBLIC_URL = 'https://api.test/';
const MCP = 'https://api.test/mcp';

beforeAll(async () => {
  issuer = await startTestIssuer();
  provider = createOidcIdentityProvider(
    loadEnv({ OIDC_ISSUER: issuer.issuer, OIDC_AUDIENCE: issuer.audience, PUBLIC_URL }),
  );
});
afterAll(() => issuer?.stop());

it('accepts a token the issuer signed, with an expiry, and names the client it was given to and when it was issued', async () => {
  const issuedAt = Math.floor(Date.now() / 1000) - 120;
  await expect(provider.verify(await issuer.token('a@test', { issuedAt }))).resolves.toEqual({
    subject: 'test|a@test',
    client: TEST_WEB_CLIENT_ID,
    issuedAt,
  });
  const cli = await issuer.token('a@test', { client: TEST_CLI_CLIENT_ID, issuedAt });
  await expect(provider.verify(cli)).resolves.toEqual({
    subject: 'test|a@test',
    client: TEST_CLI_CLIENT_ID,
    issuedAt,
  });
  // No azp: no client, which authenticate never takes for the web app.
  const none = await issuer.token('a@test', { client: null, issuedAt });
  await expect(provider.verify(none)).resolves.toEqual({ subject: 'test|a@test', issuedAt });
});

it('refuses a token without exp, which would never expire', async () => {
  await expect(provider.verify(await issuer.token('a@test', { expires: false }))).rejects.toThrow(
    /exp/,
  );
});

it('refuses an unsigned token', async () => {
  const [header, payload] = (await issuer.token('a@test')).split('.');
  const none = Buffer.from(JSON.stringify({ alg: 'none' })).toString('base64url');
  await expect(provider.verify(`${none}.${payload}.`)).rejects.toThrow();
  expect(header).toBeTruthy();
});

// Hardening 35: an AI client signing in without a key asks for the resource the protected-resource
// document names (RFC 8707), so a token for it is accepted beside OIDC_AUDIENCE, and nothing else.
describe('audiences', () => {
  it('accepts a token for the /mcp resource, alone or beside OIDC_AUDIENCE', async () => {
    for (const audience of [MCP, [MCP, issuer.audience], [issuer.audience, MCP]]) {
      await expect(provider.verify(await issuer.token('a@test', { audience }))).resolves.toEqual({
        subject: 'test|a@test',
        client: TEST_WEB_CLIENT_ID,
        issuedAt: expect.any(Number),
      });
    }
  });

  it('refuses a foreign audience and any other path under the resource', async () => {
    const foreign = ['https://elsewhere.test', `${MCP}/`, `${MCP}/other`, 'https://api.test'];
    for (const audience of [...foreign, foreign]) {
      await expect(provider.verify(await issuer.token('a@test', { audience }))).rejects.toThrow(
        /aud/,
      );
    }
  });

  it('accepts nothing when OIDC_AUDIENCE is unset, the /mcp resource included', async () => {
    const unset = createOidcIdentityProvider(loadEnv({ OIDC_ISSUER: issuer.issuer, PUBLIC_URL }));
    for (const audience of [MCP, issuer.audience]) {
      await expect(unset.verify(await issuer.token('a@test', { audience }))).rejects.toThrow(
        'OIDC_ISSUER and OIDC_AUDIENCE are not set',
      );
    }
  });
});

// DEV-38976: after a move to another issuer the tokens of the one before keep working.
describe('a previous issuer', () => {
  let before: Awaited<ReturnType<typeof startTestIssuer>>;
  let elsewhere: Awaited<ReturnType<typeof startTestIssuer>>;
  let moved: ReturnType<typeof createOidcIdentityProvider>;
  const settings = () => ({
    OIDC_ISSUER: issuer.issuer,
    OIDC_AUDIENCE: issuer.audience,
    OIDC_WEB_CLIENT_ID: 'web-now',
    OIDC_CLI_CLIENT_ID: 'cli-now',
    PUBLIC_URL,
  });

  beforeAll(async () => {
    [before, elsewhere] = await Promise.all([startTestIssuer(), startTestIssuer()]);
    moved = createOidcIdentityProvider(
      loadEnv({
        ...settings(),
        OIDC_PREVIOUS_ISSUER: before.issuer,
        OIDC_PREVIOUS_WEB_CLIENT_ID: 'web-before',
        OIDC_PREVIOUS_CLI_CLIENT_ID: 'cli-before',
      }),
    );
  });
  afterAll(() => Promise.all([before?.stop(), elsewhere?.stop()]));

  it('takes tokens of both, for the same audiences, and of no third one', async () => {
    for (const { token } of [issuer, before]) {
      for (const audience of [issuer.audience, MCP]) {
        const { subject } = await moved.verify(await token('a@test', { audience }));
        expect(subject).toBe('test|a@test');
      }
      const foreign = await token('a@test', { audience: 'https://elsewhere.test' });
      await expect(moved.verify(foreign)).rejects.toThrow(/aud/);
      const endless = await token('a@test', { expires: false });
      await expect(moved.verify(endless)).rejects.toThrow(/exp/);
    }
    await expect(moved.verify(await elsewhere.token('a@test'))).rejects.toThrow(/signature/);
    await expect(moved.verify('not-a-jwt')).rejects.toThrow();
  });

  it("verifies a token with the keys of the issuer it names, never with the other's", async () => {
    const swap = async (from: typeof issuer, to: typeof issuer) => {
      const [header, payload, signature] = (await from.token('a@test')).split('.');
      const claims = JSON.parse(Buffer.from(payload as string, 'base64url').toString());
      const forged = Buffer.from(JSON.stringify({ ...claims, iss: to.issuer }));
      return `${header}.${forged.toString('base64url')}.${signature}`;
    };
    for (const pair of [[issuer, before] as const, [before, issuer] as const]) {
      await expect(moved.verify(await swap(...pair))).rejects.toThrow(/signature/);
    }
  });

  it("counts its two clients as today's, and none of its others, whatever their ids", async () => {
    const client = async (from: typeof issuer, id: string) =>
      (await moved.verify(await from.token('a@test', { client: id }))).client;
    expect(await client(before, 'web-before')).toBe('web-now');
    expect(await client(before, 'cli-before')).toBe('cli-now');
    expect(await client(before, 'web-now')).toBeUndefined();
    expect(await client(before, 'an-mcp-client')).toBeUndefined();
    // The ids of the one before mean nothing on a token of today's issuer.
    expect(await client(issuer, 'web-now')).toBe('web-now');
    expect(await client(issuer, 'web-before')).toBe('web-before');
  });

  it("asks a token's own issuer who the person is", async () => {
    // Each answers 401 for a token of the other.
    for (const { token } of [issuer, before]) {
      const info = await moved.userinfo(await token('a@test'));
      expect(info).toEqual({ email: 'a@test', emailVerified: true, name: 'a@test' });
    }
  });

  it("names today's issuer alone, and reads only its metadata", async () => {
    expect(moved.metadata()).toEqual({ issuer: issuer.issuer });
    expect(await moved.authorizationServer()).toMatchObject({ issuer: issuer.issuer });
  });

  it('refuses them without the setting, as before', async () => {
    const alone = createOidcIdentityProvider(loadEnv(settings()));
    await expect(alone.verify(await before.token('a@test'))).rejects.toThrow(/signature/);
  });
});
