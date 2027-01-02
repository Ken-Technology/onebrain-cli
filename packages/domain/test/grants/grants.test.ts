import { randomBytes } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadEnv } from '@onebrain/core';
import type { Caller, Db } from '@onebrain/db';
import { createTestDatabase, type TestDatabase } from '@onebrain/db/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bootstrap } from '../../src/bootstrap.ts';
import { LocalKeyStore } from '../../src/crypto/index.ts';
import { putFile } from '../../src/files/put.ts';
import { deleteGrant, listGrants, putGrant } from '../../src/grants/grants.ts';
import { createFolder } from '../../src/tree/folders.ts';
import type { Ctx } from '../../src/types.ts';
import { testCaller } from '../helpers.ts';

// The tree, with who made each grant:
//   clients/acme      restricted; edit for the group acme-team (a@test), manage for v@test: by admin@test
//   clients/acme/sub  view for b@test: by v@test, a manager who is not an admin
//   ops               restricted; edit for b@test, view for the workspace agent ci-bot: by admin@test
//   projects          open, no grant: the tests of putGrant write here
// admin@test is the admin, a@test and b@test editors, v@test a viewer who manages clients/acme.

let database: TestDatabase;
let admin: Db;
let ctx: Ctx;
let workspaceId: string;
let owner: Caller;
let a: Caller;
let b: Caller;
let v: Caller;
let ciBot: Caller;
let teamId: string;

beforeAll(async () => {
  database = await createTestDatabase();
  admin = database.connect('admin');
  const kekFile = join(mkdtempSync(join(tmpdir(), 'onebrain-kek-')), 'kek.key');
  writeFileSync(kekFile, randomBytes(32).toString('base64'));
  const keys = new LocalKeyStore(kekFile);
  const made = await bootstrap({
    databaseUrl: database.url,
    keys,
    org: 'Kenso',
    ownerEmail: 'admin@test',
    workspace: 'kenso',
  });
  workspaceId = made.workspaceId as string;
  const person = async (email: string, role: 'editor' | 'viewer'): Promise<Caller> => {
    const [row] = await admin.$client`
      with p as (insert into principals (kind, display_name, email) values ('user', ${email}, ${email}) returning id)
      insert into workspace_members (workspace_id, principal_id, role)
      select ${workspaceId}, p.id, ${role} from p returning principal_id`;
    return testCaller({ principalId: row?.principal_id, workspaceId, role, email });
  };
  owner = testCaller({ principalId: made.ownerPrincipalId, workspaceId, email: 'admin@test' });
  a = await person('a@test', 'editor');
  b = await person('b@test', 'editor');
  v = await person('v@test', 'viewer');
  ctx = {
    db: database.connect('app'),
    queue: { send: async () => 'job', insert: async () => null } as unknown as Ctx['queue'],
    keys,
    identity: {} as Ctx['identity'],
    embed: async () => null,
    env: loadEnv({}),
  };
  const [team] = await admin.$client`
    insert into groups (workspace_id, name) values (${workspaceId}, 'acme-team') returning id`;
  teamId = team?.id;
  await admin.$client`
    insert into group_members (workspace_id, group_id, principal_id)
    values (${workspaceId}, ${teamId}, ${a.principalId})`;
  const [bot] = await admin.$client`
    insert into principals (kind, display_name, workspace_id, owner_kind, owner_principal_id)
    values ('agent', 'ci-bot', ${workspaceId}, 'workspace', null) returning id`;
  await admin.$client`
    insert into principals (kind, display_name, workspace_id, owner_kind, owner_principal_id)
    values ('agent', 'a-claude', ${workspaceId}, 'user', ${a.principalId})`;
  ciBot = testCaller({
    principalId: bot?.id,
    kind: 'agent',
    displayName: 'ci-bot',
    email: null,
    workspaceId,
    role: null,
  });
  await createFolder(ctx, owner, { path: 'clients/acme', access: 'restricted' });
  await putGrant(ctx, owner, { path: 'clients/acme', group: 'acme-team', role: 'edit' });
  await putGrant(ctx, owner, { path: 'clients/acme', principal: 'v@test', role: 'manage' });
  await createFolder(ctx, owner, { path: 'clients/acme/sub' });
  await putGrant(ctx, v, { path: 'clients/acme/sub', principal: 'b@test', role: 'view' });
  await createFolder(ctx, owner, { path: 'ops', access: 'restricted' });
  await putGrant(ctx, owner, { path: 'ops', principal: 'b@test', role: 'edit' });
  await putGrant(ctx, owner, { path: 'ops', principal: 'ci-bot', role: 'view' });
  await createFolder(ctx, owner, { path: 'projects' });
  await putFile(ctx, a, { path: 'clients/acme/plan.md', body: 'plan', baseVersion: 0 });
});
afterAll(() => database?.drop());

type Refusal = { code: string; message: string; extra: Record<string, unknown> };
const refusal = async (promise: Promise<unknown>): Promise<Refusal> => {
  try {
    await promise;
  } catch (error) {
    const { code, message, extra } = error as Refusal;
    return { code, message, extra };
  }
  throw new Error('Expected the call to fail');
};
/** A refusal as text with the path the caller typed replaced: what the leak pack compares. */
const typed = (found: Refusal, path: string) => JSON.stringify(found).replaceAll(path, '<path>');
const lastEvent = async () => {
  const [event] = await admin.$client`
    select action, resource_kind, resource_id, detail from audit_events
     where workspace_id = ${workspaceId} order by seq desc limit 1`;
  return event;
};
/** createdAt is an ISO 8601 instant. The type keeps it optional; every grant carries it. */
const expectIso = (createdAt: string | undefined) => {
  expect(createdAt).toBeTypeOf('string');
  expect(new Date(createdAt as string).toISOString()).toBe(createdAt);
};

describe('the fields of a grant', () => {
  it('GET grants?path= names the kind of each grantee, when it was made and who made it', async () => {
    const { data } = await listGrants(ctx, owner, { path: 'clients/acme/sub' });
    const by = Object.fromEntries(data.map((grant) => [grant.grantee.name, grant]));
    expect(Object.keys(by).sort()).toEqual(['acme-team', 'b@test', 'v@test']);
    expect(by['acme-team']).toMatchObject({
      path: 'clients/acme',
      granteeKind: 'group',
      grantee: { id: teamId, name: 'acme-team', displayName: 'acme-team', kind: 'group' },
      role: 'edit',
      inheritedFrom: 'clients/acme',
      addedBy: { id: owner.principalId },
    });
    expect(by['b@test']).toMatchObject({
      path: 'clients/acme/sub',
      granteeKind: 'principal',
      grantee: { id: b.principalId, name: 'b@test', displayName: 'b@test', kind: 'user' },
      role: 'view',
      inheritedFrom: null,
      addedBy: { id: v.principalId, displayName: 'v@test' }, // a manager who is not an admin
    });
    for (const grant of data) {
      expectIso(grant.createdAt);
    }
  });

  it('names a workspace agent as an agent', async () => {
    const { data } = await listGrants(ctx, owner, { path: 'ops' });
    expect(data.find((grant) => grant.grantee.name === 'ci-bot')).toMatchObject({
      granteeKind: 'principal',
      grantee: { id: ciBot.principalId, name: 'ci-bot', displayName: 'ci-bot', kind: 'agent' },
    });
  });

  it('PUT grants answers the whole grant and stores who made it', async () => {
    const grant = await putGrant(ctx, owner, {
      path: 'projects',
      principal: 'b@test',
      role: 'view',
    });
    expect(grant).toMatchObject({
      path: 'projects',
      granteeKind: 'principal',
      grantee: { id: b.principalId, name: 'b@test', displayName: 'b@test', kind: 'user' },
      role: 'view',
      inheritedFrom: null,
      addedBy: { id: owner.principalId },
    });
    expectIso(grant.createdAt);
    const [row] = await admin.$client`select created_by from grants where id = ${grant.id}`;
    expect(row?.created_by).toBe(owner.principalId);
    const group = await putGrant(ctx, owner, {
      path: 'projects',
      group: 'acme-team',
      role: 'edit',
    });
    expect(group.grantee).toEqual({
      id: teamId,
      name: 'acme-team',
      displayName: 'acme-team',
      kind: 'group',
    });
  });

  it('a change of role keeps who made the grant and when', async () => {
    const first = await putGrant(ctx, owner, {
      path: 'clients/acme',
      principal: 'b@test',
      role: 'view',
    });
    const second = await putGrant(ctx, v, {
      path: 'clients/acme',
      principal: 'b@test',
      role: 'edit',
    });
    expectIso(first.createdAt);
    expect(second).toMatchObject({
      id: first.id,
      role: 'edit',
      createdAt: first.createdAt,
      addedBy: { id: owner.principalId },
    });
    const [row] = await admin.$client`select created_by, role from grants where id = ${first.id}`;
    expect(row).toMatchObject({ created_by: owner.principalId, role: 'edit' });
    await deleteGrant(ctx, owner, { path: 'clients/acme', principal: 'b@test' });
  });

  it('answers addedBy null for a grant made before the column, and unknown for someone who left', async () => {
    const [projects] = await admin.$client`
      select id from nodes where workspace_id = ${workspaceId} and path = 'projects'`;
    const [old] = await admin.$client`
      insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role)
      values (${workspaceId}, ${projects?.id}, 'principal', ${a.principalId}, 'view') returning id`;
    const find = async () =>
      (await listGrants(ctx, owner, { path: 'projects' })).data.find((g) => g.id === old?.id);
    expect(await find()).toMatchObject({ grantee: { name: 'a@test' }, addedBy: null });
    // Someone who is no member: the app role cannot see their row.
    const [left] = await admin.$client`
      insert into principals (kind, display_name, email) values ('user', 'Left', 'left@test') returning id`;
    await admin.$client`update grants set created_by = ${left?.id} where id = ${old?.id}`;
    expect((await find())?.addedBy).toMatchObject({ id: left?.id, displayName: 'unknown' });
    await admin.$client`delete from grants where id = ${old?.id}`;
  });
});

describe('GET grants by grantee', () => {
  const paths = async (caller: Caller, input: { principal?: string; group?: string }) =>
    (await listGrants(ctx, caller, input)).data.map((grant) => grant.path);

  it('an admin gets every grant of a person, an agent and a group', async () => {
    const { data } = await listGrants(ctx, owner, { principal: 'b@test' });
    expect(data.map((grant) => grant.path)).toEqual(['clients/acme/sub', 'ops', 'projects']);
    for (const grant of data) {
      expect(grant).toMatchObject({
        granteeKind: 'principal',
        grantee: { id: b.principalId, name: 'b@test', kind: 'user' },
        inheritedFrom: null,
      });
    }
    expect(data[0]).toMatchObject({ role: 'view', addedBy: { id: v.principalId } });
    expect(await paths(owner, { principal: 'ci-bot' })).toEqual(['ops']);
    expect(await paths(owner, { group: 'acme-team' })).toEqual(['clients/acme', 'projects']);
  });

  it('a manager who is not an admin gets only the paths they manage', async () => {
    expect(await paths(v, { principal: 'b@test' })).toEqual(['clients/acme/sub']);
    expect(await paths(v, { group: 'acme-team' })).toEqual(['clients/acme']);
    expect(await paths(v, { principal: 'ci-bot' })).toEqual([]);
  });

  it('a member who manages nothing gets an empty list, as for a grantee with no grant', async () => {
    const withGrants = await listGrants(ctx, a, { principal: 'b@test' });
    const without = await listGrants(ctx, a, { principal: 'admin@test' });
    expect(withGrants).toEqual({ data: [] });
    expect(withGrants).toEqual(without);
    expect(await listGrants(ctx, a, { group: 'acme-team' })).toEqual({ data: [] }); // a's own group
  });

  it('a caller limited to a path prefix gets only the grants inside it', async () => {
    const limited = { ...owner, pathPrefix: 'clients/acme' } as Caller;
    expect(await paths(limited, { principal: 'b@test' })).toEqual(['clients/acme/sub']);
    expect(await paths(limited, { group: 'acme-team' })).toEqual(['clients/acme']);
  });

  it('does not list what reaches a person through a group', async () => {
    expect(await paths(owner, { principal: 'a@test' })).toEqual([]);
  });

  it('refuses none or two of path, principal and group', async () => {
    const message = 'Name exactly one of path, principal and group';
    expect(await refusal(listGrants(ctx, owner, {}))).toMatchObject({
      code: 'invalid_request',
      message,
    });
    expect(
      await refusal(listGrants(ctx, owner, { path: 'clients/acme', group: 'acme-team' })),
    ).toMatchObject({ code: 'invalid_request', message });
    expect(
      await refusal(listGrants(ctx, owner, { principal: 'b@test', group: 'acme-team' })),
    ).toMatchObject({ code: 'invalid_request', message });
  });

  it('refuses a grantee that is not here', async () => {
    expect(await refusal(listGrants(ctx, owner, { principal: 'nobody@test' }))).toMatchObject({
      code: 'invalid_request',
      message: 'nobody@test is not a member of this workspace',
    });
    expect(await refusal(listGrants(ctx, owner, { principal: 'no-bot' }))).toMatchObject({
      code: 'invalid_request',
      message: 'No agent named no-bot',
    });
    expect(await refusal(listGrants(ctx, owner, { principal: 'a-claude' }))).toMatchObject({
      code: 'agent_is_owned',
    });
    expect(await refusal(listGrants(ctx, owner, { group: 'nope' }))).toMatchObject({
      code: 'invalid_request',
      message: 'No group named nope',
    });
  });

  it('refuses an agent, and a caller without the read scope', async () => {
    expect(await refusal(listGrants(ctx, ciBot, { principal: 'b@test' }))).toMatchObject({
      code: 'forbidden',
      message: 'Only a person can do this, not an agent',
    });
    const noRead = { ...owner, scopes: ['write'] } as Caller;
    expect(await refusal(listGrants(ctx, noRead, { group: 'acme-team' }))).toMatchObject({
      code: 'insufficient_scope',
    });
  });

  it('records one grant.list event that names the grantee', async () => {
    await listGrants(ctx, owner, { principal: 'b@test' });
    expect(await lastEvent()).toMatchObject({
      action: 'grant.list',
      resource_kind: 'member',
      resource_id: b.principalId,
      detail: { count: 3 },
    });
    await listGrants(ctx, owner, { principal: 'ci-bot' });
    expect(await lastEvent()).toMatchObject({
      resource_kind: 'agent',
      resource_id: ciBot.principalId,
    });
    await listGrants(ctx, owner, { group: 'acme-team' });
    expect(await lastEvent()).toMatchObject({ resource_kind: 'group', resource_id: teamId });
  });
});

describe('GET grants by path, as before', () => {
  it('answers a hidden path and a missing one the same not_found', async () => {
    // b@test holds a grant on clients/acme/sub, and still cannot read the file beside it.
    const hidden = await refusal(listGrants(ctx, b, { path: 'clients/acme/plan.md' }));
    const missing = await refusal(listGrants(ctx, b, { path: 'clients/acme/nothing.md' }));
    expect(hidden.code).toBe('not_found');
    expect(typed(hidden, 'clients/acme/plan.md')).toBe(typed(missing, 'clients/acme/nothing.md'));
  });

  it('records grant.list on the node', async () => {
    await listGrants(ctx, owner, { path: 'ops' });
    expect(await lastEvent()).toMatchObject({ action: 'grant.list', resource_kind: 'node' });
  });
});
