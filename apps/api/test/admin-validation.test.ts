import { expect, it } from 'vitest';
import { authed, ID, send, testApp, W } from './helpers.ts';

it('answers 400 invalid_request for an admin request that fails its schema', async () => {
  const app = testApp();
  const cases = await Promise.all([
    send(app, ['POST', `${W}/members`, { email: 'not-an-email', role: 'editor' }], authed),
    send(app, ['POST', `${W}/members`, { email: 'a@test', role: 'owner' }], authed),
    send(app, ['PUT', `${W}/grants`, { path: 'clients/acme', role: 'edit' }], authed),
    send(
      app,
      [
        'PUT',
        `${W}/grants`,
        { path: 'clients/acme', principal: 'a@test', group: 'acme-team', role: 'edit' },
      ],
      authed,
    ),
    send(
      app,
      ['POST', `/v1/organizations/${ID}/workspaces`, { name: 'Kenso', slug: 'Not A Slug' }],
      authed,
    ),
    send(app, ['POST', `${W}/agents/${ID}/keys`, { scopes: ['admin'] }], authed),
    send(app, ['GET', `${W}/audit?limit=1000`], authed),
    send(app, ['DELETE', `${W}/members/not-a-uuid`], authed),
  ]);
  expect(cases.map((response) => response.status)).toEqual([
    400, 400, 400, 400, 400, 400, 400, 400,
  ]);
  expect(await cases[0]?.json()).toMatchObject({ error: { code: 'invalid_request' } });
});

it('answers 400 invalid_request for a Stage 2 admin request that fails its schema', async () => {
  const app = testApp();
  const bad: [method: string, path: string, body?: unknown][] = [
    ['POST', `/v1/organizations/${ID}/workspaces`, { name: 'Kenso', slug: 'signin' }], // reserved
    ['GET', `${W}/grants`], // none of path, principal, group
    ['GET', `${W}/grants?path=clients/acme&group=acme-team`], // two of them
    ['GET', `${W}/members?activity=yes`],
    ['PATCH', `${W}/members/${ID}`, { role: 'owner' }],
    ['PATCH', `${W}/members/not-a-uuid`, { role: 'editor' }],
    ['PATCH', '/v1/me', {}],
    ['PATCH', W, {}],
    ['PATCH', `${W}/groups/${ID}`, { name: 'Not A Handle' }],
    ['PATCH', `${W}/agents/${ID}`, {}],
    ['POST', `${W}/agents`, { name: 'workspace-bot', description: 'x'.repeat(501) }],
    ['GET', `${W}/readers`], // path is required
    ['GET', `${W}/access/history?path=notes&limit=201`],
    ['GET', `${W}/loop/activity?days=soon`],
    ['GET', `${W}/audit?actor=${'a'.repeat(201)}`],
  ];
  for (const route of bad) {
    const response = await send(app, route, authed);
    expect([route[0], route[1], response.status]).toEqual([route[0], route[1], 400]);
    expect(await response.json()).toMatchObject({ error: { code: 'invalid_request' } });
  }
});

it('answers as before when a Stage 2 parameter is left out or switched off', async () => {
  const app = testApp();
  // Each passes its schema and its guard, and fails only at the unused database.
  const asBefore: [method: string, path: string, body?: unknown][] = [
    ['GET', `${W}/grants?path=clients/acme`],
    ['GET', `${W}/members`],
    ['GET', `${W}/members?activity=false`],
    ['GET', `${W}/audit?action=member.add`],
    ['PATCH', W, { captureFolder: 'captures' }],
    ['PATCH', W, { captureFolder: null }],
    ['POST', `${W}/agents`, { name: 'workspace-bot' }],
  ];
  for (const route of asBefore) {
    const response = await send(app, route, authed);
    expect([400, 501], `${route[0]} ${route[1]}: ${response.status}`).not.toContain(
      response.status,
    );
  }
});

it('applies the reserved words to a new workspace only: picking an existing one takes any slug', async () => {
  // A person's session: an agent key is bound to its workspace and is refused before the slug is read.
  const app = testApp(async () => ({
    principalId: ID,
    email: 'admin@test',
    displayName: 'Admin',
    requestId: 'test',
    via: 'rest',
  }));
  // A workspace made before the words were reserved keeps its slug, and its members keep choosing it.
  for (const workspace of ['desktop', 'api', 'v1', 'kenso']) {
    const picked = await send(app, ['PUT', '/v1/me/workspace', { workspace }], authed);
    // It passes the schema and fails only at the unused database.
    expect([workspace, picked.status === 400 ? 'refused by the schema' : 'passed']).toEqual([
      workspace,
      'passed',
    ]);
  }
  const shape = await send(app, ['PUT', '/v1/me/workspace', { workspace: 'Not A Slug' }], authed);
  expect(shape.status).toBe(400);
  const created = await send(
    app,
    ['POST', `/v1/organizations/${ID}/workspaces`, { name: 'Desktop', slug: 'desktop' }],
    authed,
  );
  expect(created.status).toBe(400);
  expect(await created.json()).toMatchObject({ error: { code: 'invalid_request' } });
});
