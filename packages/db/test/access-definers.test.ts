// DEV-32611: the definer functions that read memories for a caller (sql/373-access-definers.sql).
// They run as the owner, so the policy on memories does not bind them and each states the access
// rules itself. In every test Alice may see the hidden memory and Carol may not: Carol gets the
// answer for a memory that does not exist.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type Caller, type Db, type Tx, withLoop, withPrincipal } from '../src/index.ts';
import { createTestDatabase, type TestDatabase } from '../src/testing.ts';
import { seed } from './helpers.ts';

let database: TestDatabase;
let admin: Db;
let app: Db;
let loop: Db;
let boss: Caller; // the workspace's admin
let alice: Caller; // the rule admits Alice
let carol: Caller; // it does not admit Carol
let team: string; // a folder both read and write
let teamPath: string;
let file: string; // a file both read
let rule: string;
let loopAgent: string;

const as = <T>(caller: Caller, run: (tx: Tx) => Promise<T>) => withPrincipal(app, caller, run);
const one = async (query: PromiseLike<Iterable<unknown>>) =>
  ([...(await query)][0] as { id: string }).id;
const uuids = (ids: string[]) => `{${ids.join(',')}}`;
/** What each of the two gets from one call. */
const both = async <T>(run: (tx: Tx) => Promise<T>) => ({
  alice: await as(alice, run),
  carol: await as(carol, run),
});

const person = async (name: string): Promise<Caller> => {
  const id = await one(admin.$client`
    insert into principals (kind, display_name, email) values ('user', ${name}, ${`${name}@test`})
    returning id`);
  await admin.$client`
    insert into workspace_members (workspace_id, principal_id, role)
    values (${boss.workspaceId}, ${id}, 'editor')`;
  return { ...boss, principalId: id, actsAs: id, role: 'editor', displayName: name };
};
const node = (kind: 'folder' | 'file', path: string, owner: Caller | null = null) =>
  one(admin.$client`
    insert into nodes (workspace_id, kind, name, path, owner_principal_id, visibility)
    values (${boss.workspaceId}, ${kind}, ${path}, ${path}, ${(owner ?? boss).principalId},
            ${owner ? 'private' : 'workspace'})
    returning id`);

/** A sealed text's length: a chunk or a memory with less holds no text (346-memory-move.sql). */
const SEALED = Buffer.alloc(40);
const vector = `[${Array.from({ length: 1024 }, (_, i) => (i === 7 ? 1 : 0)).join(',')}]`;
/** A memory with one chunk and its vector, as the superuser, with exactly these keys. */
const stored = async (keys: string[] | null, folder = team, key: string = randomUUID()) => {
  const id = await one(admin.$client`
    insert into memories (workspace_id, folder_node_id, text_enc, author_principal_id, dedupe_key,
                          access_keys)
    values (${boss.workspaceId}, ${folder}, ${SEALED}, ${boss.principalId}, ${key},
            ${keys && uuids(keys)}::uuid[])
    returning id`);
  const chunk = await one(admin.$client`
    insert into chunks (workspace_id, owner_kind, owner_id, node_id, ordinal, text_enc, search)
    values (${boss.workspaceId}, 'memory', ${id}, ${folder}, 0, ${SEALED},
            to_tsvector('english', 'payroll'))
    returning id`);
  await admin.$client`
    insert into chunk_embeddings (workspace_id, chunk_id, node_id, model_id, embedding)
    values (${boss.workspaceId}, ${chunk}, ${folder}, 'fake', ${vector}::halfvec(1024))`;
  return { id, chunk, key };
};
/** Retires the memory as `by`, as a forget does: memories_keep_forgotten keeps its row. */
const forget = (by: Caller, id: string) =>
  as(by, (tx) =>
    tx.execute(sql`
      update memories set status = 'retired', valid_to = now(), prior_status = status
       where id = ${id}`),
  );
/** A memory stored with these keys and forgotten by Alice. */
const forgotten = async (keys: string[] | null, folder = team) => {
  const memory = await stored(keys, folder);
  await forget(alice, memory.id);
  return memory;
};
const kept = async (memoryId: string) => {
  const [row] = await admin.$client`
    select id, access_keys as keys from forgotten_memories where memory_id = ${memoryId}`;
  return row as { id: string; keys: string[] | null } | undefined;
};
const decide = (id: string, rules: string[]) =>
  withLoop(loop, boss.workspaceId, (tx) =>
    tx.execute(sql`
      select set_memory_access(${id}::uuid, 'ruled', ${uuids(rules)}::uuid[], ${randomUUID()})`),
  );

beforeAll(async () => {
  database = await createTestDatabase();
  admin = database.connect('admin');
  // Only a test's own ANALYZE may change the statistics, which autovacuum does at a time of its own. That
  // of nodes none does: how much of the sample stems_surely_common asks for hangs on their number then.
  for (const table of ['chunks', 'nodes']) {
    await admin.$client.unsafe(`alter table ${table} set (autovacuum_enabled = off)`);
  }
  app = database.connect('app');
  loop = database.connect('loop');
  boss = await seed(admin, 'a');
  alice = await person('alice');
  carol = await person('carol');
  file = await node('file', 'pay.md');
  await admin.$client`
    insert into workspace_keys (workspace_id, wrapped_key, key_ref)
    values (${boss.workspaceId}, '\\x00', 'test')`;
  await as(boss, (tx) => tx.execute(sql`select ensure_loop_agent()`));
  loopAgent = await one(as(boss, (tx) => tx.execute(sql`select loop_agent_id() as id`)));
  rule = await one(admin.$client`
    insert into access_rules (workspace_id, sentence_enc, created_by, state, principal_ids)
    values (${boss.workspaceId}, '\\x00', ${boss.principalId}, 'active',
            ${uuids([alice.principalId])}::uuid[])
    returning id`);
});
afterAll(() => database?.drop());
// Each test has a folder of its own, so no forget or chunk of another one is in the way.
beforeEach(async () => {
  teamPath = `team-${randomUUID()}`;
  team = await node('folder', teamPath);
});

describe('chunks_matching', () => {
  it('hands over no hidden chunk, so 600 of them take none of the 500 places', async () => {
    // The hidden ones say the word twice, so they rank above the one Carol may read.
    await admin.$client`
      with hidden as (
        insert into memories (workspace_id, folder_node_id, text_enc, author_principal_id,
                              dedupe_key, access_keys)
        select ${boss.workspaceId}, ${team}, '\\x00', ${boss.principalId}, gen_random_uuid()::text,
               ${uuids([rule])}::uuid[]
          from generate_series(1, 600)
        returning id)
      select count(*) from hidden`;
    await admin.$client`
      insert into chunks (workspace_id, owner_kind, owner_id, node_id, ordinal, text_enc, search)
      select workspace_id, 'memory', id, folder_node_id, 0, '\\x00',
             to_tsvector('english', 'severance severance')
        from memories where folder_node_id = ${team}`;
    const open = await stored(null);
    await admin.$client`
      update chunks set search = to_tsvector('english', 'severance') where id = ${open.chunk}`;
    const found = await both(async (tx) => {
      const rows = await tx.execute<{ id: string }>(sql`
        select id from chunks_matching('sever'::tsquery, 500, array['memory'], '{}', '{}', '{}',
                                       '{}', false, null, null, '{}') as hit(id)`);
      return rows.map((row) => row.id);
    });
    expect(found.carol).toEqual([open.chunk]);
    expect(found.alice).toHaveLength(500);
    expect(found.alice).not.toContain(open.chunk);
  });

  it('hands over no file chunk that has keys the caller lacks', async () => {
    // A rule covers memories, so chunks_access_keys takes the keys off a file's chunk. Set without
    // that trigger, they hide it: the check on a file chunk's version stands beside the one on its
    // keys, not in its place (DEV-16936).
    const version = await one(admin.$client`
      insert into file_versions (workspace_id, node_id, version, body_enc, body_hash, change_kind,
                                 author_principal_id, via)
      values (${boss.workspaceId}, ${file}, 1, '\\x00', 'h', 'create', ${boss.principalId}, 'rest')
      returning id`);
    await admin.$client`update nodes set current_version = 1 where id = ${file}`;
    const add = (ordinal: number) =>
      one(admin.$client`
        insert into chunks (workspace_id, owner_kind, owner_id, node_id, ordinal, text_enc, search)
        values (${boss.workspaceId}, 'file_version', ${version}, ${file}, ${ordinal}, '\\x00',
                to_tsvector('english', 'pension'))
        returning id`);
    const open = await add(0);
    const hidden = await add(1);
    await admin.$client.begin(async (tx) => {
      await tx`alter table chunks disable trigger chunks_access_keys`;
      await tx`update chunks set access_keys = ${uuids([rule])}::uuid[] where id = ${hidden}`;
      await tx`alter table chunks enable trigger chunks_access_keys`;
    });
    const found = await both(async (tx) => {
      const rows = await tx.execute<{ id: string }>(sql`
        select id from chunks_matching('pension'::tsquery, 500, array['file'], '{}', '{}', '{}',
                                       '{}', false, null, null, '{}') as hit(id)`);
      return rows.map((row) => row.id).sort();
    });
    expect(found.alice).toEqual([open, hidden].sort());
    expect(found.carol).toEqual([open]);
  });
});

// DEV-33138: recall asks how many chunks the caller may read hold a stem (stems_held, over
// stems_counted, sql/402-recall-stem-counts-keys.sql), and what it shows turns on the number.
describe('stems_held', () => {
  const NOBODY = '00000000-0000-0000-0000-000000000000';
  /** A live memory of `folder` with these keys and one chunk that says "payroll", under this id. */
  const worded = async (keys: string[] | null, chunk: string = randomUUID(), folder = team) => {
    const id = await one(admin.$client`
      insert into memories (workspace_id, folder_node_id, text_enc, author_principal_id, dedupe_key,
                            status, access_keys)
      values (${boss.workspaceId}, ${folder}, ${SEALED}, ${boss.principalId}, ${randomUUID()},
              'accepted', ${keys && uuids(keys)}::uuid[])
      returning id`);
    await admin.$client`
      insert into chunks (id, workspace_id, owner_kind, owner_id, node_id, ordinal, text_enc, search)
      values (${chunk}, ${boss.workspaceId}, 'memory', ${id}, ${folder}, 0, ${SEALED},
              to_tsvector('english', 'payroll'))`;
    return chunk;
  };
  /** How many chunks under `team` hold the stem, counted up to `limit`, for each of the two. */
  const held = (limit: number) =>
    both(async (tx) => {
      const rows = await tx.execute<{ held: number }>(
        sql`select held from stems_held(array['payrol'], ${limit}, array[${teamPath}])`,
      );
      return rows[0]?.held;
    });
  /** What chunks_matching hands each of them under `team`: the number stems_held must say. */
  const matching = () =>
    both(async (tx) => {
      const rows = await tx.execute(sql`
        select 1 from chunks_matching('payrol'::tsquery, 500, array['memory'], array[${teamPath}],
                                      '{}', '{}', '{}', false, null, null, '{}')`);
      return rows.length;
    });
  /** A chunk id inside the sixteenth the sample counts in, or outside it. */
  const inSample = (yes: boolean) => `${yes ? '0' : 'f'}${randomUUID().slice(1)}`;

  it('counts no memory a rule hides and none that waits for its decision, as chunks_matching', async () => {
    for (const keys of [null, null, [rule], [rule], [alice.principalId], [NOBODY]]) {
      await worded(keys);
    }
    expect(await matching()).toEqual({ alice: 5, carol: 2 });
    expect(await held(2_001)).toEqual({ alice: 5, carol: 2 });
    // No further than the limit, which is what recall compares with: 2 of Carol's own stay 2.
    expect(await held(3)).toEqual({ alice: 3, carol: 2 });
  });

  /** Runs with the sample's index there, which a deploy leaves to be built by hand on a big table. */
  const withSample = async (run: () => Promise<void>) => {
    await admin.$client.unsafe(`create index chunks_search_sample_idx on chunks using gin (search)
      where id < '10000000-0000-0000-0000-000000000000'`);
    try {
      const [ready] = await admin.$client`select stems_sample_ready() as ready`;
      expect(ready?.ready).toBe(true);
      await run();
    } finally {
      await admin.$client.unsafe('drop index chunks_search_sample_idx');
    }
  };

  it('counts none of them in the sample either, once its index is there', async () => {
    // stems_sampled(16) is 5: a stem that five chunks of the sample hold counts as common, 16.
    for (const keys of [null, null, null, null]) await worded(keys, inSample(true));
    for (const keys of [[rule], [alice.principalId], [NOBODY]]) await worded(keys, inSample(true));
    await worded(null, inSample(false));
    await withSample(async () => {
      // Alice may read six of the sample: common. Carol four: counted in full, her five.
      expect(await held(16)).toEqual({ alice: 16, carol: 5 });
      expect(await matching()).toEqual({ alice: 7, carol: 5 });
    });
  });

  // The sample looks a chunk's folder up in the caller's set in a way of its own (DEV-35179).
  it('counts no memory of a folder the caller may not read in the sample', async () => {
    const shut = await node('folder', `${teamPath}/shut`);
    await admin.$client`update nodes set access = 'restricted' where id = ${shut}`;
    await admin.$client`
      insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role, created_by)
      values (${boss.workspaceId}, ${shut}, 'principal', ${alice.principalId}, 'view',
              ${boss.principalId})`;
    for (const _ of [1, 2, 3, 4, 5]) await worded(null, inSample(true), shut);
    for (const _ of [1, 2]) await worded(null, inSample(true));
    await worded(null, inSample(false));
    expect(await matching()).toEqual({ alice: 8, carol: 3 });
    await withSample(async () => {
      // Alice may read all seven of the sample: common. Carol two of them: counted in full, her three.
      expect(await held(16)).toEqual({ alice: 16, carol: 3 });
    });
  });

  // A prompt of more than four stems: of a word many hold, a part of the sample is read first
  // (stems_surely_common, sql/365-recall-stem-counts.sql, DEV-35179).
  describe('of a long prompt', () => {
    /** Words of its own for each test: a part of a list is random, and other tests' memories dilute it. */
    let stems: string[] = [];
    let test = 0;
    beforeEach(() => {
      test += 1;
      stems = ['quartz', 'cobalt', 'nickel', 'argon', 'zinc'].map((word) => `${word}${test}`);
    });
    /** `count` live memories with one chunk each, which says all five, in the sample's sixteenth. */
    const many = (
      count: number,
      {
        keys = null,
        folder = team,
        owner = null,
        sample = true,
        gone = false,
      }: {
        keys?: string[] | null;
        folder?: string | null;
        owner?: Caller | null;
        sample?: boolean;
        gone?: boolean;
      } = {},
    ) => admin.$client`
      with m as (
        insert into memories (workspace_id, folder_node_id, owner_principal_id, text_enc,
                              author_principal_id, dedupe_key, status, valid_to, access_keys)
        select ${boss.workspaceId}, ${folder}::uuid, ${owner?.principalId ?? null}::uuid, ${SEALED},
               ${boss.principalId}, gen_random_uuid()::text, ${gone ? 'retired' : 'accepted'},
               case when ${gone} then now() end, ${keys && uuids(keys)}::uuid[]
          from generate_series(1, ${count})
        returning id, folder_node_id, owner_principal_id)
      insert into chunks (id, workspace_id, owner_kind, owner_id, node_id, owner_principal_id, ordinal,
                          text_enc, search)
      select overlay(gen_random_uuid()::text placing ${sample ? '0' : 'f'} from 1 for 1)::uuid,
             ${boss.workspaceId}, 'memory', id, folder_node_id, owner_principal_id, 0, ${SEALED},
             to_tsvector('english', ${stems.join(' ')})
        from m`;
    /** Puts these folders into `team`, as the API does when it makes one there. */
    const nest = (...ids: string[]) => admin.$client`
      update nodes set ancestors = array[${team}::uuid], parent_id = ${team}
       where id = any(${uuids(ids)}::uuid[])`;
    /** What each of the two is told of the five stems, counted to `limit` under these folders. */
    const told = (limit: number, under: string[]) =>
      both(async (tx) => {
        const rows = await tx.execute<{ stem: string; held: number }>(sql`
          select stem, held from stems_held(${`{${stems.join(',')}}`}::text[], ${limit},
                                            ${`{${under.join(',')}}`}::text[])`);
        return Object.fromEntries(rows.map((row) => [row.stem, row.held]));
      });
    const each = (held: number) => Object.fromEntries(stems.map((stem) => [stem, held]));
    /** The stems the part settles for `caller`. The app may not ask, so the superuser does. */
    const named = (caller: Caller, under: string[]) =>
      withPrincipal(admin, caller, async (tx) => {
        const rows = await tx.execute<{ stem: string }>(sql`
          select stem from stems_surely_common(${`{${stems.join(',')}}`}::text[], stems_sampled(16),
                                               ${`{${under.join(',')}}`}::text[]) as c(stem)`);
        return rows.map((row) => row.stem);
      });

    it('counts none of 2,400 it may not, whatever keeps them out, and names no word for them', async () => {
      const shut = await node('folder', `${teamPath}/shut`);
      await nest(shut);
      await admin.$client`update nodes set access = 'restricted' where id = ${shut}`;
      await admin.$client`
        insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role, created_by)
        values (${boss.workspaceId}, ${shut}, 'principal', ${alice.principalId}, 'view',
                ${boss.principalId})`;
      // Carol may read four of the sample, one short of common, and one outside it.
      await many(4);
      await many(1, { sample: false });
      const hidden: Parameters<typeof many>[1][] = [
        { keys: [rule] },
        { keys: [alice.principalId] },
        { folder: shut },
        { folder: null, owner: alice },
      ];
      for (const kind of hidden) await many(400, kind);
      await many(400, { keys: [NOBODY] }); // waits for its decision: nobody's yet
      await many(400, { gone: true });
      const all = async () => [await told(16, []), await told(16, [teamPath])];
      const exact = { alice: each(16), carol: each(5) };
      expect(await all()).toEqual([exact, exact]);
      await withSample(async () => {
        // Without statistics the part is read for no stem, and each is counted as before it.
        expect(await named(alice, [])).toEqual([]);
        expect(await all()).toEqual([exact, exact]);
        await admin.$client`analyze chunks`;
        // Which entries of a list the part gets is chance, so ask more than once.
        for (const _ of [1, 2, 3]) {
          expect((await named(alice, [])).length).toBeGreaterThan(0);
          expect((await named(alice, [teamPath])).length).toBeGreaterThan(0);
          expect(await named(carol, [])).toEqual([]);
          expect(await named(carol, [teamPath])).toEqual([]);
          expect(await all()).toEqual([exact, exact]);
        }
      });
    });

    // Under a folder the step starts from that folder and what is in it, not from all the caller reads.
    it('counts under a folder what the caller may read there, and names nothing for a path that is not theirs', async () => {
      const [open, shut] = [`${teamPath}/open`, `${teamPath}/shut`];
      const inOpen = await node('folder', open);
      const inShut = await node('folder', shut);
      const beside = await node('folder', `${teamPath}/opener`);
      await nest(inOpen, inShut, beside);
      await admin.$client`update nodes set access = 'restricted' where id = ${inShut}`;
      await admin.$client`
        insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role, created_by)
        values (${boss.workspaceId}, ${inShut}, 'principal', ${alice.principalId}, 'view',
                ${boss.principalId})`;
      await many(1_500, { folder: inOpen });
      for (const folder of [inShut, beside]) await many(300, { folder });
      const all = async () => ({
        team: await told(2_001, [teamPath]),
        open: await told(2_001, [open]),
        shut: await told(2_001, [shut]),
        both: await told(2_001, [teamPath, open]),
        apart: await told(2_001, [open, shut]),
        gone: await told(2_001, [`${teamPath}/gone`]),
      });
      const some = (team: [alice: number, carol: number], open: number, shut: number) => ({
        team: { alice: each(team[0]), carol: each(team[1]) },
        open: { alice: each(open), carol: each(open) },
        shut: { alice: each(shut), carol: each(0) },
        both: { alice: each(open), carol: each(open) },
        apart: { alice: each(0), carol: each(0) },
        gone: { alice: each(0), carol: each(0) },
      });
      expect(await all()).toEqual(some([2_001, 1_800], 1_500, 300));
      await withSample(async () => {
        await admin.$client`analyze chunks`;
        // All of them lie in the sample's sixteenth, where 170 make a stem a common one: 2,001.
        expect(await all()).toEqual(some([2_001, 2_001], 2_001, 2_001));
        for (const under of [[teamPath], [open], [teamPath, open]]) {
          expect((await named(carol, under)).length, under.join()).toBeGreaterThan(0);
          expect(await told(16, under)).toEqual({ alice: each(16), carol: each(16) });
        }
        for (const under of [[shut], [open, shut], [`${teamPath}/gone`]]) {
          expect(await named(carol, under), under.join()).toEqual([]);
          expect((await told(16, under)).carol).toEqual(each(0));
        }
      });
    });

    it('leaves the setting it reads a part with to no other statement, and none to work out access', async () => {
      await many(1_200);
      await withSample(async () => {
        await admin.$client`analyze chunks`;
        const seen = await as(carol, async (tx) => {
          const setting = async () => {
            const [row] = await tx.execute<{ part: string }>(
              sql`select current_setting('gin_fuzzy_search_limit') as part`,
            );
            return row?.part;
          };
          const before = await setting();
          await tx.execute(
            sql`select * from stems_held(${`{${stems.join(',')}}`}::text[], 16, '{}')`,
          );
          const [row] = await tx.execute<{ n: number }>(sql`
            select count(*)::int as n from chunks
             where search @@ ${stems[0] as string}::tsquery and id < '10000000-0000-0000-0000-000000000000'
               and node_id = ${team}`);
          return { before, after: await setting(), n: row?.n };
        });
        expect(seen).toEqual({ before: '0', after: '0', n: 1_200 });
      });
      // A set of folders or keys worked out under it would miss some, and be kept for later recalls.
      const [row] = await admin.$client`
        select prosrc as body from pg_proc where proname = 'stems_surely_common'`;
      const [before, under, ...rest] = String(row?.body).split(
        "set_config('gin_fuzzy_search_limit'",
      );
      expect(rest).toEqual([]);
      for (const name of [
        'app_workspace_id',
        'app_acts_as',
        'readable_access_keys',
        'readable_node_ids',
      ]) {
        expect(before).toContain(`${name}()`);
      }
      expect(under).not.toMatch(/\b(app|readable|stems|can)_\w+\s*\(/);
    });

    // Somebody of two workspaces: what is theirs alone in the other one is no part of this one's count.
    // Only the workspace of the chunk keeps it out: it has no folder, and its owner is the caller.
    it('counts no private memory the caller holds in another workspace', async () => {
      const other = await seed(admin, `other-${randomUUID().slice(0, 8)}`);
      await admin.$client`
        insert into workspace_members (workspace_id, principal_id, role)
        values (${other.workspaceId}, ${alice.principalId}, 'editor')`;
      await admin.$client`
        with m as (
          insert into memories (workspace_id, owner_principal_id, text_enc, author_principal_id,
                                dedupe_key, status)
          select ${other.workspaceId}, ${alice.principalId}, ${SEALED}, ${other.principalId},
                 gen_random_uuid()::text, 'accepted'
            from generate_series(1, 1200)
          returning id, owner_principal_id)
        insert into chunks (id, workspace_id, owner_kind, owner_id, owner_principal_id, ordinal,
                            text_enc, search)
        select overlay(gen_random_uuid()::text placing '0' from 1 for 1)::uuid, ${other.workspaceId},
               'memory', id, owner_principal_id, 0, ${SEALED},
               to_tsvector('english', ${stems.join(' ')})
          from m`;
      // Here Alice has four of the sample, one short of common, and one outside it.
      await many(4, { folder: null, owner: alice });
      await many(1, { folder: null, owner: alice, sample: false });
      const here = { alice: each(5), carol: each(0) };
      expect(await told(16, [])).toEqual(here);
      await withSample(async () => {
        await admin.$client`analyze chunks`;
        for (const _ of [1, 2, 3]) {
          expect(await named(alice, [])).toEqual([]);
          expect(await told(16, [])).toEqual(here);
        }
        // In the other workspace they are hers, and the part names them.
        const there = { ...alice, workspaceId: other.workspaceId };
        expect((await named(there, [])).length).toBeGreaterThan(0);
      });
    });

    it('is a step of stems_held alone, which no role may ask for', async () => {
      const [row] = await admin.$client`
        select p.prosecdef as definer, has_function_privilege('public', p.oid, 'execute') as open,
               has_function_privilege('onebrain_app', p.oid, 'execute') as app,
               has_function_privilege('onebrain_loop', p.oid, 'execute') as loop,
               has_function_privilege('onebrain_worker', p.oid, 'execute') as worker
          from pg_proc p where p.proname = 'stems_surely_common'`;
      expect({ ...row }).toEqual({
        definer: false,
        open: false,
        app: false,
        loop: false,
        worker: false,
      });
    });
  });
});

describe('file_cited_memories', () => {
  /** An accepted improvement of `by` to the file, that cited `ids`. */
  const improvement = async (by: string, ids: string[], sharedBy: string | null = null) => {
    const id = await one(admin.$client`
      insert into improvements (workspace_id, node_id, base_version, title_enc, why_enc,
                                new_body_enc, status, proposed_by, shared_by, citations)
      values (${boss.workspaceId}, ${file}, 1, '\\x00', '\\x00', '\\x00', 'accepted', ${by},
              ${sharedBy}, ${JSON.stringify(ids.map((ref) => ({ kind: 'memory', ref })))}::jsonb)
      returning id`);
    for (const memory of ids) {
      await admin.$client`
        insert into memory_targets (workspace_id, memory_id, node_id, state, improvement_id, score)
        values (${boss.workspaceId}, ${memory}, ${file}, 'cited', ${id}, 0.5)`;
    }
    return id;
  };
  const cited = (ids: string[]) =>
    both(async (tx) => {
      const rows = await tx.execute<{ id: string }>(
        sql`select id from file_cited_memories(${file}::uuid, null, 500)`,
      );
      return rows.map((row) => row.id).filter((id) => ids.includes(id));
    });
  const sees = (id: string) =>
    both(async (tx) => (await tx.execute(sql`select 1 from improvements where id = ${id}`)).length);

  it('leaves out a hidden memory a change cited', async () => {
    const hidden = (await stored([rule])).id;
    const open = (await stored(null)).id;
    await improvement(boss.principalId, [hidden, open]);
    expect(await cited([hidden, open])).toEqual({ alice: [hidden, open], carol: [open] });
  });

  it("leaves out a loop's change that cites a hidden memory, as the policy on improvements does", async () => {
    const hidden = (await stored([rule])).id;
    const open = (await stored(null)).id;
    const change = await improvement(loopAgent, [hidden, open]);
    expect(await sees(change)).toEqual({ alice: 1, carol: 0 });
    expect(await cited([hidden, open])).toEqual({ alice: [hidden, open], carol: [] });
  });

  it('counts a hidden memory as one that is gone in a change its owner shared', async () => {
    const hidden = (await stored([rule])).id;
    const open = (await stored(null)).id;
    const change = await improvement(loopAgent, [hidden, open], boss.principalId);
    expect(await sees(change)).toEqual({ alice: 1, carol: 0 });
    expect(await cited([hidden, open])).toEqual({ alice: [hidden, open], carol: [] });
    const missing = (id: string) =>
      both(async (tx) => {
        const citations = JSON.stringify([{ kind: 'memory', ref: id }]);
        const rows = await tx.execute<{ gone: boolean }>(
          sql`select cites_missing_memory(${citations}::jsonb) as gone`,
        );
        return rows[0]?.gone;
      });
    expect(await missing(hidden)).toEqual({ alice: false, carol: true });
    expect(await missing(randomUUID())).toEqual({ alice: true, carol: true });
  });
});

describe('digest_week_uses', () => {
  it('counts no use of a hidden memory', async () => {
    const hidden = (await stored([rule])).id;
    const open = (await stored(null)).id;
    for (const id of [hidden, open]) {
      await admin.$client`
        insert into usage_events (workspace_id, item_kind, item_id, principal_id, event)
        values (${boss.workspaceId}, 'memory', ${id}, ${boss.principalId}, 'read')`;
    }
    const used = await both(async (tx) => {
      const rows = await tx.execute<{ item_id: string }>(sql`
        select item_id from digest_week_uses(now() - interval '1 day', now() + interval '1 day')`);
      return rows.map((row) => row.item_id).sort();
    });
    expect(used).toEqual({ alice: [hidden, open].sort(), carol: [open] });
  });
});

describe('a forget', () => {
  const match = (key: string, near: string | null = null) =>
    both(async (tx) => {
      const rows = await tx.execute<{ memory_id: string }>(sql`
        select memory_id from forgotten_match(${team}::uuid, null, ${key}, 'fake', ${near},
                                              0.75, 5)`);
      return rows.map((row) => row.memory_id);
    });

  it('keeps the keys of the memory, in a nullable column with no default', async () => {
    expect((await kept((await forgotten([rule])).id))?.keys).toEqual([rule]);
    expect((await kept((await forgotten(null)).id))?.keys).toBeNull();
    const [column] = await admin.$client`
      select format_type(atttypid, atttypmod) as type, attnotnull as required, atthasdef as defaulted
        from pg_attribute
       where attrelid = 'forgotten_memories'::regclass and attname = 'access_keys'`;
    expect({ ...column }).toEqual({ type: 'uuid[]', required: false, defaulted: false });
  });

  it('is matched by its key and by its vector only for who holds its keys', async () => {
    const hidden = await forgotten([rule]);
    expect(await match(hidden.key)).toEqual({ alice: [hidden.id], carol: [] });
    expect(await match('other words', vector)).toEqual({ alice: [hidden.id], carol: [] });
    const open = await forgotten(null);
    expect((await match(open.key)).carol).toEqual([open.id]);
  });

  it('hands the text it kept only to who holds its keys', async () => {
    const hidden = await forgotten([rule]);
    const row = await kept(hidden.id);
    await admin.$client`update forgotten_memories set text_enc = ${SEALED} where id = ${row?.id ?? null}`;
    await admin.$client`delete from memories where id = ${hidden.id}`;
    const texts = await both(async (tx) => {
      const rows = await tx.execute<{ memory_id: string }>(sql`
        select memory_id
          from forgotten_kept_texts(${team}::uuid, null, array[${hidden.id}]::uuid[])`);
      return rows.map((found) => found.memory_id);
    });
    expect(texts).toEqual({ alice: [hidden.id], carol: [] });
  });

  it('is lifted only by who holds its keys', async () => {
    const hidden = await forgotten([rule]);
    const lift = async (tx: Tx) => {
      const rows = await tx.execute<{ n: number }>(sql`
        select lift_forgotten(${team}::uuid, null, array[${hidden.id}]::uuid[]) as n`);
      return rows[0]?.n;
    };
    expect(await as(carol, lift)).toBe(0);
    expect(await kept(hidden.id)).toBeDefined();
    expect(await as(alice, lift)).toBe(1);
    expect(await kept(hidden.id)).toBeUndefined();
  });

  it('gives its row to fill, and takes a text, only from who holds its keys', async () => {
    const hidden = await forgotten([rule]);
    const row = await kept(hidden.id);
    const empty = async (tx: Tx) =>
      (await tx.execute(sql`select 1 from forgotten_without_text(${hidden.id}::uuid)`)).length;
    expect(await both(empty)).toEqual({ alice: 1, carol: 0 });
    const fill = (tx: Tx) =>
      tx.execute(sql`select set_forgotten_text(${row?.id}::uuid, ${SEALED}::bytea)`);
    await as(carol, fill);
    expect(await as(alice, empty)).toBe(1);
    await as(alice, fill);
    expect(await as(alice, empty)).toBe(0);
  });

  it('follows a decision made after it, but not in a private place', async () => {
    const open = await forgotten(null);
    expect((await match(open.key)).carol).toEqual([open.id]);
    await decide(open.id, [rule]);
    expect((await kept(open.id))?.keys).toEqual([rule]);
    expect(await match(open.key)).toEqual({ alice: [open.id], carol: [] });
    await decide(open.id, []);
    expect((await match(open.key)).carol).toEqual([open.id]);

    // Forgotten in Carol's private place, then restored and moved to the team, where the rule covers
    // it: what Carol forgot in a private place stays Carol's.
    const mine = await node('folder', 'me', carol);
    const own = await stored(null, mine);
    await forget(carol, own.id);
    await admin.$client`
      update memories set status = 'unreviewed', valid_to = null, folder_node_id = ${team}
       where id = ${own.id}`;
    await decide(own.id, [rule]);
    expect((await kept(own.id))?.keys).toBeNull();
  });

  it('still stands for who cannot see that its words are live again', async () => {
    const open = await forgotten(null);
    await stored([rule], team, open.key);
    expect(await match(open.key)).toEqual({ alice: [], carol: [open.id] });
    expect(await match('other words', vector)).toEqual({ alice: [], carol: [open.id] });
  });
});

describe('memories_moved', () => {
  it('answers nothing for a hidden memory, and leaves its search text alone', async () => {
    const hidden = await stored([rule]);
    const moved = (words: string) => async (tx: Tx) => {
      const rows = await tx.execute(sql`
        select 1 from memories_moved(array[${hidden.id}]::uuid[], array[${hidden.chunk}]::uuid[],
                                     array[${words}]::text[])`);
      return rows.length;
    };
    const words = async () => {
      const [row] = await admin.$client`
        select search::text as words from chunks where id = ${hidden.chunk}`;
      return row?.words;
    };
    const unnamed = async (tx: Tx) =>
      (await tx.execute(sql`select 1 from memories_moved(array[${hidden.id}]::uuid[], '{}', '{}')`))
        .length;
    expect(await both(unnamed)).toEqual({ alice: 1, carol: 0 });
    await as(carol, moved('nonsense'));
    expect(await words()).toBe("'payrol':1");
    await as(alice, moved('salary'));
    expect(await words()).toBe("'salari':1");
  });
});

// DEV-33138: the time is when the oldest live memory that waits for its check was saved, and that
// memory shows only to the person it came from. Both callers in the domain ask for an admin, and the
// function answered any member the app role ran it for.
describe('access_check_down_since', () => {
  it('answers only an admin of the workspace, and anybody else as when nothing waits', async () => {
    await admin.$client`
      insert into loop_settings (workspace_id, enabled, monthly_cap_cents, access_down_since)
      values (${boss.workspaceId}, true, 1000, now() - interval '3 hours')
      on conflict (workspace_id) do update
        set enabled = true, monthly_cap_cents = 1000, access_down_since = excluded.access_down_since`;
    const since = async (caller: Caller) => {
      const [row] = await as(caller, (tx) =>
        tx.execute<{ since: string | null }>(sql`select access_check_down_since() as since`),
      );
      return row?.since ?? null;
    };
    // Alice's save waits for its check: its keys hold only her.
    const waiting = await stored([alice.principalId]);
    await admin.$client`
      insert into memory_access (memory_id, workspace_id, person_id, state, created_at)
      values (${waiting.id}, ${boss.workspaceId}, ${alice.principalId}, 'pending',
              now() - interval '2 hours')
      on conflict (memory_id) do update
        set state = 'pending', person_id = excluded.person_id, created_at = excluded.created_at`;
    try {
      expect(await since(boss)).not.toBeNull();
      // Not Carol, who may not know that it is there; nor Alice, whom neither status tells.
      expect({ carol: await since(carol), alice: await since(alice) }).toEqual({
        carol: null,
        alice: null,
      });
      // An agent is no admin, whoever it works for.
      const agent = { ...boss, principalId: loopAgent, kind: 'agent' as const };
      expect(await since(agent)).toBeNull();
    } finally {
      await admin.$client`update loop_settings set access_down_since = null`;
    }
  });
});

// DEV-33138: memories_hidden names what the caller may not read, so its answer is a secret in itself:
// for an id it is asked, it tells a hidden memory from one that never was, which no read by the id
// does. Only the app role runs it, for an agent's restore (packages/domain/src/memories/restore.ts),
// which uses it to leave those ids out and hands none of them on (definer-access.test.ts holds that
// it is asked for nowhere else).
describe('memories_hidden', () => {
  it('names a hidden memory and a hidden forget only among the ids asked, for the app role alone', async () => {
    const hidden = await stored([rule]);
    const open = await stored(null);
    const gone = await forgotten([rule]);
    await admin.$client`delete from memories where id = ${gone.id}`; // the forget outlives its row
    const never = randomUUID();
    const asked = [hidden.id, open.id, gone.id, never];
    const named = await both(async (tx) => {
      const rows = await tx.execute<{ id: string }>(
        sql`select memories_hidden(${uuids(asked)}::uuid[]) as id`,
      );
      return rows.map((row) => row.id).sort();
    });
    // Alice holds the rule's key: nothing is hidden from her. Carol gets the two, and no other id.
    expect(named).toEqual({ alice: [], carol: [hidden.id, gone.id].sort() });
    const [none] = await as(carol, (tx) =>
      tx.execute<{ n: number }>(sql`select count(*)::int as n from memories_hidden('{}'::uuid[])`),
    );
    expect(none?.n).toBe(0);
    const [grants] = await admin.$client`
      select has_function_privilege('public', p.oid, 'execute') as open,
             has_function_privilege('onebrain_app', p.oid, 'execute') as app,
             has_function_privilege('onebrain_loop', p.oid, 'execute') as loop,
             has_function_privilege('onebrain_worker', p.oid, 'execute') as worker
        from pg_proc p where p.proname = 'memories_hidden'`;
    expect({ ...grants }).toEqual({ open: false, app: true, loop: false, worker: false });
  });
});

// Its own settings stand beside the path: how it reads, no matter what the tables' statistics say.
it('stems_over is one too, for the API alone', async () => {
  const [row] = await admin.$client`
    select p.prosecdef as definer, p.proconfig as settings,
           has_function_privilege('public', p.oid, 'execute') as open,
           has_function_privilege('onebrain_app', p.oid, 'execute') as app,
           has_function_privilege('onebrain_loop', p.oid, 'execute') as loop,
           has_function_privilege('onebrain_worker', p.oid, 'execute') as worker
      from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname = 'stems_over'`;
  expect({ ...row }).toEqual({
    definer: true,
    settings: [
      'search_path=public, pg_temp',
      'enable_seqscan=off',
      'enable_sort=off',
      'plan_cache_mode=force_generic_plan',
    ],
    open: false,
    app: true,
    loop: false,
    worker: false,
  });
});

// It counts for whoever and whatever nodes it is told, so only chunks_kept may ask it, as the owner.
describe('chunks_kept_more', () => {
  const state = async () => {
    const rows = await admin.$client`
      select p.prosecdef as definer, p.proconfig as settings, p.proowner = k.proowner as same_owner,
             has_function_privilege('public', p.oid, 'execute') as open,
             has_function_privilege('onebrain_app', p.oid, 'execute') as app,
             has_function_privilege('onebrain_loop', p.oid, 'execute') as loop,
             has_function_privilege('onebrain_worker', p.oid, 'execute') as worker
        from pg_proc p join pg_proc k on k.proname = 'chunks_kept' and k.pronamespace = p.pronamespace
       where p.pronamespace = 'public'::regnamespace and p.proname = 'chunks_kept_more'`;
    return rows.map((row) => ({ ...row }));
  };
  const RIGHT = {
    definer: false,
    settings: ['search_path=public, pg_temp'],
    same_owner: true,
    open: false,
    app: false,
    loop: false,
    worker: false,
  };

  it('is a step of chunks_kept alone, which no role may ask for', async () => {
    expect(await state()).toEqual([RIGHT]);
    const ask = sql`select chunks_kept_more(${boss.workspaceId}, ${uuids([team])}::uuid[], false,
                                            ${carol.principalId}, null, false, 0)`;
    for (const role of ['app', 'loop', 'worker'] as const) {
      await expect(database.connect(role).execute(ask), role).rejects.toMatchObject({
        cause: { code: '42501' },
      });
    }
  });

  // `create or replace` keeps the grants a function has. The definer is the form of before the review.
  it('is that again after a deploy over a definer form with a grant for every role', async () => {
    const file = readFileSync(new URL('../sql/401-search-kept.sql', import.meta.url), 'utf8');
    /** As the migrate step runs a file: as the role that owns the functions. */
    const migrated = (text: string) =>
      admin.transaction(async (tx) => {
        await tx.execute(sql`set local role onebrain_owner`);
        await tx.execute(sql.raw(text));
      });
    await migrated(`
      alter function chunks_kept_more security definer;
      grant execute on function chunks_kept_more
        to public, onebrain_app, onebrain_loop, onebrain_worker;`);
    const stray = { open: true, app: true, loop: true, worker: true };
    expect(await state()).toEqual([{ ...RIGHT, ...stray, definer: true }]);
    for (let run = 0; run < 2; run += 1) {
      await migrated(file);
      expect(await state()).toEqual([RIGHT]);
    }
  });

  // What the grants keep out, the policy of memory_counts keeps out too: a copy that the app may run
  // counts nothing the caller may not read, whatever nodes and whoever it is told.
  it('counts only what the caller may read, were the app let run it', async () => {
    const secret = await node('folder', `me/${randomUUID()}`, alice); // hers alone
    await stored(null, secret);
    await stored(null);
    await admin.$client`
      insert into memories (workspace_id, owner_principal_id, text_enc, author_principal_id, dedupe_key)
      values (${boss.workspaceId}, ${alice.principalId}, ${SEALED}, ${alice.principalId}, ${randomUUID()})`;
    const [made] = await admin.$client<{ copy: string }[]>`
      select replace(pg_get_functiondef('chunks_kept_more'::regproc),
                     'chunks_kept_more', 'chunks_kept_more_open') as copy`;
    await admin.$client.unsafe(`${made?.copy};
      grant execute on function chunks_kept_more_open to onebrain_app;`);
    try {
      const more = async (tx: Tx | Db, nodes: string[], own: boolean) => {
        const [row] = await tx.execute<{ more: boolean }>(sql`
          select chunks_kept_more_open(${boss.workspaceId}, ${uuids(nodes)}::uuid[], ${own},
                                       ${alice.principalId}, null, false, 0) as more`);
        return row?.more;
      };
      for (const [what, nodes, own, carols] of [
        ['a folder both read', [team], false, true],
        ["Alice's folder", [secret], false, false],
        ["Alice's memories with no folder", [], true, false],
      ] as const) {
        const asked = (tx: Tx | Db) => more(tx, [...nodes], own);
        expect({ what, owner: await asked(admin), ...(await both(asked)) }).toEqual({
          what,
          owner: true,
          alice: true,
          carol: carols,
        });
      }
    } finally {
      await admin.$client.unsafe('drop function chunks_kept_more_open');
    }
  });
});

it('are definer functions with a fixed search path that only their callers may run', async () => {
  const rows = await admin.$client`
    select p.proname as name, p.prosecdef and p.proconfig = array['search_path=public, pg_temp'] as safe,
           has_function_privilege('public', p.oid, 'execute') as open,
           has_function_privilege('onebrain_app', p.oid, 'execute') as app,
           has_function_privilege('onebrain_loop', p.oid, 'execute') as loop
      from pg_proc p
     where p.pronamespace = 'public'::regnamespace
       and p.proname in ('chunks_matching', 'chunks_telling', 'file_cited_memories', 'cites_missing_memory',
                         'stems_held', 'chunks_kept',
                         'digest_week_uses', 'forgotten_match', 'forgotten_kept_texts',
                         'lift_forgotten', 'forgotten_without_text', 'set_forgotten_text',
                         'memories_moved', 'keep_forgotten_vector', 'memories_access_forgotten')
     order by p.proname`;
  // chunks_matching once: the form with one argument, which knew no rule, is gone.
  expect(rows).toHaveLength(15);
  for (const row of rows) {
    const trigger = ['keep_forgotten_vector', 'memories_access_forgotten'].includes(row.name);
    expect({ ...row }).toEqual({
      name: row.name,
      safe: true,
      open: false,
      app: !trigger,
      loop: false,
    });
  }
});
