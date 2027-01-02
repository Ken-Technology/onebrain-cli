// DEV-32585: the tables of the access rules and of the one-time links, at the database level
// (sql/370-memory-only-tables.sql). Who reads and writes each one, whatever the query: a rule's
// sentence says that something is hidden, so only a person who is an admin reads one, and a
// memory's row shows only to whoever reads the memory. Nothing uses the tables yet.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { type SQL, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  accessRules,
  type Caller,
  type Db,
  type Tx,
  withLoop,
  withPrincipal,
  withWorkspaceWorker,
} from '../src/index.ts';
import { createTestDatabase, type TestDatabase } from '../src/testing.ts';
import { seed } from './helpers.ts';

const DENIED = '42501';
const TABLES = ['access_rules', 'memory_access', 'access_rule_hits', 'invites'] as const;
type Table = (typeof TABLES)[number];

let database: TestDatabase;
let admin: Db;
let app: Db;
let worker: Db;
let loop: Db;
let a: Caller; // the admin of workspace a, a person
let alice: Caller; // an editor of a
let bob: Caller; // another editor of a
let agent: Caller; // an agent key that acts for a's admin
let b: Caller; // the admin of another workspace
let shared: string; // a memory in a folder everyone in a reads
let secret: string; // a memory in Alice's private place

const outcome = async (run: Promise<unknown>) => {
  try {
    await run;
    return 'ok';
  } catch (error) {
    const cause = (error as { cause?: { code?: string } }).cause ?? (error as { code?: string });
    return cause.code;
  }
};
const as = <T>(caller: Caller, run: (tx: Tx) => Promise<T>) => withPrincipal(app, caller, run);

/** How many rows of a table the caller reads. */
const seen = (caller: Caller, table: Table) =>
  as(caller, async (tx) => (await tx.execute(sql.raw(`select 1 from ${table}`))).length);
/** How many rows of a table a workspace has, read as the superuser. */
const count = async (table: Table, workspaceId: string) => {
  const [row] = await admin.$client`
    select count(*)::int as n from ${admin.$client(table)} where workspace_id = ${workspaceId}`;
  return row?.n as number;
};

const member = async (name: string): Promise<Caller> => {
  const [user] = await admin.$client`
    insert into principals (kind, display_name, email)
    values ('user', ${name}, ${`${name}@test`}) returning id`;
  await admin.$client`
    insert into workspace_members (workspace_id, principal_id, role)
    values (${a.workspaceId}, ${user?.id}, 'editor')`;
  return { ...a, principalId: user?.id, actsAs: user?.id, role: 'editor', displayName: name };
};
const memory = async (of: Caller, place: { folder?: string; owner?: string }) => {
  const [row] = await admin.$client`
    insert into memories (workspace_id, folder_node_id, owner_principal_id, text_enc,
                          author_principal_id, dedupe_key)
    values (${of.workspaceId}, ${place.folder ?? null}, ${place.owner ?? null}, '\\x00',
            ${of.principalId}, ${randomUUID()})
    returning id`;
  return row?.id as string;
};
const folder = async (of: Caller) => {
  const [row] = await admin.$client`
    insert into nodes (workspace_id, kind, name, path, owner_principal_id)
    values (${of.workspaceId}, 'folder', 'team', 'team', ${of.principalId}) returning id`;
  return row?.id as string;
};
/** A rule, its verdict on one memory, that memory's row and a link, written as the superuser. */
const fill = async (of: Caller, memoryId: string) => {
  const [rule] = await admin.$client`
    insert into access_rules (workspace_id, sentence_enc, created_by)
    values (${of.workspaceId}, '\\x00', ${of.principalId}) returning id`;
  await admin.$client`
    insert into access_rule_hits (rule_id, memory_id, workspace_id, rule_version, covered)
    values (${rule?.id}, ${memoryId}, ${of.workspaceId}, 1, true)`;
  await admin.$client`
    insert into memory_access (memory_id, workspace_id, state)
    values (${memoryId}, ${of.workspaceId}, 'pending')`;
  await admin.$client`
    insert into invites (workspace_id, principal_id, kind, secret_hash, expires_at)
    values (${of.workspaceId}, ${of.principalId}, 'connect', ${randomUUID()}, now() + interval '1 day')`;
};

beforeAll(async () => {
  database = await createTestDatabase();
  admin = database.connect('admin');
  app = database.connect('app');
  worker = database.connect('worker');
  loop = database.connect('loop');
  a = await seed(admin, 'a');
  b = await seed(admin, 'b');
  alice = await member('alice');
  bob = await member('bob');
  const [key] = await admin.$client`
    insert into principals (kind, display_name, workspace_id, owner_kind, owner_principal_id)
    values ('agent', 'bot', ${a.workspaceId}, 'user', ${a.principalId}) returning id`;
  agent = { ...a, kind: 'agent', principalId: key?.id, ownerPrincipalId: a.principalId };
  shared = await memory(a, { folder: await folder(a) });
  secret = await memory(alice, { owner: alice.principalId });
  await fill(a, shared);
});

afterAll(async () => {
  await database?.drop();
});

describe('memories.access_keys', () => {
  it('is a nullable uuid[] with no default, no constraint and no index', async () => {
    const [column] = await admin.$client`
      select format_type(t.atttypid, t.atttypmod) as type, t.attnotnull as required,
             t.atthasdef as defaulted,
             (select count(*)::int from pg_constraint c
               where c.conrelid = t.attrelid and t.attnum = any (c.conkey)) as constraints,
             (select count(*)::int from pg_index i
               where i.indrelid = t.attrelid and t.attnum = any (i.indkey)) as indexes
        from pg_attribute t
       where t.attrelid = 'memories'::regclass and t.attname = 'access_keys'`;
    expect({ ...column }).toEqual({
      type: 'uuid[]',
      required: false,
      defaulted: false,
      constraints: 0,
      indexes: 0,
    });
  });
});

describe('access_rules', () => {
  const add = (caller: Caller) =>
    as(caller, (tx) =>
      tx
        .insert(accessRules)
        .values({
          workspaceId: a.workspaceId,
          sentenceEnc: Buffer.from([1]),
          principalIds: [alice.principalId],
          createdBy: caller.principalId,
        })
        .returning(),
    );

  it('lets an admin who is a person add, read and change a rule, and delete none', async () => {
    const [rule] = await add(a);
    expect(rule).toMatchObject({
      version: 1,
      state: 'draft',
      principalIds: [alice.principalId],
      groupIds: [],
      activatedAt: null,
    });
    expect(await seen(a, 'access_rules')).toBe(2); // this one and the one beforeAll wrote
    const changed = await as(a, (tx) =>
      tx.execute(
        sql`update access_rules set state = 'removed' where id = ${rule?.id} returning id`,
      ),
    );
    expect(changed).toHaveLength(1);
    expect(await outcome(as(a, (tx) => tx.execute(sql`delete from access_rules`)))).toBe(DENIED);
  });

  it('shows no rule to a member or an agent key, and lets neither write one', async () => {
    for (const who of [alice, agent]) {
      expect(await seen(who, 'access_rules')).toBe(0);
      expect(await outcome(add(who))).toBe(DENIED);
      const changed = await as(who, (tx) =>
        tx.execute(sql`update access_rules set state = 'removed' returning id`),
      );
      expect(changed).toHaveLength(0);
    }
  });

  it('shows none to an agent that was made an admin member either: only to a person', async () => {
    // No code adds an agent as a member, and no constraint stops it. is_admin_person() would pass it.
    await admin.$client`
      insert into workspace_members (workspace_id, principal_id, role)
      values (${a.workspaceId}, ${agent.principalId}, 'admin')`;
    try {
      expect(await seen(agent, 'access_rules')).toBe(0);
      expect(await outcome(add(agent))).toBe(DENIED);
    } finally {
      await admin.$client`
        delete from workspace_members where principal_id = ${agent.principalId}`;
    }
  });

  it('refuses an id that somebody holds as a key, and keeps id and workspace for good', async () => {
    // A rule's id is a key beside people's ids: as Alice's, the admin's own rule would open what
    // waits for Alice, and as the nil uuid, once removed, what waits for nobody known.
    const insert = (id: string, state = 'active') =>
      outcome(
        as(a, (tx) =>
          tx.execute(sql`
            insert into access_rules (id, workspace_id, sentence_enc, state, principal_ids, created_by)
            values (${id}::uuid, ${a.workspaceId}::uuid, '\\x00', ${state},
                    array[${a.principalId}]::uuid[], ${a.principalId}::uuid)`),
        ),
      );
    const nil = '00000000-0000-0000-0000-000000000000';
    // b's admin is a principal a's admin cannot see: refused all the same.
    for (const id of [nil, alice.principalId, agent.principalId, b.principalId]) {
      expect(await insert(id), id).toBe(DENIED);
      expect(await insert(id, 'removed'), id).toBe(DENIED);
    }
    const id = randomUUID();
    expect(await insert(id)).toBe('ok');
    for (const change of [
      sql`id = ${alice.principalId}::uuid`,
      sql`id = ${nil}::uuid`,
      sql`id = ${randomUUID()}::uuid`,
      sql`workspace_id = ${b.workspaceId}::uuid`,
    ]) {
      const run = (tx: Tx) => tx.execute(sql`update access_rules set ${change} where id = ${id}`);
      expect(await outcome(as(a, run))).toBe(DENIED);
      // Whoever writes it: the superuser too.
      expect(
        await outcome(admin.execute(sql`update access_rules set ${change} where id = ${id}`)),
      ).toBe(DENIED);
    }
    // Written back as they are, with everything else free: by the owner, as the API role may write
    // neither of the two (the test below).
    const kept = await admin.execute(sql`
      update access_rules set id = id, workspace_id = workspace_id, state = 'removed',
             version = 2, principal_ids = '{}' where id = ${id} returning id`);
    expect(kept).toHaveLength(1);
    await admin.$client`delete from access_rules where id = ${id}`;
  });

  it('lets an admin write what their routes change of a rule, and never that it is applied', async () => {
    const mayWrite = () =>
      admin.$client`
        select t.attname as name from pg_attribute t
         where t.attrelid = 'access_rules'::regclass and t.attnum > 0 and not t.attisdropped
           and has_column_privilege('onebrain_app', t.attrelid, t.attnum, 'update')
         order by 1`.then((rows) => rows.map((row) => row.name));
    const theirs = [
      'activated_at',
      'group_ids',
      'preview_started_at',
      'previewed_at',
      'principal_ids',
      'removed_at',
      'sampled_from',
      'state',
      'walk_after',
      'walked_at',
    ];
    expect(await mayWrite()).toEqual(theirs);
    const [rule] = await add(a);
    const set = (change: SQL) =>
      outcome(
        as(a, (tx) => tx.execute(sql`update access_rules set ${change} where id = ${rule?.id}`)),
      );
    for (const change of [
      sql`applied_at = now()`,
      sql`preview_distance = 2`,
      sql`embedder_failed_at = now()`,
      sql`sentence_enc = '\\x01'`,
      sql`version = 2`,
      sql`replaces_id = ${rule?.id}`,
      // One of theirs beside it changes nothing about that.
      sql`state = 'active', applied_at = now()`,
    ]) {
      expect(await set(change)).toBe(DENIED);
    }
    expect(await set(sql`previewed_at = null, walk_after = null, walked_at = null`)).toBe('ok');

    // Over the grant on the whole table that a server has from before, and a second time.
    await admin.$client`grant update on access_rules to onebrain_app`;
    expect((await mayWrite()).length).toBeGreaterThan(theirs.length);
    const file = readFileSync(
      new URL('../sql/370-memory-only-tables.sql', import.meta.url),
      'utf8',
    );
    for (let run = 0; run < 2; run += 1) {
      await admin.$client.begin((step) => step.unsafe(file));
      expect(await mayWrite()).toEqual(theirs);
    }
    await admin.$client`delete from access_rules where id = ${rule?.id as string}`;
  });

  it('takes only the states, kinds and references the schema names', async () => {
    const wrong = (statement: Promise<unknown>) => outcome(statement);
    expect(await wrong(admin.$client`update access_rules set state = 'paused'`)).toBe('23514');
    expect(await wrong(admin.$client`update memory_access set state = 'open'`)).toBe('23514');
    expect(await wrong(admin.$client`update invites set kind = 'login'`)).toBe('23514');
    // A row never points at a memory of another workspace.
    expect(
      await wrong(admin.$client`
        insert into memory_access (memory_id, workspace_id, state)
        values (${secret}, ${b.workspaceId}, 'pending')`),
    ).toBe('23503');
  });
});

describe('memory_access', () => {
  it('shows a row only to whoever reads the memory, and lets the API role write none', async () => {
    const rows = (caller: Caller, memoryId: string) =>
      as(caller, async (tx) => {
        const found = await tx.execute(
          sql`select 1 from memory_access where memory_id = ${memoryId}`,
        );
        return found.length;
      });
    await admin.$client`
      insert into memory_access (memory_id, workspace_id, person_id, state)
      values (${secret}, ${a.workspaceId}, ${alice.principalId}, 'unsure')`;
    expect(await rows(alice, secret)).toBe(1);
    expect(await rows(bob, secret)).toBe(0);
    expect(await rows(a, secret)).toBe(0); // the admin does not read Alice's private place either
    expect(await rows(alice, shared)).toBe(1);
    expect(await rows(bob, shared)).toBe(1);
    expect(
      await outcome(as(alice, (tx) => tx.execute(sql`update memory_access set state = 'ruled'`))),
    ).toBe(DENIED);
  });
});

describe('memory_access under the loop', () => {
  it('counts its attempts, and writes nothing else of a row', async () => {
    await as(a, (tx) => tx.execute(sql`select ensure_loop_agent()`));
    await admin.$client`
      insert into workspace_keys (workspace_id, wrapped_key, key_ref)
      values (${a.workspaceId}, '\\x00', 'test')`;
    const inLoop = (statement: string) =>
      outcome(withLoop(loop, a.workspaceId, (tx) => tx.execute(sql.raw(statement))));
    // The queue's own moves: take a row that nobody else holds, and count the try.
    const where = `where memory_id = '${shared}'`;
    expect(await inLoop(`select 1 from memory_access ${where} for update skip locked`)).toBe('ok');
    expect(await inLoop(`update memory_access set attempts = attempts + 1 ${where}`)).toBe('ok');
    const [row] = await admin.$client`select * from memory_access where memory_id = ${shared}`;
    expect(row).toMatchObject({ attempts: 1, state: 'pending', person_id: null });
    // A row by hand could freeze a waiting memory as overruled, or name whoever may see it.
    const fresh = await memory(a, { owner: a.principalId });
    for (const statement of [
      `update memory_access set state = 'overruled' ${where}`,
      `update memory_access set person_id = '${bob.principalId}' ${where}`,
      `update memory_access set rule_ids = '{}', overruled_rules = '{}' ${where}`,
      `update memory_access set attempts = 0, decided_by = null, decided_at = null ${where}`,
      `insert into memory_access (memory_id, workspace_id, state)
         values ('${fresh}', '${a.workspaceId}', 'pending')`,
      `delete from memory_access ${where}`,
    ]) {
      expect(await inLoop(statement), statement).toBe(DENIED);
    }
  });
});

describe('access_rule_hits', () => {
  it('shows the verdicts to an admin alone, and lets the API role write none', async () => {
    expect(await seen(a, 'access_rule_hits')).toBe(1);
    expect(await seen(alice, 'access_rule_hits')).toBe(0);
    expect(await seen(agent, 'access_rule_hits')).toBe(0);
    const add = as(a, (tx) =>
      tx.execute(sql`
        insert into access_rule_hits (rule_id, memory_id, workspace_id, rule_version, covered)
        select id, ${secret}::uuid, workspace_id, 1, true from access_rules limit 1`),
    );
    expect(await outcome(add)).toBe(DENIED);
  });
});

describe('invites', () => {
  it('refuses the API role any read, an admin too', async () => {
    for (const who of [a, alice, agent]) {
      expect(await outcome(seen(who, 'invites'))).toBe(DENIED);
    }
  });
});

describe('all four tables', () => {
  it('give each role only the commands it needs', async () => {
    const rows = await admin.$client`
      select r.rolname || ' ' || t.name as who,
             (select coalesce(string_agg(x.p, ',' order by x.at), 'none')
                from unnest(array['select', 'insert', 'update', 'delete', 'truncate'])
                     with ordinality x(p, at)
               where has_table_privilege(r.oid, t.name, x.p)) as may
        from pg_roles r cross join unnest(${[...TABLES]}::text[]) t(name)
       where r.rolname in ('onebrain_app', 'onebrain_loop', 'onebrain_worker')`;
    expect(Object.fromEntries(rows.map((row) => [row.who, row.may]))).toEqual({
      'onebrain_app access_rules': 'select,insert', // and an update of some columns, above
      'onebrain_app memory_access': 'select',
      'onebrain_app access_rule_hits': 'select',
      'onebrain_app invites': 'none',
      'onebrain_loop access_rules': 'select',
      'onebrain_loop memory_access': 'select', // and a column update of attempts, below
      'onebrain_loop access_rule_hits': 'select,insert,update,delete',
      'onebrain_loop invites': 'none',
      'onebrain_worker access_rules': 'select',
      'onebrain_worker memory_access': 'select',
      'onebrain_worker access_rule_hits': 'select',
      'onebrain_worker invites': 'none',
    });
    const columns = await admin.$client`
      select a.attname as name from pg_attribute a
       where a.attrelid = 'memory_access'::regclass and a.attnum > 0 and not a.attisdropped
         and has_column_privilege('onebrain_loop', a.attrelid, a.attnum, 'insert, update')`;
    expect(columns.map((column) => column.name)).toEqual(['attempts']);
  });

  it("show another workspace's caller and jobs nothing", async () => {
    const jobs = (workspaceId: string, table: Table) =>
      withWorkspaceWorker(
        worker,
        workspaceId,
        async (tx) => (await tx.execute(sql.raw(`select 1 from ${table}`))).length,
      );
    for (const table of ['access_rules', 'memory_access', 'access_rule_hits'] as const) {
      expect(await count(table, a.workspaceId), table).toBeGreaterThan(0);
      expect(await seen(b, table), table).toBe(0);
      expect(await jobs(b.workspaceId, table), table).toBe(0);
      expect(await jobs(a.workspaceId, table), table).toBe(await count(table, a.workspaceId));
    }
    expect(await outcome(seen(b, 'invites'))).toBe(DENIED);
    expect(await outcome(jobs(a.workspaceId, 'invites'))).toBe(DENIED);
  });

  it('keep no row of a deleted workspace, through the cascade alone', async () => {
    const c = await seed(admin, 'c');
    await fill(c, await memory(c, { folder: await folder(c) }));
    for (const table of TABLES) expect(await count(table, c.workspaceId), table).toBe(1);
    // delete_workspace_rows (41-lifecycle.sql), which this and the worker's job call.
    await as(c, (tx) => tx.execute(sql`select delete_workspace(${c.workspaceId}::uuid)`));
    for (const table of TABLES) {
      expect(await count(table, c.workspaceId), table).toBe(0);
      expect(await count(table, a.workspaceId), table).toBeGreaterThan(0);
    }
  });
});
