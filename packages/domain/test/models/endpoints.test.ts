import { randomUUID } from 'node:crypto';
import { loadEnv } from '@onebrain/core';
import { afterEach, expect, it, vi } from 'vitest';
import type { LoopState } from '../../src/loop/guard.ts';
import { endpointWithoutKey, pickEndpoint } from '../../src/models/chain.ts';
import {
  findEndpoint,
  listEndpoints,
  publicEndpoint,
  serverKey,
} from '../../src/models/endpoints.ts';
import type { LoopDeps } from '../../src/types.ts';

const entry = (name: string, keyEnv?: string) => ({
  name,
  url: `https://${name}.example.com/v1`,
  shape: 'openai',
  model: `${name}-model`,
  ...(keyEnv ? { keyEnv } : {}),
  headers: { 'x-tier': 'flex' },
  body: { reasoning: false },
  batch: 'none',
  prices: { input: 1, cachedInput: 0.1, output: 2 },
});
const env = loadEnv({
  MODEL_ENDPOINTS: JSON.stringify([
    entry('first', 'LOOP_TEST_FIRST_KEY'),
    entry('second', 'LOOP_TEST_SECOND_KEY'),
    entry('bare'),
  ]),
  MODEL_DEFAULT: 'first,second',
});
// Built at run time: no credential-shaped literal in the file.
const SERVER = ['server', 'model', randomUUID()].join('-');
const OWN = ['workspace', 'model', randomUUID()].join('-');
const deps = { env } as LoopDeps;
const state = (over: Partial<LoopState>) =>
  ({
    endpoint: null,
    hasWorkspaceKey: (over.workspaceKey ?? null) !== null,
    workspaceKey: null,
    ...over,
  }) as LoopState;
afterEach(() => vi.unstubAllEnvs());

it('lists and finds the endpoints of the server', () => {
  expect(listEndpoints(env).map((e) => e.name)).toEqual(['first', 'second', 'bare']);
  expect(findEndpoint(env, 'second')?.model).toBe('second-model');
  expect(findEndpoint(env, 'gone')).toBeUndefined();
});

it('reads a server key from the environment at call time, never from Env', () => {
  const first = findEndpoint(env, 'first') as NonNullable<ReturnType<typeof findEndpoint>>;
  expect(serverKey(first)).toBeUndefined();
  vi.stubEnv('LOOP_TEST_FIRST_KEY', SERVER);
  expect(serverKey(first)).toBe(SERVER);
  vi.stubEnv('LOOP_TEST_FIRST_KEY', '');
  expect(serverKey(first)).toBeUndefined();
  expect(serverKey(findEndpoint(env, 'bare') as typeof first)).toBeUndefined();
  expect(JSON.stringify(env)).not.toContain(SERVER);
});

it('shows the API a name, a shape, a model, a batch kind and whether the server has a key, nothing else', () => {
  vi.stubEnv('LOOP_TEST_FIRST_KEY', SERVER);
  const shown = publicEndpoint(
    findEndpoint(env, 'first') as NonNullable<ReturnType<typeof findEndpoint>>,
  );
  expect(shown).toEqual({
    name: 'first',
    shape: 'openai',
    model: 'first-model',
    batch: 'none',
    hasServerKey: true,
    verifierCalibrated: false,
  });
  const endpoint = findEndpoint(env, 'first') as NonNullable<ReturnType<typeof findEndpoint>>;
  expect(publicEndpoint(endpoint, true).verifierCalibrated).toBe(true);
  expect(JSON.stringify(shown)).not.toContain(SERVER);
});

it('picks the endpoint the workspace chose, with the workspace key before the server key', () => {
  vi.stubEnv('LOOP_TEST_SECOND_KEY', SERVER);
  expect(pickEndpoint(deps, state({ endpoint: 'second', workspaceKey: OWN }))).toMatchObject({
    endpoint: { name: 'second' },
    key: OWN,
  });
  expect(pickEndpoint(deps, state({ endpoint: 'second' }))?.key).toBe(SERVER);
  expect(pickEndpoint(deps, state({ endpoint: 'bare' }))).toBeNull();
  expect(pickEndpoint(deps, state({ endpoint: 'gone', workspaceKey: OWN }))).toBeNull();
});

// E2 of the second review. loadLoopState gives the workspace's key only when asked (`withKey`),
// so a state read without it says "has a key" and holds none.
it('never calls on the server key for an endpoint the workspace holds its own key for', () => {
  vi.stubEnv('LOOP_TEST_SECOND_KEY', SERVER);
  const chose = { endpoint: 'second', hasWorkspaceKey: true };
  // Read without the key: nothing to call with, and never the server's key in its place.
  expect(pickEndpoint(deps, state({ ...chose, workspaceKey: null }))).toBeNull();
  // Read with it: its own key.
  expect(pickEndpoint(deps, state({ ...chose, workspaceKey: OWN }))).toMatchObject({
    endpoint: { name: 'second' },
    key: OWN,
  });
  // A workspace with no key of its own is on the server's key, however its state was read.
  const none = { endpoint: 'second', hasWorkspaceKey: false, workspaceKey: null };
  expect(pickEndpoint(deps, state(none))?.key).toBe(SERVER);
  // And so is the default chain: a key saved for another endpoint does not hold it back.
  vi.stubEnv('LOOP_TEST_FIRST_KEY', SERVER);
  expect(
    pickEndpoint(deps, state({ endpoint: null, hasWorkspaceKey: true, workspaceKey: null })),
  ).toMatchObject({ endpoint: { name: 'first' }, key: SERVER });
});

it('says which endpoint a workspace would use with no key read, and gives no key', () => {
  const unread = (endpoint: string | null, hasWorkspaceKey: boolean) =>
    endpointWithoutKey(deps, state({ endpoint, hasWorkspaceKey, workspaceKey: null }));
  // No server key anywhere: only a workspace with its own key has an endpoint.
  expect(unread('second', true)?.name).toBe('second');
  expect(unread('bare', true)?.name).toBe('bare');
  expect(unread('second', false)).toBeNull();
  expect(unread(null, false)).toBeNull();
  expect(unread(null, true)).toBeNull(); // its key was saved for another endpoint
  expect(unread('gone', true)).toBeNull();
  vi.stubEnv('LOOP_TEST_SECOND_KEY', SERVER);
  expect(unread('second', false)?.name).toBe('second');
  expect(unread('second', true)?.name).toBe('second');
  expect(unread(null, false)?.name).toBe('second'); // the chain skips an entry without a key
  vi.stubEnv('LOOP_TEST_FIRST_KEY', SERVER);
  expect(unread(null, false)?.name).toBe('first');
  // The same answer for a state that was read with the key, and no key in either.
  const read = endpointWithoutKey(
    deps,
    state({ endpoint: 'second', hasWorkspaceKey: true, workspaceKey: OWN }),
  );
  expect(read?.name).toBe('second');
  expect(JSON.stringify([read, unread('second', true)])).not.toMatch(
    new RegExp(`${OWN}|${SERVER}|not-read`),
  );
});

it('never sends a workspace key to the default chain: it was saved for another endpoint', () => {
  vi.stubEnv('LOOP_TEST_FIRST_KEY', SERVER);
  expect(pickEndpoint(deps, state({ endpoint: null, workspaceKey: OWN }))).toMatchObject({
    endpoint: { name: 'first' },
    key: SERVER,
  });
});

// S-tier D8: no call goes to OpenAI or Anthropic until an operator allows it (task 132, F16).
it('never answers an entry on OpenAI or Anthropic unless MODEL_ALLOW_OPENAI_ANTHROPIC is on', () => {
  const at = (name: string, url: string, keyEnv: string) => ({ ...entry(name, keyEnv), url });
  const chain = (allow?: string) =>
    ({
      env: loadEnv({
        MODEL_ENDPOINTS: JSON.stringify([
          at('luna', 'https://api.openai.com/v1', 'LOOP_TEST_FIRST_KEY'),
          at('haiku', 'https://API.Anthropic.com./v1', 'LOOP_TEST_FIRST_KEY'),
          entry('second', 'LOOP_TEST_SECOND_KEY'),
        ]),
        MODEL_DEFAULT: 'luna,haiku,second',
        ...(allow ? { MODEL_ALLOW_OPENAI_ANTHROPIC: allow } : {}),
      }),
    }) as LoopDeps;
  vi.stubEnv('LOOP_TEST_FIRST_KEY', SERVER);
  const off = chain();
  expect(off.env.MODEL_ALLOW_OPENAI_ANTHROPIC).toBe(false);
  // The workspace's own choice waits, with its own key or the server's.
  expect(pickEndpoint(off, state({ endpoint: 'luna', workspaceKey: OWN }))).toBeNull();
  expect(pickEndpoint(off, state({ endpoint: 'haiku' }))).toBeNull();
  expect(endpointWithoutKey(off, state({ endpoint: 'luna', hasWorkspaceKey: true }))).toBeNull();
  // The chain passes over both as over an entry without a key: none left here.
  expect(pickEndpoint(off, state({ endpoint: null }))).toBeNull();
  vi.stubEnv('LOOP_TEST_SECOND_KEY', SERVER);
  expect(pickEndpoint(off, state({ endpoint: null }))?.endpoint.name).toBe('second');
  // Allowed: both are called as any other entry.
  const on = chain('true');
  expect(pickEndpoint(on, state({ endpoint: null }))?.endpoint.name).toBe('luna');
  expect(pickEndpoint(on, state({ endpoint: 'haiku' }))?.endpoint.name).toBe('haiku');
});
