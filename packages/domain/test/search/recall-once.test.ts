// DEV-35179: a recall works out once which folders its caller may read, and asks for that set as seldom
// as it can. Every table a statement reads as the caller has Postgres unpack and hash the whole set
// again, 4 ms at 20,000 folders, and each trip is a wait of its own on a server whose database is elsewhere. This counts them
// where a large workspace is: over the lists, in a workspace too big to read every chunk of.
import { createDb } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Ctx } from '../../src/index.ts';
import { LISTS_INDEX } from '../../src/search/query.ts';
import { search } from '../../src/search/search.ts';
import { wire } from '../wire.ts';
import { basis, type Fixture, setup } from './fixture.ts';

/** A model recall has a bar for (RECALL_BARS). */
const MODEL = 'qwen3-embedding-8b@api.melious.ai/v1';
/** More than recall reads all of (chunks_kept), and than it looks a word up in (WORDS_READ). */
const MANY = 5_100;

let fx: Fixture;
let through: Awaited<ReturnType<typeof wire>>;
let db: Ctx['db'];
const ids: Record<string, string> = {};

/** A unit vector at this cosine similarity to basis(0). */
const at = (similarity: number, axis: number) =>
  basis(axis).map((v, i) => (i === 0 ? similarity : v * Math.sqrt(1 - similarity ** 2)));

beforeAll(async () => {
  fx = await setup();
  await fx.file('clients/acme/x.md', 'start');
  await fx.admin.execute(sql`drop index chunk_embeddings_embedding_hnsw_idx`);
  // Every one of them says "renewal", and none is near the prompt.
  await fx.admin.execute(sql`
    with m as (
      insert into memories (workspace_id, folder_node_id, text_enc, status, author_principal_id,
                            dedupe_key, source_tier)
      select f.workspace_id, f.id, '\\x00'::bytea, 'accepted', ${fx.a}, 'far ' || i, 1
        from nodes f, generate_series(1, ${MANY}) i
       where f.workspace_id = ${fx.kenso} and f.path = 'clients/acme'
      returning id, workspace_id, folder_node_id),
    c as (
      insert into chunks (workspace_id, owner_kind, owner_id, node_id, ordinal, text_enc, search)
      select workspace_id, 'memory', id, folder_node_id, 0, '\\x00'::bytea,
             to_tsvector('english', 'renewal') from m
      returning id, workspace_id, node_id)
    insert into chunk_embeddings (workspace_id, chunk_id, node_id, model_id, embedding)
    select workspace_id, id, node_id, ${MODEL}, ${`[${basis(900).join(',')}]`}::halfvec(1024) from c`);
  // Near with the rare word, near without it, and far with it: the last only the words find.
  const some = [
    ['both', 'The ferry renewal is in March', 0.8],
    ['near', 'Their renewal moved to May', 0.75],
    ['word', 'The ferry leaves at noon', 0.3],
  ] as const;
  for (const [axis, [name, text, similarity]] of some.entries()) {
    const id = await fx.memory(text, 'clients/acme', 'accepted');
    await fx.admin.execute(sql`update memories set source_tier = 1 where id = ${id}`);
    await fx.admin.execute(sql`
      insert into chunk_embeddings (workspace_id, chunk_id, node_id, model_id, embedding)
      select workspace_id, id, node_id, ${MODEL},
             ${`[${at(similarity, axis + 1).join(',')}]`}::halfvec(1024)
        from chunks where owner_id = ${id}`);
    ids[name] = id;
  }
  await fx.admin.execute(
    sql.raw(`create index ${LISTS_INDEX} on chunk_embeddings
      using ivfflat ((l2_normalize(embedding)::halfvec(1024)) halfvec_ip_ops) with (lists = 5)`),
  );
  await fx.admin.execute(sql`analyze`);
  const [row] = await fx.admin.execute<{ name: string }>(sql`select current_database() as name`);
  // As on a table of over twice what a walk of the graph visits; and Postgres counts each call.
  await fx.admin.execute(sql.raw(`alter database ${row?.name} set hnsw.max_scan_tuples = 1000`));
  await fx.admin.execute(sql.raw(`alter database ${row?.name} set track_functions = 'all'`));
  through = await wire(fx.database.appUrl);
  db = createDb(through.url, { max: 1 });
  await recall(); // opens the one connection
}, 120_000);
afterAll(async () => {
  await db?.$client.end({ timeout: 5 });
  through?.close();
  await fx?.close();
});

const recall = async () => {
  const embed = async () => ({ embedding: basis(0), modelId: MODEL });
  const input = { query: 'ferry renewal', mode: 'recall' as const };
  return (await search({ ...fx.ctx, db, embed }, fx.asA, input)).data.map((hit) => hit.id);
};

/** How often Postgres ran these functions so far, over every connection. */
const calls = async () => {
  await db.execute(sql`select pg_stat_force_next_flush()`);
  const rows = await fx.admin.execute<{ name: string; calls: number }>(sql`
    select funcname as name, calls::int from pg_stat_user_functions
     where funcname in ('readable_node_ids', 'readable_node_ids_now')`);
  return Object.fromEntries(rows.map((row) => [row.name, row.calls]));
};

it('a recall is 10 trips and 19 statements', async () => {
  through.reset();
  expect(await recall()).toEqual([ids.both]);
  const sent = through.sent();
  const parts = [
    'begin',
    "set_config('app.workspace_id'",
    'from "workspace_keys"',
    'workspace_vectors_estimate() > 2', // how it walks, with what it asks of the prompt itself
    'stems_common(',
    'stems_over(',
    'chunks_matching(',
    "set_config('enable_sort', 'off'",
    'declare nearest_walk',
    "set_config('enable_sort', 'on'",
    'fetch 32 from nearest_walk',
    'c.id as read, c.owner_id as memory', // all that ranking and a result need of the chunks it met
    'close nearest_walk', // sent with that
    'with found as materialized', // how near the one is that only the words found
    'from memories m left join item_usage', // with their status and kind
    'from "workspace_keys"',
    'insert into usage_events',
    'insert into "audit_events"',
    'commit',
  ];
  expect(sent, sent.join('\n')).toHaveLength(parts.length);
  for (const [i, part] of parts.entries()) expect(sent[i], sent.join('\n')).toContain(part);
  expect([through.trips(), through.commits()]).toEqual([10, 1]);
});

// A table looks a row's folder up in the kept set by halves and asks for the set twice, 0.2 ms each
// (102-readable-once.sql, 3.). What hashes it, 4 ms each: stems_held, twice, and chunks_matching.
// The set is worked out by the first recall after a change to access, and the next one takes the
// set that one kept (440-readable-until-access-changes.sql, DEV-35560).
it('it works out the folders its caller may read once, and hashes them 3 times', async () => {
  const ran = async () => {
    const before = await calls();
    await recall();
    const after = await calls();
    const more = (name: string) => (after[name] ?? 0) - (before[name] ?? 0);
    return [more('readable_node_ids_now'), more('readable_node_ids')];
  };
  // A change to access: no set from before it is taken.
  await fx.admin.execute(sql`insert into access_changes default values`);
  expect(await ran()).toEqual([1, 9 * 2 + 3]);
  expect(await ran()).toEqual([0, 9 * 2 + 3]);
});

/** A folder with one memory of the same words, `similarity` near: made once, whichever test asks first. */
const placed = async (folder: string, similarity: number) => {
  if (ids[folder]) return;
  await fx.file(`${folder}/x.md`, 'start');
  const id = await fx.memory('The ferry renewal is in March', folder, 'accepted');
  await fx.admin.execute(sql`update memories set source_tier = 1 where id = ${id}`);
  await fx.admin.execute(sql`
    insert into chunk_embeddings (workspace_id, chunk_id, node_id, model_id, embedding)
    select workspace_id, id, node_id, ${MODEL}, ${`[${at(similarity, 20).join(',')}]`}::halfvec(1024)
      from chunks where owner_id = ${id}`);
  ids[folder] = id;
};
const node = (path: string) =>
  sql`(select id from nodes where workspace_id = ${fx.kenso} and path = ${path} and deleted_at is null)`;
/** A workspace agent, which reads what it was granted, and what moves its grant in one transaction. */
const mover = async (name: string) => {
  const [bot] = await fx.admin.execute<{ id: string }>(sql`
    insert into principals (kind, display_name, workspace_id, owner_kind)
    values ('agent', ${name}, ${fx.kenso}, 'workspace') returning id`);
  const agent = bot?.id as string;
  const caller = {
    ...fx.asA,
    principalId: agent,
    actsAs: agent,
    kind: 'agent' as const,
    email: null,
    role: null,
  };
  const grant = (path: string) => sql`
    insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role)
    values (${fx.kenso}, ${node(path)}, 'principal', ${agent}, 'view')`;
  const moveTo = (path: string) =>
    fx.admin.transaction(async (tx) => {
      await tx.execute(sql`delete from grants where grantee_id = ${agent}`);
      await tx.execute(grant(path));
    });
  return { agent, caller, grant, moveTo };
};

// Each statement of a recall reads what its caller may read at that moment (READ COMMITTED, and since
// DEV-35179 the readable set with it: 442-readable-new-nodes.sql). Before, a recall kept its first set to
// its end: it never saw two moments, and it showed a memory of a folder that its caller had lost by then.
// So now the two halves of one recall may see two moments, and this says what may come of it. The grant
// lies on acme (a) or on beta (b) at each of the four reads: all 16 ways, by up to three moves in one recall.
describe('a grant that moves inside one recall', () => {
  /** The last statement before the words half, before the walk, and before what ranks and shows. */
  const BEFORE = [
    /stems_common\(/,
    /chunks_matching\(| best as \(/,
    /^close nearest_walk|^with scoped as/,
  ];
  const FOLDERS: Record<string, string> = { a: 'clients/acme', b: 'clients/beta' };
  let bot: Awaited<ReturnType<typeof mover>>;
  beforeAll(async () => {
    await placed('clients/beta', 0.8);
    bot = await mover('inside');
  });

  /** What a recall shows, best first, with the scores: `way` says where the grant is at each read. */
  const along = async (way: string) => {
    let now = way[0] as string;
    await bot.moveTo(FOLDERS[now] as string);
    through.after(async (text) => {
      const read = BEFORE.findIndex((last) => last.test(text)) + 1;
      if (read === 0 || way[read] === now) return undefined;
      now = way[read] as string;
      await bot.moveTo(FOLDERS[now] as string); // Postgres ran `text`, and the client does not know yet
      return undefined;
    });
    try {
      const embed = async () => ({ embedding: basis(0), modelId: MODEL });
      const input = { query: 'ferry renewal', mode: 'recall' as const };
      const { data } = await search({ ...fx.ctx, db, embed }, bot.caller, input);
      expect(now, `${way}: every move was made`).toBe(way.at(-1));
      return data.map(({ id, score }) => ({
        name: Object.keys(ids).find((name) => ids[name] === id) ?? id,
        score,
      }));
    } finally {
      through.after();
    }
  };

  it('it shows only what the caller may read when it ranks, and nothing of what they never may', async () => {
    const every = async () => {
      const ways: Record<string, Awaited<ReturnType<typeof along>>> = {};
      for (let i = 0; i < 16; i++) {
        const way = i.toString(2).padStart(4, '0').replaceAll('0', 'a').replaceAll('1', 'b');
        ways[way] = await along(way);
      }
      return ways;
    };
    const without = await every();
    const beta = 'clients/beta';
    for (const [way, hits] of Object.entries(without)) {
      const readable = way.endsWith('a') ? ['both', 'near', 'word'] : [beta];
      for (const { name } of hits) expect(readable, way).toContain(name);
    }
    // The reads in order: how it reads at all, the words half, the walk, the ranking.
    const names = Object.entries(without).map(([way, hits]) => [way, hits.map(({ name }) => name)]);
    expect(Object.fromEntries(names)).toEqual({
      aaaa: ['both'],
      aaab: [],
      aaba: ['both'],
      aabb: [beta],
      abaa: ['both', 'near'], // the next test
      abab: [beta],
      abba: [],
      abbb: [beta],
      // Who reads few chunks as it begins has those alone read, so a folder it gets later adds nothing.
      baaa: [],
      baab: [],
      baba: [],
      babb: [beta],
      bbaa: [],
      bbab: [beta],
      bbba: [],
      bbbb: [beta],
    });
    // Nearest of all, with every word, in a folder it is never given: no row, no order and no score tells.
    await placed('clients/secret', 0.95);
    expect(await every()).toEqual(without);
  }, 60_000);

  // From the security review of #1166: 1 of 3,286 recalls beside a moving grant showed `both` and `near`.
  // The words half looked while the grant was on beta, so it found neither. The walk then met the two with
  // the grant back on acme, and took it that they share no word with the prompt, as the words half gives
  // every match when no word is too common to look up. So how near they are decides alone, and there `near`
  // is within the gap of `both`, where the rare word puts them far apart. Both lie in the one folder the
  // caller may read again: a memory too many for one prompt, and nothing of another folder.
  it('away for the words half alone, it shows a second memory of the folder, for that one recall', async () => {
    const [usual] = await along('aaaa');
    const [both, near, ...more] = await along('abaa');
    expect([both?.name, near?.name, more]).toEqual(['both', 'near', []]);
    // By nearness alone, 0.8 and 0.75: the 0.3 that the words add at most is in neither
    // (three places: the vectors are kept in 16 bits).
    expect((usual?.score ?? 0) - (both?.score ?? 0)).toBeCloseTo(0.3, 3);
    expect((both?.score ?? 0) - (near?.score ?? 0)).toBeCloseTo(0.05, 3);
    expect(await along('aaaa')).toEqual([usual]);
  });
});

// The set a recall takes outlives requests, and no change of access: so a change holds for every recall
// that begins after it, and for one under way from its next statement on (442-readable-new-nodes.sql).
// What that one had found in a folder the caller lost is dropped when it is ranked, so it may show nothing
// (each kind of change, after each statement: recall-access-change.test.ts).
it('a recall beside changes of access never shows two folders at once, and the next one shows the new', async () => {
  // The same words and as near: in a second folder, and nearest of all in one it never has.
  await placed('clients/beta', 0.8);
  await placed('clients/secret', 0.95);
  const { agent, caller, grant, moveTo } = await mover('beside');
  const pool = createDb(fx.database.appUrl, { max: 4 });
  const embed = async () => ({ embedding: basis(0), modelId: MODEL });
  const shown = async () =>
    (
      await search({ ...fx.ctx, db: pool, embed }, caller, {
        query: 'ferry renewal',
        mode: 'recall',
      })
    ).data
      .map((hit) => hit.id)
      .join();
  const { both, near, 'clients/beta': beta } = ids;
  try {
    expect(await shown()).toBe('');
    await fx.admin.execute(grant('clients/acme'));
    expect(await shown()).toBe(both);

    // From one folder to the other, in one transaction, while three others ask without a pause.
    let over = false;
    const seen: string[] = [];
    const beside = Array.from({ length: 3 }, async () => {
      while (!over) seen.push(await shown());
    });
    try {
      for (let i = 0; i < 40; i++) {
        await moveTo(i % 2 === 0 ? 'clients/beta' : 'clients/acme');
        expect(await shown(), `after change ${i}`).toBe(i % 2 === 0 ? beta : both);
      }
    } finally {
      over = true;
      await Promise.all(beside);
    }
    // One of the two folders alone, or nothing where the change came in the middle: never both folders,
    // never the one it was never given. Of acme one memory, or the two where the grant went away and came
    // back inside one recall (the test above): no other answer there is.
    const may = [both, beta, '', `${both},${near}`];
    expect(seen.filter((answer) => !may.includes(answer))).toEqual([]);
    expect(seen).toEqual(expect.arrayContaining([both, beta]));

    // Each other way to lose a place or to get one, the recall right after it (it holds acme now).
    const changes: [string, ReturnType<typeof sql>, string][] = [
      [
        'restricted: a grant above counts still',
        sql`update nodes set access = 'restricted' where id = ${node('clients/acme')}`,
        both as string,
      ],
      ['deleted', sql`update nodes set deleted_at = now() where id = ${node('clients/acme')}`, ''],
      [
        'back',
        sql`update nodes set deleted_at = null, access = 'open' where workspace_id = ${fx.kenso} and path = 'clients/acme'`,
        both as string,
      ],
      ['the grant taken back', sql`delete from grants where grantee_id = ${agent}`, ''],
      [
        'a group gets it',
        sql`
        with g as (insert into groups (workspace_id, name) values (${fx.kenso}, 'bots') returning id),
        m as (insert into group_members (workspace_id, group_id, principal_id) select ${fx.kenso}, id, ${agent} from g)
        insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role)
        select ${fx.kenso}, ${node('clients/beta')}, 'group', id, 'view' from g`,
        beta as string,
      ],
      ['out of the group', sql`delete from group_members where principal_id = ${agent}`, ''],
    ];
    for (const [what, change, expected] of changes) {
      await fx.admin.execute(change);
      expect(await shown(), what).toBe(expected);
    }

    // A folder moved under one it reads, and out again.
    await fx.file('vault/x.md', 'start');
    await fx.admin.execute(grant('vault'));
    expect(await shown(), 'a grant on an empty folder').toBe('');
    const move = (from: string, to: string) => sql`
      update nodes n set path = ${to} || substr(n.path, length(${from}) + 1),
             parent_id = case when n.path = ${`${from}/beta`} then t.id else n.parent_id end,
             ancestors = t.id || n.ancestors[2:]
        from nodes t
       where t.workspace_id = ${fx.kenso} and t.path = ${to} and n.workspace_id = ${fx.kenso}
         and (n.path = ${`${from}/beta`} or starts_with(n.path, ${`${from}/beta/`}))`;
    await fx.admin.execute(move('clients', 'vault'));
    expect(await shown(), 'moved under its grant').toBe(beta);
    await fx.admin.execute(move('vault', 'clients'));
    expect(await shown(), 'moved away').toBe('');

    // A person: by their role, by their key's place, and once they are removed.
    const person = async (pathPrefix: string | null = null) =>
      (
        await search(
          { ...fx.ctx, db: pool, embed },
          { ...fx.asA, pathPrefix },
          {
            query: 'ferry renewal',
            mode: 'recall',
          },
        )
      ).data.map((hit) => hit.id);
    const role = (is: string) =>
      sql`update workspace_members set role = ${is} where workspace_id = ${fx.kenso} and principal_id = ${fx.a}`;
    const secret = ids['clients/secret'];
    expect(await person()).toContain(secret);
    expect(await person('clients/beta')).toEqual([beta]);
    await fx.admin.execute(
      sql`update nodes set access = 'restricted' where id = ${node('clients/secret')}`,
    );
    expect(await person(), 'restricted').not.toContain(secret);
    await fx.admin.execute(role('admin'));
    expect(await person(), 'an admin').toContain(secret);
    await fx.admin.execute(role('viewer'));
    expect(await person(), 'an admin no more').not.toContain(secret);
    await fx.admin.execute(
      sql`delete from workspace_members where workspace_id = ${fx.kenso} and principal_id = ${fx.a}`,
    );
    expect(await person(), 'removed').toEqual([]);
  } finally {
    await pool.$client.end({ timeout: 5 });
  }
}, 60_000);
