import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type Caller,
  chunks,
  type Db,
  groupMembers,
  nodes,
  principals,
  withPrincipal,
  withUser,
  withWorkspaceWorker,
  workspaceKeys,
  workspaces,
} from '../src/index.ts';
import { createTestDatabase, type TestDatabase } from '../src/testing.ts';
import { seed } from './helpers.ts';

let database: TestDatabase;
let admin: Db;
let app: Db;
let worker: Db;
let a: Caller;
let b: Caller;
let bGroupId: string;
let bNodeId: string;

const folder = (caller: Caller, name: string, workspaceId = caller.workspaceId) => ({
  workspaceId,
  kind: 'folder' as const,
  name,
  path: name,
  ownerPrincipalId: caller.principalId,
});

/** The Postgres error under a Drizzle error, or the error itself. */
const pgError = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (error) {
    return ((error as { cause?: unknown }).cause ?? error) as { code?: string; message: string };
  }
  throw new Error('Expected the statement to fail');
};

beforeAll(async () => {
  database = await createTestDatabase();
  admin = database.connect('admin');
  app = database.connect('app');
  worker = database.connect('worker');
  a = await seed(admin, 'a');
  b = await seed(admin, 'b');
  await withPrincipal(app, a, (tx) => tx.insert(nodes).values(folder(a, 'a-notes')));
  const [bNode] = await withPrincipal(app, b, (tx) =>
    tx.insert(nodes).values(folder(b, 'b-notes')).returning({ id: nodes.id }),
  );
  bNodeId = bNode?.id as string;
  const [group] = await admin.$client`
    insert into groups (workspace_id, name) values (${b.workspaceId}, 'b-team') returning id`;
  bGroupId = group?.id;
  await admin.$client`
    insert into workspace_keys (workspace_id, wrapped_key, key_ref)
    values (${a.workspaceId}, '\\x00', 'test'), (${b.workspaceId}, '\\x00', 'test')`;
});
afterAll(() => database?.drop());

describe('every table', () => {
  it('has row-level security on, forced, and a policy for onebrain_app', async () => {
    const open = await admin.$client`
      select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relkind in ('r', 'p')
        and (not c.relrowsecurity or not c.relforcerowsecurity or not exists (
          select 1 from pg_policy p
          where p.polrelid = c.oid
            and p.polroles @> array[(select oid from pg_roles where rolname = 'onebrain_app')]))`;
    expect(open.map((row) => row.relname)).toEqual([]);
  });

  it('has a policy for every role that holds a privilege on a workspace table', async () => {
    // A workspace table has a workspace_id that is not null. A role with a privilege and no policy
    // sees nothing and tells nobody: a grant that was meant to work, or one that should not exist.
    const open = await admin.$client`
      select c.relname || ' / ' || r.rolname as gap
        from pg_class c
        join pg_namespace n on n.oid = c.relnamespace
        join pg_attribute a on a.attrelid = c.oid and a.attname = 'workspace_id'
                           and a.attnotnull and not a.attisdropped
        cross join pg_roles r
       where n.nspname = 'public' and c.relkind in ('r', 'p')
         and r.rolname in ('onebrain_app', 'onebrain_worker', 'onebrain_loop')
         and (has_table_privilege(r.oid, c.oid, 'select, insert, update, delete')
              or has_any_column_privilege(r.oid, c.oid, 'select, insert, update'))
         and not exists (select 1 from pg_policy p
                          where p.polrelid = c.oid and p.polroles @> array[r.oid])
       order by 1`;
    expect(open.map((row) => row.gap)).toEqual([]);
  });

  it('lets the loop and the API change one column of a quote, its tier, and no role any other (tasks 182, 198)', async () => {
    const open = await admin.$client`
      select r.rolname || ' / ' || a.attname as grant
        from pg_attribute a
        cross join pg_roles r
       where a.attrelid = 'memory_evidence'::regclass and a.attnum > 0 and not a.attisdropped
         and r.rolname in ('onebrain_app', 'onebrain_worker', 'onebrain_loop')
         and has_column_privilege(r.oid, a.attrelid, a.attnum, 'update')
       order by 1`;
    expect(open.map((row) => row.grant)).toEqual([
      'onebrain_app / source_tier',
      'onebrain_loop / source_tier',
    ]);
  });

  it('checks its enum columns in the database', async () => {
    const error = await pgError(
      admin.$client`insert into nodes (workspace_id, kind, name, path, owner_principal_id)
        values (${a.workspaceId}, 'bogus', 'x', 'x', ${a.principalId})`,
    );
    expect(error.code).toBe('23514');
  });
});

describe('private nodes', () => {
  const node = (visibility: 'workspace' | 'private', path: string) => admin.$client`
    insert into nodes (workspace_id, kind, name, path, owner_principal_id, visibility)
    values (${a.workspaceId}, 'folder', ${path.split('/').pop() as string}, ${path},
      ${a.principalId}, ${visibility})
    returning id`;

  it('live under me/ and nowhere else', async () => {
    const outside = await pgError(node('private', 'clients/acme'));
    const shared = await pgError(node('workspace', 'me/notes'));
    const sharedMe = await pgError(node('workspace', 'me'));
    const lookalike = await pgError(node('private', 'meetings'));
    expect([outside, shared, sharedMe, lookalike].map((error) => error.code)).toEqual([
      '23514',
      '23514',
      '23514',
      '23514',
    ]);
    expect(outside.message).toMatch(/nodes_private_path_check/);
    await expect(node('private', 'me')).resolves.toHaveLength(1);
    await expect(node('private', 'me/notes')).resolves.toHaveLength(1);
    await expect(node('workspace', 'Me/notes')).resolves.toHaveLength(1);
    await admin.$client`delete from nodes where path in ('me', 'me/notes', 'Me/notes')`;
  });

  it('have an owner, checked in the database', async () => {
    const checks = await admin.$client`
      select conname from pg_constraint
      where conrelid = 'nodes'::regclass and contype = 'c' and conname like 'nodes_private_%'
      order by conname`;
    expect(checks.map((row) => row.conname)).toEqual([
      'nodes_private_owner_check',
      'nodes_private_path_check',
    ]);
  });
});

describe('the workspace wall', () => {
  it('shows a workspace only its own rows through withPrincipal', async () => {
    const seen = await withPrincipal(app, a, (tx) => tx.select().from(nodes));
    expect(seen.map((row) => row.path)).toEqual(['a-notes']);
  });

  it('rejects a write into another workspace', async () => {
    await expect(
      withPrincipal(app, a, (tx) => tx.insert(nodes).values(folder(a, 'smuggled', b.workspaceId))),
    ).rejects.toThrow();
  });

  it('rejects a row in its own workspace that points at a parent in another workspace', async () => {
    const intoGroup = await pgError(
      withPrincipal(app, a, (tx) =>
        tx
          .insert(groupMembers)
          .values({ workspaceId: a.workspaceId, groupId: bGroupId, principalId: a.principalId }),
      ),
    );
    // As the app, the nodes policy (30-access.sql) refuses a parent it cannot see before the
    // foreign key runs. The worker writes no nodes (47-worker-policies.sql); its chunks policy is
    // the wall alone, so there the foreign key refuses a node of another workspace.
    const underFolder = await pgError(
      withPrincipal(app, a, (tx) =>
        tx.insert(nodes).values({ ...folder(a, 'b-notes/x'), parentId: bNodeId }),
      ),
    );
    const underFolderAsWorker = await pgError(
      withWorkspaceWorker(worker, a.workspaceId, (tx) =>
        tx.insert(chunks).values({
          workspaceId: a.workspaceId,
          ownerKind: 'memory',
          ownerId: randomUUID(),
          nodeId: bNodeId,
          ordinal: 0,
          textEnc: Buffer.from([0]),
          search: sql`''::tsvector`,
        }),
      ),
    );
    expect([intoGroup.code, underFolder.code, underFolderAsWorker.code]).toEqual([
      '23503',
      '42501',
      '23503',
    ]);
  });

  it('keeps a memory link inside its workspace, and a delete nulls only the link', async () => {
    const memory = (caller: Caller, supersedesId: string | null = null) => admin.$client`
      insert into memories (workspace_id, text_enc, author_principal_id, dedupe_key, supersedes_id)
      values (${caller.workspaceId}, '\\x00', ${caller.principalId}, ${randomUUID()}, ${supersedesId})
      returning id`;
    const [old] = await memory(b);
    expect((await pgError(memory(a, old?.id))).code).toBe('23503');
    const [next] = await memory(b, old?.id);
    await admin.$client`delete from memories where id = ${old?.id}`;
    const [row] = await admin.$client`
      select workspace_id, supersedes_id from memories where id = ${next?.id}`;
    expect({ ...row }).toEqual({ workspace_id: b.workspaceId, supersedes_id: null });
  });

  it('cannot update or delete another workspace rows', async () => {
    const updated = await withPrincipal(app, a, (tx) =>
      tx.update(nodes).set({ name: 'hijacked' }).where(eq(nodes.path, 'b-notes')).returning(),
    );
    const deleted = await withPrincipal(app, a, (tx) =>
      tx.delete(nodes).where(eq(nodes.path, 'b-notes')).returning(),
    );
    expect([updated, deleted]).toEqual([[], []]);
  });

  it('holds for the worker role through withWorkspaceWorker', async () => {
    const seen = await withWorkspaceWorker(worker, b.workspaceId, (tx) => tx.select().from(nodes));
    expect(seen.map((row) => row.path)).toEqual(['b-notes']);
  });

  it('raises when no workspace is set, and does not leak the setting to the next query', async () => {
    await withPrincipal(app, a, (tx) => tx.select().from(nodes));
    const [setting] = await app.$client`select current_setting('app.workspace_id', true) as value`;
    expect(setting?.value ?? '').toBe('');
    const error = await pgError(app.$client`select count(*) from nodes`);
    expect({ code: error.code, message: error.message }).toEqual({
      code: 'OB001',
      message: 'app.workspace_id is not set',
    });
  });
});

describe('the global tables', () => {
  it('show the caller its own principal, workspace and co-members only', async () => {
    const seen = await withPrincipal(app, a, async (tx) => ({
      principals: await tx.select().from(principals),
      workspaces: await tx.select().from(workspaces),
    }));
    expect(seen.principals.map((row) => row.email)).toEqual(['a@test']);
    expect(seen.workspaces.map((row) => row.slug)).toEqual(['a']);
  });

  it('show a person in two workspaces both outside a workspace, and only the current one inside', async () => {
    await admin.$client`
      insert into workspace_members (workspace_id, principal_id, role)
      values (${b.workspaceId}, ${a.principalId}, 'viewer')`;
    try {
      const seen = await withUser(app, a, async (tx) => ({
        principals: await tx.select().from(principals),
        workspaces: await tx.select().from(workspaces).orderBy(workspaces.slug),
        // Hardening 17: as withPrincipal does, so access.change records the request, not 'sql'.
        requestId: (
          await tx.execute<{ value: string }>(
            sql`select current_setting('app.request_id', true) as value`,
          )
        )[0]?.value,
      }));
      expect(seen.principals.map((row) => row.email)).toEqual(['a@test']);
      expect(seen.workspaces.map((row) => row.slug)).toEqual(['a', 'b']);
      expect(seen.requestId).toBe(a.requestId);
      const inA = await withPrincipal(app, a, (tx) => tx.select().from(workspaces));
      const inB = await withPrincipal(app, { ...a, workspaceId: b.workspaceId }, (tx) =>
        tx.select().from(workspaces),
      );
      expect([inA.map((row) => row.slug), inB.map((row) => row.slug)]).toEqual([['a'], ['b']]);
    } finally {
      await admin.$client`
        delete from workspace_members where workspace_id = ${b.workspaceId} and principal_id = ${a.principalId}`;
    }
  });

  it('show an agent its own workspace only', async () => {
    const [agent] = await admin.$client`
      insert into principals (kind, display_name, workspace_id, owner_kind)
      values ('agent', 'bot', ${a.workspaceId}, 'workspace') returning id`;
    const seen = await withUser(app, { principalId: agent?.id, requestId: randomUUID() }, (tx) =>
      tx.select().from(workspaces),
    );
    expect(seen.map((row) => row.slug)).toEqual(['a']);
  });

  it('cannot be written by onebrain_app', async () => {
    await expect(
      withPrincipal(app, a, (tx) =>
        tx.insert(principals).values({ kind: 'user', displayName: 'x' }),
      ),
    ).rejects.toThrow();
  });

  it('free a deleted agent name for a new agent', async () => {
    const agent = (name: string) => admin.$client`
      insert into principals (kind, display_name, workspace_id, owner_kind)
      values ('agent', ${name}, ${b.workspaceId}, 'workspace') returning id`;
    const [first] = await agent('ci-bot');
    expect((await pgError(agent('ci-bot'))).code).toBe('23505');
    await admin.$client`update principals set deleted_at = now() where id = ${first?.id}`;
    await expect(agent('ci-bot')).resolves.toHaveLength(1);
  });
});

describe('workspace keys', () => {
  it('cannot be changed or removed by either app role', async () => {
    const asApp = await pgError(
      withPrincipal(app, a, (tx) => tx.update(workspaceKeys).set({ state: 'active' })),
    );
    const asWorker = await pgError(
      withWorkspaceWorker(worker, a.workspaceId, (tx) =>
        tx.update(workspaceKeys).set({ state: 'active' }),
      ),
    );
    const deleted = await pgError(withPrincipal(app, a, (tx) => tx.delete(workspaceKeys)));
    expect([asApp.code, asWorker.code, deleted.code]).toEqual(['42501', '42501', '42501']);
  });

  it('can be read by the app role, for its own workspace only', async () => {
    const seen = await withPrincipal(app, a, (tx) => tx.select().from(workspaceKeys));
    expect(seen.map((row) => row.workspaceId)).toEqual([a.workspaceId]);
  });
});

describe('the app roles', () => {
  it('cannot become the owner', async () => {
    const client = postgres(database.appUrl, { max: 1, onnotice: () => {} });
    try {
      await expect(client`set role onebrain_owner`).rejects.toThrow(/permission denied/);
      await client`reset role`;
      const [who] = await client`select current_user as name`;
      expect(who?.name).toBe('onebrain_app');
    } finally {
      await client.end({ timeout: 5 });
    }
  });

  it('cannot create a temporary table to stand in for principals or audit_events', async () => {
    for (const db of [app, worker]) {
      for (const table of ['principals', 'audit_events']) {
        const error = await pgError(
          db.execute(sql.raw(`create temporary table ${table} (id uuid)`)),
        );
        expect(error.code).toBe('42501');
      }
    }
  });

  it('can call no function in public that was not granted to it by name', async () => {
    const open = await admin.$client`
      select p.proname from pg_proc p
      where p.pronamespace = 'public'::regnamespace
        and p.proowner = 'onebrain_owner'::regrole
        and has_function_privilege('public', p.oid, 'execute')`;
    expect(open.map((row) => row.proname)).toEqual([]);
  });
});
