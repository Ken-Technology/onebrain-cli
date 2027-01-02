// Hardening 31: the protected-resource document publishes the CLI's client id and the audience,
// so onebrain login needs only the API's address. The standard members never change.
import { loadEnv } from '@onebrain/core';
import { describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.ts';
import { createOidcIdentityProvider } from '../../src/auth.ts';
import { testCtx } from '../helpers.ts';

const ROUTES = [
  '/.well-known/oauth-protected-resource/mcp',
  '/.well-known/oauth-protected-resource',
];

const STANDARD = {
  resource: 'https://api.test/mcp',
  authorization_servers: ['https://issuer.test/'],
  // What onebrain login asks for: without `openid` the provider's /userinfo refuses the token, and
  // a person's first sign-in through an MCP client fails.
  scopes_supported: ['openid', 'email', 'profile', 'offline_access'],
  bearer_methods_supported: ['header'],
  resource_name: 'One Brain',
};

/** The document from both routes, on a server with these settings. */
async function documents(settings: Record<string, string>): Promise<unknown[]> {
  const env = loadEnv({
    PUBLIC_URL: 'https://api.test/',
    OIDC_ISSUER: 'https://issuer.test/',
    ...settings,
  });
  const app = createApp({ ctx: { ...testCtx(), env, identity: createOidcIdentityProvider(env) } });
  const bodies: unknown[] = [];
  for (const path of ROUTES) {
    const response = await app.request(path);
    expect(response.status).toBe(200);
    expect(response.headers.get('access-control-allow-origin')).toBe('*');
    bodies.push(await response.json());
  }
  return bodies;
}

describe('protected-resource document', () => {
  it('publishes the CLI client id and the audience when the server has them', async () => {
    const bodies = await documents({
      OIDC_CLI_CLIENT_ID: 'onebrain-cli',
      OIDC_AUDIENCE: 'https://api.onebrain.test',
    });
    for (const body of bodies) {
      expect(body).toEqual({
        ...STANDARD,
        onebrain_cli_client_id: 'onebrain-cli',
        onebrain_audience: 'https://api.onebrain.test',
      });
    }
  });

  it('has neither member when the settings are unset, and an empty value counts as unset', async () => {
    const cases: Record<string, string>[] = [{}, { OIDC_CLI_CLIENT_ID: '', OIDC_AUDIENCE: '' }];
    for (const settings of cases) {
      for (const body of await documents(settings)) expect(body).toEqual(STANDARD);
    }
  });

  it('publishes each member on its own', async () => {
    const [onlyClient] = await documents({ OIDC_CLI_CLIENT_ID: 'onebrain-cli' });
    expect(onlyClient).toEqual({ ...STANDARD, onebrain_cli_client_id: 'onebrain-cli' });
    const [onlyAudience] = await documents({ OIDC_AUDIENCE: 'https://api.onebrain.test' });
    expect(onlyAudience).toEqual({ ...STANDARD, onebrain_audience: 'https://api.onebrain.test' });
  });
});
