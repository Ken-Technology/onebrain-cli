// DEV-33599: the routes of agent messages and the workspace setting that switches them on, on the
// kenso workspace of the acceptance helpers. Off, every route answers 404. What each does while it is
// on is in agent-messages-slice.test.ts, agent-messages-find.test.ts, agent-messages-line.test.ts,
// agent-messages-log.test.ts and agent-messages-overlap.test.ts.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Rest, rest, type Stack, setupKenso, startStack } from './acceptance/helpers.ts';

const W = '/v1/workspaces/kenso';
const ID = '00000000-0000-4000-8000-000000000000';
const session = { harness: 'claude-code', session: 'abc-123', state: 'working' };

type Route = [method: 'get' | 'post' | 'put', path: string, body?: unknown];
const ROUTES: Route[] = [
  [
    'put',
    'agent-sessions',
    { ...session, agent: 'sub-1', parent: 'm3qa', repo: 'acme-app', branch: 'main' },
  ],
  ['get', 'agent-sessions?find=invoices&from=k7f2.1'],
  ['post', 'agent-messages', { from: 'k7f2', to: 'm3qa', text: 'x'.repeat(8000) }],
  ['get', 'agent-messages'],
  ['get', 'agent-messages/waiting?session=k7f2'],
  ['get', 'agent-messages/line?session=k7f2'],
  ['post', 'agent-messages/received', { session: 'k7f2', ids: [ID] }],
  ['post', 'agent-files', { session: 'k7f2', repo: 'acme-app', path: 'src/index.ts' }],
];

let stack: Stack;
let admin: Rest;
let a: Rest;
let agent: Rest; // a@test's agent key
let adminAgent: Rest; // an admin's agent key
let other: Rest; // an agent key of another workspace, sent to kenso

const send = (as: Rest, [method, path, body]: Route) =>
  method === 'get' ? as.get(path) : as[method](path, body);
/** The key of a new agent of `owner`, who asks for it. */
const keyOf = async (as: Rest, owner: string, name: string) => {
  const made = await as.post('agents', { name, owner });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  const key = await as.post(`agents/${made.body.id}/keys`, {});
  expect(key.status).toBe(201);
  return key.body.key as string;
};
const turn = async (on: boolean) => {
  const reply = await admin.patch(W, { agentMessages: on });
  expect(reply.status).toBe(200);
  expect(reply.body.agentMessages).toBe(on);
};

beforeAll(async () => {
  stack = await startStack();
  const tokens = await setupKenso(stack);
  admin = rest(stack, tokens.admin);
  a = rest(stack, tokens.a);
  agent = rest(stack, await keyOf(a, 'a@test', 'a-claude'));
  adminAgent = rest(stack, await keyOf(admin, 'admin@test', 'admin-claude'));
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

describe('while the setting is off', () => {
  it('every route answers 404 "Agent messages are off", to a person and to an agent', async () => {
    for (const as of [a, agent, admin]) {
      for (const route of ROUTES) {
        const reply = await send(as, route);
        expect([route[0], route[1], reply.status, reply.body]).toEqual([
          route[0],
          route[1],
          404,
          { error: { code: 'not_found', message: 'Agent messages are off' } },
        ]);
      }
    }
  });
});

describe('the setting', () => {
  it('is off by default, shows to everyone, and only a person who is an admin changes it', async () => {
    for (const as of [admin, a, agent]) {
      expect((await as.get(W)).body.agentMessages).toBe(false);
    }
    for (const as of [a, agent, adminAgent]) {
      expect((await as.patch(W, { agentMessages: true })).status).toBe(403);
    }
    expect((await admin.patch(W, { agentMessages: 'on' })).status).toBe(400);
    expect((await admin.get(W)).body.agentMessages).toBe(false);

    await turn(true);
    for (const as of [admin, a, agent]) {
      expect((await as.get(W)).body.agentMessages).toBe(true);
    }
    const [event] = await stack.adminSql`
      select detail from audit_events where action = 'workspace.update' order by seq desc limit 1`;
    expect(event?.detail).toEqual({ agentMessages: true });
    // Another setting changes nothing about it.
    expect((await admin.patch(W, { agentsMayWiden: false })).body.agentMessages).toBe(true);
    await turn(false);
    expect((await send(agent, ROUTES[3] as Route)).status).toBe(404);
  });
});

describe('while it is on', () => {
  beforeAll(() => turn(true));

  it('a body or a query that breaks its shape answers 400', async () => {
    const message = { from: 'k7f2', to: 'm3qa', text: 'Hello' };
    const wrong: Route[] = [
      ['post', 'agent-messages', { ...message, text: '' }],
      ['post', 'agent-messages', { ...message, text: 'x'.repeat(8001) }],
      // Shaped like no address: too short for a fixed one (DEV-34828), and not a random one.
      ['post', 'agent-messages', { ...message, to: 'all' }],
      ['post', 'agent-messages', { ...message, to: 'every_one' }],
      ['post', 'agent-messages', { ...message, to: 'K7F2' }],
      ['post', 'agent-messages', { ...message, from: 'K7F2' }],
      // An answer may name who asked (DEV-33777), but only as an address can be, and never ask.
      ['post', 'agent-messages', { ...message, replyTo: '4hzk', to: 'every_one' }],
      ['post', 'agent-messages', { ...message, replyTo: '4hzk', needsReply: true }],
      ['post', 'agent-messages', { from: 'k7f2', text: 'Hello' }], // neither
      ['post', 'agent-messages', { from: 'k7f2', text: 'Yes', replyTo: '4hzk', needsReply: true }],
      ['put', 'agent-sessions', { ...session, harness: 'emacs' }],
      ['put', 'agent-sessions', { ...session, state: 'asleep' }],
      ['put', 'agent-sessions', { ...session, session: '' }],
      ['put', 'agent-sessions', { ...session, task: 'x'.repeat(201) }],
      ['put', 'agent-sessions', { ...session, parent: 'k7f2.0' }],
      ['get', `agent-sessions?find=${'x'.repeat(201)}`],
      ['get', 'agent-messages?limit=101'],
      ['get', 'agent-messages?before=yesterday'],
      ['get', 'agent-messages/waiting'],
      ['get', 'agent-messages/line?session=K7F2'],
      ['post', 'agent-messages/received', { session: 'k7f2', ids: [] }],
      ['post', 'agent-messages/received', { session: 'k7f2', ids: Array(101).fill(ID) }],
      ['post', 'agent-files', { session: 'k7f2', repo: 'app', path: 'x'.repeat(1025) }],
    ];
    for (const route of wrong) {
      const reply = await send(agent, route);
      const what = JSON.stringify(route).slice(0, 200);
      expect([reply.status, reply.body.error?.code], what).toEqual([400, 'invalid_request']);
    }
  });

  it("a key of another workspace gets a made-up workspace's 404", async () => {
    for (const [method, path, body] of ROUTES) {
      const ask = (slug: string) => send(other, [method, `/v1/workspaces/${slug}/${path}`, body]);
      const [hidden, missing] = [await ask('kenso'), await ask('no-such-place')];
      expect([path, hidden.status, missing.status]).toEqual([path, 404, 404]);
      expect(hidden.body).toEqual(missing.body);
      expect(hidden.body.error.message).not.toBe('Agent messages are off');
    }
  });
});
