// DEV-32609: memories.access_keys at the database level (sql/371-access-keys.sql). A memory shows only
// to who holds every key on it, whatever the query; a new one in a shared folder waits for its
// decision with the key of whom it came from; and nobody but set_memory_access changes a key.
import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  type Caller,
  chunks,
  type Db,
  type Tx,
  withLoop,
  withPrincipal,
  withWorkspaceWorker,
} from '../src/index.ts';
import { createTestDatabase, type TestDatabase } from '../src/testing.ts';
import { seed } from './helpers.ts';

const DENIED = '42501';
const NOBODY = '00000000-0000-0000-0000-000000000000';

let database: TestDatabase;
let admin: Db;
let app: Db;
let loop: Db;
let worker: Db;
let a: Caller; // the admin of workspace a
let b: Caller; // the admin of workspace b, which has a draft and a removed rule and no active one
let alice: Caller; // Acme and People
let bob: Caller; // Acme
let carol: Caller; // in no group
let bobsAgent: Caller; // acts for Bob
let helper: Caller; // the workspace's own agent: it acts for itself
let team: string; // a folder everyone in a reads and writes
let other: string; // another one
let mine: string; // Alice's me/
let teamB: string;
let acme: string; // the rule that admits the group Acme
let people: string; // the rule that admits the group People
let named: string; // a rule that admits Carol and the helper by name
let removed: string;
let draft: string; // names everyone, and is still a draft
let foreign: string; // an active rule of a third workspace that admits everyone here
let groupAcme: string;
let loopAgent: string; // a's one-brain agent, which writes what the loop saves

type Keys = (string | null)[] | null;
const literal = (keys: Keys) => (keys === null ? null : `{${keys.map(String).join(',')}}`);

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
const one = async (query: PromiseLike<Iterable<unknown>>) =>
  ([...(await query)][0] as { id: string }).id;

const person = async (name: string): Promise<Caller> => {
  const id = await one(admin.$client`
    insert into principals (kind, display_name, email) values ('user', ${name}, ${`${name}@test`})
    returning id`);
  await admin.$client`
    insert into workspace_members (workspace_id, principal_id, role)
    values (${a.workspaceId}, ${id}, 'editor')`;
  return { ...a, principalId: id, actsAs: id, role: 'editor', displayName: name };
};
const group = async (name: string, members: Caller[]) => {
  const id = await one(admin.$client`
    insert into groups (workspace_id, name) values (${a.workspaceId}, ${name}) returning id`);
  for (const member of members) {
    await admin.$client`
      insert into group_members (workspace_id, group_id, principal_id)
      values (${a.workspaceId}, ${id}, ${member.principalId})`;
  }
  return id;
};
const rule = (
  workspaceId: string,
  state: 'draft' | 'active' | 'removed',
  admits: { principals?: string[]; groups?: string[] } = {},
) =>
  one(admin.$client`
    insert into access_rules (workspace_id, sentence_enc, created_by, state, principal_ids, group_ids)
    values (${workspaceId}, '\\x00', ${a.principalId}, ${state},
            ${literal(admits.principals ?? [])}::uuid[], ${literal(admits.groups ?? [])}::uuid[])
    returning id`);
const folder = (of: Caller, path: string, visibility: 'workspace' | 'private' = 'workspace') =>
  one(admin.$client`
    insert into nodes (workspace_id, kind, name, path, owner_principal_id, visibility)
    values (${of.workspaceId}, 'folder', ${path}, ${path}, ${of.principalId}, ${visibility})
    returning id`);
const source = (of: Caller, capturedBy: string | null, owner: string | null = null) =>
  one(admin.$client`
    insert into source_items (workspace_id, kind, folder_node_id, owner_principal_id, captured_by,
                              content_enc, content_hash)
    values (${of.workspaceId}, 'session', ${owner ? null : of === b ? teamB : team}, ${owner},
            ${capturedBy}, '\\x00', ${randomUUID()})
    returning id`);
/** A memory and its chunk, written as the superuser with exactly these keys, by the admin unless said. */
const stored = async (
  keys: Keys,
  folderId = team,
  by: { author?: string; for?: string; source?: string } = {},
) => {
  const id = await one(admin.$client`
    insert into memories (workspace_id, folder_node_id, text_enc, author_principal_id, on_behalf_of,
                          source_item_id, dedupe_key, access_keys)
    values (${a.workspaceId}, ${folderId}, '\\x00', ${by.author ?? a.principalId}, ${by.for ?? null},
            ${by.source ?? null}, ${randomUUID()}, ${literal(keys)}::uuid[])
    returning id`);
  await admin.$client`
    insert into chunks (workspace_id, owner_kind, owner_id, node_id, ordinal, text_enc, search)
    values (${a.workspaceId}, 'memory', ${id}, ${folderId}, 0, '\\x00', to_tsvector('english', 'renewal'))`;
  return id;
};
/** The insert a save makes, as the transaction's role. Answers the new memory's id. */
const insert = async (
  tx: Tx,
  of: Caller,
  row: { folder?: string; owner?: string; source?: string; keys?: Keys },
) => {
  const [made] = await tx.execute<{ id: string }>(sql`
    insert into memories (workspace_id, folder_node_id, owner_principal_id, source_item_id, text_enc,
                          author_principal_id, dedupe_key, access_keys)
    values (${of.workspaceId}, ${row.folder ?? null}, ${row.owner ?? null}, ${row.source ?? null},
            '\\x00'::bytea, ${of.principalId}, ${randomUUID()},
            ${literal(row.keys ?? null)}::uuid[])
    returning id`);
  return made?.id as string;
};
const keysOf = async (id: string): Promise<Keys> => {
  const [row] = await admin.$client`select access_keys from memories where id = ${id}`;
  return row?.access_keys ?? null;
};
/** The memory's memory_access row, or null. */
const noted = async (id: string) => {
  const [row] = await admin.$client`
    select state, person_id as person, rule_ids as rules from memory_access where memory_id = ${id}`;
  return row ? { ...row } : null;
};

const readsMemory = (tx: Tx, id: string) =>
  tx.execute(sql`select 1 from memories where id = ${id}`).then((rows) => rows.length === 1);
const readsChunk = (tx: Tx, id: string) =>
  tx.execute(sql`select 1 from chunks where owner_id = ${id}`).then((rows) => rows.length === 1);
/** Who of the five finds the memory. Its chunk must answer the same for each. */
const seenBy = async (id: string) => {
  const names: string[] = [];
  for (const [name, caller] of Object.entries({ alice, bob, carol, bobsAgent, helper })) {
    const [memory, chunk] = await as(caller, async (tx) => [
      await readsMemory(tx, id),
      await readsChunk(tx, id),
    ]);
    expect(chunk, `${name}: the chunk`).toBe(memory);
    if (memory) names.push(name);
  }
  return names;
};
const EVERYONE = ['alice', 'bob', 'carol', 'bobsAgent', 'helper'];

beforeAll(async () => {
  database = await createTestDatabase();
  admin = database.connect('admin');
  app = database.connect('app');
  loop = database.connect('loop');
  worker = database.connect('worker');
  a = await seed(admin, 'a');
  b = await seed(admin, 'b');
  const c = await seed(admin, 'c');
  alice = await person('alice');
  bob = await person('bob');
  carol = await person('carol');
  const agent = (name: string, owner: string | null) =>
    one(admin.$client`
      insert into principals (kind, display_name, workspace_id, owner_kind, owner_principal_id)
      values ('agent', ${name}, ${a.workspaceId}, ${owner ? 'user' : 'workspace'}, ${owner})
      returning id`);
  bobsAgent = {
    ...bob,
    kind: 'agent',
    principalId: await agent('bobs', bob.principalId),
    ownerPrincipalId: bob.principalId,
  };
  const helperId = await agent('helper', null);
  helper = { ...a, kind: 'agent', principalId: helperId, actsAs: helperId, role: null };
  team = await folder(a, 'team');
  other = await folder(a, 'other');
  mine = await folder(alice, 'me', 'private');
  teamB = await folder(b, 'team');
  await admin.$client`
    insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role, created_by)
    values (${a.workspaceId}, ${team}, 'principal', ${helperId}, 'edit', ${a.principalId})`;
  await admin.$client`
    insert into workspace_keys (workspace_id, wrapped_key, key_ref)
    values (${a.workspaceId}, '\\x00', 'test'), (${b.workspaceId}, '\\x00', 'test')`;
  for (const of of [a, b]) await as(of, (tx) => tx.execute(sql`select ensure_loop_agent()`));
  loopAgent = await one(as(a, (tx) => tx.execute(sql`select loop_agent_id() as id`)));

  const everyone = [alice, bob, carol, helper].map((caller) => caller.principalId);
  groupAcme = await group('Acme', [alice, bob]);
  acme = await rule(a.workspaceId, 'active', { groups: [groupAcme] });
  people = await rule(a.workspaceId, 'active', { groups: [await group('People', [alice])] });
  named = await rule(a.workspaceId, 'active', { principals: [carol.principalId, helperId] });
  removed = await rule(a.workspaceId, 'removed');
  draft = await rule(a.workspaceId, 'draft', { principals: everyone });
  foreign = await rule(c.workspaceId, 'active', { principals: everyone });
  await rule(b.workspaceId, 'draft', { principals: [b.principalId] });
  await rule(b.workspaceId, 'removed');
});

afterAll(() => database?.drop());

describe('who sees a memory and its chunk', () => {
  it('shows it to whoever holds every key, and to nobody else', async () => {
    const cases: [string, Keys, string[]][] = [
      ['never checked', null, EVERYONE],
      ['no rule covers it', [], EVERYONE],
      ['one person', [alice.principalId], ['alice']],
      ['a person, and so the agent that acts for them', [bob.principalId], ['bob', 'bobsAgent']],
      ['nobody known', [NOBODY], []],
      ['a rule for a group', [acme], ['alice', 'bob', 'bobsAgent']],
      ['a rule for people by name', [named], ['carol', 'helper']],
      ['two rules: only who both admit', [acme, people], ['alice']],
      ['two rules nobody is in both of', [acme, named], []],
      ['a removed rule', [removed], EVERYONE],
      ['a removed rule beside an active one', [removed, people], ['alice']],
      ['a draft rule, also for the people it names', [draft], []],
      ["another workspace's rule", [foreign], []],
    ];
    for (const [name, keys, who] of cases) {
      expect(await seenBy(await stored(keys)), name).toEqual(who);
    }
  });

  it("leaves a file's chunks to the folder rule alone", async () => {
    const file = randomUUID();
    await admin.$client`
      insert into chunks (workspace_id, owner_kind, owner_id, node_id, ordinal, text_enc, search)
      values (${a.workspaceId}, 'file_version', ${file}, ${team}, 0, '\\x00', ''::tsvector)`;
    expect(await as(carol, (tx) => readsChunk(tx, file))).toBe(true);
  });

  it('follows a group and a rule from the next statement of the same transaction', async () => {
    const staff = await group('Staff', [bob]);
    const hidden = await rule(a.workspaceId, 'active', { groups: [staff] });
    const id = await stored([hidden]);
    await as(bob, async (tx) => {
      // A search keeps the readable folders for its whole transaction. The keys are not kept.
      await tx.execute(sql`select set_config('app.readable_per_request', 'on', true)`);
      expect(await readsMemory(tx, id)).toBe(true);
      await admin.$client`delete from group_members where group_id = ${staff}`;
      expect(await readsMemory(tx, id)).toBe(false);
      expect(await readsChunk(tx, id)).toBe(false);
      await admin.$client`
        insert into group_members (workspace_id, group_id, principal_id)
        values (${a.workspaceId}, ${staff}, ${bob.principalId})`;
      expect(await readsMemory(tx, id)).toBe(true);
      await admin.$client`delete from groups where id = ${staff}`;
      expect(await readsMemory(tx, id)).toBe(false);
    });
    expect(await seenBy(id)).toEqual([]);
    await admin.$client`
      update access_rules set principal_ids = array[${carol.principalId}]::uuid[] where id = ${hidden}`;
    expect(await seenBy(id)).toEqual(['carol']);
    await admin.$client`update access_rules set state = 'removed' where id = ${hidden}`;
    expect(await seenBy(id)).toEqual(EVERYONE);
    expect(await keysOf(id)).toEqual([hidden]); // the memory was never rewritten
  });

  it("lets nobody in by another workspace's group that a rule names", async () => {
    // Nothing in the database stops such a rule: group_ids has no foreign key. The two groups have the
    // same members, so only the workspace they are in tells them apart.
    const members = [alice, bob, helper];
    const away = await one(admin.$client`
      insert into groups (workspace_id, name) values (${b.workspaceId}, 'Away') returning id`);
    await admin.$client`
      insert into group_members (workspace_id, group_id, principal_id)
      select ${b.workspaceId}, ${away}, p
        from unnest(${members.map((caller) => caller.principalId)}::uuid[]) p`;
    const hidden = await rule(a.workspaceId, 'active', { groups: [away] });
    const id = await stored([hidden]);
    expect(await seenBy(id)).toEqual([]);
    const here = await group('Here', members);
    await admin.$client`
      update access_rules set group_ids = array[${here}]::uuid[] where id = ${hidden}`;
    expect(await seenBy(id)).toEqual(['alice', 'bob', 'bobsAgent', 'helper']);
    await admin.$client`update access_rules set state = 'removed' where id = ${hidden}`;
  });

  it('reads the keys once per statement, and probes no memory for a chunk', async () => {
    const plan = await as(bob, async (tx) => {
      const rows = await tx.execute<{ 'QUERY PLAN': string }>(
        sql`explain (costs off) select id from chunks where owner_kind = 'memory'`,
      );
      return rows.map((row) => row['QUERY PLAN']).join('\n');
    });
    expect(plan).toMatch(/access_keys <@ \(InitPlan/);
    expect(plan).not.toContain('memories');
  });

  it('is expected to keep nearly every row, before the columns have statistics too', async () => {
    // As "access_keys is null or ...", it was one row in 200 on a column that was just added, and a
    // vector search went from 30 ms to 8 s (371-access-keys.sql).
    const wall = await seed(admin, 'wall');
    const place = await folder(wall, 'team');
    await admin.$client`
      insert into memories (workspace_id, folder_node_id, text_enc, author_principal_id, dedupe_key)
      select ${wall.workspaceId}, ${place}, '\\x00', ${wall.principalId}, 'wall-' || n
        from generate_series(1, 5000) n`;
    await admin.$client`
      insert into chunks (workspace_id, owner_kind, owner_id, node_id, ordinal, text_enc, search)
      select workspace_id, 'memory', id, folder_node_id, 0, '\\x00', ''::tsvector
        from memories where workspace_id = ${wall.workspaceId}`;
    // Statistics for every column but the new one, as after the deploy that adds it.
    for (const table of ['memories', 'chunks']) {
      const columns = await admin.$client`
        select string_agg(quote_ident(attname), ', ') as list from pg_attribute
         where attrelid = ${table}::regclass and attnum > 0 and not attisdropped
           and attname <> 'access_keys'`;
      await admin.$client.unsafe(`analyze ${table} (${columns[0]?.list})`);
      const expected = (condition: string) =>
        admin.$client
          .unsafe(`explain (format json) select 1 from ${table} where ${condition}`)
          .then((rows) => {
            const raw = rows[0]?.['QUERY PLAN'];
            const [entry] = typeof raw === 'string' ? JSON.parse(raw) : raw;
            return entry.Plan['Plan Rows'] as number;
          });
      const [policy] = await admin.$client`
        select pg_get_expr(polqual, polrelid) as using from pg_policy
         where polname = ${`${table}_app`}`;
      const keys = /\(\s*CASE\s+WHEN \(\(access_keys IS NULL\)[\s\S]*?END <> 1\)/.exec(
        policy?.using,
      );
      expect(keys?.[0], table).toContain('readable_access_keys()');
      const all = await expected('true');
      expect(await expected('access_keys is null'), table).toBeLessThan(all / 100);
      expect(await expected(keys?.[0] as string), table).toBeGreaterThan(all * 0.9);
    }
  });
});

// DEV-32676 (sql/377-agent-person-keys.sql).
describe('the person of a team agent', () => {
  let triage: Caller; // a team agent
  let second: Caller; // another one
  const teamAgent = async (name: string, workspaceId = a.workspaceId): Promise<Caller> => {
    const id = await one(admin.$client`
      insert into principals (kind, display_name, workspace_id, owner_kind)
      values ('agent', ${name}, ${workspaceId}, 'workspace') returning id`);
    return { ...a, kind: 'agent', principalId: id, actsAs: id, role: null };
  };
  const give = (agent: Caller, to: Caller | null) =>
    admin.$client`
      update principals set person_principal_id = ${to?.principalId ?? null}
       where id = ${agent.principalId}`;
  const decide = (id: string, state: 'ruled' | 'unsure', rules: string[] = []) =>
    withLoop(loop, a.workspaceId, (tx) =>
      tx.execute(sql`
        select set_memory_access(${id}::uuid, ${state}, ${literal(rules)}::uuid[], ${randomUUID()})`),
    );
  /** What the agent saves itself, with the chunk the chunk job would give it. */
  const saved = async () => {
    const id = await as(triage, (tx) => insert(tx, triage, { folder: team }));
    await admin.$client`
      insert into chunks (workspace_id, owner_kind, owner_id, node_id, ordinal, text_enc, search)
      values (${a.workspaceId}, 'memory', ${id}, ${team}, 0, '\\x00', ''::tsvector)`;
    return id;
  };
  const sees = (caller: Caller, id: string) => as(caller, (tx) => readsMemory(tx, id));

  beforeAll(async () => {
    triage = await teamAgent('triage');
    second = await teamAgent('second');
    for (const { principalId } of [triage, second]) {
      await admin.$client`
        insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role, created_by)
        values (${a.workspaceId}, ${team}, 'principal', ${principalId}, 'edit', ${a.principalId})`;
    }
  });
  beforeEach(async () => {
    for (const agent of [triage, second]) await give(agent, null);
  });

  it('sees what waits or is unsure, as do the agents that act for them, and nobody else', async () => {
    const id = await saved();
    for (const state of ['pending', 'unsure']) {
      if (state === 'unsure') await decide(id, 'unsure');
      expect(await noted(id)).toMatchObject({ state, person: triage.principalId });
      expect(await seenBy(id), `${state}, no person`).toEqual([]);
      await give(triage, bob);
      expect(await seenBy(id), `${state}, Bob`).toEqual(['bob', 'bobsAgent']);
      await give(triage, alice);
      expect(await seenBy(id), `${state}, Alice`).toEqual(['alice']);
      await give(triage, null);
      expect(await seenBy(id), `${state}, taken back`).toEqual([]);
    }
  });

  it('sees nothing a rule hides from them, though their agent saved it', async () => {
    await give(triage, bob);
    const id = await saved();
    await decide(id, 'ruled', [people]);
    expect(await seenBy(id)).toEqual(['alice']);
    // Unsure about a later rule, beside the rule a person put it under: they need both keys.
    expect(await seenBy(await stored([people, triage.principalId]))).toEqual([]);
    expect(await seenBy(await stored([acme, triage.principalId]))).toEqual(['bob', 'bobsAgent']);
  });

  it('sees an unsure memory from before the rules too, and only while they are its person', async () => {
    // Nothing on these says yet whom they came from, so memory_came_from does. It must name the
    // agent, not its person: the person's own key would stay on the memory once they are not.
    const from = await source(a, triage.principalId);
    for (const id of [
      await stored(null, team, { author: triage.principalId }),
      await stored(null, team, { author: loopAgent, source: from }),
      await stored([acme], team, { author: loopAgent, source: from }),
    ]) {
      await give(triage, bob);
      await decide(id, 'unsure');
      expect(await seenBy(id)).toEqual(['bob', 'bobsAgent']);
      expect(await sees(triage, id)).toBe(true);
      await give(triage, null);
      expect(await seenBy(id)).toEqual([]);
      expect(await sees(triage, id)).toBe(true);
    }
  });

  it('is followed from the next statement of the same transaction', async () => {
    const id = await stored([triage.principalId]);
    await as(bob, async (tx) => {
      await tx.execute(sql`select set_config('app.readable_per_request', 'on', true)`);
      expect(await readsMemory(tx, id)).toBe(false);
      await give(triage, bob);
      expect(await readsMemory(tx, id)).toBe(true);
      expect(await readsChunk(tx, id)).toBe(true);
      await give(triage, null);
      expect(await readsMemory(tx, id)).toBe(false);
      expect(await readsChunk(tx, id)).toBe(false);
    });
  });

  it('holds the key of the agent no more once they leave the team, also when they come back', async () => {
    const finn = await person('finn');
    await give(triage, finn);
    const holds = () =>
      as(finn, async (tx) => {
        const [row] = await tx.execute<{ held: boolean }>(
          sql`select ${triage.principalId}::uuid = any (readable_access_keys()) as held`,
        );
        return row?.held;
      });
    expect(await holds()).toBe(true);
    await admin.$client`
      delete from workspace_members
       where workspace_id = ${a.workspaceId} and principal_id = ${finn.principalId}`;
    expect(await holds()).toBe(false);
    await admin.$client`
      insert into workspace_members (workspace_id, principal_id, role)
      values (${a.workspaceId}, ${finn.principalId}, 'editor')`;
    expect(await holds()).toBe(false);
  });

  it('gives the agent nothing: it sees what it saw', async () => {
    const ids = {
      own: await stored([triage.principalId]),
      "the person's": await stored([bob.principalId]),
      'under a rule that admits the person': await stored([acme]),
      'of their other team agent': await stored([second.principalId]),
      open: await stored(null),
    };
    const seen = async () => {
      const names: string[] = [];
      for (const [name, id] of Object.entries(ids)) if (await sees(triage, id)) names.push(name);
      return names;
    };
    expect(await seen()).toEqual(['own', 'open']);
    for (const agent of [triage, second]) await give(agent, bob);
    expect(await seen()).toEqual(['own', 'open']);
  });

  it('holds no key of an agent of another workspace', async () => {
    const theirs = await teamAgent('theirs', b.workspaceId);
    await give(theirs, bob);
    expect(await seenBy(await stored([theirs.principalId]))).toEqual([]);
  });
});

describe('the copy of the keys on a chunk', () => {
  it('is a nullable uuid[] of schema.ts, with no default and no index', async () => {
    expect(chunks.accessKeys.notNull).toBe(false);
    const [column] = await admin.$client`
      select format_type(t.atttypid, t.atttypmod) as type, t.attnotnull as required,
             t.atthasdef as defaulted,
             (select count(*)::int from pg_index i
               where i.indrelid = t.attrelid and t.attnum = any (i.indkey)) as indexes
        from pg_attribute t
       where t.attrelid = 'chunks'::regclass and t.attname = 'access_keys'`;
    expect({ ...column }).toEqual({
      type: 'uuid[]',
      required: false,
      defaulted: false,
      indexes: 0,
    });
  });

  const copyOf = async (id: string) => {
    const [row] = await admin.$client`select access_keys from chunks where owner_id = ${id}`;
    return (row?.access_keys ?? null) as Keys;
  };

  it('is the memory’s, whatever the writer sent, and null for no rule', async () => {
    const id = await stored([acme]);
    expect(await copyOf(id)).toEqual([acme]);
    await admin.$client`update chunks set access_keys = null where owner_id = ${id}`;
    expect(await copyOf(id)).toEqual([acme]);
    expect(await copyOf(await stored([]))).toBeNull();
  });

  it('follows a decision that meets the chunk job half-way, whichever comes first', async () => {
    const from = await source(a, bob.principalId);
    const decide = (tx: Tx, id: string) =>
      tx.execute(sql`
        select set_memory_access(${id}::uuid, 'ruled', ${literal([people])}::uuid[], ${randomUUID()})`);
    const chunk = (tx: Tx, id: string) =>
      tx.execute(sql`
        insert into chunks (workspace_id, owner_kind, owner_id, node_id, ordinal, text_enc, search)
        values (${a.workspaceId}, 'memory', ${id}, ${team}, 0, '\\x00'::bytea, ''::tsvector)`);
    // As writeChunks does it: the memory's advisory lock, then its chunks.
    const job = (id: string, wrote: () => Promise<void>) =>
      withWorkspaceWorker(worker, a.workspaceId, async (tx) => {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${id}, 0))`);
        await chunk(tx, id);
        await wrote();
      });
    /** Resolves once some session of this database waits for an advisory lock. */
    const waiting = async () => {
      for (;;) {
        const [row] = await admin.$client`
          select count(*)::int as n from pg_locks
           where locktype = 'advisory' and not granted
             and database = (select oid from pg_database where datname = current_database())`;
        if (row?.n > 0) return;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    };

    const first = await as(bob, (tx) => insert(tx, bob, { folder: team, source: from }));
    let decided: Promise<unknown> = Promise.resolve();
    await job(first, async () => {
      decided = withLoop(loop, a.workspaceId, (tx) => decide(tx, first));
      await waiting();
    });
    await decided;
    expect(await copyOf(first)).toEqual([people]);

    const second = await as(bob, (tx) => insert(tx, bob, { folder: team, source: from }));
    let indexed: Promise<unknown> = Promise.resolve();
    await withLoop(loop, a.workspaceId, async (tx) => {
      await decide(tx, second);
      indexed = job(second, async () => {});
      await waiting();
    });
    await indexed;
    expect(await copyOf(second)).toEqual([people]);
    for (const id of [first, second]) expect(await seenBy(id)).toEqual(['alice']);
  });
});

describe('a save by the API role', () => {
  it('gets the key of whom it is for, whatever it sent, and waits for the check', async () => {
    const savers: [Caller, string][] = [
      [alice, alice.principalId],
      [bobsAgent, bob.principalId],
      [helper, helper.principalId],
    ];
    for (const [caller, person_] of savers) {
      for (const keys of [null, [], [named], [carol.principalId], [null]] as Keys[]) {
        const id = await as(caller, (tx) => insert(tx, caller, { folder: team, keys }));
        expect(await keysOf(id)).toEqual([person_]);
        expect(await noted(id)).toEqual({ state: 'pending', person: person_, rules: [] });
      }
    }
  });

  it('gets no key in a private place', async () => {
    for (const place of [{ owner: alice.principalId }, { folder: mine }]) {
      const id = await as(alice, (tx) => insert(tx, alice, { ...place, keys: [acme] }));
      expect(await keysOf(id)).toBeNull();
      expect(await noted(id)).toBeNull();
    }
  });

  it('never changes a key', async () => {
    const id = await stored([acme]);
    for (const value of ['null', `'{}'::uuid[]`, `array['${alice.principalId}']::uuid[]`]) {
      const change = as(alice, (tx) =>
        tx.execute(sql.raw(`update memories set access_keys = ${value} where id = '${id}'`)),
      );
      expect(await outcome(change), value).toBe(DENIED);
    }
    const kept = as(alice, (tx) =>
      tx.execute(sql`update memories set status = 'accepted' where id = ${id} returning id`),
    );
    expect(await kept).toHaveLength(1);
    expect(await keysOf(id)).toEqual([acme]);
  });

  it('never changes whom a memory came from, so an unsure one of a colleague stays theirs', async () => {
    // Carol, an editor, reads and writes the folder: with her own id in one of the three columns the
    // memory would come from her, and an unsure check would leave it to her alone.
    const id = await stored(null, team, { author: alice.principalId });
    const carols = await source(a, carol.principalId);
    for (const change of [
      `author_principal_id = '${carol.principalId}'`,
      `on_behalf_of = '${carol.principalId}'`,
      `source_item_id = '${carols}'`,
    ]) {
      const byApi = as(carol, (tx) =>
        tx.execute(sql.raw(`update memories set ${change} where id = '${id}'`)),
      );
      expect(await outcome(byApi), change).toBe('OB403');
    }
    // Written back as they are, with everything else free.
    const free = await as(carol, (tx) =>
      tx.execute(sql`
        update memories set status = 'accepted', author_principal_id = author_principal_id,
               on_behalf_of = on_behalf_of, source_item_id = source_item_id
         where id = ${id} returning id`),
    );
    expect(free).toHaveLength(1);
    // And a source's own captured_by, which a second person's post of the same session clears
    // (sources/create.ts) while the workspace has no active rule. With one, each person's post gets
    // a row of its own and nothing is cleared, and the policy on sources (374-access-sources.sql)
    // keeps Carol from clearing hers: it would no longer be hers to read.
    const clear = (tx: Tx) =>
      tx.execute(sql`update source_items set captured_by = null where id = ${carols} returning id`);
    expect(await outcome(as(carol, clear))).toBe(DENIED);
    // Draft, not removed: a removed rule never comes back (372-access-rules.sql).
    const active = await admin.$client`
      update access_rules set state = 'draft'
       where workspace_id = ${a.workspaceId} and state = 'active' returning id`;
    try {
      expect(await as(carol, clear)).toHaveLength(1);
    } finally {
      for (const rule of active) {
        await admin.$client`update access_rules set state = 'active' where id = ${rule.id}`;
      }
    }
    await withLoop(loop, a.workspaceId, (tx) =>
      tx.execute(
        sql`select set_memory_access(${id}::uuid, 'unsure', '{}'::uuid[], ${randomUUID()})`,
      ),
    );
    expect(await seenBy(id)).toEqual(['alice']);
  });

  it('still deletes a source and removes a person, whose memories stay', async () => {
    const sourceOf = async (id: string) => {
      const [row] = await admin.$client`
        select source_item_id as source, author_principal_id as author from memories
         where id = ${id}`;
      return { ...row };
    };
    // Through the function the API calls: a quote from another source keeps the memory.
    const from = await source(a, alice.principalId);
    const quoted = await stored(null, team, { author: alice.principalId, source: from });
    await admin.$client`
      insert into memory_evidence (workspace_id, memory_id, source_item_id, quote_enc)
      values (${a.workspaceId}, ${quoted}, ${await source(a, alice.principalId)}, '\\x00')`;
    await as(alice, (tx) => tx.execute(sql`select * from delete_source(${from}::uuid)`));
    expect(await sourceOf(quoted)).toEqual({ source: null, author: alice.principalId });

    // And were the API's role to delete the row itself, which it may not: the foreign key's update
    // of the memory runs as the table's owner, whoever deletes.
    const bare = await source(a, alice.principalId);
    const cited = await stored(null, team, { author: alice.principalId, source: bare });
    // Over the role's own connection: an admin that is no superuser may not take the role on.
    await admin.$client`grant delete on source_items to onebrain_app`;
    try {
      const gone = await as(alice, (tx) =>
        tx.execute(sql`delete from source_items where id = ${bare} returning current_user as who`),
      );
      expect([...gone]).toEqual([{ who: 'onebrain_app' }]);
    } finally {
      await admin.$client`revoke delete on source_items from onebrain_app`;
    }
    expect(await sourceOf(cited)).toEqual({ source: null, author: alice.principalId });

    // An admin removes one person, as removeMember does (identity/members.ts), and one leaves.
    const [removed_, left] = [await person('dora'), await person('emil')];
    const theirs = await stored(null, team, { author: removed_.principalId });
    const his = await stored(null, team, { author: left.principalId });
    const taken = await as(a, async (tx) => {
      await tx.execute(sql`select forget_member_access(${removed_.principalId}::uuid)`);
      return tx.execute(sql`
        delete from workspace_members
         where workspace_id = ${a.workspaceId} and principal_id = ${removed_.principalId}
        returning principal_id`);
    });
    expect(taken).toHaveLength(1);
    const [gone] = await as(left, (tx) => tx.execute(sql`select outcome from leave_workspace()`));
    expect(gone).toEqual({ outcome: 'left' });
    expect(await sourceOf(theirs)).toEqual({ source: null, author: removed_.principalId });
    expect(await sourceOf(his)).toEqual({ source: null, author: left.principalId });
    expect(await seenBy(theirs)).toEqual(EVERYONE);
    // Who left is not a person of the workspace any more: unsure, it is a memory from nobody known.
    await withLoop(loop, a.workspaceId, (tx) =>
      tx.execute(
        sql`select set_memory_access(${theirs}::uuid, 'unsure', '{}'::uuid[], ${randomUUID()})`,
      ),
    );
    expect(await keysOf(theirs)).toEqual([NOBODY]);
  });
});

describe('a save by the loop', () => {
  const save = (row: Parameters<typeof insert>[2], of = a) =>
    withLoop(loop, of.workspaceId, (tx, agentId) =>
      insert(tx, { ...of, principalId: agentId }, { folder: team, ...row }),
    );

  it('with no decision waits with the key of whom the source came from, or of nobody', async () => {
    const cases: [string, string | undefined, string | null][] = [
      ['captured for Bob', await source(a, bob.principalId), bob.principalId],
      ["Alice's private source", await source(a, null, alice.principalId), alice.principalId],
      ['nobody known', await source(a, null), null],
      ['no source', undefined, null],
    ];
    for (const [name, from, who] of cases) {
      const id = await save(from ? { source: from } : {});
      expect(await keysOf(id), name).toEqual([who ?? NOBODY]);
      expect(await noted(id), name).toEqual({ state: 'pending', person: who, rules: [] });
    }
  });

  it('takes a decision: no rule, active rules, or that person', async () => {
    const from = await source(a, bob.principalId);
    const none = await save({ source: from, keys: [] });
    expect(await keysOf(none)).toEqual([]);
    expect(await noted(none)).toBeNull();
    const both = await save({ source: from, keys: [acme, people] });
    expect(await keysOf(both)).toEqual([acme, people]);
    expect(await noted(both)).toEqual({
      state: 'ruled',
      person: bob.principalId,
      rules: [acme, people],
    });
    const unsure = await save({ source: from, keys: [bob.principalId] });
    expect(await noted(unsure)).toEqual({ state: 'pending', person: bob.principalId, rules: [] });
  });

  it('is refused every other key', async () => {
    const from = await source(a, bob.principalId);
    const refused: Record<string, Keys> = {
      'a draft rule': [draft],
      'a removed rule': [removed],
      "another workspace's rule": [foreign],
      'another person': [alice.principalId],
      'the person beside a rule': [bob.principalId, acme],
      'an active rule beside a draft': [acme, draft],
      nobody: [NOBODY],
      'a null': [acme, null],
    };
    for (const [name, keys] of Object.entries(refused)) {
      expect(await outcome(save({ source: from, keys })), name).toBe(DENIED);
    }
    // A list of lists hides as well, but memory_access.rule_ids would no longer be a list of rules.
    const nested = withLoop(loop, a.workspaceId, (tx) =>
      tx.execute(sql`
        insert into memories (workspace_id, folder_node_id, source_item_id, text_enc,
                              author_principal_id, dedupe_key, access_keys)
        values (${a.workspaceId}, ${team}, ${from}, '\\x00'::bytea, ${loopAgent}, ${randomUUID()},
                ${`{{${acme}},{${people}}}`}::uuid[])`),
    );
    expect(await outcome(nested)).toBe(DENIED);
  });

  it('is refused with any author but the loop’s own agent, so it never picks who sees it', async () => {
    // With no source a memory came from its author: an unsure check would show it to whoever the
    // loop had named, and with a rule's id there to everyone that rule admits.
    const write = (
      author: string,
      row: { folder?: string; owner?: string; for?: string; keys?: Keys },
    ) =>
      withLoop(loop, a.workspaceId, async (tx) => {
        const [made] = await tx.execute<{ id: string }>(sql`
          insert into memories (workspace_id, folder_node_id, owner_principal_id, on_behalf_of,
                                text_enc, author_principal_id, dedupe_key, access_keys)
          values (${a.workspaceId}, ${row.folder ?? null}, ${row.owner ?? null}, ${row.for ?? null},
                  '\\x00'::bytea, ${author}, ${randomUUID()}, ${literal(row.keys ?? null)}::uuid[])
          returning id`);
        const id = made?.id as string;
        await tx.execute(
          sql`select set_memory_access(${id}::uuid, 'unsure', '{}'::uuid[], ${randomUUID()})`,
        );
        return id;
      });
    const authors: Record<string, string> = {
      Carol: carol.principalId,
      "the workspace's other agent": helper.principalId,
      'an active rule': acme,
      'a removed rule': removed,
      'a draft rule': draft,
      "another workspace's admin": b.principalId,
      nobody: NOBODY,
    };
    for (const [name, author] of Object.entries(authors)) {
      expect(await outcome(write(author, { folder: team })), name).toBe(DENIED);
      expect(await outcome(write(author, { folder: team, keys: [acme] })), name).toBe(DENIED);
      expect(await outcome(write(author, { owner: alice.principalId })), name).toBe(DENIED);
    }
    const forCarol = { folder: team, for: carol.principalId };
    expect(await outcome(write(alice.principalId, forCarol))).toBe(DENIED);
    // As its own agent it writes, and whom it names there is still not whom the memory came from.
    const own = await write(loopAgent, forCarol);
    expect(await keysOf(own)).toEqual([NOBODY]);
    expect(await seenBy(own)).toEqual([]);
  });

  it('sets no key in a private place and never changes one', async () => {
    const priv = await save({ folder: undefined, owner: alice.principalId, keys: [acme] });
    expect(await keysOf(priv)).toBeNull();
    const id = await stored([acme]);
    const open = withLoop(loop, a.workspaceId, (tx) =>
      tx.execute(sql`update memories set access_keys = null where id = ${id}`),
    );
    expect(await outcome(open)).toBe(DENIED);
  });
});

describe('a workspace with no active rule', () => {
  it('gets no key and no row, whoever saves and whatever they send', async () => {
    const from = await source(b, b.principalId);
    for (const keys of [null, [], [b.principalId], [foreign]] as Keys[]) {
      const ids = [
        await as(b, (tx) => insert(tx, b, { folder: teamB, keys })),
        await withLoop(loop, b.workspaceId, (tx, agentId) =>
          insert(tx, { ...b, principalId: agentId }, { folder: teamB, source: from, keys }),
        ),
      ];
      for (const id of ids) expect(await keysOf(id)).toBeNull();
    }
    const id = await as(b, (tx) => insert(tx, b, { owner: b.principalId }));
    await as(b, (tx) =>
      tx.execute(
        sql`update memories set folder_node_id = ${teamB}, owner_principal_id = null where id = ${id}`,
      ),
    );
    expect(await keysOf(id)).toBeNull();
    const [rows] = await admin.$client`
      select count(*)::int as n from memory_access where workspace_id = ${b.workspaceId}`;
    expect(rows?.n).toBe(0);
  });
});

describe('a move', () => {
  const move = (id: string, place: { folder?: string; owner?: string }) =>
    as(alice, (tx) =>
      tx.execute(sql`
        update memories set folder_node_id = ${place.folder ?? null},
                            owner_principal_id = ${place.owner ?? null}
         where id = ${id} returning id`),
    );

  it('from a private place to a shared one waits for the check, and back it needs no key', async () => {
    for (const place of [{ owner: alice.principalId }, { folder: mine }]) {
      const id = await as(alice, (tx) => insert(tx, alice, place));
      expect(await move(id, { folder: team })).toHaveLength(1);
      expect(await keysOf(id)).toEqual([alice.principalId]);
      expect(await noted(id)).toEqual({ state: 'pending', person: alice.principalId, rules: [] });
      expect(await move(id, place)).toHaveLength(1);
      expect(await keysOf(id)).toBeNull();
      expect(await noted(id)).toBeNull();
    }
  });

  it('between two shared folders keeps the keys and the decision', async () => {
    const id = await stored([acme]);
    expect(await move(id, { folder: other })).toHaveLength(1);
    expect(await keysOf(id)).toEqual([acme]);
    expect(await noted(id)).toMatchObject({ state: 'ruled', rules: [acme] });
  });

  it('done by hand, with nobody named, ends with nobody', async () => {
    const id = await as(alice, (tx) => insert(tx, alice, { owner: alice.principalId }));
    await admin.$client`
      update memories set folder_node_id = ${team}, owner_principal_id = null where id = ${id}`;
    expect(await keysOf(id)).toEqual([NOBODY]);
    // Nobody sees it, and the row still says whom it came from, which an unsure check goes by.
    expect(await noted(id)).toEqual({ state: 'pending', person: alice.principalId, rules: [] });
  });
});

describe('set_memory_access', () => {
  let id: string; // saved by Bob, waiting
  /** Whether it wrote. */
  const decide = (memoryId: string, state: string, rules: Keys, key: string = randomUUID()) =>
    withLoop(loop, a.workspaceId, async (tx) => {
      const [row] = await tx.execute<{ wrote: boolean }>(sql`
        select set_memory_access(${memoryId}::uuid, ${state}, ${literal(rules)}::uuid[], ${key})
               as wrote`);
      return row?.wrote;
    });
  /** Whom the loop is told the memory came from. */
  const personOf = (memoryId: string) =>
    withLoop(loop, a.workspaceId, async (tx) => {
      const [row] = await tx.execute<{ id: string | null }>(
        sql`select memory_access_person(${memoryId}::uuid) as id`,
      );
      return row?.id ?? null;
    });
  beforeEach(async () => {
    const from = await source(a, bob.principalId);
    id = await as(bob, (tx) => insert(tx, bob, { folder: team, source: from }));
  });

  it('writes the rules, no rule, or the one person, with the dedupe key of its new readers', async () => {
    const key = randomUUID();
    expect(await decide(id, 'ruled', [acme, people], key)).toBe(true);
    expect(await keysOf(id)).toEqual([acme, people]);
    expect(await noted(id)).toEqual({
      state: 'ruled',
      person: bob.principalId,
      rules: [acme, people],
    });
    const [row] = await admin.$client`select dedupe_key from memories where id = ${id}`;
    expect(row?.dedupe_key).toBe(key);

    // The person it came from is still known, though the keys no longer name them.
    expect(await decide(id, 'unsure', [acme])).toBe(true);
    expect(await keysOf(id)).toEqual([bob.principalId]);
    expect(await noted(id)).toEqual({ state: 'unsure', person: bob.principalId, rules: [] });

    expect(await decide(id, 'ruled', [])).toBe(true);
    expect(await keysOf(id)).toEqual([]);
    expect(await noted(id)).toBeNull();
  });

  it('shows an unsure memory from before the rules to whom it came from: its source, else its writer', async () => {
    const cases: [string, Parameters<typeof stored>[2], string | null, string[]][] = [
      [
        'its source names Carol',
        { source: await source(a, carol.principalId), author: alice.principalId },
        carol.principalId,
        ['carol'],
      ],
      // Saves from before DEV-20542: the source says nothing, and Alice wrote it.
      [
        'its source names nobody',
        { source: await source(a, null), author: alice.principalId },
        alice.principalId,
        ['alice'],
      ],
      ['its source is gone', { author: alice.principalId }, alice.principalId, ['alice']],
      [
        "Bob's agent wrote it for Bob",
        { author: bobsAgent.principalId, for: bob.principalId },
        bob.principalId,
        ['bob', 'bobsAgent'],
      ],
      // The loop writes for everybody: neither it nor whose folder it wrote in is whom it came from.
      ['the loop wrote it', { author: loopAgent }, null, []],
      ['the loop wrote it for Carol', { author: loopAgent, for: carol.principalId }, null, []],
      // Neither column has a foreign key. A rule's id as a key would show it to whom the rule admits.
      ['a stranger wrote it', { author: b.principalId }, null, []],
      ['a removed rule is its writer', { author: removed }, null, []],
      ['an active rule is its writer', { author: acme }, null, []],
      ['Alice wrote it for a rule', { author: alice.principalId, for: acme }, null, []],
      [
        "the workspace's own agent wrote it",
        { author: helper.principalId },
        helper.principalId,
        ['helper'],
      ],
      [
        'the loop wrote it, from a source of Bob',
        { author: loopAgent, source: await source(a, bob.principalId) },
        bob.principalId,
        ['bob', 'bobsAgent'],
      ],
    ];
    for (const [name, by, who, readers] of cases) {
      const memory = await stored(null, team, by);
      expect(await personOf(memory), name).toBe(who);
      expect(await decide(memory, 'unsure', []), name).toBe(true);
      expect(await keysOf(memory), name).toEqual([who ?? NOBODY]);
      expect(await noted(memory), name).toEqual({ state: 'unsure', person: who, rules: [] });
      expect(await seenBy(memory), name).toEqual(readers);
    }
  });

  it('goes by the person the row names once the source no longer does', async () => {
    const lost: Record<string, (memory: string, from: string) => Promise<unknown>> = {
      'the source is gone': (memory) =>
        admin.$client`update memories set source_item_id = null where id = ${memory}`,
      'a second person posted the session': (_memory, from) =>
        admin.$client`update source_items set captured_by = null where id = ${from}`,
    };
    for (const [name, lose] of Object.entries(lost)) {
      const from = await source(a, alice.principalId);
      const memory = await stored([acme], team, { author: loopAgent, source: from });
      expect(await noted(memory), name).toMatchObject({
        state: 'ruled',
        person: alice.principalId,
      });
      await lose(memory, from);
      expect(await personOf(memory), name).toBe(alice.principalId);
      await decide(memory, 'unsure', []);
      expect(await seenBy(memory), name).toEqual(['alice']);
      expect(await noted(memory), name).toMatchObject({
        state: 'unsure',
        person: alice.principalId,
      });
    }
  });

  it('notes the writer of a ruled memory whose source names nobody', async () => {
    const memory = await stored([acme], team, { author: alice.principalId });
    expect(await noted(memory)).toEqual({
      state: 'ruled',
      person: alice.principalId,
      rules: [acme],
    });
    expect(await noted(await stored([acme], team, { author: loopAgent }))).toMatchObject({
      person: null,
    });
  });

  it('takes no person from the loop once a memory is there: it may change neither the row’s person nor the source, author or on_behalf_of it follows from', async () => {
    const memory = await stored([acme], team, { author: loopAgent });
    const carols = await source(a, carol.principalId);
    const byLoop = (statement: string) =>
      outcome(withLoop(loop, a.workspaceId, (tx) => tx.execute(sql.raw(statement))));
    expect(
      await byLoop(
        `update memory_access set person_id = '${carol.principalId}' where memory_id = '${memory}'`,
      ),
    ).toBe(DENIED);
    for (const change of [
      `source_item_id = '${carols}'`,
      `on_behalf_of = '${carol.principalId}'`,
      `author_principal_id = '${carol.principalId}'`,
    ]) {
      expect(await byLoop(`update memories set ${change} where id = '${memory}'`), change).toBe(
        'OB403',
      );
    }
    await decide(memory, 'unsure', []);
    expect(await keysOf(memory)).toEqual([NOBODY]);
  });

  it('leaves what a person overruled, and a memory in a private place', async () => {
    await admin.$client`
      update memory_access set state = 'overruled', overruled_rules = array[${acme}]::uuid[]
       where memory_id = ${id}`;
    await admin.$client`update memories set access_keys = '{}' where id = ${id}`;
    expect(await decide(id, 'ruled', [acme])).toBe(false);
    expect(await keysOf(id)).toEqual([]);
    expect(await noted(id)).toMatchObject({ state: 'overruled' });

    const priv = await as(alice, (tx) => insert(tx, alice, { folder: mine }));
    expect(await decide(priv, 'ruled', [acme])).toBe(false);
    expect(await keysOf(priv)).toBeNull();
    expect(await noted(priv)).toBeNull();
  });

  it('holds an overrule for the rules it names, and lets a later rule cover the memory', async () => {
    const memory = await stored([bob.principalId]); // with its chunk
    await admin.$client`
      update memory_access set state = 'overruled', overruled_rules = array[${acme}]::uuid[],
             decided_by = ${bob.principalId}, decided_at = now()
       where memory_id = ${memory}`;
    await admin.$client`
      update memories set access_keys = '{}', dedupe_key = 'overruled' where id = ${memory}`;
    const row = async () => {
      const [found] = await admin.$client`
        select m.access_keys as keys, m.dedupe_key as key, a.state, a.rule_ids as rules,
               a.overruled_rules as overruled, a.person_id as person, a.decided_by as by
          from memories m join memory_access a on a.memory_id = m.id where m.id = ${memory}`;
      return { ...found };
    };
    const kept = {
      state: 'overruled',
      overruled: [acme],
      person: bob.principalId,
      by: bob.principalId,
    };
    // Nothing is left of these: no key, and not the dedupe key either.
    for (const rules of [[acme], []] as Keys[]) {
      expect(await decide(memory, 'ruled', rules), String(rules)).toBe(false);
      expect(await row()).toEqual({ ...kept, keys: [], key: 'overruled', rules: [] });
    }
    expect(await seenBy(memory)).toEqual(EVERYONE);

    // A later rule: it covers the memory, and the overruled one still does not.
    expect(await decide(memory, 'ruled', [acme, people], 'k1')).toBe(true);
    expect(await row()).toEqual({ ...kept, keys: [people], key: 'k1', rules: [people] });
    expect(await seenBy(memory)).toEqual(['alice']);
    // Again: it has it, so nothing is written.
    expect(await decide(memory, 'ruled', [acme, people], 'k2')).toBe(false);
    // One more comes beside it, and a decision never takes one away.
    expect(await decide(memory, 'ruled', [named], 'k3')).toBe(true);
    expect(await row()).toEqual({
      ...kept,
      keys: [people, named],
      key: 'k3',
      rules: [people, named],
    });
    expect(await seenBy(memory)).toEqual([]);
  });

  it('leaves an overruled memory to its person when unsure about a later rule', async () => {
    const memory = await stored([acme], team, { author: bob.principalId });
    const overrule = async (rules: string[]) => {
      await admin.$client`
        update memory_access set state = 'overruled', overruled_rules = ${literal(rules)}::uuid[]
         where memory_id = ${memory}`;
      await admin.$client`
        update memories set access_keys = '{}', dedupe_key = 'opened' where id = ${memory}`;
    };
    const row = async () => {
      const [found] = await admin.$client`
        select m.access_keys as keys, m.dedupe_key as key, a.state, a.rule_ids as rules,
               a.person_id as person
          from memories m join memory_access a on a.memory_id = m.id where m.id = ${memory}`;
      return { ...found };
    };
    const kept = { state: 'overruled', person: bob.principalId };
    const unsure = {
      ...kept,
      keys: [bob.principalId],
      key: 'unsure-1',
      rules: [acme], // the one that was overruled: it says what the person decided about
    };

    await overrule([acme]);
    expect(await seenBy(memory)).toEqual(EVERYONE);
    expect(await decide(memory, 'unsure', [], 'unsure-1')).toBe(true);
    expect(await row()).toEqual(unsure);
    expect(await seenBy(memory)).toEqual(['bob', 'bobsAgent']);
    expect(await decide(memory, 'unsure', [people], 'unsure-2')).toBe(false); // it has that key already
    expect(await row()).toEqual(unsure);

    // A clear answer takes the person's key away again, or Bob, whom the rule does not admit, would
    // hide it from everyone it does. The overruled rule still counts for nothing.
    expect(await decide(memory, 'ruled', [acme, people], 'unsure-3')).toBe(true);
    expect(await row()).toEqual({
      ...kept,
      keys: [people],
      key: 'unsure-3',
      rules: [acme, people],
    });
    expect(await seenBy(memory)).toEqual(['alice']);
    // Unsure again, now about a memory a rule covers: the rule stays, and Bob does not pass it.
    expect(await decide(memory, 'unsure', [], 'unsure-1')).toBe(true);
    expect(await row()).toEqual({
      ...unsure,
      keys: [people, bob.principalId],
      rules: [acme, people],
    });
    expect(await seenBy(memory)).toEqual([]);
    expect(await decide(memory, 'ruled', [], 'unsure-4')).toBe(true);
    expect(await row()).toEqual({
      ...kept,
      keys: [people],
      key: 'unsure-4',
      rules: [acme, people],
    });
    expect(await seenBy(memory)).toEqual(['alice']);

    // With every active rule overruled there is nothing to be unsure about. A draft, a removed and
    // another workspace's rule are not such a rule.
    const active = await admin.$client`
      select id from access_rules where workspace_id = ${a.workspaceId} and state = 'active'`;
    await overrule(active.map((found) => found.id));
    const open = await row();
    expect(await decide(memory, 'unsure', [], 'unsure-5')).toBe(false);
    expect(await row()).toEqual(open);
    expect(open).toMatchObject({ ...kept, keys: [], key: 'opened' });
    expect(await seenBy(memory)).toEqual(EVERYONE);
  });

  // Every rule that was active when the person decided is what overruled_rules means. The rules the
  // person took away is what it was once read as: the keys must hold for a row filled so too.
  it.each([
    ['every rule that was active then', (_under: string, active: string[]) => active],
    ['the rules it was taken out of', (under: string) => [acme, people].filter((r) => r !== under)],
  ])(
    'keeps the rule a person put a memory under, whatever comes later, with overruled_rules: %s',
    async (_name, filled) => {
      const active = await admin.$client`
        select id from access_rules where workspace_id = ${a.workspaceId} and state = 'active'`;
      const ids = active.map((found) => found.id as string);
      const put = async (under: string, author = bob.principalId) => {
        const memory = await stored([under], team, { author });
        await admin.$client`
          update memory_access set state = 'overruled',
                 overruled_rules = ${literal(filled(under, ids))}::uuid[]
           where memory_id = ${memory}`;
        return memory;
      };
      const later = await rule(a.workspaceId, 'active', { principals: [carol.principalId] });
      const expectRow = async (memory: string, keys: string[], step: string) => {
        expect(await keysOf(memory), step).toEqual(keys);
        expect(await noted(memory), step).toEqual({
          state: 'overruled',
          person: bob.principalId,
          rules: keys.filter((key) => key !== bob.principalId),
        });
      };
      type Answer = [state: 'ruled' | 'unsure', rules: string[]];
      const unsure: Answer = ['unsure', []];
      const clear: Answer = ['ruled', []];
      const covered: Answer = ['ruled', [later]];

      // People admits Alice, and not Bob, who wrote the memory; the later rule admits Carol.
      const cases: [answers: Answer[], keys: string[], readers: string[]][] = [
        [[], [people], ['alice']],
        [[clear], [people], ['alice']],
        [[unsure], [people, bob.principalId], []],
        [[unsure, clear], [people], ['alice']],
        [[unsure, covered], [people, later], []],
        [[covered], [people, later], []],
      ];
      for (const [answers, keys, readers] of cases) {
        const memory = await put(people);
        for (const [state, rules] of answers) await decide(memory, state, rules);
        const step = answers.map(([state, rules]) => `${state} ${rules.length}`).join(', ');
        await expectRow(memory, keys, step);
        expect(await seenBy(memory), step).toEqual(readers);
      }

      // In turns on one memory: a rule never goes, and the person's key only while the model is unsure.
      const turns: [answer: Answer, wrote: boolean, keys: string[]][] = [
        [unsure, true, [people, bob.principalId]],
        [unsure, false, [people, bob.principalId]],
        [clear, true, [people]],
        [clear, false, [people]],
        [unsure, true, [people, bob.principalId]],
        [['ruled', [people]], true, [people]],
        [unsure, true, [people, bob.principalId]],
        [covered, true, [people, later]],
        [unsure, true, [people, later, bob.principalId]],
        [clear, true, [people, later]],
      ];
      const memory = await put(people);
      for (const [turn, [[state, rules], wrote, keys]] of turns.entries()) {
        expect(await decide(memory, state, rules), `turn ${turn}`).toBe(wrote);
        await expectRow(memory, keys, `turn ${turn}`);
      }

      // Acme admits Alice and Bob: unsure leaves Bob's to Bob, and a clear answer gives it back to both.
      const bobs = await put(acme);
      expect(await seenBy(bobs)).toEqual(['alice', 'bob', 'bobsAgent']);
      await decide(bobs, ...unsure);
      expect(await seenBy(bobs)).toEqual(['bob', 'bobsAgent']);
      await decide(bobs, ...clear);
      expect(await seenBy(bobs)).toEqual(['alice', 'bob', 'bobsAgent']);

      // From nobody known: the key nobody holds comes beside the rule, and goes again.
      const nobodys = await put(people, loopAgent);
      await decide(nobodys, ...unsure);
      expect(await keysOf(nobodys)).toEqual([people, NOBODY]);
      await decide(nobodys, ...clear);
      expect(await keysOf(nobodys)).toEqual([people]);
    },
  );

  it('leaves an unsure overruled memory that came from nobody known to nobody', async () => {
    const memory = await stored([acme], team, { author: loopAgent });
    await admin.$client`
      update memory_access set state = 'overruled', overruled_rules = array[${acme}]::uuid[]
       where memory_id = ${memory}`;
    await admin.$client`update memories set access_keys = '{}' where id = ${memory}`;
    expect(await decide(memory, 'unsure', [])).toBe(true);
    expect(await keysOf(memory)).toEqual([NOBODY]);
    expect(await noted(memory)).toMatchObject({ state: 'overruled', person: null });
  });

  it('refuses a rule that is not active here, a memory of another workspace, and any other state', async () => {
    for (const rules of [
      [draft],
      [removed],
      [foreign],
      [acme, null],
      [bob.principalId],
    ] as Keys[]) {
      expect(await outcome(decide(id, 'ruled', rules)), String(rules)).toBe(DENIED);
    }
    const [away] = await admin.$client`
      insert into memories (workspace_id, folder_node_id, text_enc, author_principal_id, dedupe_key)
      values (${b.workspaceId}, ${teamB}, '\\x00', ${b.principalId}, ${randomUUID()}) returning id`;
    expect(await outcome(decide(away?.id, 'ruled', []))).toBe(DENIED);
    expect(await outcome(decide(randomUUID(), 'ruled', []))).toBe(DENIED);
    for (const state of ['pending', 'overruled', 'open']) {
      expect(await outcome(decide(id, state, [])), state).toBe('22023');
    }
    expect(await outcome(decide(id, 'ruled', null))).toBe('22023');
    const nested = withLoop(loop, a.workspaceId, (tx) =>
      tx.execute(sql`
        select set_memory_access(${id}::uuid, 'ruled', ${`{{${acme}},{${people}}}`}::uuid[], 'k')`),
    );
    expect(await outcome(nested)).toBe('22023');
    expect(await keysOf(id)).toEqual([bob.principalId]);
  });

  it('is the loop’s alone', async () => {
    const call = as(a, (tx) =>
      tx.execute(sql`select set_memory_access(${id}::uuid, 'ruled', '{}'::uuid[], 'k')`),
    );
    expect(await outcome(call)).toBe(DENIED);
    const ask = as(a, (tx) => tx.execute(sql`select memory_access_person(${id}::uuid)`));
    expect(await outcome(ask)).toBe(DENIED);
  });

  it('tells the person of a memory of its own workspace only', async () => {
    expect(await personOf(id)).toBe(bob.principalId);
    const away = await one(admin.$client`
      insert into memories (workspace_id, folder_node_id, text_enc, author_principal_id, dedupe_key)
      values (${b.workspaceId}, ${teamB}, '\\x00', ${b.principalId}, ${randomUUID()}) returning id`);
    expect(await personOf(away)).toBeNull();
  });
});

describe('access_rules_covered', () => {
  const covered = (caller: Caller) =>
    as(caller, async (tx) => {
      const rows = await tx.execute<{ rule_id: string; covered: number }>(
        sql`select rule_id, covered from access_rules_covered()`,
      );
      return Object.fromEntries(rows.map((row) => [row.rule_id, row.covered]));
    });

  it('counts what each rule covers for an admin the rules do not admit, and nothing for others', async () => {
    const admins = await group('Admins only in name', []);
    const x = await rule(a.workspaceId, 'active', { groups: [admins] });
    const y = await rule(a.workspaceId, 'active', { groups: [admins] });
    const gone = await rule(a.workspaceId, 'active', { groups: [admins] });
    await stored([x]);
    await stored([x, y]);
    await stored([gone]);
    await stored([alice.principalId]); // waits for the check: no rule covers it
    // A person decided about these two. What counts is the keys they have now: the first is under both
    // rules, the second under none, though its row still names x.
    const put = await stored([x, y]);
    const takenOut = await stored([x]);
    await admin.$client`
      update memory_access set state = 'overruled', overruled_rules = array[${x}]::uuid[]
       where memory_id in (${put}, ${takenOut})`;
    await admin.$client`update memories set access_keys = '{}' where id = ${takenOut}`;
    expect(await noted(takenOut)).toMatchObject({ state: 'overruled', rules: [x] });
    await admin.$client`update access_rules set state = 'removed' where id = ${gone}`;

    expect(
      await as(a, (tx) => tx.execute(sql`select 1 from memories where ${x} = any (access_keys)`)),
    ).toHaveLength(0); // the admin sees none of them
    const counts = await covered(a);
    expect(counts).toMatchObject({ [x]: 3, [y]: 2, [draft]: 0 });
    expect(counts[gone]).toBe(0); // a removed rule hides nothing any more
    const [rules] = await admin.$client`
      select count(*)::int as n from access_rules where workspace_id = ${a.workspaceId}`;
    expect(Object.keys(counts)).toHaveLength(rules?.n); // one row a rule, and none of another workspace
    expect(counts).not.toHaveProperty(foreign);

    // Only what is live counts: a retired, a rejected and an archived memory keep their row, and
    // nobody finds them whatever the rule says.
    for (const gone_ of [
      `status = 'retired', valid_to = now()`,
      `valid_to = now()`,
      `status = 'rejected'`,
      `status = 'archived', archived_at = now()`,
    ]) {
      const id = await stored([x, y]);
      expect(await covered(a), gone_).toMatchObject({ [x]: 4, [y]: 3 });
      await admin.$client.unsafe(`update memories set ${gone_} where id = '${id}'`);
      expect(await covered(a), gone_).toMatchObject({ [x]: 3, [y]: 2 });
    }
    const accepted = await stored([x]);
    await admin.$client`update memories set status = 'accepted' where id = ${accepted}`;
    expect(await covered(a)).toMatchObject({ [x]: 4, [y]: 2 });

    for (const caller of [alice, bobsAgent, helper]) expect(await covered(caller)).toEqual({});
    // An agent key that acts for the admin is not the admin.
    const adminsAgent = { ...a, kind: 'agent' as const, principalId: bobsAgent.principalId };
    expect(await covered(adminsAgent)).toEqual({});
    const call = (tx: Tx) => tx.execute(sql`select access_rules_covered()`);
    expect(await outcome(withLoop(loop, a.workspaceId, call))).toBe(DENIED);
    expect(await outcome(withWorkspaceWorker(worker, a.workspaceId, call))).toBe(DENIED);
  });
});
