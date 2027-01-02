// DEV-32612: who reads a source while the workspace has an access rule (sql/374-access-sources.sql).
// A captured session holds everything that was said in it, also what a rule hides, so one in a shared
// folder shows to the person it was captured for and the admins, and one that holds a memory's exact
// text to that person alone. With no active rule the folder decides, as it always did.
import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { type Caller, type Db, type Tx, withLoop, withPrincipal } from '../src/index.ts';
import { createTestDatabase, type TestDatabase } from '../src/testing.ts';
import { seed } from './helpers.ts';

const KINDS = ['session', 'upload', 'agent_save', 'import'] as const;
type Kind = (typeof KINDS)[number];

let database: TestDatabase;
let admin: Db;
let app: Db;
let boss: Caller; // the workspace's admin
let alice: Caller;
let bob: Caller;
let alicesAgent: Caller; // acts for Alice
let bossAgent: Caller; // the admin's agent: it acts for an admin and is none itself
let memberAgent: Caller; // an agent somebody made an admin member by hand
let helper: Caller; // the workspace's own agent: it acts for itself
let team: string; // everyone reads and writes it
let closed: string; // a restricted folder: the admin and the agents with an admin's access
let everyone: Record<string, Caller>;

const one = async (query: PromiseLike<Iterable<unknown>>) =>
  ([...(await query)][0] as { id: string }).id;
const as = <T>(caller: Caller, run: (tx: Tx) => Promise<T>) => withPrincipal(app, caller, run);

const source = (
  kind: Kind,
  capturedBy: string | null,
  place: { folder?: string; owner?: string } = { folder: team },
) =>
  one(admin.$client`
    insert into source_items (workspace_id, kind, folder_node_id, owner_principal_id, captured_by,
                              content_enc, content_hash)
    values (${boss.workspaceId}, ${kind}, ${place.folder ?? null}, ${place.owner ?? null},
            ${capturedBy}, '\\x00', ${randomUUID()})
    returning id`);
/** The ids of `ids` that a caller's own transaction selects. */
const readable = (caller: Caller, ids: string[]) =>
  as(caller, async (tx) =>
    (
      await tx.execute<{ id: string }>(
        sql`select id from source_items where id = any (${`{${ids.join(',')}}`}::uuid[])`,
      )
    ).map((row) => row.id),
  );
/** Who of the seven reads the source. */
const readers = async (id: string) => {
  const names: string[] = [];
  for (const [name, caller] of Object.entries(everyone)) {
    if ((await readable(caller, [id])).length === 1) names.push(name);
  }
  return names;
};
/** Runs `run` while the workspace has one active rule, which admits nobody, and removes it after. */
const underARule = async <T>(run: () => Promise<T>): Promise<T> => {
  const id = await one(admin.$client`
    insert into access_rules (workspace_id, sentence_enc, created_by, state)
    values (${boss.workspaceId}, '\\x00', ${boss.principalId}, 'active') returning id`);
  try {
    return await run();
  } finally {
    await admin.$client`update access_rules set state = 'removed' where id = ${id}`;
  }
};
const EVERYONE = ['boss', 'alice', 'bob', 'alicesAgent', 'bossAgent', 'memberAgent', 'helper'];

beforeAll(async () => {
  database = await createTestDatabase();
  admin = database.connect('admin');
  app = database.connect('app');
  boss = await seed(admin, 'boss');
  const ws = boss.workspaceId;
  const person = async (name: string): Promise<Caller> => {
    const id = await one(admin.$client`
      insert into principals (kind, display_name, email) values ('user', ${name}, ${`${name}@test`})
      returning id`);
    await admin.$client`
      insert into workspace_members (workspace_id, principal_id, role) values (${ws}, ${id}, 'editor')`;
    return { ...boss, principalId: id, actsAs: id, role: 'editor', displayName: name };
  };
  const agent = async (name: string, owner: Caller | null): Promise<Caller> => {
    const ownerId = owner?.principalId ?? null;
    const id = await one(admin.$client`
      insert into principals (kind, display_name, workspace_id, owner_kind, owner_principal_id)
      values ('agent', ${name}, ${ws}, ${owner ? 'user' : 'workspace'}, ${ownerId}) returning id`);
    return {
      ...(owner ?? boss),
      kind: 'agent',
      principalId: id,
      ownerPrincipalId: ownerId,
      actsAs: ownerId ?? id,
      role: owner ? owner.role : null,
    };
  };
  const folder = (path: string, access: 'open' | 'restricted') =>
    one(admin.$client`
      insert into nodes (workspace_id, kind, name, path, owner_principal_id, visibility, access)
      values (${ws}, 'folder', ${path}, ${path}, ${boss.principalId}, 'workspace', ${access})
      returning id`);
  alice = await person('alice');
  bob = await person('bob');
  alicesAgent = await agent('alices', alice);
  bossAgent = await agent('bosses', boss);
  memberAgent = await agent('member', null);
  helper = await agent('helper', null);
  team = await folder('team', 'open');
  closed = await folder('closed', 'restricted');
  await admin.$client`
    insert into workspace_members (workspace_id, principal_id, role)
    values (${ws}, ${memberAgent.principalId}, 'admin')`;
  for (const { principalId } of [memberAgent, helper]) {
    await admin.$client`
      insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role, created_by)
      values (${ws}, ${team}, 'principal', ${principalId}, 'edit', ${boss.principalId})`;
  }
  await admin.$client`
    insert into workspace_keys (workspace_id, wrapped_key, key_ref) values (${ws}, '\\x00', 'test')`;
  await as(boss, (tx) => tx.execute(sql`select ensure_loop_agent()`));
  everyone = { boss, alice, bob, alicesAgent, bossAgent, memberAgent, helper };
});
afterAll(() => database?.drop());

describe('a source in a shared folder', () => {
  it('shows a session and an upload to their person and the admins, and a save to its person alone', async () => {
    for (const kind of KINDS) {
      const id = await source(kind, alice.actsAs);
      expect(await readers(id), `${kind}, no rule`).toEqual(EVERYONE);
      const admins = kind === 'session' || kind === 'upload' ? ['boss'] : [];
      expect(await underARule(() => readers(id)), `${kind}, a rule`).toEqual([
        ...admins,
        'alice',
        'alicesAgent',
      ]);
      expect(await readers(id), `${kind}, the rule removed`).toEqual(EVERYONE);
    }
  });

  it("shows one captured for nobody known to the admins, and a save's text to nobody", async () => {
    for (const kind of KINDS) {
      const id = await source(kind, null);
      const admins = kind === 'session' || kind === 'upload' ? ['boss'] : [];
      expect(await underARule(() => readers(id)), kind).toEqual(admins);
      expect(await readers(id), kind).toEqual(EVERYONE);
    }
  });

  it("is a workspace agent's own when the agent captured it", async () => {
    const id = await source('session', helper.actsAs);
    expect(await underARule(() => readers(id))).toEqual(['boss', 'helper']);
  });

  it('never opens a folder its person may not read', async () => {
    const id = await source('session', alice.actsAs, { folder: closed });
    expect(await readers(id)).toEqual(['boss', 'bossAgent', 'memberAgent']);
    expect(await underARule(() => readers(id))).toEqual(['boss']);
  });

  it('hides nothing for a draft or a removed rule, or a rule of another workspace', async () => {
    const other = await seed(admin, 'other');
    const id = await source('session', alice.actsAs);
    for (const [ws, state] of [
      [boss.workspaceId, 'draft'],
      [boss.workspaceId, 'removed'],
      [other.workspaceId, 'active'],
    ]) {
      await admin.$client`
        insert into access_rules (workspace_id, sentence_enc, created_by, state)
        values (${ws as string}, '\\x00', ${boss.principalId}, ${state as string})`;
    }
    expect(await readers(id)).toEqual(EVERYONE);
  });
});

// DEV-32676 (sql/377-agent-person-keys.sql).
describe("a team agent's source and the agent's person", () => {
  const give = (to: Caller | null) =>
    admin.$client`
      update principals set person_principal_id = ${to?.principalId ?? null}
       where id = ${helper.principalId}`;
  afterEach(async () => {
    await give(null);
  });

  it('shows a session to them and the agents that act for them, while they are its person', async () => {
    const id = await source('session', helper.actsAs);
    await underARule(async () => {
      expect(await readers(id)).toEqual(['boss', 'helper']);
      await give(alice);
      expect(await readers(id)).toEqual(['boss', 'alice', 'alicesAgent', 'helper']);
      await give(null);
      expect(await readers(id)).toEqual(['boss', 'helper']);
    });
  });

  it('keeps an upload and the exact text of a save from them, which a rule may hide', async () => {
    await give(alice);
    for (const kind of ['upload', 'agent_save', 'import'] as const) {
      const id = await source(kind, helper.actsAs);
      const admins = kind === 'upload' ? ['boss'] : [];
      expect(await underARule(() => readers(id)), kind).toEqual([...admins, 'helper']);
      expect(await readers(id), `${kind}, no rule`).toEqual(EVERYONE);
    }
  });

  it('opens no folder they may not read, and shows the agent nothing of theirs', async () => {
    await give(alice);
    const hidden = await source('session', helper.actsAs, { folder: closed });
    expect(await underARule(() => readers(hidden))).toEqual(['boss']);
    const hers = await source('session', alice.actsAs);
    expect(await underARule(() => readers(hers))).toEqual(['boss', 'alice', 'alicesAgent']);
  });

  it('reads the keys once per statement, not once per source', async () => {
    const plan = await as(alice, async (tx) => {
      const rows = await tx.execute<{ 'QUERY PLAN': string }>(
        sql`explain (costs off) select id from source_items`,
      );
      return rows.map((row) => row['QUERY PLAN']).join('\n');
    });
    expect(plan).toMatch(/captured_by = ANY \(\(InitPlan/);
    expect(plan).not.toContain('readable_access_keys()');
  });
});

describe('a private source', () => {
  it("stays its owner's, with a rule and without", async () => {
    const id = await source('session', null, { owner: alice.principalId });
    expect(await readers(id)).toEqual(['alice', 'alicesAgent']);
    expect(await underARule(() => readers(id))).toEqual(['alice', 'alicesAgent']);
  });
});

describe('writing under a rule', () => {
  const insert = (caller: Caller, capturedBy: string | null) =>
    as(caller, async (tx) => {
      const [made] = await tx.execute<{ id: string }>(sql`
        insert into source_items (workspace_id, kind, folder_node_id, captured_by, content_enc,
                                  content_hash)
        values (${boss.workspaceId}, 'session', ${team}, ${capturedBy}, '\\x00', ${randomUUID()})
        returning id`);
      return made?.id;
    });

  it('stores and answers the person their own source', async () => {
    await underARule(async () => {
      for (const caller of [alice, alicesAgent, helper]) {
        expect(await insert(caller, caller.actsAs)).toEqual(expect.any(String));
      }
    });
  });

  it("changes nobody else's source", async () => {
    const id = await source('session', alice.actsAs);
    const clear = (caller: Caller) =>
      as(caller, (tx) =>
        tx.execute(sql`update source_items set captured_by = null where id = ${id} returning id`),
      );
    await underARule(async () => expect(await clear(bob)).toHaveLength(0));
    const [row] = await admin.$client`select captured_by from source_items where id = ${id}`;
    expect(row?.captured_by).toBe(alice.principalId);
  });
});

describe('the loop', () => {
  it('reads every source of its workspace, as before', async () => {
    const ids = [await source('session', alice.actsAs), await source('import', null)];
    const loop = database.connect('loop');
    const read = () =>
      withLoop(loop, boss.workspaceId, (tx) =>
        tx.execute(
          sql`select id from source_items where id = any (${`{${ids.join(',')}}`}::uuid[])`,
        ),
      );
    expect(await read()).toHaveLength(2);
    expect(await underARule(read)).toHaveLength(2);
  });
});

describe('loop_sources_read', () => {
  it('counts for each caller the sources they can list, with a rule and without', async () => {
    await admin.$client`delete from source_items`;
    for (const kind of KINDS) {
      for (const by of [alice.actsAs, bob.actsAs, helper.actsAs, null]) await source(kind, by);
    }
    await source('session', alice.actsAs, { folder: closed });
    await source('session', null, { owner: bob.principalId });
    await admin.$client`
      insert into extractions (workspace_id, source_item_id, state)
      select workspace_id, id, 'done' from source_items`;
    const counts = () =>
      Promise.all(
        Object.entries(everyone).map(([name, caller]) =>
          as(caller, async (tx) => {
            const [row] = await tx.execute<{ listed: number; counted: number }>(sql`
              select (select count(*)::int from source_items) as listed,
                     (select coalesce(sum(sources), 0)::int
                        from loop_sources_read(now() - interval '2 days', 'UTC')) as counted`);
            expect(row?.counted, name).toBe(row?.listed);
            return [name, row?.counted] as const;
          }),
        ),
      ).then(Object.fromEntries);
    const open = {
      boss: 17,
      alice: 16,
      bob: 17,
      alicesAgent: 16,
      bossAgent: 17,
      memberAgent: 17,
      helper: 16,
    };
    expect(await counts()).toEqual(open);
    expect(await underARule(counts)).toEqual({
      boss: 9, // the eight sessions and uploads of the open folder, and the one in the closed one
      alice: 4,
      bob: 5,
      alicesAgent: 4,
      bossAgent: 0,
      memberAgent: 0,
      helper: 4,
    });
    expect(await counts()).toEqual(open);
    // The helper's session is its person's too, and none of its other sources.
    await admin.$client`
      update principals set person_principal_id = ${bob.principalId}
       where id = ${helper.principalId}`;
    expect(await underARule(counts)).toMatchObject({ alice: 4, bob: 6, helper: 4 });
    expect(await counts()).toEqual(open);
  });
});
