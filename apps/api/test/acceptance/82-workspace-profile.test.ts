// Web wiring, task 19 (DEV-11994): the workspace read and rename, and the caller's own profile,
// over REST: GET /v1/workspaces/{workspace}, PATCH /v1/workspaces/{workspace}, GET /v1/me and
// PATCH /v1/me. The leak pack names this file as the probe of GET /v1/workspaces/{workspace}.
// Inputs the API's schema refuses first (a blank name, a body with no field) answer the schema's
// 400, so this file checks the status and error.code; the domain's own messages have unit tests
// (packages/domain/test/identity/workspace-profile.test.ts).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Json, rest, type Stack, setupKenso, startStack } from './helpers.ts';

const W = '/v1/workspaces/kenso';

describe('82. workspace profile: the workspace, its name, and my own profile', () => {
  let stack: Stack;
  let admin = '';
  let a = '';
  let b = '';
  let c = ''; // a member of the workspace "other" only
  let organizationId = '';

  beforeAll(async () => {
    stack = await startStack();
    ({ admin, a, b } = await setupKenso(stack));
    organizationId = (await rest(stack, admin).get('/v1/me')).body.organizations[0].id;
    const other = await rest(stack, admin).post(`/v1/organizations/${organizationId}/workspaces`, {
      name: 'Other',
      slug: 'other',
    });
    if (other.status !== 201) {
      throw new Error(`other: ${other.status} ${JSON.stringify(other.body)}`);
    }
    const added = await rest(stack, admin, 'other').post('members', {
      email: 'c@test',
      role: 'editor',
    });
    if (added.status !== 201) {
      throw new Error(`c@test: ${added.status} ${JSON.stringify(added.body)}`);
    }
    c = await stack.token('c@test');
  });
  afterAll(() => stack?.stop());

  const as = (token: string) => rest(stack, token);
  const kensoOf = (me: Json) => me.workspaces.find((w: Json) => w.slug === 'kenso');

  it('GET /v1/workspaces/{workspace} and PATCH /v1/workspaces/{workspace}: a person outside the workspace gets the 404 of a workspace that does not exist', async () => {
    for (const send of [
      (ws: string) => as(c).get(`/v1/workspaces/${ws}`),
      (ws: string) => as(c).patch(`/v1/workspaces/${ws}`, { name: 'Mine' }),
    ]) {
      const hidden = await send('kenso');
      const missing = await send('nope');
      expect([hidden.status, missing.status]).toEqual([404, 404]);
      expect(hidden.body.error.code).toBe('not_found');
      expect(JSON.stringify(hidden.body)).toBe(JSON.stringify(missing.body));
    }
  });

  it('GET /v1/workspaces/{workspace} gives a member the workspace, its region, its member count and their role', async () => {
    const kenso = kensoOf((await as(a).get('/v1/me')).body);
    const reply = await as(a).get(W);
    expect(reply.status).toBe(200);
    expect(reply.body).toEqual({
      id: kenso.id,
      organizationId,
      name: kenso.name,
      slug: 'kenso',
      captureFolder: 'sessions',
      region: 'eu',
      memberCount: 3,
      role: 'editor',
      transcriptRetentionDays: 180,
      agentsMayWiden: false,
      agentMessages: false,
      captureSessions: 'person',
      captureQuietMinutes: null,
    });
  });

  it('GET /v1/workspaces/{workspace} shows the capture folder only to someone who can see that folder', async () => {
    expect((await as(admin).patch(W, { captureFolder: null })).status).toBe(200);
    const before = await as(b).get(W);
    expect((await as(admin).patch(W, { captureFolder: 'clients/acme' })).status).toBe(200);
    // b is not in acme-team: the reply is the one b got with no capture folder set.
    const after = await as(b).get(W);
    expect(after.status).toBe(200);
    expect(JSON.stringify(after.body)).toBe(JSON.stringify(before.body));
    expect((await as(a).get(W)).body.captureFolder).toBe('clients/acme');
    expect((await as(admin).get(W)).body.captureFolder).toBe('clients/acme');
    expect((await as(admin).patch(W, { captureFolder: null })).status).toBe(200);
  });

  it('PATCH /v1/workspaces/{workspace}: an admin renames the workspace; a member cannot', async () => {
    const renamed = await as(admin).patch(W, { name: 'Kenso HQ' });
    expect(renamed.status).toBe(200);
    expect(renamed.body).toMatchObject({ slug: 'kenso', name: 'Kenso HQ', captureFolder: null });
    expect(kensoOf((await as(a).get('/v1/me')).body).name).toBe('Kenso HQ');
    expect((await as(a).get(W)).body.name).toBe('Kenso HQ');
    const refused = await as(a).patch(W, { name: 'Mine' });
    expect(refused.status).toBe(403);
    expect(refused.body.error.code).toBe('forbidden');
  });

  it('PATCH /v1/workspaces/{workspace} refuses a blank or long name and a body with neither field', async () => {
    for (const body of [{ name: '   ' }, { name: 'x'.repeat(201) }, {}]) {
      const refused = await as(admin).patch(W, body);
      expect(refused.status).toBe(400);
      expect(refused.body.error.code).toBe('invalid_request');
    }
    expect((await as(admin).get(W)).body.name).toBe('Kenso HQ');
  });

  it('PATCH /v1/workspaces/{workspace} sets how long transcripts are kept: 30 to 3,650 days or null, by an admin', async () => {
    expect((await as(admin).patch(W, { transcriptRetentionDays: 365 })).status).toBe(200);
    expect((await as(a).get(W)).body.transcriptRetentionDays).toBe(365);
    const tooShort = await as(admin).patch(W, { transcriptRetentionDays: 10 });
    expect([tooShort.status, tooShort.body.error.code]).toEqual([400, 'invalid_request']);
    expect((await as(a).patch(W, { transcriptRetentionDays: 30 })).status).toBe(403);
    expect((await as(admin).patch(W, { transcriptRetentionDays: null })).status).toBe(200);
    expect((await as(admin).get(W)).body.transcriptRetentionDays).toBeNull();
    expect((await as(admin).patch(W, { transcriptRetentionDays: 180 })).status).toBe(200);
  });

  it('GET /v1/me gives each workspace its organization and the caller role there', async () => {
    const mine = (await as(admin).get('/v1/me')).body;
    expect(mine.workspaces.map((w: Json) => [w.slug, w.organizationId, w.orgRole])).toEqual([
      ['kenso', organizationId, 'owner'],
      ['other', organizationId, 'owner'],
    ]);
    const theirs = (await as(a).get('/v1/me')).body;
    expect(theirs.workspaces.map((w: Json) => [w.slug, w.organizationId, w.orgRole])).toEqual([
      ['kenso', organizationId, null],
    ]);
    expect(theirs.principal).toMatchObject({ title: null, timezone: null });
  });

  it("PATCH /v1/me changes the caller's own name, title and time zone", async () => {
    const changed = await as(a).patch('/v1/me', {
      displayName: 'Ada',
      title: 'Engineer',
      timezone: 'europe/bucharest',
    });
    expect(changed.status).toBe(200);
    expect(changed.body.principal).toMatchObject({
      email: 'a@test',
      displayName: 'Ada',
      title: 'Engineer',
      timezone: 'Europe/Bucharest',
    });
    const members = (await rest(stack, admin).get('members')).body.data;
    expect(members.find((m: Json) => m.email === 'a@test').displayName).toBe('Ada');
    const cleared = await as(a).patch('/v1/me', { title: null });
    expect(cleared.status).toBe(200);
    expect(cleared.body.principal).toMatchObject({
      displayName: 'Ada',
      title: null,
      timezone: 'Europe/Bucharest',
    });
    expect((await as(a).get('/v1/me')).body.principal).toMatchObject({
      displayName: 'Ada',
      title: null,
      timezone: 'Europe/Bucharest',
    });
    for (const timezone of ['Mars/Olympus', '+02:00']) {
      const bad = await as(a).patch('/v1/me', { timezone });
      expect(bad.status).toBe(400);
      expect(bad.body.error.code).toBe('invalid_request');
    }
    const blank = await as(a).patch('/v1/me', { displayName: '  ' });
    expect(blank.status).toBe(400);
    expect(blank.body.error.code).toBe('invalid_request');
  });

  it('an agent key reads GET /v1/workspaces/{workspace} with its role, and PATCH /v1/me and the rename refuse it', async () => {
    const agent = await rest(stack, a).post('agents', { name: 'a-claude', owner: 'a@test' });
    expect(agent.status).toBe(201);
    // Minted at run time and never written down.
    const minted = await rest(stack, a).post(`agents/${agent.body.id}/keys`, {});
    expect(minted.status).toBe(201);
    const key: string = minted.body.key;
    const read = await as(key).get(W);
    expect(read.status).toBe(200);
    expect(read.body).toMatchObject({ slug: 'kenso', role: 'editor' });
    const me = (await as(key).get('/v1/me')).body;
    expect(me.principal).toMatchObject({ kind: 'agent', title: null, timezone: null });
    expect(me.workspaces.map((w: Json) => [w.slug, w.organizationId, w.orgRole])).toEqual([
      ['kenso', organizationId, null],
    ]);
    const replies = [
      await as(key).patch('/v1/me', { title: 'Bot' }),
      await as(key).patch(W, { name: 'Bots' }),
    ];
    expect(replies.map((reply) => [reply.status, reply.body.error?.code])).toEqual([
      [403, 'forbidden'],
      [403, 'forbidden'],
    ]);
  });
});
