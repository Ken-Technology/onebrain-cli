import { describe, expect, it } from 'vitest';
import admin from '../src/commands/admin.ts';
import { fakeApi, testIo } from './helpers.ts';

// Built at run time from two parts: a whole key-shaped literal here would match One Brain's own-key rule.
const NEW_KEY = `${'ob_abc123def456'}${'_0123456789abcdefghijABCDEFGHIJ0123'}`;
const W = '/v1/workspaces/kenso';
const ORG = '0b5e0000-0000-4000-8000-000000000001';
const at = '2026-11-13T00:00:00.000Z';
const me = {
  principal: { id: 'p0', kind: 'user', displayName: 'Admin', email: 'admin@test' },
  actsFor: null,
  currentWorkspace: null,
  workspaces: [],
  organizations: [],
};
const member = (email: string, principalId: string) => ({
  principalId,
  email,
  displayName: email,
  role: 'editor',
});
const group = { id: 'g1', name: 'acme-team', memberCount: 0 };
const agent = {
  id: 'ag1',
  name: 'a-claude',
  ownerKind: 'user',
  owner: { id: 'pa', email: 'a@test' },
};
const folder = {
  id: 'n1',
  kind: 'folder',
  name: 'acme',
  path: 'clients/acme',
  visibility: 'workspace',
  access: 'restricted',
  writePolicy: 'inherit',
  currentVersion: null,
  updatedAt: at,
};

describe('admin workspace', () => {
  it('creates a workspace in the only organization of the caller, or the --org one, and prints its id', async () => {
    const { api, calls } = fakeApi({
      'GET /v1/me': () => ({
        body: { ...me, organizations: [{ id: ORG, name: 'Kenso', role: 'owner' }] },
      }),
      [`POST /v1/organizations/${ORG}/workspaces`]: (call) => ({
        status: 201,
        body: { id: 'w1', organizationId: ORG, ...(call.body as object), captureFolder: null },
      }),
    });
    const t = testIo({ api });
    expect(await admin.run(['workspace', 'create', 'kenso'], t.io)).toBe(0);
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      'GET /v1/me',
      `POST /v1/organizations/${ORG}/workspaces`,
    ]);
    expect(calls[1]?.body).toEqual({ name: 'kenso', slug: 'kenso' });
    expect(t.stdout()).toBe('w1\n');
    expect(
      await admin.run(
        ['workspace', 'create', 'other', '--org', ORG, '--name', 'Other'],
        testIo({ api }).io,
      ),
    ).toBe(0);
    expect(calls.at(-1)?.body).toEqual({ name: 'Other', slug: 'other' });
    expect(calls.filter((c) => c.path === '/v1/me')).toHaveLength(1);
  });

  it('asks for the organization when it cannot tell', async () => {
    const two = [
      { id: ORG, name: 'Kenso', role: 'owner' },
      { id: 'o2', name: 'Other', role: 'admin' },
    ];
    for (const organizations of [[], two]) {
      const { api } = fakeApi({ 'GET /v1/me': () => ({ body: { ...me, organizations } }) });
      const t = testIo({ api });
      expect(await admin.run(['workspace', 'create', 'kenso'], t.io)).toBe(2);
      expect(t.stderr()).toContain('--org');
    }
  });

  it('lists the workspaces with * before the current one', async () => {
    const { api } = fakeApi({
      'GET /v1/me': () => ({
        body: {
          ...me,
          currentWorkspace: { id: 'w1', slug: 'kenso', name: 'Kenso' },
          workspaces: [
            { id: 'w1', slug: 'kenso', name: 'Kenso', role: 'admin' },
            { id: 'w2', slug: 'other', name: 'Other', role: 'viewer' },
          ],
        },
      }),
    });
    const t = testIo({ api });
    expect(await admin.run(['workspace', 'list'], t.io)).toBe(0);
    expect(t.stdout()).toBe('* kenso  Kenso  admin\n  other  Other  viewer\n');
  });

  it('turns agents-may-widen on and off on the workspace it names (from run A2)', async () => {
    const { api, calls } = fakeApi({
      'PATCH /v1/workspaces/kenso': (call) => ({
        body: {
          id: 'w1',
          organizationId: ORG,
          name: 'Kenso',
          slug: 'kenso',
          captureFolder: null,
          agentsMayWiden: (call.body as { agentsMayWiden: boolean }).agentsMayWiden,
        },
      }),
    });
    const t = testIo({ api });
    expect(await admin.run(['workspace', 'set', 'kenso', '--agents-may-widen', 'on'], t.io)).toBe(
      0,
    );
    expect(await admin.run(['workspace', 'set', 'kenso', '--agents-may-widen', 'off'], t.io)).toBe(
      0,
    );
    expect(calls.filter((c) => c.method === 'PATCH').map((call) => call.body)).toEqual([
      { agentsMayWiden: true },
      { agentsMayWiden: false },
    ]);
    expect(t.stdout()).toBe('agents may widen: on\nagents may widen: off\n');
    expect(
      await admin.run(
        ['workspace', 'set', 'kenso', '--agents-may-widen', 'maybe'],
        testIo({ api }).io,
      ),
    ).toBe(2);
    expect(await admin.run(['workspace', 'set', 'kenso'], testIo({ api }).io)).toBe(2);
    expect(calls.filter((c) => c.method === 'PATCH')).toHaveLength(2);
  });

  it('turns agent-messages on and off, alone in its call (DEV-33599)', async () => {
    const { api, calls } = fakeApi({
      'PATCH /v1/workspaces/kenso': (call) => ({
        body: {
          id: 'w1',
          organizationId: ORG,
          name: 'Kenso',
          slug: 'kenso',
          captureFolder: null,
          agentsMayWiden: true,
          agentMessages: (call.body as { agentMessages: boolean }).agentMessages,
        },
      }),
    });
    const t = testIo({ api });
    const set = (...flags: string[]) => admin.run(['workspace', 'set', 'kenso', ...flags], t.io);
    expect(await set('--agent-messages', 'on')).toBe(0);
    expect(await set('--agent-messages', 'off')).toBe(0);
    expect(calls.map((call) => call.body)).toEqual([
      { agentMessages: true },
      { agentMessages: false },
    ]);
    expect(t.stdout()).toBe('agent messages: on\nagent messages: off\n');
    expect(await set('--agent-messages', 'maybe')).toBe(2);
    expect(await set('--agent-messages', 'on', '--agents-may-widen', 'on')).toBe(2);
    expect(await set('--agent-messages', 'on', '--transcript-days', '90')).toBe(2);
    expect(await set('--agent-messages', 'on', '--capture-sessions', 'all')).toBe(2);
    expect(await admin.run(['workspace', 'set', '--agent-messages', 'on'], t.io)).toBe(2);
    expect(calls).toHaveLength(2);
  });

  it('says where a person switches agent-messages, when it is refused on a connected machine', async () => {
    const refused = (status: number, message: string) => {
      const error = { status, body: { error: { code: 'forbidden', message } } };
      const { api } = fakeApi({ 'PATCH /v1/workspaces/kenso': () => error });
      const t = testIo({ api, env: { ONEBRAIN_URL: 'https://api.onebrain.test/' } });
      return (flag: string) => admin.run(['workspace', 'set', 'kenso', flag, 'on'], t.io);
    };
    const agent = refused(403, 'Only a person can do this, not an agent');
    await expect(agent('--agent-messages')).rejects.toThrow(
      /^An admin switches agent messages on or off in the browser, signed in as a person: https:\/\/api\.onebrain\.test\/admin\/settings\?workspace=kenso$/,
    );
    await expect(agent('--agents-may-widen')).rejects.toThrow('Only a person can do this');
    await expect(refused(500, 'Broken')('--agent-messages')).rejects.toThrow('Broken');
  });

  it('says which sessions machines send and how long one rests, one setting a call', async () => {
    const { api, calls } = fakeApi({
      'PATCH /v1/workspaces/kenso': ({ body }) => ({
        body: {
          id: 'w1',
          organizationId: ORG,
          name: 'Kenso',
          slug: 'kenso',
          captureFolder: null,
          captureSessions: 'person',
          captureQuietMinutes: null,
          ...(body as object),
        },
      }),
    });
    const set = async (...args: string[]) => {
      const t = testIo({ api });
      const code = await admin.run(['workspace', 'set', ...args], t.io);
      return code === 0 ? t.stdout() : code;
    };
    const which = '--capture-sessions';
    const quiet = '--capture-quiet-minutes';
    expect(await set('kenso', which, 'all')).toBe('sessions sent: all, automated runs too\n');
    expect(await set(which, 'person')).toBe('sessions sent: only those a person drove\n');
    expect(await set('kenso', quiet, '10')).toContain('rests 10 minutes before');
    expect(await set(quiet, 'default')).toContain('rests 30 seconds before');
    expect(calls.filter((c) => c.method === 'PATCH').map((call) => call.body)).toEqual([
      { captureSessions: 'all' },
      { captureSessions: 'person' },
      { captureQuietMinutes: 10 },
      { captureQuietMinutes: null },
    ]);
    expect(await set(which, 'some')).toBe(2);
    expect(await set(quiet, '1.5')).toBe(2);
    expect(await set(which, 'all', quiet, '10')).toBe(2);
    expect(await set(quiet, '10', '--transcript-days', '30')).toBe(2);
    expect(await set('kenso', which, 'all', '--agents-may-widen', 'on')).toBe(2);
    expect(calls.filter((c) => c.method === 'PATCH')).toHaveLength(4);
  });

  it('will not delete a workspace without --yes', async () => {
    const { api, calls } = fakeApi({
      'DELETE /v1/workspaces/other': () => ({ status: 202, body: { state: 'deleting' } }),
      'GET /v1/workspaces/other': () => ({
        status: 404,
        body: { error: { code: 'not_found', message: 'No such workspace' } },
      }),
    });
    const t = testIo({ api });
    expect(await admin.run(['workspace', 'delete', 'other'], t.io)).toBe(2);
    expect(calls).toEqual([]);
    expect(t.stderr()).toContain('Run it again with --yes.');
    expect(await admin.run(['workspace', 'delete', 'other', '--yes'], t.io)).toBe(0);
    expect(t.stdout()).toBe('deleted\n');
  });

  it('prints deleted only once the server has removed the workspace (DELETE answers 202)', async () => {
    let reads = 0;
    const { api, calls } = fakeApi({
      'DELETE /v1/workspaces/other': () => ({ status: 202, body: { state: 'deleting' } }),
      // Still there at the first look; the second meets the job's delete of the workspace row and
      // fails (500), which is no reason to stop; gone at the third.
      'GET /v1/workspaces/other': () => {
        reads += 1;
        if (reads === 1) return { body: { slug: 'other' } };
        if (reads === 2) {
          return { status: 500, body: { error: { code: 'internal', message: 'Internal error' } } };
        }
        return {
          status: 404,
          body: { error: { code: 'not_found', message: 'No such workspace' } },
        };
      },
    });
    const t = testIo({ api });
    expect(await admin.run(['workspace', 'delete', 'other', '--yes'], t.io)).toBe(0);
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      'DELETE /v1/workspaces/other',
      'GET /v1/workspaces/other',
      'GET /v1/workspaces/other',
      'GET /v1/workspaces/other',
    ]);
    expect(t.stdout()).toBe('deleted\n');
  });

  it('revokes the key of the slug it is given', async () => {
    const { api, calls } = fakeApi({
      'POST /v1/workspaces/other/key/revoke': () => ({ body: { state: 'revoked' } }),
    });
    const t = testIo({ api });
    expect(await admin.run(['workspace', 'revoke-key', 'other'], t.io)).toBe(2);
    expect(await admin.run(['workspace', 'revoke-key', 'other', '--yes'], t.io)).toBe(0);
    expect(calls).toHaveLength(1);
    expect(t.stdout()).toBe('revoked\n');
  });

  it('sets how long transcripts are kept, in the current workspace or the one named', async () => {
    const saved = {
      id: 'w1',
      organizationId: ORG,
      name: 'Kenso',
      slug: 'kenso',
      captureFolder: null,
    };
    const { api, calls } = fakeApi({
      [`PATCH ${W}`]: () => ({ body: saved }),
      'PATCH /v1/workspaces/other': () => ({ body: { ...saved, slug: 'other' } }),
    });
    const t = testIo({ api });
    expect(await admin.run(['workspace', 'set', '--transcript-days', '365'], t.io)).toBe(0);
    expect(
      await admin.run(['workspace', 'set', 'other', '--transcript-days', 'forever'], t.io),
    ).toBe(0);
    expect(calls.map((call) => [call.method, call.path, call.body])).toEqual([
      ['PATCH', W, { transcriptRetentionDays: 365 }],
      ['PATCH', '/v1/workspaces/other', { transcriptRetentionDays: null }],
    ]);
    expect(t.stdout()).toBe(
      'Transcripts in kenso are kept 365 days.\nTranscripts in other are kept until someone deletes them.\n',
    );
  });

  it('refuses a --transcript-days that is not a whole number before any call, and passes on the 400', async () => {
    const message = 'transcriptRetentionDays is a whole number of days from 30 to 3,650, or null';
    const { api, calls } = fakeApi({
      [`PATCH ${W}`]: () => ({
        status: 400,
        body: { error: { code: 'invalid_request', message } },
      }),
    });
    const t = testIo({ api });
    for (const days of [[], ['--transcript-days', 'soon'], ['--transcript-days', '6.5']]) {
      expect(await admin.run(['workspace', 'set', ...days], t.io)).toBe(2);
    }
    expect(calls).toEqual([]);
    expect(t.stderr()).toContain('--transcript-days takes a whole number of days');
    await expect(
      admin.run(['workspace', 'set', '--transcript-days', '10'], t.io),
    ).rejects.toMatchObject({ code: 'invalid_request', status: 400 });
  });
});

describe('admin members and groups', () => {
  it('adds a member with a role and prints the id', async () => {
    const { api, calls } = fakeApi({
      [`POST ${W}/members`]: () => ({ status: 201, body: member('a@test', 'pa') }),
    });
    const t = testIo({ api });
    expect(await admin.run(['members', 'add', 'a@test', '--role', 'editor'], t.io)).toBe(0);
    expect(calls[0]?.body).toEqual({ email: 'a@test', role: 'editor' });
    expect(t.stdout()).toBe('pa\n');
    expect(await admin.run(['members', 'add', 'a@test', '--role', 'boss'], t.io)).toBe(2);
    expect(calls).toHaveLength(1);
  });

  it('passes on the 403 an agent key gets on an admin route', async () => {
    const { api } = fakeApi({
      [`POST ${W}/members`]: () => ({
        status: 403,
        body: { error: { code: 'forbidden', message: 'Only a person can do this, not an agent' } },
      }),
    });
    await expect(
      admin.run(['members', 'add', 'a@test', '--role', 'editor'], testIo({ api }).io),
    ).rejects.toMatchObject({ code: 'forbidden', status: 403 });
  });

  it('lists members as columns or JSON', async () => {
    const { api } = fakeApi({
      [`GET ${W}/members`]: () => ({
        body: { data: [member('a@test', 'pa'), member('bb@test', 'pb')] },
      }),
    });
    const t = testIo({ api });
    expect(await admin.run(['members', 'list'], t.io)).toBe(0);
    expect(t.stdout()).toBe('pa  a@test   a@test   editor\npb  bb@test  bb@test  editor\n');
    const j = testIo({ api });
    expect(await admin.run(['members', 'list', '--json'], j.io)).toBe(0);
    expect(JSON.parse(j.stdout()).data).toHaveLength(2);
  });

  it('gives a member a fixed address and takes it away, and lists it (DEV-34828)', async () => {
    const named = { ...member('a@test', 'pa'), address: 'a-claude' };
    const { api, calls } = fakeApi({
      [`GET ${W}/members`]: () => ({ body: { data: [named, member('bb@test', 'pb')] } }),
      [`PUT ${W}/members/pa/address`]: () => ({ body: named }),
      [`DELETE ${W}/members/pa/address`]: () => ({ body: member('a@test', 'pa') }),
    });
    const t = testIo({ api });
    expect(await admin.run(['members', 'address', 'a@test', 'a-claude'], t.io)).toBe(0);
    expect(await admin.run(['members', 'address', 'a@test', '--remove'], t.io)).toBe(0);
    expect(t.stdout()).toBe('a-claude\nremoved\n');
    expect(calls.map((c) => [`${c.method} ${c.path}`, c.body])).toEqual([
      [`GET ${W}/members`, null],
      [`PUT ${W}/members/pa/address`, { address: 'a-claude' }],
      [`GET ${W}/members`, null],
      [`DELETE ${W}/members/pa/address`, null],
    ]);
    const l = testIo({ api });
    expect(await admin.run(['members', 'list'], l.io)).toBe(0);
    expect(l.stdout()).toBe(
      'pa  a@test   a@test   editor  a-claude\npb  bb@test  bb@test  editor  -\n',
    );
    // One of the two, and nothing is sent for anything else.
    const before = calls.length;
    for (const args of [['a@test'], ['a@test', 'a-claude', '--remove'], ['a@test', 'a', 'b']]) {
      expect(await admin.run(['members', 'address', ...args], testIo({ api }).io)).toBe(2);
    }
    expect(calls).toHaveLength(before);
  });

  it('creates a group and adds a member to it by the group name', async () => {
    const { api, calls } = fakeApi({
      [`POST ${W}/groups`]: () => ({ status: 201, body: group }),
      [`GET ${W}/groups`]: () => ({ body: { data: [group] } }),
      [`POST ${W}/groups/g1/members`]: () => ({ status: 201, body: member('a@test', 'pa') }),
    });
    const t = testIo({ api });
    expect(await admin.run(['groups', 'create', 'acme-team'], t.io)).toBe(0);
    expect(await admin.run(['groups', 'add', 'acme-team', 'a@test'], t.io)).toBe(0);
    expect(calls.at(-1)?.body).toEqual({ email: 'a@test' });
    expect(t.stdout()).toBe('g1\npa\n');
  });

  it('removes a member by email', async () => {
    const { api, calls } = fakeApi({
      [`GET ${W}/members`]: () => ({ body: { data: [member('a@test', 'pa')] } }),
      [`DELETE ${W}/members/pa`]: () => ({ status: 204 }),
    });
    expect(await admin.run(['members', 'remove', 'a@test'], testIo({ api }).io)).toBe(0);
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      `GET ${W}/members`,
      `DELETE ${W}/members/pa`,
    ]);
  });

  it('removes a group member by email from that group', async () => {
    const { api, calls } = fakeApi({
      [`GET ${W}/groups`]: () => ({ body: { data: [group] } }),
      [`GET ${W}/groups/g1/members`]: () => ({ body: { data: [member('a@test', 'pa')] } }),
      [`DELETE ${W}/groups/g1/members/pa`]: () => ({ status: 204 }),
    });
    const t = testIo({ api });
    expect(await admin.run(['groups', 'remove', 'acme-team', 'a@test'], t.io)).toBe(0);
    expect(calls.at(-1)?.path).toBe(`${W}/groups/g1/members/pa`);
    expect(t.stdout()).toBe('removed\n');
  });

  it('says which group is missing', async () => {
    const { api } = fakeApi({ [`GET ${W}/groups`]: () => ({ body: { data: [] } }) });
    await expect(
      admin.run(['groups', 'add', 'nope', 'a@test'], testIo({ api }).io),
    ).rejects.toThrow('No group named nope.');
  });

  it('prints usage and exits 2 for an unknown area or action', async () => {
    const t = testIo();
    expect(await admin.run([], t.io)).toBe(2);
    expect(await admin.run(['nope'], t.io)).toBe(2);
    expect(await admin.run(['groups', 'nope'], t.io)).toBe(2);
    expect(await admin.run(['groups', 'create'], t.io)).toBe(2);
    expect(t.stderr()).toContain('Usage');
    expect(await admin.run(['loop', 'nope'], t.io)).toBe(2);
    expect(t.stderr()).toContain(
      'Areas: workspace, members, groups, agents, keys, folders, grants, access, loop, erase, folder-map.',
    );
  });
});

describe('admin agents and keys', () => {
  it('creates an agent owned by the caller, with the email from /v1/me', async () => {
    const { api, calls } = fakeApi({
      'GET /v1/me': () => ({ body: me }),
      [`POST ${W}/agents`]: () => ({ status: 201, body: agent }),
    });
    const t = testIo({ api });
    expect(await admin.run(['agents', 'create', 'a-claude'], t.io)).toBe(0);
    expect(calls[1]?.body).toEqual({ name: 'a-claude', owner: 'admin@test' });
    expect(t.stdout()).toBe('ag1\n');
  });

  it('creates a workspace agent with --workspace-agent: no owner, no /v1/me call', async () => {
    const { api, calls } = fakeApi({
      [`POST ${W}/agents`]: () => ({ status: 201, body: { ...agent, ownerKind: 'workspace' } }),
    });
    const t = testIo({ api });
    expect(await admin.run(['agents', 'create', 'ci-bot', '--workspace-agent'], t.io)).toBe(0);
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([`POST ${W}/agents`]);
    expect(calls[0]?.body).toEqual({ name: 'ci-bot' });
  });

  it('gives an agent a fixed address and takes it away, and lists it (DEV-34828)', async () => {
    const named = { ...agent, address: 'grok-bot' };
    const other = { ...agent, id: 'ag2', name: 'b-codex' };
    const { api, calls } = fakeApi({
      [`GET ${W}/agents`]: () => ({ body: { data: [named, other] } }),
      [`PUT ${W}/agents/ag1/address`]: () => ({ body: named }),
      [`DELETE ${W}/agents/ag1/address`]: () => ({ body: agent }),
    });
    const t = testIo({ api });
    expect(await admin.run(['agents', 'address', 'a-claude', 'grok-bot'], t.io)).toBe(0);
    expect(await admin.run(['agents', 'address', 'a-claude', '--remove'], t.io)).toBe(0);
    expect(t.stdout()).toBe('grok-bot\nremoved\n');
    expect(calls.map((c) => [`${c.method} ${c.path}`, c.body])).toEqual([
      [`GET ${W}/agents`, null],
      [`PUT ${W}/agents/ag1/address`, { address: 'grok-bot' }],
      [`GET ${W}/agents`, null],
      [`DELETE ${W}/agents/ag1/address`, null],
    ]);
    const l = testIo({ api });
    expect(await admin.run(['agents', 'list'], l.io)).toBe(0);
    expect(l.stdout()).toBe(
      'ag1  a-claude  user  a@test  grok-bot\nag2  b-codex   user  a@test  -\n',
    );
    const before = calls.length;
    for (const args of [['a-claude'], ['a-claude', 'grok-bot', '--remove']]) {
      expect(await admin.run(['agents', 'address', ...args], testIo({ api }).io)).toBe(2);
    }
    expect(calls).toHaveLength(before);
  });

  it('sets, shows, switches off and removes the wake webhook of an agent (DEV-34829)', async () => {
    const named = { ...agent, address: 'grok-bot' };
    const hook = {
      address: 'grok-bot',
      url: 'https://hooks.example.com/routines/7/fire',
      on: true,
      oneAtATime: true,
      taskMinutes: 120,
      sendText: false,
      setAt: '2026-12-27T10:00:00.000Z',
      open: 1,
      waiting: 2,
      calls: [
        {
          id: 'w2',
          kind: 'question',
          state: 'failed',
          at: '2026-12-27T10:05:00.000Z',
          calledAt: '2026-12-27T10:18:00.000Z',
          tries: 5,
          status: 500,
          fault: 'status',
        },
        {
          id: 'w1',
          kind: 'answer',
          state: 'called',
          at: '2026-12-27T10:01:00.000Z',
          calledAt: '2026-12-27T10:01:00.000Z',
          tries: 1,
          status: 200,
          fault: null,
        },
      ],
    };
    const { api, calls } = fakeApi({
      [`GET ${W}/agents`]: () => ({ body: { data: [named] } }),
      [`PUT ${W}/agents/ag1/webhook`]: () => ({ body: hook }),
      [`GET ${W}/agents/ag1/webhook`]: () => ({
        body: { ...hook, on: false, offWhy: 'failed', oneAtATime: false },
      }),
      [`DELETE ${W}/agents/ag1/webhook`]: () => ({ status: 204, body: null }),
    });
    const set = testIo({ api, stdin: '  the-routine-key\n' });
    // By its name, its id or its fixed address. The key comes from standard input, trimmed.
    expect(
      await admin.run(
        ['agents', 'webhook', 'set', 'grok-bot', '--url', hook.url, '--task-minutes', '30'],
        set.io,
      ),
    ).toBe(0);
    expect(set.stdout()).toBe(
      [
        'address           grok-bot',
        'url               https://hooks.example.com/routines/7/fire',
        'webhook           on',
        'one at a time     on (120 minutes for a task)',
        'text in the call  off',
        'questions         1 open, 2 waiting',
        '',
        '2026-12-27T10:05:00.000Z  question  failed  500  status  5 tries',
        '2026-12-27T10:01:00.000Z  answer    called  200  -       1 try',
        '',
      ].join('\n'),
    );
    // What it prints has no key: none comes back.
    expect(set.stdout()).not.toContain('the-routine-key');
    // Without --url the address and the key stay, and nothing is read from standard input.
    const change = testIo({ api });
    expect(
      await admin.run(
        ['agents', 'webhook', 'set', 'a-claude', '--one-at-a-time', 'off', '--send-text', 'on'],
        change.io,
      ),
    ).toBe(0);
    const show = testIo({ api });
    expect(await admin.run(['agents', 'webhook', 'show', 'ag1'], show.io)).toBe(0);
    expect(show.stdout()).toContain('webhook           off (every call failed for a day)\n');
    expect(show.stdout()).toContain('one at a time     off\n');
    const json = testIo({ api });
    expect(await admin.run(['agents', 'webhook', 'show', 'grok-bot', '--json'], json.io)).toBe(0);
    expect(JSON.parse(json.stdout())).toMatchObject({ address: 'grok-bot', offWhy: 'failed' });
    const off = testIo({ api });
    expect(await admin.run(['agents', 'webhook', 'off', 'grok-bot'], off.io)).toBe(0);
    expect(await admin.run(['agents', 'webhook', 'off', 'grok-bot', '--remove'], off.io)).toBe(0);
    expect(off.stdout()).toBe('off\nremoved\n');
    expect(
      calls
        .filter((c) => c.path.endsWith('/webhook'))
        .map((c) => [`${c.method} ${c.path}`, c.body]),
    ).toEqual([
      [`PUT ${W}/agents/ag1/webhook`, { url: hook.url, key: 'the-routine-key', taskMinutes: 30 }],
      [`PUT ${W}/agents/ag1/webhook`, { oneAtATime: false, sendText: true }],
      [`GET ${W}/agents/ag1/webhook`, null],
      [`GET ${W}/agents/ag1/webhook`, null],
      [`PUT ${W}/agents/ag1/webhook`, { on: false }],
      [`DELETE ${W}/agents/ag1/webhook`, null],
    ]);
  });

  it('adds, pauses, shows and removes the agents of a pool (DEV-34831)', async () => {
    const one = { ...agent, address: 'grok-bot-1' };
    const two = { ...agent, id: 'ag2', name: 'b-codex', address: 'grok-bot-2' };
    const member = {
      principalId: 'ag1',
      kind: 'agent',
      name: 'a-claude',
      address: 'grok-bot-1',
      takes: true,
      open: 1,
      waiting: 2,
      tasks24h: 7,
      seconds24h: 5400,
      addedAt: '2026-12-27T10:00:00.000Z',
    };
    const busy = {
      ...member,
      principalId: 'ag2',
      name: 'b-codex',
      address: 'grok-bot-2',
      takes: false,
      why: 'busy',
      busyUntil: '2026-12-27T18:00:00.000Z',
      open: 0,
      waiting: 0,
      tasks24h: 1,
      seconds24h: 20,
    };
    const pool = {
      address: 'grok-bot',
      ownerId: 'u1',
      createdAt: '2026-12-27T10:00:00.000Z',
      parked: 1,
      members: [member, busy],
    };
    const M = `${W}/agent-pools/grok-bot/members`;
    const { api, calls } = fakeApi({
      [`GET ${W}/agents`]: () => ({ body: { data: [one, two] } }),
      [`PUT ${M}/ag1`]: () => ({ body: pool }),
      [`PUT ${M}/ag2`]: () => ({ body: pool }),
      [`DELETE ${M}/ag2`]: () => ({ body: { removed: 'member' } }),
      [`DELETE ${M}/ag1`]: () => ({ body: { removed: 'pool' } }),
      [`GET ${W}/agent-pools/grok-bot`]: () => ({ body: pool }),
      [`GET ${W}/agent-pools`]: () => ({ body: { data: [pool] } }),
    });
    const lines = [
      'grok-bot (pool of 2, 1 waiting for a free agent)',
      'grok-bot-1  a-claude  takes tasks                          1 open, 2 waiting  7 tasks, 90 min in 24 h',
      'grok-bot-2  b-codex   busy until 2026-12-27T18:00:00.000Z  0 open, 0 waiting  1 task, 0 min in 24 h',
      '',
    ].join('\n');
    // An agent by its name, its id or its fixed address.
    const add = testIo({ api });
    expect(await admin.run(['agents', 'pool', 'add', 'grok-bot', 'a-claude'], add.io)).toBe(0);
    expect(add.stdout()).toBe(lines);
    const io = () => testIo({ api }).io;
    expect(await admin.run(['agents', 'pool', 'pause', 'grok-bot', 'grok-bot-2'], io())).toBe(0);
    expect(await admin.run(['agents', 'pool', 'resume', 'grok-bot', 'ag2'], io())).toBe(0);
    const show = testIo({ api });
    expect(await admin.run(['agents', 'pool', 'show', 'grok-bot'], show.io)).toBe(0);
    expect(show.stdout()).toBe(lines);
    const all = testIo({ api });
    expect(await admin.run(['agents', 'pool', 'show'], all.io)).toBe(0);
    expect(all.stdout()).toBe(lines);
    const json = testIo({ api });
    expect(await admin.run(['agents', 'pool', 'show', 'grok-bot', '--json'], json.io)).toBe(0);
    expect(JSON.parse(json.stdout())).toEqual(pool);
    const gone = testIo({ api });
    expect(await admin.run(['agents', 'pool', 'remove', 'grok-bot', 'b-codex'], gone.io)).toBe(0);
    expect(await admin.run(['agents', 'pool', 'remove', 'grok-bot', 'a-claude'], gone.io)).toBe(0);
    expect(gone.stdout()).toBe('removed\nremoved, and the pool with its last agent\n');
    expect(
      calls
        .filter((c) => c.path.includes('/agent-pools'))
        .map((c) => [`${c.method} ${c.path}`, c.body]),
    ).toEqual([
      [`PUT ${M}/ag1`, {}],
      [`PUT ${M}/ag2`, { paused: true }],
      [`PUT ${M}/ag2`, { paused: false }],
      [`GET ${W}/agent-pools/grok-bot`, null],
      [`GET ${W}/agent-pools`, null],
      [`GET ${W}/agent-pools/grok-bot`, null],
      [`DELETE ${M}/ag2`, null],
      [`DELETE ${M}/ag1`, null],
    ]);
    // Without a pool and an agent nothing is asked.
    const before = calls.length;
    for (const args of [['add', 'grok-bot'], ['remove'], ['add', 'grok-bot', 'a-claude', 'x']]) {
      expect(await admin.run(['agents', 'pool', ...args], testIo({ api }).io)).toBe(2);
    }
    expect(calls).toHaveLength(before);
  });

  it('asks for the key of a new webhook address on standard input, and sends nothing without it', async () => {
    const { api, calls } = fakeApi({});
    const url = 'https://hooks.example.com/fire';
    for (const [args, stdin, word] of [
      [['set', 'grok-bot', '--url', url], null, 'give the key on stdin'],
      [['set', 'grok-bot', '--url', url], '  \n', 'give the key on stdin'],
      [['set', 'grok-bot', '--url', url], 'k'.repeat(4097), 'longer than 4096'],
      [['set', 'grok-bot', '--task-minutes', '0'], null, '--task-minutes is a whole number'],
      [['set', 'grok-bot', '--task-minutes', 'soon'], null, '--task-minutes is a whole number'],
      [['set', 'grok-bot', '--one-at-a-time', 'maybe'], null, '--one-at-a-time must be one of'],
      [['set', 'grok-bot', '--send-text', 'yes'], null, '--send-text must be one of'],
    ] as const) {
      const t = testIo({ api, stdin });
      expect(await admin.run(['agents', 'webhook', ...args], t.io)).toBe(2);
      expect(t.stderr()).toContain(word);
    }
    for (const args of [[], ['set'], ['show'], ['off'], ['nope', 'grok-bot'], ['show', 'a', 'b']]) {
      const t = testIo({ api });
      expect(await admin.run(['agents', 'webhook', ...args], t.io)).toBe(2);
      expect(t.stderr()).toContain('onebrain admin agents webhook set');
    }
    expect(calls).toEqual([]);
  });

  it('refuses --owner: a person creates their own agents, and nothing is sent', async () => {
    const { api, calls } = fakeApi({});
    const t = testIo({ api });
    expect(await admin.run(['agents', 'create', 'a-claude', '--owner', 'a@test'], t.io)).toBe(2);
    expect(t.stderr()).toContain('A person creates their own agents');
    expect(calls).toEqual([]);
  });

  it('says only the owner can create keys when the API answers 403', async () => {
    const { api } = fakeApi({
      [`GET ${W}/agents`]: () => ({ body: { data: [agent] } }),
      [`POST ${W}/agents/ag1/keys`]: () => ({
        status: 403,
        body: { error: { code: 'forbidden', message: 'Not allowed' } },
      }),
    });
    const t = testIo({ api });
    await expect(admin.run(['keys', 'create', 'a-claude'], t.io)).rejects.toMatchObject({
      status: 403,
    });
    expect(t.stderr()).toContain("Only the agent's owner can create its keys.");
  });

  it('describes agents and keys as yours to manage, not admin only', async () => {
    expect(admin.describe).toContain('you create your own agents');
    expect(admin.describe).not.toMatch(/admins? only/i);
    const t = testIo();
    await admin.run(['keys'], t.io);
    expect(t.stderr()).toContain("Only the agent's owner can create its keys.");
  });

  it('marks a deleted agent in the list, and never takes one for the agent of that name', async () => {
    // An admin gets those that left something for a person to see.
    const gone = { ...agent, id: 'ag0', ownerKind: 'workspace', owner: null, deleted: true };
    const { api, calls } = fakeApi({
      [`GET ${W}/agents`]: () => ({ body: { data: [gone, agent] } }),
      [`DELETE ${W}/agents/ag1`]: () => ({ status: 204 }),
    });
    const t = testIo({ api });
    expect(await admin.run(['agents', 'list'], t.io)).toBe(0);
    const lines = t.stdout().trim().split('\n');
    expect(lines[0]).toMatch(/^ag0 +a-claude \(deleted\) +workspace +-$/);
    expect(lines[1]).toMatch(/^ag1 +a-claude +user/);
    expect(await admin.run(['agents', 'delete', 'a-claude'], t.io)).toBe(0);
    expect(calls.at(-1)?.path).toBe(`${W}/agents/ag1`);
  });

  it('deletes an agent by name', async () => {
    const { api } = fakeApi({
      [`GET ${W}/agents`]: () => ({ body: { data: [agent] } }),
      [`DELETE ${W}/agents/ag1`]: () => ({ status: 204 }),
    });
    const t = testIo({ api });
    expect(await admin.run(['agents', 'delete', 'a-claude'], t.io)).toBe(0);
    expect(t.stdout()).toBe('deleted\n');
  });

  it('mints a key, prints it once and passes the scopes', async () => {
    const key = {
      id: 'k1',
      keyId: 'abc123def456',
      scopes: ['read', 'remember'],
      pathPrefix: null,
      expiresAt: null,
      lastUsedAt: null,
      revokedAt: null,
      createdAt: at,
    };
    const { api, calls } = fakeApi({
      [`GET ${W}/agents`]: () => ({ body: { data: [agent] } }),
      [`POST ${W}/agents/ag1/keys`]: () => ({
        status: 201,
        body: { ...key, key: NEW_KEY },
      }),
    });
    const t = testIo({ api });
    expect(
      await admin.run(
        ['keys', 'create', 'a-claude', '--scope', 'read', '--scope', 'remember'],
        t.io,
      ),
    ).toBe(0);
    expect(calls[1]?.body).toEqual({ scopes: ['read', 'remember'] });
    expect(t.stdout()).toBe(`${NEW_KEY}\n`);
    expect(t.stderr()).toContain('Key id abc123def456.');
    expect(t.stderr()).toContain('not shown again');
    expect(await admin.run(['keys', 'create', 'a-claude', '--scope', 'root'], t.io)).toBe(2);
  });

  it('passes the scopes over the coding agents, says what each is, and lets the API say who may', async () => {
    const message = 'Only a workspace admin can give a key the agents:control scope';
    const { api, calls } = fakeApi({
      [`GET ${W}/agents`]: () => ({ body: { data: [agent] } }),
      [`POST ${W}/agents/ag1/keys`]: () => ({
        status: 403,
        body: { error: { code: 'forbidden', message } },
      }),
    });
    const t = testIo({ api });
    const scopes = ['agents:read', 'agents:control', 'agents:admin'];
    const asked = scopes.flatMap((scope) => ['--scope', scope]);
    await expect(admin.run(['keys', 'create', 'a-claude', ...asked], t.io)).rejects.toThrow(
      message,
    );
    expect(calls[1]?.body).toEqual({ scopes });
    // The hint on who owns the agent would send its owner looking for the wrong fault.
    expect(t.stderr()).toBe('');

    expect(await admin.run(['keys'], t.io)).toBe(2);
    for (const words of [
      'See coding agents',
      'Start and steer coding agents',
      'Manage servers, accounts and full access',
      'Without --scope a key gets read, write and remember',
    ]) {
      expect(t.stderr()).toContain(words);
    }
  });

  it('sends --expires as a UTC timestamp and revokes by the public key id', async () => {
    const key = {
      id: 'k1',
      keyId: 'abc123def456',
      scopes: ['read'],
      pathPrefix: null,
      expiresAt: null,
      lastUsedAt: null,
      revokedAt: null,
      createdAt: at,
    };
    const { api, calls } = fakeApi({
      [`GET ${W}/agents`]: () => ({ body: { data: [agent] } }),
      [`POST ${W}/agents/ag1/keys`]: () => ({
        status: 201,
        body: { ...key, key: NEW_KEY },
      }),
      [`GET ${W}/agents/ag1/keys`]: () => ({ body: { data: [key] } }),
      [`DELETE ${W}/agents/ag1/keys/abc123def456`]: () => ({ status: 204 }),
    });
    const t = testIo({ api });
    expect(await admin.run(['keys', 'create', 'a-claude', '--expires', '2027-01-01'], t.io)).toBe(
      0,
    );
    expect(calls[1]?.body).toEqual({ expiresAt: '2027-01-01T00:00:00.000Z' });
    expect(await admin.run(['keys', 'create', 'a-claude', '--expires', 'soon'], t.io)).toBe(2);
    expect(await admin.run(['keys', 'revoke', 'a-claude', 'k1'], t.io)).toBe(0);
    expect(calls.at(-1)?.path).toBe(`${W}/agents/ag1/keys/abc123def456`);
    expect(t.stdout()).toContain('revoked\n');
  });

  it('lists the keys of an agent', async () => {
    const key = {
      id: 'k1',
      keyId: 'abc123def456',
      scopes: ['read', 'write'],
      pathPrefix: 'clients',
      expiresAt: null,
      lastUsedAt: null,
      revokedAt: null,
      createdAt: at,
    };
    const { api } = fakeApi({
      [`GET ${W}/agents`]: () => ({ body: { data: [agent] } }),
      [`GET ${W}/agents/ag1/keys`]: () => ({ body: { data: [key] } }),
    });
    const t = testIo({ api });
    expect(await admin.run(['keys', 'list', 'a-claude'], t.io)).toBe(0);
    expect(t.stdout()).toBe('abc123def456  read,write  clients  -  -  -  -\n');
  });

  it('shows a paused key in the list and resumes it by its public key id', async () => {
    const key = {
      id: 'k1',
      keyId: 'abc123def456',
      scopes: ['read', 'write'],
      pathPrefix: null,
      expiresAt: null,
      lastUsedAt: null,
      revokedAt: null,
      createdAt: at,
      pausedAt: at,
      pauseReason: 'large_deletions',
    };
    const { api, calls } = fakeApi({
      [`GET ${W}/agents`]: () => ({ body: { data: [agent] } }),
      [`GET ${W}/agents/ag1/keys`]: () => ({ body: { data: [key] } }),
      [`POST ${W}/agents/ag1/keys/abc123def456/resume`]: () => ({
        body: { ...key, pausedAt: null, pauseReason: null },
      }),
    });
    const t = testIo({ api });
    expect(await admin.run(['keys', 'list', 'a-claude'], t.io)).toBe(0);
    expect(t.stdout()).toBe(`abc123def456  read,write  -  -  -  -  ${at}\n`);
    expect(await admin.run(['keys', 'resume', 'a-claude', 'k1'], t.io)).toBe(0);
    expect(calls.at(-1)?.method).toBe('POST');
    expect(calls.at(-1)?.path).toBe(`${W}/agents/ag1/keys/abc123def456/resume`);
    expect(t.stdout()).toContain('resumed\n');
    await expect(admin.run(['keys', 'resume', 'a-claude', 'nope'], t.io)).rejects.toThrow(
      'No key nope.',
    );
    expect(await admin.run(['keys', 'resume', 'a-claude'], t.io)).toBe(2);
  });
});

describe('admin folders and grants', () => {
  it('creates a restricted folder', async () => {
    const { api, calls } = fakeApi({
      [`POST ${W}/folders`]: () => ({ status: 201, body: folder }),
    });
    const t = testIo({ api });
    expect(
      await admin.run(['folders', 'create', 'clients/acme', '--access', 'restricted'], t.io),
    ).toBe(0);
    expect(calls[0]?.body).toEqual({ path: 'clients/acme', access: 'restricted' });
    expect(t.stdout()).toBe('n1\n');
    expect(await admin.run(['folders', 'create', 'me/x', '--private'], t.io)).toBe(0);
    expect(calls[1]?.body).toEqual({ path: 'me/x', visibility: 'private' });
  });

  it('updates a folder', async () => {
    const { api, calls } = fakeApi({ [`PATCH ${W}/folders`]: () => ({ body: folder }) });
    const t = testIo({ api });
    expect(
      await admin.run(['folders', 'update', 'clients/acme', '--write-policy', 'direct'], t.io),
    ).toBe(0);
    expect(calls[0]?.body).toEqual({ path: 'clients/acme', writePolicy: 'direct' });
    expect(t.stdout()).toBe('updated clients/acme\n');
    expect(await admin.run(['folders', 'update', 'clients/acme', '--access', 'shut'], t.io)).toBe(
      2,
    );
  });

  it('grants a group edit on a folder', async () => {
    const grant = {
      id: 'gr1',
      path: 'clients/acme',
      granteeKind: 'group',
      grantee: { id: 'g1', name: 'acme-team' },
      role: 'edit',
      inheritedFrom: null,
    };
    const { api, calls } = fakeApi({ [`PUT ${W}/grants`]: () => ({ body: grant }) });
    const t = testIo({ api });
    expect(
      await admin.run(
        ['grants', 'put', 'clients/acme', '--group', 'acme-team', '--role', 'edit'],
        t.io,
      ),
    ).toBe(0);
    expect(calls[0]?.body).toEqual({ path: 'clients/acme', group: 'acme-team', role: 'edit' });
    expect(t.stdout()).toBe('gr1\n');
  });

  it('lists and deletes grants', async () => {
    const grant = {
      id: 'gr1',
      path: 'clients/acme',
      granteeKind: 'group',
      grantee: { id: 'g1', name: 'acme-team' },
      role: 'edit',
      inheritedFrom: null,
    };
    const { api, calls } = fakeApi({
      [`GET ${W}/grants`]: () => ({ body: { data: [grant] } }),
      [`DELETE ${W}/grants`]: () => ({ status: 204 }),
    });
    const t = testIo({ api });
    expect(await admin.run(['grants', 'list', 'clients/acme'], t.io)).toBe(0);
    expect(calls[0]?.query.get('path')).toBe('clients/acme');
    expect(t.stdout()).toBe('gr1  group  acme-team  edit  -\n');
    expect(
      await admin.run(['grants', 'delete', 'clients/acme', '--group', 'acme-team'], t.io),
    ).toBe(0);
    expect(calls[1]?.query.get('group')).toBe('acme-team');
    expect(calls[1]?.query.has('principal')).toBe(false);
    expect(t.stdout()).toContain('deleted\n');
  });

  it('passes on agent_is_owned', async () => {
    const { api } = fakeApi({
      [`PUT ${W}/grants`]: () => ({
        status: 400,
        body: { error: { code: 'agent_is_owned', message: 'b-claude acts for b@test' } },
      }),
    });
    await expect(
      admin.run(
        ['grants', 'put', 'clients/acme', '--principal', 'b-claude', '--role', 'view'],
        testIo({ api }).io,
      ),
    ).rejects.toMatchObject({ code: 'agent_is_owned' });
  });

  it('needs exactly one grantee', async () => {
    const t = testIo();
    expect(await admin.run(['grants', 'put', 'clients/acme', '--role', 'view'], t.io)).toBe(2);
    expect(
      await admin.run(
        ['grants', 'put', 'clients/acme', '--group', 'g', '--principal', 'p', '--role', 'view'],
        t.io,
      ),
    ).toBe(2);
    expect(await admin.run(['grants', 'delete', 'clients/acme'], t.io)).toBe(2);
  });
});
