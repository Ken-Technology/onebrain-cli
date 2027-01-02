// Durable: the guards and the request checks stay when tasks 04 and 08 fill these routes.
import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { testCaller } from '../../../packages/domain/test/helpers.ts';
import { type RouteCase, send, testApp, W } from './helpers.ts';

const routes: RouteCase[] = [
  ['GET', `${W}/loop/settings`],
  ['PUT', `${W}/loop/settings`, { enabled: true, monthlyCapCents: 500 }],
  ['GET', `${W}/loop/status`],
  ['POST', `${W}/loop/run`, {}],
];
const answers = async (
  app: ReturnType<typeof testApp>,
  cases: RouteCase[],
  headers?: Record<string, string>,
) => {
  const out: unknown[][] = [];
  for (const route of cases) {
    const response = headers ? await send(app, route, headers) : await send(app, route);
    const body = (await response.json().catch(() => null)) as { error?: { code: string } } | null;
    out.push([route[0], route[1], response.status, body?.error?.code]);
  }
  return out;
};

it('answers 403 forbidden on every loop route to an editor, a viewer and an agent owned by an admin', async () => {
  const callers = [
    testCaller({ role: 'editor' }),
    testCaller({ role: 'viewer' }),
    testCaller({ kind: 'agent', role: 'admin', ownerPrincipalId: randomUUID() }),
  ];
  for (const caller of callers) {
    expect(
      await answers(
        testApp(async () => caller),
        routes,
      ),
    ).toEqual(routes.map(([method, path]) => [method, path, 403, 'forbidden']));
  }
});

it('answers 401 without a token', async () => {
  expect(await answers(testApp(), routes, {})).toEqual(
    routes.map(([method, path]) => [method, path, 401, 'unauthorized']),
  );
});

it('refuses a bad body with 400 before the domain runs', async () => {
  const bad: RouteCase[] = [
    ['PUT', `${W}/loop/settings`, { mode: 'fast' }],
    ['PUT', `${W}/loop/settings`, { monthlyCapCents: -1 }],
    ['PUT', `${W}/loop/settings`, { monthlyCapCents: 10_000_001 }],
    ['PUT', `${W}/loop/settings`, { monthlyCapCents: 1.5 }],
    ['PUT', `${W}/loop/settings`, { endpoint: 'Not A Name' }],
    ['PUT', `${W}/loop/settings`, { key: '' }],
    ['POST', `${W}/loop/run`, { sourcesSince: 'yesterday' }],
    ['POST', `${W}/loop/run`, { sourcesSince: '2026-11-01T00:00:00Z' }],
  ];
  expect(await answers(testApp(), bad)).toEqual(
    bad.map(([method, path]) => [method, path, 400, 'invalid_request']),
  );
});
