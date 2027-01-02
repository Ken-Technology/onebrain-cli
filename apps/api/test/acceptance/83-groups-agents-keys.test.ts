// Web wiring, task 20 (DEV-11994): group rename, agent descriptions and the workspace's key list,
// over REST. It probes PATCH groups/{id}, PATCH agents/{id}, POST agents with a description and
// GET keys; the leak pack names this file as the probe of GET keys.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Json, type Reply, rest, type Stack, setupKenso, startStack } from './helpers.ts';

const same = (one: Reply, two: Reply) => {
  expect([one.status, two.status]).toEqual([404, 404]);
  expect(JSON.stringify(one.body)).toBe(JSON.stringify(two.body));
};

describe('83. groups, agents and keys: rename, describe, list', () => {
  let stack: Stack;
  let admin = '';
  let a = '';
  let b = '';
  let c = ''; // a member of the workspace "other" only
  const ids = { acmeTeam: '', elsewhere: '', otherBot: '', aClaude: '', ciBot: '' };

  beforeAll(async () => {
    stack = await startStack();
    ({ admin, a, b } = await setupKenso(stack));
    const organizationId = (await rest(stack, admin).get('/v1/me')).body.organizations[0].id;
    const other = await rest(stack, admin).post(`/v1/organizations/${organizationId}/workspaces`, {
      name: 'Other',
      slug: 'other',
    });
    if (other.status !== 201) {
      throw new Error(`other: ${other.status} ${JSON.stringify(other.body)}`);
    }
    const inOther = rest(stack, admin, 'other');
    const added = await inOther.post('members', { email: 'c@test', role: 'editor' });
    if (added.status !== 201) {
      throw new Error(`c@test: ${added.status} ${JSON.stringify(added.body)}`);
    }
    ids.elsewhere = (await inOther.post('groups', { name: 'elsewhere' })).body.id;
    ids.otherBot = (await inOther.post('agents', { name: 'other-bot' })).body.id;
    c = await stack.token('c@test');
    const groups = (await rest(stack, admin).get('groups')).body.data;
    ids.acmeTeam = groups.find((group: Json) => group.name === 'acme-team').id;
  });
  afterAll(() => stack?.stop());

  const as = (token: string, workspace = 'kenso') => rest(stack, token, workspace);

  it('a person outside the workspace gets the 404 of a workspace that does not exist', async () => {
    // GET keys, PATCH groups/{id}, PATCH agents/{id} and POST agents
    same(await as(c).get('keys'), await as(c, 'nope').get('keys'));
    same(
      await as(c).patch(`groups/${ids.acmeTeam}`, { name: 'mine' }),
      await as(c, 'nope').patch(`groups/${ids.acmeTeam}`, { name: 'mine' }),
    );
    same(
      await as(c).patch(`agents/${ids.otherBot}`, { description: 'x' }),
      await as(c, 'nope').patch(`agents/${ids.otherBot}`, { description: 'x' }),
    );
    same(
      await as(c).post('agents', { name: 'c-bot', owner: 'c@test', description: 'x' }),
      await as(c, 'nope').post('agents', { name: 'c-bot', owner: 'c@test', description: 'x' }),
    );
  });

  it("another workspace's group and agent are the 404 of ids that do not exist", async () => {
    same(
      await as(admin).patch(`groups/${ids.elsewhere}`, { name: 'mine' }),
      await as(admin).patch(`groups/${randomUUID()}`, { name: 'mine' }),
    );
    same(
      await as(admin).patch(`agents/${ids.otherBot}`, { description: 'x' }),
      await as(admin).patch(`agents/${randomUUID()}`, { description: 'x' }),
    );
  });

  it('PATCH groups/{id}: an admin renames a group and its grant follows; a taken name is 409, a member gets 403', async () => {
    const renamed = await as(admin).patch(`groups/${ids.acmeTeam}`, { name: 'acme' });
    expect(renamed.status).toBe(200);
    expect(renamed.body).toEqual({ id: ids.acmeTeam, name: 'acme', memberCount: 1 });
    const grants = (await as(admin).get('grants?path=clients/acme')).body.data;
    expect(grants.map((grant: Json) => grant.grantee.name)).toContain('acme');
    expect((await as(admin).post('groups', { name: 'ops' })).status).toBe(201);
    const ops = (await as(admin).get('groups')).body.data.find((g: Json) => g.name === 'ops');
    const taken = await as(admin).patch(`groups/${ops.id}`, { name: 'acme' });
    expect(taken.status).toBe(409);
    expect(taken.body.error.code).toBe('conflict');
    const refused = await as(a).patch(`groups/${ops.id}`, { name: 'mine' });
    expect(refused.status).toBe(403);
    expect(refused.body.error.code).toBe('forbidden');
  });

  it('POST agents and PATCH agents/{id}: its owner or an admin sets the description; another member cannot', async () => {
    const created = await as(a).post('agents', {
      name: 'a-claude',
      owner: 'a@test',
      description: 'Answers questions',
    });
    expect(created.status).toBe(201);
    expect(created.body.description).toBe('Answers questions');
    ids.aClaude = created.body.id;
    const byOwner = await as(a).patch(`agents/${ids.aClaude}`, { description: 'Drafts replies' });
    expect(byOwner.status).toBe(200);
    expect(byOwner.body).toMatchObject({
      id: ids.aClaude,
      name: 'a-claude',
      description: 'Drafts replies',
    });
    const byAdmin = await as(admin).patch(`agents/${ids.aClaude}`, { description: null });
    expect(byAdmin.status).toBe(200);
    expect(byAdmin.body.description).toBeNull();
    const refused = await as(b).patch(`agents/${ids.aClaude}`, { description: 'mine' });
    expect(refused.status).toBe(403);
    expect(refused.body.error.code).toBe('forbidden');
    const listed = (await as(admin).get('agents')).body.data;
    expect(listed.find((agent: Json) => agent.id === ids.aClaude).description).toBeNull();
  });

  it('GET keys: an admin sees all, newest first; a member their own agents; anyone else nothing', async () => {
    // Minted at run time and never written down.
    const aKey = await as(a).post(`agents/${ids.aClaude}/keys`, {});
    expect(aKey.status).toBe(201);
    const ci = await as(admin).post('agents', { name: 'ci-bot' });
    expect(ci.status).toBe(201);
    expect(ci.body.description).toBeNull();
    ids.ciBot = ci.body.id;
    const ciKey = await as(admin).post(`agents/${ids.ciBot}/keys`, {});
    expect(ciKey.status).toBe(201);

    const all = await as(admin).get('keys');
    expect(all.status).toBe(200);
    expect(all.body.data.map((key: Json) => [key.keyId, key.agent])).toEqual([
      [ciKey.body.keyId, { id: ids.ciBot, displayName: 'ci-bot' }],
      [aKey.body.keyId, { id: ids.aClaude, displayName: 'a-claude' }],
    ]);
    expect(JSON.stringify(all.body)).not.toContain(ciKey.body.key);
    expect(JSON.stringify(all.body)).not.toContain(aKey.body.key);
    const own = await as(a).get('keys');
    expect(own.status).toBe(200);
    expect(own.body.data.map((key: Json) => key.keyId)).toEqual([aKey.body.keyId]);
    const none = await as(b).get('keys');
    expect(none.status).toBe(200);
    expect(none.body).toEqual({ data: [] });

    const byAgent = await as(aKey.body.key).get('keys');
    expect(byAgent.status).toBe(403);
    expect(byAgent.body.error.code).toBe('forbidden');
    const described = await as(aKey.body.key).patch(`agents/${ids.aClaude}`, {
      description: 'x',
    });
    expect(described.status).toBe(403);
    expect(described.body.error.code).toBe('forbidden');
  });
});
