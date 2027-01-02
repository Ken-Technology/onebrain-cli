// Durable: the admin and person guards stay when tasks 05, 06, 07, 16 and 17 fill these routes.
// It asserts only the 403s, never what a filled route answers otherwise.
import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { testCaller } from '../../../packages/domain/test/helpers.ts';
import { ID, type RouteCase, send, testApp, W } from './helpers.ts';

// Only an admin person may do these.
const adminRoutes: RouteCase[] = [
  ['POST', `${W}/members`, { email: 'a@test', role: 'editor' }],
  ['DELETE', `${W}/members/${ID}`],
  ['POST', `${W}/groups`, { name: 'acme-team' }],
  ['DELETE', `${W}/groups/${ID}`],
  ['POST', `${W}/groups/${ID}/members`, { email: 'a@test' }],
  ['DELETE', `${W}/groups/${ID}/members/${ID}`],
  ['POST', `${W}/agents`, { name: 'workspace-bot' }],
  ['POST', `${W}/key/revoke`],
  ['PATCH', W, { captureFolder: 'captures' }],
  ['DELETE', W],
  ['GET', `${W}/settings/embeddings`],
  ['PUT', `${W}/settings/embeddings`, { provider: 'local' }],
  ['GET', `${W}/loop/settings`],
  ['PUT', `${W}/loop/settings`, { enabled: false }],
  ['GET', `${W}/loop/status`],
  ['POST', `${W}/loop/run`, {}],
  ['GET', `${W}/loop/locks`],
  ['GET', `${W}/loop/usage`],
  ['GET', `${W}/access-rules`],
  ['POST', `${W}/access-rules`, { sentence: 'Pay', principalIds: [ID], groupIds: [] }],
  ['PUT', `${W}/access-rules/${ID}/audience`, { principalIds: [ID], groupIds: [] }],
  ['DELETE', `${W}/access-rules/${ID}`],
  ['POST', `${W}/access-rules/${ID}/preview`],
  ['GET', `${W}/access-rules/${ID}/preview`],
  ['POST', `${W}/access-rules/${ID}/activate`],
];
// Only a person may reach these (the task that fills each may check a role too); never an agent.
const personRoutes: RouteCase[] = [
  ['GET', `${W}/members`],
  ['GET', `${W}/groups`],
  ['GET', `${W}/groups/${ID}/members`],
  ['GET', `${W}/agents`],
  // Any member creates agents they own and their keys; an owned agent's owner or an admin lists and
  // revokes them and deletes it (apps/api/test/agents.test.ts). A workspace agent stays admin-only.
  ['POST', `${W}/agents`, { name: 'my-claude', owner: 'user@test' }],
  ['DELETE', `${W}/agents/${ID}`],
  ['GET', `${W}/agents/${ID}/keys`],
  ['POST', `${W}/agents/${ID}/keys`, {}],
  ['DELETE', `${W}/agents/${ID}/keys/abcdefghijkl`],
  ['GET', `${W}/audit`],
  ['GET', `${W}/grants?path=clients/acme`],
  ['PUT', `${W}/grants`, { path: 'clients/acme', group: 'acme-team', role: 'edit' }],
  ['DELETE', `${W}/grants?path=clients/acme&group=acme-team`],
];

async function statuses(app: ReturnType<typeof testApp>, routes: RouteCase[]) {
  const out: [string, string, number, unknown][] = [];
  for (const route of routes) {
    const response = await send(app, route);
    const body = (await response.json().catch(() => null)) as { error?: { code: string } } | null;
    out.push([route[0], route[1], response.status, body?.error?.code]);
  }
  return out;
}

const forbidden = (routes: RouteCase[]) =>
  routes.map(([method, path]) => [method, path, 403, 'forbidden']);

it('refuses an agent key owned by an admin with 403 on every admin and person route', async () => {
  const agent = testCaller({ kind: 'agent', role: 'admin', ownerPrincipalId: randomUUID() });
  const app = testApp(async () => agent);
  const routes = [...adminRoutes, ...personRoutes];
  expect(await statuses(app, routes)).toEqual(forbidden(routes));
});

// The person a memory came from may overrule the model too, so an editor's answer needs the memory
// (overrule.test.ts in the domain). An agent never may, and does not learn whether the id exists.
it('answers an agent that overrules the model on a memory with the 404 of an unknown id', async () => {
  const agent = testCaller({ kind: 'agent', role: 'admin', ownerPrincipalId: randomUUID() });
  const route: RouteCase = ['PUT', `${W}/memories/${ID}/access`, { open: true }];
  expect(
    await statuses(
      testApp(async () => agent),
      [route],
    ),
  ).toEqual([['PUT', `${W}/memories/${ID}/access`, 404, 'not_found']]);
});

it('refuses an editor on every admin route', async () => {
  const app = testApp(async () => testCaller({ role: 'editor' }));
  expect(await statuses(app, adminRoutes)).toEqual(forbidden(adminRoutes));
});
