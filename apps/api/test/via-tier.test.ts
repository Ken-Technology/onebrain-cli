// I22: a save is tier 1 only for a person in the web app, and the server tells the web app by the
// client the issuer gave the token to, never by X-OneBrain-Via. Every other bearer-token call (the
// CLI, the Mac app, which signs in with the CLI's client, a script, an MCP client's token on REST)
// is tier 4, whatever header it sends.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.ts';
import { createOidcIdentityProvider } from '../src/auth.ts';
import { type Stack, startStack } from './acceptance/helpers.ts';
import { startTestIssuer, TEST_CLI_CLIENT_ID } from './issuer.ts';

let stack: Stack;
let issuer: Awaited<ReturnType<typeof startTestIssuer>>;
let ctx: NonNullable<Stack['ctx']>;

/** An app on the stack's database whose tokens this test mints, with the web client id given. */
const appWith = (web: string | undefined) => {
  const env = {
    ...ctx.env,
    OIDC_ISSUER: issuer.issuer,
    OIDC_AUDIENCE: issuer.audience,
    OIDC_WEB_CLIENT_ID: web,
  };
  return createApp({ ctx: { ...ctx, env, identity: createOidcIdentityProvider(env) } });
};

beforeAll(async () => {
  stack = await startStack();
  await stack.bootstrap('Kenso', 'admin@test', 'kenso');
  issuer = await startTestIssuer();
  ctx = stack.ctx as NonNullable<Stack['ctx']>;
}, 120_000);
afterAll(async () => {
  await issuer?.stop();
  await stack?.stop();
});

let n = 0;
/** A memory and a file saved with this token and header: the memory's tier, the version's via. */
const save = async (app: ReturnType<typeof createApp>, token: string, via?: string) => {
  n += 1;
  const headers = {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
    ...(via ? { 'X-OneBrain-Via': via } : {}),
  };
  const W = '/v1/workspaces/kenso';
  const memory = await app.request(`${W}/memories`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ text: `Via check ${n}: the renewal is on day ${n + 10}` }),
  });
  expect(memory.status, await memory.clone().text()).toBe(201);
  const path = `me/via-check-${n}.md`;
  const put = await app.request(`${W}/files`, {
    method: 'PUT',
    headers,
    body: JSON.stringify({ path, body: `Check ${n}`, baseVersion: 0 }),
  });
  expect(put.status, await put.clone().text()).toBe(200);
  const versions = await app.request(`${W}/files/versions?path=${encodeURIComponent(path)}`, {
    headers,
  });
  const tier = ((await memory.json()) as { sourceTier: number }).sourceTier;
  return [tier, ((await versions.json()) as { data: { via: string }[] }).data[0]?.via];
};

describe('the tier of a person saving over REST', () => {
  it("gives tier 1 to the web app's token alone, with no header", async () => {
    const app = appWith(issuer.clientId);
    const web = await issuer.token('admin@test');
    expect(await save(app, web)).toEqual([1, 'rest']);
    // The header names a tier-4 channel: it can only lower the web app's tier, never raise one.
    expect(await save(app, web, 'desktop')).toEqual([4, 'desktop']);
    expect(await save(app, web, 'cli')).toEqual([4, 'cli']);
  });

  it("gives tier 4 to the CLI's sign-in, which the Mac app shares, with or without a header", async () => {
    const app = appWith(issuer.clientId);
    const cli = await issuer.token('admin@test', { client: TEST_CLI_CLIENT_ID });
    expect(await save(app, cli)).toEqual([4, 'api']);
    expect(await save(app, cli, 'desktop')).toEqual([4, 'desktop']);
    expect(await save(app, cli, 'cli')).toEqual([4, 'cli']);
    expect(await save(app, cli, 'rest')).toEqual([4, 'api']);
  });

  it('gives tier 4 to a token without a client and to an MCP client token used on REST', async () => {
    const app = appWith(issuer.clientId);
    const none = await issuer.token('admin@test', { client: null });
    expect(await save(app, none)).toEqual([4, 'api']);
    expect(await save(app, none, 'desktop')).toEqual([4, 'desktop']);
    const mcp = await issuer.token('admin@test', {
      audience: `${stack.url}/mcp`,
      client: 'a-registered-mcp-client',
    });
    expect(await save(app, mcp)).toEqual([4, 'api']);
  });

  it('gives no one tier 1 on a server without OIDC_WEB_CLIENT_ID', async () => {
    const web = await issuer.token('admin@test');
    expect(await save(appWith(undefined), web)).toEqual([4, 'api']);
  });
});
