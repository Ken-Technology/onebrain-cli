// Hardening 35: an AI client that connects to /mcp without an agent key signs in by OAuth and gets a
// token for the resource the protected-resource document names. That token works on every route;
// a token for any other audience is refused as before.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.ts';
import { createOidcIdentityProvider } from '../src/auth.ts';
import { type Stack, startStack } from './acceptance/helpers.ts';
import { startTestIssuer } from './issuer.ts';

let stack: Stack;
let issuer: Awaited<ReturnType<typeof startTestIssuer>>;
let app: ReturnType<typeof createApp>;
let resource: string;

beforeAll(async () => {
  stack = await startStack();
  await stack.bootstrap('Kenso', 'admin@test', 'kenso');
  // A second app on the stack's database, signed in through an issuer whose tokens this test
  // mints for any audience. PUBLIC_URL stays the stack's.
  issuer = await startTestIssuer();
  const ctx = stack.ctx as NonNullable<Stack['ctx']>;
  const env = { ...ctx.env, OIDC_ISSUER: issuer.issuer, OIDC_AUDIENCE: issuer.audience };
  app = createApp({ ctx: { ...ctx, env, identity: createOidcIdentityProvider(env) } });
  const document = await app.request('/.well-known/oauth-protected-resource/mcp');
  ({ resource } = (await document.json()) as { resource: string });
});
afterAll(async () => {
  await issuer?.stop();
  await stack?.stop();
});

const rest = (token: string) =>
  app.request('/v1/me', { headers: { Authorization: `Bearer ${token}` } });
const mcp = (token: string) =>
  app.request('/mcp', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'onebrain-test', version: '0.0.0' },
      },
    }),
  });

describe('the audience of a person token', () => {
  it('accepts a token for the /mcp resource on /mcp and on a REST route, first sign-in included', async () => {
    expect(resource).toBe(`${stack.url}/mcp`);
    const token = await issuer.token('admin@test', { audience: resource });
    const initialized = await mcp(token);
    expect(initialized.status).toBe(200);
    const body = (await initialized.json()) as { result?: { serverInfo?: unknown } };
    expect(body.result?.serverInfo).toBeTruthy();
    const me = await rest(token);
    expect(me.status).toBe(200);
    expect(await me.json()).toMatchObject({ currentWorkspace: { slug: 'kenso' } });
  });

  it("still accepts a token for OIDC_AUDIENCE, the CLI's sign-in", async () => {
    const token = await issuer.token('admin@test');
    expect((await rest(token)).status).toBe(200);
    expect((await mcp(token)).status).toBe(200);
  });

  it('refuses a foreign audience and another path under the resource, as a wrong audience is refused', async () => {
    for (const audience of ['https://elsewhere.test', `${resource}/`, `${resource}/other`]) {
      const token = await issuer.token('admin@test', { audience });
      const me = await rest(token);
      expect(me.status).toBe(401);
      expect(await me.json()).toEqual({
        error: { code: 'unauthorized', message: 'The token is not valid' },
      });
      const refused = await mcp(token);
      expect(refused.status).toBe(401);
      expect(refused.headers.get('www-authenticate')).toBe(
        `Bearer error="invalid_token", resource_metadata="${stack.url}/.well-known/oauth-protected-resource/mcp"`,
      );
    }
  });
});
