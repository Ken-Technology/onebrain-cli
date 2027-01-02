import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadEnv } from '@onebrain/core';
import { type Caller, type Db, withPrincipal } from '@onebrain/db';
import { createTestDatabase, type TestDatabase } from '@onebrain/db/testing';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { listAccessHistory } from '../../src/access/history.ts';
import { listReaders } from '../../src/access/readers.ts';
import { deleteReviewer, putReviewer } from '../../src/access/reviewers.ts';
import { bootstrap } from '../../src/bootstrap.ts';
import { LocalKeyStore } from '../../src/crypto/index.ts';
import { putFile } from '../../src/files/put.ts';
import { deleteGrant, putGrant } from '../../src/grants/grants.ts';
import { createFolder, updateFolder } from '../../src/tree/folders.ts';
import type { Ctx } from '../../src/types.ts';
import { testCaller } from '../helpers.ts';

// The tree:
//   clients/acme          restricted; edit for the group acme-team (a@test), manage for v@test,
//                         view for the workspace agent ci-bot
//   clients/acme/plan.md  a@test's file
//   notes/shared.md       open
//   me/notes.md           a@test's private file
// admin@test is the admin, a@test and b@test editors, v@test a viewer who manages clients/acme.
// a-claude is a@test's own agent: it reads as a@test and is never a row.

let database: TestDatabase;
let admin: Db;
let ctx: Ctx;
let workspaceId: string;
let owner: Caller;
let a: Caller;
let b: Caller;
let v: Caller;
let ciBot: Caller;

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
  await admin.$client`
    insert into group_members (workspace_id, group_id, principal_id)
    values (${workspaceId}, ${team?.id}, ${a.principalId})`;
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
  await putGrant(ctx, owner, { path: 'clients/acme', principal: 'ci-bot', role: 'view' });
  await putFile(ctx, a, { path: 'clients/acme/plan.md', body: 'plan', baseVersion: 0 });
  await putFile(ctx, owner, { path: 'notes/shared.md', body: 'shared', baseVersion: 0 });
  await putFile(ctx, a, { path: 'me/notes.md', body: 'mine', baseVersion: 0 });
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
const nodeId = async (path: string): Promise<string> => {
  const [row] = await admin.$client`
    select id from nodes where workspace_id = ${workspaceId} and path = ${path} and visibility = 'workspace'`;
  return row?.id as string;
};
const readers = async (caller: Caller, path: string) => {
  const reply = await listReaders(ctx, caller, { path });
  return { ...reply, by: Object.fromEntries(reply.data.map((row) => [row.principal.name, row])) };
};

describe('listReaders', () => {
  it('shows a manager who reads a file in a restricted folder, with each level and reason', async () => {
    const reply = await readers(owner, 'clients/acme/plan.md');
    expect(reply.count).toBe(4);
    expect(Object.keys(reply.by).sort()).toEqual(['a@test', 'admin@test', 'ci-bot', 'v@test']);
    expect(reply.by['admin@test']).toMatchObject({ level: 'manage', reasons: ['Workspace admin'] });
    expect(reply.by['a@test']).toEqual({
      principal: {
        id: a.principalId,
        name: 'a@test',
        displayName: 'a@test',
        kind: 'user',
        email: 'a@test',
      },
      level: 'edit',
      reasons: ['Grant of edit on clients/acme through the group acme-team'],
    });
    expect(reply.by['v@test']).toMatchObject({
      level: 'manage',
      reasons: ['Grant of manage on clients/acme'],
    });
    expect(reply.by['ci-bot']).toEqual({
      principal: {
        id: ciBot.principalId,
        name: 'ci-bot',
        displayName: 'ci-bot',
        kind: 'agent',
        email: null,
      },
      level: 'view',
      reasons: ['Grant of view on clients/acme'],
    });
  });

  it('gives a manager who is not an admin the same answer', async () => {
    const asAdmin = await listReaders(ctx, owner, { path: 'clients/acme/plan.md' });
    const asManager = await listReaders(ctx, v, { path: 'clients/acme/plan.md' });
    expect(asManager).toEqual(asAdmin);
  });

  it('names the member role in an open folder, and no workspace agent without a grant', async () => {
    const reply = await readers(owner, 'notes/shared.md');
    expect(Object.keys(reply.by).sort()).toEqual(['a@test', 'admin@test', 'b@test', 'v@test']);
    expect(reply.by['a@test']).toMatchObject({ level: 'edit', reasons: ['Editor role'] });
    expect(reply.by['v@test']).toMatchObject({ level: 'view', reasons: ['Viewer role'] });
    expect(reply.by['admin@test']).toMatchObject({ level: 'manage', reasons: ['Workspace admin'] });
  });

  it('orders the reasons: the grants from the deepest folder up, then the member role', async () => {
    await putGrant(ctx, owner, { path: 'clients', principal: 'a@test', role: 'view' });
    const inside = await readers(owner, 'clients/acme/plan.md');
    expect(inside.by['a@test']).toMatchObject({
      level: 'edit',
      reasons: [
        'Grant of edit on clients/acme through the group acme-team',
        'Grant of view on clients',
      ],
    });
    const above = await readers(owner, 'clients');
    expect(above.by['a@test']).toMatchObject({
      level: 'edit',
      reasons: ['Grant of view on clients', 'Editor role'],
    });
    await deleteGrant(ctx, owner, { path: 'clients', principal: 'a@test' });
  });

  it('orders rows by display name, in byte order', async () => {
    const reply = await listReaders(ctx, owner, { path: 'notes/shared.md' });
    const names = reply.data.map((row) => row.principal.displayName.toLowerCase());
    expect(names).toEqual([...names].sort());
  });

  it('shows a reader who does not manage the names and the count, never a level or a reason', async () => {
    for (const path of ['clients/acme/plan.md', 'notes/shared.md']) {
      const asReader = await listReaders(ctx, a, { path });
      const asAdmin = await listReaders(ctx, owner, { path });
      expect(asReader.count).toBe(asAdmin.count);
      expect(asReader.data.map((row) => row.principal)).toEqual(
        asAdmin.data.map((row) => row.principal),
      );
      expect(asReader.data.map((row) => [row.level, row.reasons])).toEqual(
        asAdmin.data.map(() => [null, null]),
      );
    }
  });

  it('lists the owner alone for a private file', async () => {
    const reply = await listReaders(ctx, a, { path: 'me/notes.md' });
    expect(reply.count).toBe(1);
    expect(reply.data[0]).toMatchObject({
      principal: { name: 'a@test' },
      level: 'manage',
      reasons: ['Owner of this private item'],
    });
  });

  it('agrees with node_access for everyone who can sign in', async () => {
    const signedIn: Record<string, Caller> = {
      'admin@test': owner,
      'a@test': a,
      'b@test': b,
      'v@test': v,
      'ci-bot': ciBot,
    };
    for (const path of ['clients', 'clients/acme', 'clients/acme/plan.md', 'notes/shared.md']) {
      const id = await nodeId(path);
      const reply = await readers(owner, path);
      for (const [name, caller] of Object.entries(signedIn)) {
        const [row] = await withPrincipal(ctx.db, caller, (tx) =>
          tx.execute<{ level: string | null }>(sql`select node_access(${id}::uuid) as level`),
        );
        expect(reply.by[name]?.level ?? null, `${name} on ${path}`).toBe(row?.level ?? null);
      }
    }
  });

  it('refuses an agent, and a caller without the read scope', async () => {
    expect(await refusal(listReaders(ctx, ciBot, { path: 'clients/acme/plan.md' }))).toMatchObject({
      code: 'forbidden',
      message: 'Only a person can do this, not an agent',
    });
    const noRead = { ...a, scopes: ['write'] } as Caller;
    expect(await refusal(listReaders(ctx, noRead, { path: 'notes/shared.md' }))).toMatchObject({
      code: 'insufficient_scope',
    });
  });

  it('answers a hidden path and a missing one the same not_found', async () => {
    const hidden = await refusal(listReaders(ctx, b, { path: 'clients/acme/plan.md' }));
    const missing = await refusal(listReaders(ctx, b, { path: 'clients/acme/nothing.md' }));
    expect(hidden.code).toBe('not_found');
    expect(typed(hidden, 'clients/acme/plan.md')).toBe(typed(missing, 'clients/acme/nothing.md'));
  });

  it('answers not_found for a file with no version yet', async () => {
    const [notes] = await admin.$client`
      select id from nodes where workspace_id = ${workspaceId} and path = 'notes'`;
    await admin.$client`
      insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id, visibility, access, write_policy, current_version)
      values (${workspaceId}, ${notes?.id}, 'file', 'pending.md', 'notes/pending.md', ${`{${notes?.id}}`}::uuid[],
              ${owner.principalId}, 'workspace', null, null, 0)`;
    const pending = await refusal(listReaders(ctx, owner, { path: 'notes/pending.md' }));
    const missing = await refusal(listReaders(ctx, owner, { path: 'notes/nothing.md' }));
    expect(pending.code).toBe('not_found');
    expect(typed(pending, 'notes/pending.md')).toBe(typed(missing, 'notes/nothing.md'));
  });

  it('records one access.readers event', async () => {
    await listReaders(ctx, a, { path: 'notes/shared.md' });
    const [event] = await admin.$client`
      select action, resource_kind, resource_id, detail from audit_events
       where workspace_id = ${workspaceId} order by seq desc limit 1`;
    expect(event).toMatchObject({
      action: 'access.readers',
      resource_kind: 'node',
      resource_id: await nodeId('notes/shared.md'),
      detail: { count: 4, managed: false },
    });
  });
});

describe('readers_explained', () => {
  const ask = (caller: Caller, id: string) =>
    withPrincipal(ctx.db, caller, (tx) =>
      tx.execute<{ reader_id: string }>(sql`select reader_id from readers_explained(${id}::uuid)`),
    );

  it('answers no row to a caller who does not manage the node, and for a node that is not here', async () => {
    const plan = await nodeId('clients/acme/plan.md');
    expect(Array.from(await ask(a, plan))).toEqual([]); // a reads and edits, does not manage
    expect(Array.from(await ask(b, plan))).toEqual([]); // b cannot read it
    expect(Array.from(await ask(owner, randomUUID()))).toEqual([]);
    expect(Array.from(await ask(v, plan))).toHaveLength(4);
  });

  it("gives a reader no level and no reason from a grant that names another workspace's group", async () => {
    // Nothing in the database stops such a grant: grants.grantee_id has no foreign key. The two groups
    // have the same member, so only the workspace they are in tells them apart.
    const seed = admin.$client;
    const [other] = await seed`
      insert into workspaces (organization_id, name, slug)
      select organization_id, 'other', 'other' from workspaces where id = ${workspaceId} returning id`;
    const group = async (workspace: string, name: string): Promise<string> => {
      const [row] = await seed`
        insert into groups (workspace_id, name) values (${workspace}, ${name}) returning id`;
      await seed`
        insert into group_members (workspace_id, group_id, principal_id)
        values (${workspace}, ${row?.id}, ${v.principalId})`;
      return row?.id;
    };
    const groups = [await group(other?.id, 'away'), await group(workspaceId, 'here')] as const;
    const notes = await nodeId('notes');
    const share = (to: string) => seed`
      insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role)
      values (${workspaceId}, ${notes}, 'group', ${to}, 'manage')`;
    try {
      // v@test reads notes by role, so a level or a reason too many shows here.
      const without = await readers(owner, 'notes/shared.md');
      expect(without.by['v@test']).toMatchObject({ level: 'view', reasons: ['Viewer role'] });
      await share(groups[0]);
      expect(await readers(owner, 'notes/shared.md')).toEqual(without);
      await share(groups[1]);
      expect((await readers(owner, 'notes/shared.md')).by['v@test']).toMatchObject({
        level: 'manage',
        reasons: ['Grant of manage on notes through the group here', 'Viewer role'],
      });
    } finally {
      await seed`delete from grants where grantee_id in ${seed(groups)}`;
      await seed`delete from groups where id in ${seed(groups)}`;
    }
  });
});

describe('listAccessHistory', () => {
  const ACME = 'clients/acme';
  const shape = (
    events: { action: string; grantee: { displayName: string } | null; level: string | null }[],
  ) => events.map((event) => [event.action, event.grantee?.displayName ?? null, event.level]);

  beforeAll(async () => {
    await putGrant(ctx, owner, { path: ACME, principal: 'b@test', role: 'view' });
    await putGrant(ctx, owner, { path: ACME, principal: 'b@test', role: 'edit' });
    await deleteGrant(ctx, v, { path: ACME, principal: 'b@test' });
    await updateFolder(ctx, owner, { path: ACME, access: 'open' });
    await updateFolder(ctx, owner, { path: ACME, access: 'restricted' });
    // A change on another node, and a domain call that changes nothing here.
    await createFolder(ctx, owner, { path: `${ACME}/sub` });
    await putGrant(ctx, owner, { path: `${ACME}/sub`, principal: 'b@test', role: 'view' });
  });

  it('lists every access change on the node, newest first, and none of another node', async () => {
    const { data, nextCursor } = await listAccessHistory(ctx, owner, { path: ACME });
    expect(nextCursor).toBeNull();
    expect(shape(data)).toEqual([
      ['folder.restrict', null, null],
      ['folder.open', null, null],
      ['grant.remove', 'b@test', 'edit'],
      ['grant.change', 'b@test', 'edit'],
      ['grant.add', 'b@test', 'view'],
      ['grant.add', 'ci-bot', 'view'],
      ['grant.add', 'v@test', 'manage'],
      ['grant.add', 'acme-team', 'edit'],
      ['folder.restrict', null, null],
    ]);
    expect(data[0]?.actor.id).toBe(owner.principalId);
    expect(data[2]?.actor.id).toBe(v.principalId); // v removed the grant
    expect(data[2]?.actor.displayName).toBe('v@test');
    expect(data[2]?.grantee?.id).toBe(b.principalId);
    for (const event of data) expect(new Date(event.at).toISOString()).toBe(event.at);
    const sub = await listAccessHistory(ctx, owner, { path: `${ACME}/sub` });
    expect(shape(sub.data)).toEqual([['grant.add', 'b@test', 'view']]);
  });

  it('pages by cursor', async () => {
    const all = await listAccessHistory(ctx, owner, { path: ACME });
    const first = await listAccessHistory(ctx, owner, { path: ACME, limit: 2 });
    expect(first.data).toEqual(all.data.slice(0, 2));
    expect(first.nextCursor).toMatch(/^\d+$/);
    const second = await listAccessHistory(ctx, owner, {
      path: ACME,
      limit: 200,
      cursor: first.nextCursor as string,
    });
    expect(second.data).toEqual(all.data.slice(2));
    expect(second.nextCursor).toBeNull();
  });

  it('answers a manager who is not an admin', async () => {
    const asAdmin = await listAccessHistory(ctx, owner, { path: ACME });
    expect(await listAccessHistory(ctx, v, { path: ACME })).toEqual(asAdmin);
  });

  it('shows a change made with plain SQL, by an unknown actor, and no update that keeps the role', async () => {
    const acme = await nodeId(ACME);
    await admin.$client`
      update grants set role = 'view'
       where node_id = ${acme} and grantee_kind = 'principal' and grantee_id = ${ciBot.principalId}`;
    await admin.$client`
      update grants set role = 'view'
       where node_id = ${acme} and grantee_kind = 'principal' and grantee_id = ${v.principalId}`;
    await putGrant(ctx, owner, { path: ACME, principal: 'v@test', role: 'manage' });
    // Recorded as an access.change, and not a change of role: it is no event here.
    await admin.$client`
      update grants set created_by = ${owner.principalId}
       where node_id = ${acme} and grantee_kind = 'principal' and grantee_id = ${v.principalId}`;
    const { data } = await listAccessHistory(ctx, owner, { path: ACME, limit: 2 });
    expect(shape(data)).toEqual([
      ['grant.change', 'v@test', 'manage'],
      ['grant.change', 'v@test', 'view'],
    ]);
    expect(data[1]?.actor).toMatchObject({
      id: '00000000-0000-0000-0000-000000000000',
      displayName: 'unknown',
    });
  });

  it('refuses a reader who does not manage, an agent and a caller without the read scope', async () => {
    expect(await refusal(listAccessHistory(ctx, a, { path: ACME }))).toMatchObject({
      code: 'forbidden',
      message: 'Only someone who manages this can read its access history',
    });
    expect(await refusal(listAccessHistory(ctx, ciBot, { path: ACME }))).toMatchObject({
      code: 'forbidden',
      message: 'Only a person can do this, not an agent',
    });
    const noRead = { ...owner, scopes: ['write'] } as Caller;
    expect(await refusal(listAccessHistory(ctx, noRead, { path: ACME }))).toMatchObject({
      code: 'insufficient_scope',
    });
  });

  it('refuses a cursor that is not digits, or too long to be a seq', async () => {
    // 30 digits pass the route's 200 characters and would overflow the bigint a seq is.
    for (const cursor of ['x', '12x', '-1', '1'.repeat(19), '1'.repeat(30)]) {
      expect(
        await refusal(listAccessHistory(ctx, owner, { path: ACME, cursor })),
        cursor,
      ).toMatchObject({ code: 'invalid_request', message: 'cursor is not valid' });
    }
    const past = await listAccessHistory(ctx, owner, { path: ACME, cursor: '9'.repeat(18) });
    expect(past.data.length).toBeGreaterThan(0);
  });

  it('answers a hidden path, a missing one and a file with no version yet the same not_found', async () => {
    const hidden = await refusal(listAccessHistory(ctx, b, { path: 'clients/acme/plan.md' }));
    const missing = await refusal(listAccessHistory(ctx, b, { path: 'clients/acme/nothing.md' }));
    expect(hidden.code).toBe('not_found');
    expect(typed(hidden, 'clients/acme/plan.md')).toBe(typed(missing, 'clients/acme/nothing.md'));
    // notes/pending.md has no version: the listReaders block inserted it.
    const pending = await refusal(listAccessHistory(ctx, owner, { path: 'notes/pending.md' }));
    const nothing = await refusal(listAccessHistory(ctx, owner, { path: 'notes/nothing.md' }));
    expect(pending.code).toBe('not_found');
    expect(typed(pending, 'notes/pending.md')).toBe(typed(nothing, 'notes/nothing.md'));
  });

  it('records one access.history event', async () => {
    const { data } = await listAccessHistory(ctx, owner, { path: ACME, limit: 3 });
    const [event] = await admin.$client`
      select action, resource_kind, resource_id, detail from audit_events
       where workspace_id = ${workspaceId} order by seq desc limit 1`;
    expect(event).toMatchObject({
      action: 'access.history',
      resource_kind: 'node',
      resource_id: await nodeId(ACME),
      detail: { count: data.length },
    });
  });

  it('shows a reviewer added and removed on the node, and none named on another node', async () => {
    const team = await putReviewer(ctx, owner, { path: ACME, group: 'acme-team' });
    const person = await putReviewer(ctx, v, { path: ACME, principal: 'a@test' });
    await deleteReviewer(ctx, owner, { id: person.id });
    await putReviewer(ctx, owner, { path: `${ACME}/sub`, principal: 'a@test' });
    const { data } = await listAccessHistory(ctx, owner, { path: ACME, limit: 3 });
    expect(shape(data)).toEqual([
      ['reviewer.remove', 'a@test', null],
      ['reviewer.add', 'a@test', null],
      ['reviewer.add', 'acme-team', null],
    ]);
    expect(data.map((event) => event.actor.id)).toEqual([
      owner.principalId,
      v.principalId,
      owner.principalId,
    ]);
    expect(data[0]?.grantee?.id).toBe(a.principalId);
    expect(data[2]?.grantee?.id).toBe(team.group?.id);
    const sub = await listAccessHistory(ctx, owner, { path: `${ACME}/sub`, limit: 1 });
    expect(shape(sub.data)).toEqual([['reviewer.add', 'a@test', null]]);
  });
});
