// DEV-13757: some MCP clients look for the authorization-server metadata on the MCP server's own
// origin instead of following authorization_servers. Vercel Connect checks the origin and the /mcp
// path form. The API serves the issuer's own document there, read from the issuer and kept an hour.
import { loadEnv } from '@onebrain/core';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/app.ts';
import { createOidcIdentityProvider, issuerMetadataUrls } from '../../src/auth.ts';
import { testCtx } from '../helpers.ts';
import { startTestIssuer } from '../issuer.ts';

const ROUTES = [
  '/.well-known/oauth-authorization-server/mcp',
  '/.well-known/oauth-authorization-server',
];

function appFor(issuer: string) {
  const env = loadEnv({ PUBLIC_URL: 'https://api.test/', OIDC_ISSUER: issuer });
  return createApp({ ctx: { ...testCtx(), env, identity: createOidcIdentityProvider(env) } });
}

describe('where an issuer publishes its metadata', () => {
  it('tries RFC 8414 first, then OpenID Connect', () => {
    expect(issuerMetadataUrls('https://auth.acme.test/').map(String)).toEqual([
      'https://auth.acme.test/.well-known/oauth-authorization-server',
      'https://auth.acme.test/.well-known/openid-configuration',
    ]);
  });

  it('puts the well-known segment before an issuer path for RFC 8414, after it for OpenID', () => {
    expect(issuerMetadataUrls('https://idp.test/realms/acme').map(String)).toEqual([
      'https://idp.test/.well-known/oauth-authorization-server/realms/acme',
      'https://idp.test/realms/acme/.well-known/openid-configuration',
    ]);
  });
});

describe('the authorization-server document, with a real issuer', () => {
  let issuer: Awaited<ReturnType<typeof startTestIssuer>>;
  beforeAll(async () => {
    issuer = await startTestIssuer();
  });
  afterAll(async () => {
    await issuer?.stop();
  });

  it("serves the issuer's OpenID configuration when it publishes no RFC 8414 document", async () => {
    const app = appFor(issuer.issuer);
    const published = await (
      await fetch(`${issuer.issuer}/.well-known/openid-configuration`)
    ).json();
    for (const path of ROUTES) {
      const response = await app.request(path);
      expect(response.status).toBe(200);
      expect(response.headers.get('access-control-allow-origin')).toBe('*');
      expect(response.headers.get('content-type')).toMatch(/^application\/json/);
      expect(await response.json()).toEqual(published);
    }
  });
});

describe('the authorization-server document, with a stubbed issuer', () => {
  const ISSUER = 'https://issuer.test/';
  const RFC8414 = 'https://issuer.test/.well-known/oauth-authorization-server';
  const OPENID = 'https://issuer.test/.well-known/openid-configuration';
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  /** Answers each URL with the given response; any other URL fails. Records what was fetched. */
  function stubIssuer(answers: Record<string, () => Response>) {
    const fetched: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: URL | string) => {
        const url = String(input);
        fetched.push(url);
        const answer = answers[url];
        if (!answer) throw new TypeError('fetch failed');
        return answer();
      }),
    );
    return fetched;
  }

  it('prefers the RFC 8414 document and keeps it for an hour', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const document = { issuer: ISSUER, registration_endpoint: `${ISSUER}oidc/register` };
    const fetched = stubIssuer({ [RFC8414]: () => json(document) });
    const app = appFor(ISSUER);
    for (const path of ROUTES) expect(await (await app.request(path)).json()).toEqual(document);
    expect(fetched).toEqual([RFC8414]);
    vi.setSystemTime(Date.now() + 61 * 60 * 1000);
    await app.request(ROUTES[1] as string);
    expect(fetched).toEqual([RFC8414, RFC8414]);
  });

  it("skips a document for another issuer, as an attacker's redirect could serve", async () => {
    const own = { issuer: ISSUER, token_endpoint: `${ISSUER}oauth/token` };
    stubIssuer({
      [RFC8414]: () => json({ issuer: 'https://elsewhere.test/', token_endpoint: 'x' }),
      [OPENID]: () => json(own),
    });
    expect(await (await appFor(ISSUER).request(ROUTES[0] as string)).json()).toEqual(own);
  });

  it('answers 503 busy when the issuer does not answer, and reads it again on the next request', async () => {
    let up = false;
    const fetched = stubIssuer({
      [RFC8414]: () => (up ? json({ issuer: ISSUER }) : json({ error: 'down' }, 500)),
      [OPENID]: () => json({ error: 'down' }, 500),
    });
    const app = appFor(ISSUER);
    const down = await app.request(ROUTES[1] as string);
    expect(down.status).toBe(503);
    expect(down.headers.get('retry-after')).toBe('5');
    expect(((await down.json()) as { error: { code: string } }).error.code).toBe('busy');
    up = true;
    const back = await app.request(ROUTES[1] as string);
    expect(back.status).toBe(200);
    expect(fetched).toEqual([RFC8414, OPENID, RFC8414]);
  });

  it("is the server's own when it has no issuer (oauth.test.ts)", async () => {
    const env = loadEnv({ PUBLIC_URL: 'https://api.test/' });
    const app = createApp({
      ctx: { ...testCtx(), env, identity: createOidcIdentityProvider(env) },
    });
    for (const path of ROUTES) {
      expect(await (await app.request(path)).json()).toMatchObject({ issuer: 'https://api.test' });
    }
  });
});
