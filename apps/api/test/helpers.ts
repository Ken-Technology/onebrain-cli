import { loadEnv } from '@onebrain/core';
import { createDb } from '@onebrain/db';
import { type Ctx, LocalKeyStore } from '@onebrain/domain';
import { expect } from 'vitest';
import { testCaller } from '../../../packages/domain/test/helpers.ts';
import { createApp } from '../src/app.ts';
import { createOidcIdentityProvider } from '../src/auth.ts';
import type { Authenticate } from '../src/routes/shared.ts';

export const W = '/v1/workspaces/kenso';
export const ID = '00000000-0000-4000-8000-000000000000';
export const authed = { Authorization: 'Bearer test-token' };

/** A context whose database is never reached, unless a test passes a real one. */
export function testCtx(db = createDb('postgres://localhost/unused')): Ctx {
  const env = loadEnv({});
  return {
    db,
    queue: { send: async () => 'job', insert: async () => null },
    keys: new LocalKeyStore('/unused'),
    identity: createOidcIdentityProvider(env),
    embed: async () => null,
    env,
  };
}

/** The app with a caller injected for any bearer. Pass null for the real authenticate. */
export function testApp(authenticate: Authenticate | null = async () => testCaller()) {
  const ctx = testCtx();
  return createApp(authenticate ? { ctx, authenticate } : { ctx });
}

export type RouteCase = [method: string, path: string, body?: unknown];

/** Sends one request as a JSON body, a form, or no body. */
export function send(
  app: ReturnType<typeof testApp>,
  [method, path, body]: RouteCase,
  headers: Record<string, string> = authed,
): Promise<Response> {
  const form = body instanceof FormData;
  return Promise.resolve(
    app.request(path, {
      method,
      headers: { ...headers, ...(body && !form ? { 'Content-Type': 'application/json' } : {}) },
      ...(body ? { body: form ? body : JSON.stringify(body) } : {}),
    }),
  );
}

/** Every route in the list answers 501 with the error shape. */
export async function expectNotImplemented(routes: RouteCase[]): Promise<void> {
  const app = testApp();
  for (const route of routes) {
    const [method, path] = route;
    const response = await send(app, route);
    expect([method, path, response.status]).toEqual([method, path, 501]);
    expect(await response.json()).toEqual({
      error: { code: 'not_implemented', message: expect.stringMatching(/is not implemented yet$/) },
    });
  }
}
