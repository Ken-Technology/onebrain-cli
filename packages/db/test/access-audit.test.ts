import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Caller, type Db, withPrincipal } from '../src/index.ts';
import { createTestDatabase, type TestDatabase } from '../src/testing.ts';
import { seed } from './helpers.ts';

// AMEM-104: sql/92-access-audit.sql records every access change as access.change, with before and
// after, at commit, whoever makes it. A plain-SQL change here runs as onebrain_owner with no app
// setting, as an operator's would.

const NIL = '00000000-0000-0000-0000-000000000000';
/** What every plain-SQL change carries. */
const bySql = { actor: NIL, onBehalfOf: null, requestId: 'sql', outcome: 'ok' };

type Side = Record<string, unknown> | null;
type Change = {
  seq: number;
  actor: string;
  onBehalfOf: string | null;
  kind: string;
  resourceId: string | null;
  requestId: string;
  outcome: string;
  detail: { table: string; op: string; before: Side; after: Side; dbUser: string };
};

let database: TestDatabase;
let admin: Db; // the superuser
let app: Db; // onebrain_app
let ws: Caller; // workspace kenso and its admin, from seed()
let dana: string; // a person, not a member
let dbUser: string; // session_user of the admin connection

beforeAll(async () => {
  database = await createTestDatabase();
  admin = database.connect('admin');
  app = database.connect('app');
  ws = await seed(admin, 'kenso');
  const [person] = await admin.$client`
    insert into principals (kind, display_name, email) values ('user', 'Dana', 'dana@test') returning id`;
  dana = person?.id;
  const [me] = await admin.$client`select session_user as name`;
  dbUser = me?.name;
});
afterAll(() => database?.drop());

/** Runs fn as onebrain_owner with no app setting: a plain-SQL change. */
function asOwner<T>(fn: (tx: postgres.TransactionSql) => Promise<T>): Promise<T> {
  return admin.$client.begin(async (tx) => {
    await tx`set local role onebrain_owner`;
    return fn(tx);
  }) as Promise<T>;
}

/** The newest seq of a workspace's log, 0 when it has none. */
async function head(workspaceId: string = ws.workspaceId): Promise<number> {
  const [row] = await admin.$client`
    select coalesce(max(seq), 0) as n from audit_events where workspace_id = ${workspaceId}`;
  return Number(row?.n);
}

/** The access.change events of a workspace after `since`, oldest first. */
async function changes(since: number, workspaceId: string = ws.workspaceId): Promise<Change[]> {
  const rows = await admin.$client`
    select seq, actor_principal_id, on_behalf_of, resource_kind, resource_id, request_id, outcome, detail
      from audit_events
     where workspace_id = ${workspaceId} and action = 'access.change' and seq > ${since}
     order by seq`;
  return rows.map((row) => ({
    seq: Number(row.seq),
    actor: row.actor_principal_id,
    onBehalfOf: row.on_behalf_of,
    kind: row.resource_kind,
    resourceId: row.resource_id,
    requestId: row.request_id,
    outcome: row.outcome,
    detail: row.detail,
  }));
}

/** How many events of any action name this resource, in any workspace. */
async function eventsOf(resourceId: string): Promise<number> {
  const [row] = await admin.$client`
    select count(*)::int as n from audit_events where resource_id = ${resourceId}`;
  return row?.n;
}

/** A top-level folder of `owner`'s workspace, made as onebrain_owner. Answers its id. */
async function folder(
  name: string,
  flags: { access?: 'open' | 'restricted'; writePolicy?: 'inherit' | 'review' | 'direct' } = {},
  owner: Caller = ws,
): Promise<string> {
  const [row] = await asOwner(
    (tx) => tx`
      insert into nodes (workspace_id, kind, name, path, owner_principal_id, visibility, access, write_policy)
      values (${owner.workspaceId}, 'folder', ${name}, ${name}, ${owner.principalId}, 'workspace',
              ${flags.access ?? 'open'}, ${flags.writePolicy ?? 'inherit'})
      returning id`,
  );
  return row?.id;
}

describe('access.change', () => {
  it('records a change in withPrincipal with its caller, request id and owner, and the next plain change with none', async () => {
    const since = await head();
    const [group] = await withPrincipal(app, { ...ws, requestId: 'request-one' }, (tx) =>
      tx.execute<{ id: string }>(
        sql`insert into groups (workspace_id, name) values (${ws.workspaceId}, 'from-the-app') returning id`,
      ),
    );
    const groupId = group?.id as string;
    // An agent key acting for the admin: the admin goes in on_behalf_of.
    const agent: Caller = {
      ...ws,
      kind: 'agent',
      principalId: randomUUID(),
      ownerPrincipalId: ws.principalId,
      actsAs: ws.principalId,
      requestId: 'request-two',
    };
    await withPrincipal(admin, agent, (tx) =>
      tx.execute(sql`update groups set name = 'renamed' where id = ${groupId}`),
    );
    // A later transaction sets nothing: its change is plain SQL again.
    await asOwner((tx) => tx`update groups set name = 'plain' where id = ${groupId}`);
    expect(await changes(since)).toMatchObject([
      {
        actor: ws.principalId,
        onBehalfOf: null,
        requestId: 'request-one',
        kind: 'group',
        resourceId: groupId,
        detail: { op: 'insert', after: { name: 'from-the-app' }, dbUser: 'onebrain_app' },
      },
      {
        actor: agent.principalId,
        onBehalfOf: ws.principalId,
        requestId: 'request-two',
        detail: { op: 'update', before: { name: 'from-the-app' }, after: { name: 'renamed' } },
      },
      {
        ...bySql,
        detail: { op: 'update', before: { name: 'renamed' }, after: { name: 'plain' }, dbUser },
      },
    ]);
  });

  it('writes nothing before the commit, and nothing for a transaction that rolls back', async () => {
    const kept = randomUUID();
    const seenInside = await asOwner(async (tx) => {
      await tx`insert into groups (id, workspace_id, name) values (${kept}, ${ws.workspaceId}, 'deferred')`;
      const [row] = await tx`
        select count(*)::int as n from audit_events where action = 'access.change' and resource_id = ${kept}`;
      return row?.n;
    });
    expect(seenInside).toBe(0);
    expect(await eventsOf(kept)).toBe(1);
    const dropped = randomUUID();
    await expect(
      asOwner(async (tx) => {
        await tx`insert into groups (id, workspace_id, name) values (${dropped}, ${ws.workspaceId}, 'rolled-back')`;
        throw new Error('roll back');
      }),
    ).rejects.toThrow('roll back');
    expect(await eventsOf(dropped)).toBe(0);
  });

  it('records a grant changed by plain SQL: insert, update and delete, every column, the nil actor and request id sql', async () => {
    const node = await folder('grant-target');
    const since = await head();
    const [grant] = await asOwner(
      (tx) => tx`
        insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role)
        values (${ws.workspaceId}, ${node}, 'principal', ${dana}, 'view') returning id`,
    );
    await asOwner((tx) => tx`update grants set role = 'edit' where id = ${grant?.id}`);
    await asOwner((tx) => tx`delete from grants where id = ${grant?.id}`);
    const events = await changes(since);
    expect(events).toMatchObject([
      {
        ...bySql,
        kind: 'grant',
        resourceId: grant?.id,
        detail: {
          table: 'grants',
          op: 'insert',
          before: null,
          after: { role: 'view', node_id: node, grantee_kind: 'principal', grantee_id: dana },
          dbUser,
        },
      },
      {
        ...bySql,
        kind: 'grant',
        resourceId: grant?.id,
        detail: { op: 'update', before: { role: 'view' }, after: { role: 'edit' }, dbUser },
      },
      {
        ...bySql,
        kind: 'grant',
        resourceId: grant?.id,
        detail: { op: 'delete', before: { role: 'edit' }, after: null, dbUser },
      },
    ]);
    expect(Object.keys(events[0]?.detail.after ?? {}).sort()).toEqual([
      'created_at',
      'created_by',
      'grantee_id',
      'grantee_kind',
      'id',
      'node_id',
      'role',
      'workspace_id',
    ]);
  });

  it('records groups, workspace members and group members changed by plain SQL', async () => {
    const since = await head();
    const [group] = await asOwner(
      (tx) =>
        tx`insert into groups (workspace_id, name) values (${ws.workspaceId}, 'acme-team') returning id`,
    );
    await asOwner((tx) => tx`update groups set name = 'acme' where id = ${group?.id}`);
    const [member] = await asOwner(
      (tx) => tx`
        insert into workspace_members (workspace_id, principal_id, role)
        values (${ws.workspaceId}, ${dana}, 'viewer') returning id`,
    );
    await asOwner(
      (tx) => tx`update workspace_members set role = 'editor' where id = ${member?.id}`,
    );
    const [link] = await asOwner(
      (tx) => tx`
        insert into group_members (workspace_id, group_id, principal_id)
        values (${ws.workspaceId}, ${group?.id}, ${dana}) returning id`,
    );
    await asOwner(
      (tx) => tx`update group_members set principal_id = ${ws.principalId} where id = ${link?.id}`,
    );
    await asOwner((tx) => tx`delete from group_members where id = ${link?.id}`);
    await asOwner((tx) => tx`delete from workspace_members where id = ${member?.id}`);
    await asOwner((tx) => tx`delete from groups where id = ${group?.id}`);
    const events = await changes(since);
    expect(events.map((event) => [event.kind, event.detail.op, event.resourceId])).toEqual([
      ['group', 'insert', group?.id],
      ['group', 'update', group?.id],
      ['member', 'insert', member?.id],
      ['member', 'update', member?.id],
      ['group_member', 'insert', link?.id],
      ['group_member', 'update', link?.id],
      ['group_member', 'delete', link?.id],
      ['member', 'delete', member?.id],
      ['group', 'delete', group?.id],
    ]);
    for (const event of events) expect(event).toMatchObject({ ...bySql, detail: { dbUser } });
    expect(events[1]?.detail).toMatchObject({
      table: 'groups',
      before: { name: 'acme-team' },
      after: { name: 'acme' },
    });
    expect(events[3]?.detail).toMatchObject({
      table: 'workspace_members',
      before: { role: 'viewer', principal_id: dana },
      after: { role: 'editor', principal_id: dana },
    });
    expect(events[5]?.detail).toMatchObject({
      table: 'group_members',
      before: { principal_id: dana },
      after: { principal_id: ws.principalId },
    });
    expect(events[8]?.detail).toMatchObject({ before: { name: 'acme' }, after: null });
  });

  it('records an agent key without its secret hash or last use, and nothing for a touch', async () => {
    const [agent] = await asOwner(
      (tx) => tx`
        insert into principals (kind, display_name, workspace_id, owner_kind)
        values ('agent', 'ci-bot', ${ws.workspaceId}, 'workspace') returning id`,
    );
    // Made at run time: never a key-shaped literal in a file.
    const secretHash = createHash('sha256').update(randomBytes(32)).digest('hex');
    const keyId = randomBytes(6).toString('hex');
    const since = await head();
    const [key] = await asOwner(
      (tx) => tx`
        insert into agent_keys (workspace_id, agent_principal_id, key_id, secret_hash, scopes)
        values (${ws.workspaceId}, ${agent?.id}, ${keyId}, ${secretHash}, '{read}') returning id`,
    );
    // What every authenticated call with the key does: last_used_at only.
    await admin.$client`select touch_agent_key(${keyId})`;
    // And every capture with it: last_captured_at only.
    await withPrincipal(app, { ...ws, principalId: agent?.id }, (tx) =>
      tx.execute(sql`select touch_agent_key_capture(${keyId})`),
    );
    const [touched] = await admin.$client`
      select last_used_at is not null as used, last_captured_at is not null as captured
        from agent_keys where id = ${key?.id}`;
    expect(touched).toEqual({ used: true, captured: true });
    // The guard's times (91-key-pause.sql) change on their own too: nothing for them either.
    await asOwner(
      (tx) => tx`update agent_keys set guard_events = array[now()] where id = ${key?.id}`,
    );
    await asOwner((tx) => tx`update agent_keys set revoked_at = now() where id = ${key?.id}`);
    await asOwner((tx) => tx`delete from agent_keys where id = ${key?.id}`);
    const events = await changes(since);
    expect(events.map((event) => [event.kind, event.detail.op])).toEqual([
      ['agent_key', 'insert'],
      ['agent_key', 'update'],
      ['agent_key', 'delete'],
    ]);
    expect(events[0]).toMatchObject({
      ...bySql,
      resourceId: key?.id,
      detail: {
        table: 'agent_keys',
        after: { key_id: keyId, agent_principal_id: agent?.id, revoked_at: null },
      },
    });
    expect(events[1]?.detail).toMatchObject({
      before: { revoked_at: null },
      after: { revoked_at: expect.any(String) },
    });
    for (const event of events) {
      for (const side of [event.detail.before, event.detail.after]) {
        for (const hidden of ['secret_hash', 'last_used_at', 'last_captured_at', 'guard_events']) {
          expect(side ?? {}).not.toHaveProperty(hidden);
        }
      }
    }
    expect(JSON.stringify(events)).not.toContain(secretHash);
  });

  it("records an agent's owner and deletion, and nothing for its insert, its name or a person", async () => {
    const since = await head();
    const [agent] = await asOwner(
      (tx) => tx`
        insert into principals (kind, display_name, workspace_id, owner_kind)
        values ('agent', 'helper', ${ws.workspaceId}, 'workspace') returning id`,
    );
    await asOwner(
      (tx) => tx`
        update principals set owner_kind = 'user', owner_principal_id = ${ws.principalId}
         where id = ${agent?.id}`,
    );
    await asOwner(
      (tx) => tx`update principals set display_name = 'helper-two' where id = ${agent?.id}`,
    );
    await asOwner((tx) => tx`update principals set deleted_at = now() where id = ${agent?.id}`);
    const [person] = await asOwner(
      (tx) => tx`
        insert into principals (kind, display_name, email) values ('user', 'Left', 'left@test') returning id`,
    );
    await asOwner((tx) => tx`update principals set deleted_at = now() where id = ${person?.id}`);
    const events = await changes(since);
    expect(events).toMatchObject([
      {
        ...bySql,
        kind: 'agent',
        resourceId: agent?.id,
        detail: {
          table: 'principals',
          op: 'update',
          before: {
            id: agent?.id,
            owner_kind: 'workspace',
            owner_principal_id: null,
            deleted_at: null,
          },
          after: {
            id: agent?.id,
            owner_kind: 'user',
            owner_principal_id: ws.principalId,
            deleted_at: null,
          },
          dbUser,
        },
      },
      {
        ...bySql,
        kind: 'agent',
        resourceId: agent?.id,
        detail: {
          op: 'update',
          before: { deleted_at: null },
          after: { deleted_at: expect.any(String) },
        },
      },
    ]);
    expect(Object.keys(events[0]?.detail.after ?? {}).sort()).toEqual([
      'deleted_at',
      'id',
      'owner_kind',
      'owner_principal_id',
    ]);
    expect(await eventsOf(person?.id)).toBe(0);
  });

  it("records a folder's access, write policy and move, and nothing for a plain folder, a file or an unchanged flag", async () => {
    const since = await head();
    const open = await folder('notes'); // open and inherit: nothing
    const restricted = await folder('clients', { access: 'restricted' });
    const direct = await folder('handbook', { writePolicy: 'direct' });
    const [file] = await asOwner(
      (tx) => tx`
        insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id, visibility, current_version)
        values (${ws.workspaceId}, ${open}, 'file', 'a.md', 'notes/a.md', ${`{${open}}`}::uuid[],
                ${ws.principalId}, 'workspace', 0)
        returning id`,
    );
    await asOwner(
      (tx) => tx`update nodes set current_version = 1, updated_at = now() where id = ${file?.id}`,
    );
    await asOwner((tx) => tx`update nodes set write_policy = write_policy where id = ${direct}`);
    await asOwner((tx) => tx`update nodes set access = 'open' where id = ${restricted}`);
    await asOwner(
      (tx) => tx`
        update nodes set parent_id = ${restricted}, ancestors = ${`{${restricted}}`}::uuid[],
               path = 'clients/a.md'
         where id = ${file?.id}`,
    );
    const events = await changes(since);
    expect(events).toMatchObject([
      {
        ...bySql,
        kind: 'node',
        resourceId: restricted,
        detail: {
          table: 'nodes',
          op: 'insert',
          before: null,
          after: {
            access: 'restricted',
            write_policy: 'inherit',
            visibility: 'workspace',
            parent_id: null,
          },
          dbUser,
        },
      },
      {
        ...bySql,
        kind: 'node',
        resourceId: direct,
        detail: { op: 'insert', after: { access: 'open', write_policy: 'direct' } },
      },
      {
        ...bySql,
        kind: 'node',
        resourceId: restricted,
        detail: { op: 'update', before: { access: 'restricted' }, after: { access: 'open' } },
      },
      {
        ...bySql,
        kind: 'node',
        resourceId: file?.id,
        detail: { op: 'update', before: { parent_id: open }, after: { parent_id: restricted } },
      },
    ]);
    for (const event of events) {
      // Hardening 17 (99-access-audit-ancestors.sql) keeps ancestors too.
      expect(Object.keys(event.detail.after ?? {}).sort()).toEqual([
        'access',
        'ancestors',
        'id',
        'owner_principal_id',
        'parent_id',
        'visibility',
        'write_policy',
      ]);
    }
  });

  it('records a change to ancestors alone: access is decided by them, not by parent_id', async () => {
    const restricted = await folder('vault', { access: 'restricted' });
    const [file] = await asOwner(
      (tx) => tx`
        insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id, visibility, current_version)
        values (${ws.workspaceId}, ${restricted}, 'file', 'b.md', 'vault/b.md', ${`{${restricted}}`}::uuid[],
                ${ws.principalId}, 'workspace', 0)
        returning id`,
    );
    const since = await head();
    // Lifts the file out from under the restricted folder for every access check, parent_id kept.
    await asOwner((tx) => tx`update nodes set ancestors = '{}' where id = ${file?.id}`);
    const events = await changes(since);
    expect(events).toMatchObject([
      {
        ...bySql,
        kind: 'node',
        resourceId: file?.id,
        detail: {
          table: 'nodes',
          op: 'update',
          before: { ancestors: [restricted], parent_id: restricted },
          after: { ancestors: [], parent_id: restricted },
          dbUser,
        },
      },
    ]);
    expect(events).toHaveLength(1);
  });

  it('keeps the hash chain whole', async () => {
    const [row] = await admin.$client`select audit_verify(${ws.workspaceId}::uuid) as seq`;
    expect(row?.seq).toBeNull();
  });

  it('lets delete_workspace remove a workspace with its access rows, and leaves no event of it', async () => {
    const gone = await seed(admin, 'gone');
    const node = await folder('ops', { access: 'restricted' }, gone);
    const [group] = await asOwner(
      (tx) =>
        tx`insert into groups (workspace_id, name) values (${gone.workspaceId}, 'ops-team') returning id`,
    );
    await asOwner(
      (tx) => tx`
        insert into group_members (workspace_id, group_id, principal_id)
        values (${gone.workspaceId}, ${group?.id}, ${gone.principalId})`,
    );
    await asOwner(
      (tx) => tx`
        insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role)
        values (${gone.workspaceId}, ${node}, 'group', ${group?.id}, 'view')`,
    );
    expect(await head(gone.workspaceId)).toBeGreaterThan(0);
    await withPrincipal(app, gone, (tx) =>
      tx.execute(sql`select delete_workspace(${gone.workspaceId}::uuid)`),
    );
    const [left] = await admin.$client`
      select (select count(*)::int from audit_events where workspace_id = ${gone.workspaceId}) as events,
             (select count(*)::int from workspaces where id = ${gone.workspaceId}) as workspaces`;
    expect({ ...left }).toEqual({ events: 0, workspaces: 0 });
  });
});
