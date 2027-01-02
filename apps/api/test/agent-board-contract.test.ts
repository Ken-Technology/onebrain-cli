// DEV-33712: the routes of the message board and who may call them, on the kenso workspace of the
// acceptance helpers. While the workspace's agentMessages is off, every route answers 404. While it
// is on, a valid request answers 501 until the task that builds the route fills its domain function:
// that task takes its route out of UNBUILT. What the built ones answer is in agent-board.test.ts.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Rest, rest, type Stack, setupKenso, startStack } from './acceptance/helpers.ts';

const W = '/v1/workspaces/kenso';
const ID = '00000000-0000-4000-8000-000000000000';
const TALK = `agent-board/talks/${ID}`;
const JOB = `agent-board/jobs/${ID}`;

type Route = [method: 'get' | 'post' | 'put', path: string, body?: unknown];
const READS: Route[] = [
  ['get', 'agent-board'],
  ['get', 'agent-board/talks'],
  ['get', TALK],
  ['get', 'agent-board/jobs'],
  ['get', JOB],
  ['get', `${JOB}/notes`],
  ['get', 'agent-board/brief'],
  ['post', 'agent-board/search', { q: 'billing' }],
];
/** What only a person does. */
const WRITES: Route[] = [
  ['put', `${TALK}/mark`, { done: true }],
  ['post', `${TALK}/answer`, { text: 'Use port 8080' }],
];
const ROUTES = [...READS, ...WRITES];
/** Every parameter at its limit, about a talk and a job that are not there. */
const LIMITS: [status: number, ...Route][] = [
  [200, 'get', 'agent-board'],
  [200, 'get', `agent-board?person=${ID}`],
  ...['all', 'needs', 'waiting', 'between', 'inside', 'starred', 'done'].map(
    (list): [number, ...Route] => [200, 'get', `agent-board/talks?list=${list}`],
  ),
  [200, 'get', `agent-board/talks?person=${ID}&job=${ID}&limit=100`],
  [200, 'get', `agent-board/jobs?person=${ID}&limit=1`],
  [400, 'get', `agent-board/talks?cursor=${'x'.repeat(200)}`],
  [400, 'get', `${TALK}?cursor=abc`],
  [400, 'get', 'agent-board/jobs?cursor=abc'],
  [400, 'get', `${JOB}/notes?agent=${ID}&limit=100&cursor=abc`],
  [404, 'get', TALK],
  [404, 'get', JOB],
  [404, 'get', `${JOB}/notes?agent=${ID}&limit=100`],
  [404, 'put', `${TALK}/mark`, { done: false, starred: true, read: true }],
  [404, 'put', `${TALK}/mark`, { read: false }],
  [404, 'put', `${TALK}/mark`, { read: true, seen: '2026-12-25T10:00:00.123Z' }],
  [404, 'post', `${TALK}/answer`, { text: 'x'.repeat(8000) }],
  [200, 'post', 'agent-board/search', { q: 'x'.repeat(200), limit: 50 }],
];
const isRead = ([method, path]: Route) => method === 'get' || path === 'agent-board/search';

let stack: Stack;
let admin: Rest;
let a: Rest;
let agent: Rest; // a@test's agent key
let folderAgent: Rest; // another of a@test's agents, its key limited to one folder
let saver: Rest; // and one whose key has only the remember scope
let other: Rest; // an agent key of another workspace, sent to kenso

const send = (as: Rest, [method, path, body]: Route) =>
  method === 'get' ? as.get(path) : as[method](path, body);
/** The key of a new agent of `owner`, who asks for it. */
const keyOf = async (as: Rest, owner: string, name: string, limits = {}) => {
  const made = await as.post('agents', { name, owner });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  const key = await as.post(`agents/${made.body.id}/keys`, limits);
  expect(key.status, JSON.stringify(key.body)).toBe(201);
  return key.body.key as string;
};
const turn = async (on: boolean) => {
  const reply = await admin.patch(W, { agentMessages: on });
  expect(reply.status).toBe(200);
  expect(reply.body.agentMessages).toBe(on);
};
/** Sends each route and expects this refusal, word for word, from all of them. */
const refused = async (
  as: Rest,
  routes: Route[],
  status: number,
  code: string,
  message: string,
  extra = {},
) => {
  for (const route of routes) {
    const reply = await send(as, route);
    expect([route[0], route[1], reply.status, reply.body]).toEqual([
      route[0],
      route[1],
      status,
      { error: { code, message, ...extra } },
    ]);
  }
};

beforeAll(async () => {
  stack = await startStack();
  const tokens = await setupKenso(stack);
  admin = rest(stack, tokens.admin);
  a = rest(stack, tokens.a);
  agent = rest(stack, await keyOf(a, 'a@test', 'a-claude'));
  folderAgent = rest(
    stack,
    await keyOf(a, 'a@test', 'a-acme-claude', { pathPrefix: 'clients/acme' }),
  );
  saver = rest(stack, await keyOf(a, 'a@test', 'a-saver', { scopes: ['remember'] }));
  const me = await admin.get('/v1/me');
  const made = await admin.post(`/v1/organizations/${me.body.organizations[0].id}/workspaces`, {
    name: 'Other',
    slug: 'other',
  });
  expect(made.status).toBe(201);
  other = rest(
    stack,
    await keyOf(rest(stack, tokens.admin, 'other'), 'admin@test', 'other-claude'),
  );
}, 300_000);
afterAll(() => stack?.stop());

/** Who is refused before the workspace's setting is read: the same off and on. */
const refusals = () => {
  it("an agent's key neither marks a talk nor answers in one", () =>
    refused(agent, WRITES, 403, 'forbidden', 'Only a person does that on the message board'));

  it('a key limited to one folder reads, marks and answers nothing', () =>
    refused(
      folderAgent,
      ROUTES,
      403,
      'forbidden',
      'A key limited to one folder cannot read the message board',
    ));

  it('a key without the read scope reads, marks and answers nothing', () =>
    refused(saver, ROUTES, 403, 'insufficient_scope', 'This key does not have the read scope', {
      access: { need: { kind: 'scope', scope: 'read' } },
    }));

  // Sign-in answers this key before any route does, so its 404 alone says nothing about the board:
  // the same request from a member has to reach a route.
  it('a key of another workspace gets what GET agent-messages answers it, on routes a member reaches', async () => {
    const hidden = await other.get(`${W}/agent-messages`);
    expect(hidden.status).toBe(404);
    expect(hidden.body.error.message).not.toBe('Agent messages are off');
    const nowhere = await a.get('agent-board/no-such-route');
    expect(nowhere.status).toBe(404);
    for (const [method, path, body] of ROUTES) {
      const reply = await send(other, [method, `${W}/${path}`, body]);
      expect([method, path, reply.status, reply.body]).toEqual([method, path, 404, hidden.body]);
      const member = await send(a, [method, path, body]);
      expect(member.body, `${method} ${path}`).not.toEqual(nowhere.body);
    }
  });
};

describe('while the setting is off', () => {
  it('every route answers 404 "Agent messages are off" to a person, and every read to an agent', async () => {
    const off = [404, 'not_found', 'Agent messages are off'] as const;
    await refused(a, ROUTES, ...off);
    await refused(admin, ROUTES, ...off);
    await refused(agent, READS, ...off);
  });

  refusals();
});

describe('while it is on', () => {
  beforeAll(() => turn(true));

  it('the paragraph on top says nothing to who never looked at the board, nor to an agent', async () => {
    for (const who of [a, agent]) {
      const reply = await who.get('agent-board/brief');
      expect([reply.status, reply.body]).toEqual([
        200,
        { state: 'none', since: expect.stringMatching(/T.*Z$/), text: [], messages: 0 },
      ]);
    }
  });

  it('every route answers a person, and the reads an agent the same', async () => {
    for (const [status, ...route] of LIMITS) {
      for (const as of isRead(route) ? [a, agent] : [a]) {
        const reply = await send(as, route);
        expect([route, reply.status], JSON.stringify(reply.body)).toEqual([route, status]);
      }
    }
  });

  refusals();

  it('a query, a path or a body that breaks its shape answers 400', async () => {
    const long = 'x'.repeat(201);
    const wrong: Route[] = [
      ['get', 'agent-board?person=me'],
      ['get', 'agent-board/talks?list=old'],
      ['get', 'agent-board/talks?limit=0'],
      ['get', 'agent-board/talks?limit=101'],
      ['get', `agent-board/talks?cursor=${long}`],
      ['get', 'agent-board/talks?person=me'],
      ['get', 'agent-board/talks?job=k7f2'],
      ['get', 'agent-board/talks/k7f2'],
      ['get', `${TALK}?cursor=${long}`],
      ['get', 'agent-board/jobs?limit=0'],
      ['get', 'agent-board/jobs?limit=101'],
      ['get', `agent-board/jobs?cursor=${long}`],
      ['get', 'agent-board/jobs?person=me'],
      ['get', 'agent-board/jobs/k7f2'],
      ['get', 'agent-board/jobs/k7f2/notes'],
      ['get', `${JOB}/notes?limit=0`],
      ['get', `${JOB}/notes?limit=101`],
      ['get', `${JOB}/notes?cursor=${long}`],
      ['get', `${JOB}/notes?agent=k7f2.1`],
      ['post', 'agent-board/search', {}],
      ['post', 'agent-board/search', { q: '' }],
      ['post', 'agent-board/search', { q: long }],
      ['post', 'agent-board/search', { q: 'billing', limit: 0 }],
      ['post', 'agent-board/search', { q: 'billing', limit: 51 }],
      ['put', 'agent-board/talks/k7f2/mark', { done: true }],
      ['put', `${TALK}/mark`, {}],
      ['put', `${TALK}/mark`, { done: 'yes' }],
      ['put', `${TALK}/mark`, { done: true, pinned: true }],
      ['put', `${TALK}/mark`, { seen: '2026-12-25T10:00:00.000Z' }],
      ['put', `${TALK}/mark`, { done: true, seen: 'yesterday' }],
      ['post', 'agent-board/talks/k7f2/answer', { text: 'Yes' }],
      ['post', `${TALK}/answer`, {}],
      ['post', `${TALK}/answer`, { text: '' }],
      ['post', `${TALK}/answer`, { text: 'x'.repeat(8001) }],
      ['post', `${TALK}/answer`, { text: 'Yes', to: 'k7f2' }],
    ];
    for (const route of wrong) {
      const reply = await send(a, route);
      const what = JSON.stringify(route).slice(0, 200);
      expect([reply.status, reply.body.error?.code], what).toEqual([400, 'invalid_request']);
    }
  });
});
