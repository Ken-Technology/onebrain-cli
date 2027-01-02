// Task 32: the two lock routes keep their guards and their request checks.
import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { testCaller } from '../../../packages/domain/test/helpers.ts';
import { type RouteCase, send, testApp, W } from './helpers.ts';

const routes: RouteCase[] = [
  ['POST', `${W}/loop/locks`, { path: 'clients/acme' }],
  ['DELETE', `${W}/loop/locks?path=clients%2Facme`],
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

it('answers 403 forbidden on both lock routes to an editor, a viewer and an agent owned by an admin', async () => {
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

it('refuses a missing, empty or too long path with 400 before the domain runs', async () => {
  const bad: RouteCase[] = [
    ['POST', `${W}/loop/locks`, {}],
    ['POST', `${W}/loop/locks`, { path: '' }],
    ['POST', `${W}/loop/locks`, { path: 'x'.repeat(1025) }],
    ['DELETE', `${W}/loop/locks`],
    ['DELETE', `${W}/loop/locks?path=`],
  ];
  expect(await answers(testApp(), bad)).toEqual(
    bad.map(([method, path]) => [method, path, 400, 'invalid_request']),
  );
});
