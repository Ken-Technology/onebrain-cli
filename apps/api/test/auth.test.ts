import { DomainError } from '@onebrain/domain';
import { expect, it, vi } from 'vitest';
import { testCaller } from '../../../packages/domain/test/helpers.ts';
import { MAX_BODY_BYTES } from '../src/app.ts';
import { authed, testApp, W } from './helpers.ts';

it('answers 401 without a bearer token, and with the stub authenticate', async () => {
  const missing = await testApp().request(`${W}/tree`);
  const stub = await testApp(null).request(`${W}/tree`, { headers: authed });
  expect([missing.status, stub.status]).toEqual([401, 401]);
  expect(await missing.json()).toEqual({
    error: { code: 'unauthorized', message: 'Missing bearer token' },
  });
});

it('passes the bearer, the workspace slug and the client to authenticate', async () => {
  const seen: unknown[][] = [];
  const app = testApp(async (_ctx, bearer, slug, via) => {
    seen.push([bearer, slug, via]);
    return testCaller();
  });
  await app.request(`${W}/tree`, { headers: { ...authed, 'X-OneBrain-Via': 'cli' } });
  await app.request('/v1/me', { headers: authed });
  // The Mac app's marker, and a value that is neither: the match is exact.
  await app.request(`${W}/tree`, { headers: { ...authed, 'X-OneBrain-Via': 'desktop' } });
  await app.request(`${W}/tree`, { headers: { ...authed, 'X-OneBrain-Via': 'DESKTOP' } });
  expect(seen).toEqual([
    ['test-token', 'kenso', 'cli'],
    ['test-token', null, 'rest'],
    ['test-token', 'kenso', 'desktop'],
    ['test-token', 'kenso', 'rest'],
  ]);
});

it('passes a slug with a malformed escape through instead of failing with 500', async () => {
  const seen: unknown[] = [];
  const app = testApp(async (_ctx, _bearer, slug) => {
    seen.push(slug);
    return testCaller();
  });
  await app.request('/v1/workspaces/a%zz/tree', { headers: authed });
  expect(seen).toEqual(['a%zz']);
});

/** An app whose authenticate fails the way a Drizzle query fails: the Postgres error in cause. */
const failingWith = (code: string, message: string) =>
  testApp(async () => {
    throw new Error('Failed query', { cause: { code, message } });
  });

it('answers 403 forbidden when row-level security refuses a write', async () => {
  const app = failingWith('42501', 'new row violates row-level security policy for table "nodes"');
  const response = await app.request(`${W}/tree`, { headers: authed });
  expect(response.status).toBe(403);
  expect(await response.json()).toEqual({
    error: { code: 'forbidden', message: 'You may not change this' },
  });
});

it('answers 500 and logs an error for a missing grant and for a query without its workspace', async () => {
  const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const grant = await failingWith('42501', 'permission denied for function app_acts_as').request(
      `${W}/tree`,
      { headers: authed },
    );
    const scope = await failingWith('OB001', 'app.workspace_id is not set').request(`${W}/tree`, {
      headers: authed,
    });
    expect([grant.status, scope.status]).toEqual([500, 500]);
    expect(await grant.json()).toEqual({
      error: { code: 'internal_error', message: 'Something went wrong' },
    });
    const lines = logged.mock.calls.map(([line]) => JSON.parse(String(line)));
    expect(lines).toEqual([
      expect.objectContaining({ level: 'error', message: 'Unhandled error', code: '42501' }),
      expect.objectContaining({ level: 'error', message: 'Unhandled error', code: 'OB001' }),
    ]);
  } finally {
    logged.mockRestore();
  }
});

it('answers 413 for a body over 16 MB, before authenticating', async () => {
  let called = false;
  const app = testApp(async () => {
    called = true;
    return testCaller();
  });
  const response = await app.request(`${W}/files`, {
    method: 'PUT',
    headers: { ...authed, 'Content-Type': 'application/json' },
    body: 'x'.repeat(MAX_BODY_BYTES + 1),
  });
  expect(response.status).toBe(413);
  expect(await response.json()).toMatchObject({ error: { code: 'payload_too_large' } });
  expect(called).toBe(false);
});

it('maps a DomainError to its status and puts extra in the body', async () => {
  const app = testApp(async () => {
    throw new DomainError('conflict', 'Stale baseVersion', { currentVersion: 3 });
  });
  const response = await app.request(`${W}/tree`, { headers: authed });
  expect(response.status).toBe(409);
  expect(await response.json()).toEqual({
    error: { code: 'conflict', message: 'Stale baseVersion', currentVersion: 3 },
  });
});

it('answers 404 on a workspace route when the token resolves to no workspace', async () => {
  const app = testApp(async () => ({
    principalId: 'p',
    email: 'a@test',
    displayName: 'A',
    requestId: 'r',
    via: 'rest',
  }));
  const response = await app.request(`${W}/tree`, { headers: authed });
  expect(response.status).toBe(404);
  expect(await response.json()).toMatchObject({ error: { code: 'not_found' } });
});

it('answers 400 invalid_request for a body that fails its schema', async () => {
  const response = await testApp().request(`${W}/files`, {
    method: 'PUT',
    headers: { ...authed, 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: 'a.md', body: 'x', baseVersion: -1 }),
  });
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({ error: { code: 'invalid_request' } });
});
