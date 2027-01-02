// DEV-32617: the routes of the access rules over HTTP: shapes, status codes, and what is refused
// before any database. What each does is in packages/domain/test/access-rules/ (rules, preview and
// activate.test.ts), a rule from its preview to its removal on a running stack is in
// acceptance/99-access-rule-switch.test.ts, and that nobody but an admin learns anything is in
// acceptance/61-leaks.test.ts.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { testCaller } from '../../../packages/domain/test/helpers.ts';
import { type Json, type Rest, rest, type Stack, startStack } from './acceptance/helpers.ts';
import { ID, type RouteCase, send, testApp, W } from './helpers.ts';

const SENTENCE = 'What people are paid';
const one = { principalIds: [ID], groupIds: [] };
const RULES: RouteCase[] = [
  ['GET', `${W}/access-rules`],
  ['POST', `${W}/access-rules`, { sentence: SENTENCE, ...one }],
  ['PUT', `${W}/access-rules/${ID}/audience`, one],
  ['DELETE', `${W}/access-rules/${ID}`],
  ['POST', `${W}/access-rules/${ID}/preview`],
  ['GET', `${W}/access-rules/${ID}/preview`],
  ['POST', `${W}/access-rules/${ID}/activate`],
];
/** Not for admins alone (DEV-32618): on a stack in acceptance/99-access-rule-overrule.test.ts. */
const OVERRULE: RouteCase[] = [
  ['PUT', `${W}/memories/${ID}/access`, { open: true }],
  ['PUT', `${W}/memories/${ID}/access`, { ruleIds: [ID] }],
  ['PUT', `${W}/memories/${ID}/access`, { ruleIds: [] }],
];

describe('without a database', () => {
  it('answers the 403 of every admin route to anyone else', async () => {
    const own = { kind: 'agent', role: 'admin', ownerPrincipalId: randomUUID() } as const;
    for (const caller of [
      testCaller({ role: 'editor' }),
      testCaller({ role: 'viewer' }),
      testCaller({ kind: 'agent', role: null }),
      testCaller(own),
    ]) {
      const app = testApp(async () => caller);
      const groups = await send(app, ['POST', `${W}/groups`, { name: 'acme-team' }]);
      const refused = { status: groups.status, body: await groups.json() };
      expect(refused.status).toBe(403);
      for (const route of RULES) {
        const response = await send(app, route);
        const what = `${route[0]} ${route[1]} as ${caller.kind} ${caller.role}`;
        expect({ status: response.status, body: await response.json() }, what).toEqual(refused);
      }
    }
  });

  it('answers an agent that overrules the model the 404 of an unknown id, before any lookup', async () => {
    const own = { kind: 'agent', role: 'admin', ownerPrincipalId: randomUUID() } as const;
    for (const caller of [testCaller(own), testCaller({ kind: 'agent', role: null })]) {
      const app = testApp(async () => caller);
      for (const route of OVERRULE) {
        const response = await send(app, route);
        expect(response.status).toBe(404);
        expect(await response.json()).toMatchObject({
          error: { code: 'not_found', message: 'No such memory' },
        });
      }
    }
  });

  it('answers 400 to a body that is not a rule, an id in it included', async () => {
    const app = testApp();
    const create = (input: object) =>
      ['POST', `${W}/access-rules`, { sentence: SENTENCE, ...one, ...input }] as RouteCase;
    const access = (input: object) => ['PUT', `${W}/memories/${ID}/access`, input] as RouteCase;
    const bad: RouteCase[] = [
      create({ id: ID }), // a rule's id is a key beside people's ids: the server alone makes it
      create({ state: 'active' }),
      create({ sentence: '  ab  ' }),
      create({ sentence: 'x'.repeat(501) }),
      create({ principalIds: ['alice@test'] }),
      create({ groupIds: undefined }),
      create({ principalIds: [] }),
      create({ replaces: 'the first' }),
      ['PUT', `${W}/access-rules/${ID}/audience`, { ...one, sentence: SENTENCE }],
      ['PUT', `${W}/access-rules/${ID}/audience`, { principalIds: [], groupIds: [] }],
      ['PUT', `${W}/access-rules/first/audience`, one],
      ['DELETE', `${W}/access-rules/first`],
      ['GET', `${W}/access-rules/first/preview`],
      ['POST', `${W}/access-rules/first/activate`],
      access({}),
      access({ open: false }),
      access({ open: true, ruleIds: [ID] }),
      access({ ruleIds: ['first'] }),
    ];
    for (const route of bad) {
      const response = await send(app, route);
      expect([route[1], route[2], response.status]).toEqual([route[1], route[2], 400]);
      expect(await response.json()).toMatchObject({ error: { code: 'invalid_request' } });
    }
  });
});

describe('with one', () => {
  let stack: Stack;
  let admin: Rest;
  let bob: Rest;
  let bobId: string;
  let groupId: string;

  beforeAll(async () => {
    stack = await startStack();
    await stack.bootstrap('Kenso', 'admin@test', 'kenso');
    admin = rest(stack, await stack.token('admin@test'));
    bob = rest(stack, await stack.token('bob@test'));
    const made = async (reply: Promise<{ status: number; body: Json }>) => {
      const { status, body } = await reply;
      expect(status, JSON.stringify(body)).toBe(201);
      return body;
    };
    bobId = (await made(admin.post('members', { email: 'bob@test', role: 'editor' }))).principalId;
    groupId = (await made(admin.post('groups', { name: 'finance' }))).id;
    await made(admin.post(`groups/${groupId}/members`, { email: 'bob@test' }));
  }, 120_000);
  afterAll(() => stack?.stop());

  it('writes, lists, changes and removes a rule', async () => {
    expect(await admin.get('access-rules')).toMatchObject({ status: 200, body: { data: [] } });
    const made = await admin.post('access-rules', {
      sentence: ` ${SENTENCE} `,
      principalIds: [bobId],
      groupIds: [],
    });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const [me] = await stack.adminSql`select id from principals where email = 'admin@test'`;
    expect(made.body).toEqual({
      id: expect.any(String),
      sentence: SENTENCE,
      version: 1,
      state: 'draft',
      principalIds: [bobId],
      groupIds: [],
      createdBy: me?.id,
      createdAt: expect.any(String),
      activatedAt: null,
      previewedAt: null,
      appliedAt: null,
      replacesId: null,
      admitsNobody: false,
      covered: 0,
    });
    const rule = `access-rules/${made.body.id}`;
    const changed = await admin.put(`${rule}/audience`, { principalIds: [], groupIds: [groupId] });
    expect(changed).toMatchObject({
      status: 200,
      body: { ...made.body, principalIds: [], groupIds: [groupId] },
    });
    expect((await admin.get('access-rules')).body).toEqual({ data: [changed.body] });

    expect((await bob.get('access-rules')).status).toBe(403);
    expect((await bob.del(rule)).status).toBe(403);

    expect(await admin.del(rule)).toMatchObject({ status: 200, body: { opened: 0 } });
    expect((await admin.get('access-rules')).body).toEqual({ data: [] });
    expect((await admin.del(rule)).status).toBe(404);
    expect(
      (await admin.put(`${rule}/audience`, { principalIds: [bobId], groupIds: [] })).status,
    ).toBe(404);
  });

  // The tokens a person's programs hold: each is the person, an admin even, and none is the page.
  it('decides who sees what for the signed-in page alone, and tells no token more', async () => {
    const made = async (reply: Promise<{ status: number; body: Json }>) => {
      const { status, body } = await reply;
      expect(status, JSON.stringify(body)).toBe(201);
      return body;
    };
    await made(admin.post('folders', { path: 'team' }));
    const people = { principalIds: [bobId], groupIds: [] };
    const draft = await made(admin.post('access-rules', { sentence: SENTENCE, ...people }));
    const on = await made(admin.post('access-rules', { sentence: 'The merger', ...people }));
    // A preview needs a model: its stand-in is in acceptance/99-access-rule-switch.test.ts.
    await stack.adminSql`
      update access_rules set preview_started_at = now(), previewed_at = now()
       where id = ${draft.id}`;
    await stack.adminSql`
      update access_rules set state = 'active', activated_at = now(), applied_at = now()
       where id = ${on.id}`;
    const { id } = await made(admin.post('memories', { text: 'We open at nine', folder: 'team' }));
    expect((await admin.get(`memories/${id}`)).body.access).toEqual({
      state: 'pending',
      ruleIds: [],
    });
    const state = async () => [
      await stack.adminSql`select * from access_rules order by id`,
      await stack.adminSql`select id, access_keys from memories order by id`,
      await stack.adminSql`select * from memory_access order by memory_id`,
    ];
    const before = await state();

    const rule = `access-rules/${draft.id}`;
    const writes: [string, string, object | undefined, number, string][] = [
      ['POST', 'access-rules', { sentence: 'Any', ...people }, 403, 'Only a person signed in to'],
      ['PUT', `${rule}/audience`, { ...people, groupIds: [groupId] }, 403, 'Only a person signed'],
      ['POST', `${rule}/activate`, undefined, 403, 'Only a person signed in to the admin page'],
      ['DELETE', rule, undefined, 403, 'Only a person signed in to the admin page can do this'],
      ['DELETE', `access-rules/${on.id}`, undefined, 403, 'Only a person signed in to the admin'],
      ['PUT', `memories/${id}/access`, { open: true }, 404, 'No such memory'],
      ['PUT', `memories/${id}/access`, { ruleIds: [on.id] }, 404, 'No such memory'],
    ];
    const holders: [string, string | null, Record<string, string>][] = [
      ['an MCP client', 'claude', {}],
      ['the CLI', 'onebrain-cli', { 'X-OneBrain-Via': 'cli' }],
      ['the Mac app', 'onebrain-mac', { 'X-OneBrain-Via': 'desktop' }],
      ['an app that names no client', null, {}],
    ];
    for (const [who, client, via] of holders) {
      const headers = {
        Authorization: `Bearer ${await stack.token('admin@test', { client })}`,
        'Content-Type': 'application/json',
        ...via,
      };
      const ask = (method: string, path: string, body?: object) =>
        fetch(`${stack.url}/v1/workspaces/kenso/${path}`, {
          method,
          headers,
          ...(body ? { body: JSON.stringify(body) } : {}),
        });
      for (const [method, path, body, status, message] of writes) {
        const answer = await ask(method, path, body);
        const { error } = (await answer.json()) as Json;
        expect([who, method, path, answer.status]).toEqual([who, method, path, status]);
        expect(error.message).toContain(message);
      }
      const read = await ask('GET', `memories/${id}`);
      expect([who, read.status, 'access' in ((await read.json()) as Json)]).toEqual([
        who,
        200,
        false,
      ]);
    }
    expect(await state()).toEqual(before);
    // The same choice on the page is taken.
    expect((await admin.put(`memories/${id}/access`, { open: true })).status).toBe(204);
    for (const one of [draft, on]) {
      expect((await admin.del(`access-rules/${one.id}`)).status).toBe(200);
    }
  });

  it('answers 409 to the rule after the thirtieth', async () => {
    const rule = { sentence: SENTENCE, principalIds: [bobId], groupIds: [] };
    for (let i = 0; i < 30; i++) expect((await admin.post('access-rules', rule)).status).toBe(201);
    const over = await admin.post('access-rules', rule);
    expect([over.status, over.body?.error?.code]).toEqual([409, 'conflict']);
  });
});
