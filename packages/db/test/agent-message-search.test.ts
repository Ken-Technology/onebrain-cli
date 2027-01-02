// DEV-33784: search over past messages at the database level (sql/422-agent-message-search.sql): what the
// typed words ask for, which rows a caller finds, the newest of all they may read, and how many rows are
// read for it. The rows are written by hand: what a send makes of a text is in talks.test.ts. A note and a
// message of a talk have their message behind them, as the search asks that one too before it counts a row.
import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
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
type Hit = { found: string; hit: string; at: string };

let database: TestDatabase;
let admin: Db;
let app: Db;

/** A workspace of its own for a test, with two people in it. */
let workspaces = 0;
const people = async (): Promise<[alice: Caller, bob: Caller]> => {
  const name = `w${++workspaces}`;
  const alice = await seed(admin, name);
  const [user] = await admin.$client`
    insert into principals (kind, display_name, email)
    values ('user', 'bob', ${`bob-${name}@test`}) returning id`;
  await admin.$client`
    insert into workspace_members (workspace_id, principal_id, role)
    values (${alice.workspaceId}, ${user?.id}, 'editor')`;
  return [alice, { ...alice, principalId: user?.id, actsAs: user?.id, role: 'editor' }];
};

type Rows = {
  /** How many, a second apart, the newest one `ago` seconds old. */
  many?: number;
  ago: number;
  words: string;
  finds?: 'talk' | 'job' | 'note';
  /** The talk or job all of them are of. Without one each finds itself. */
  found?: string;
  audience?: string;
  /** Whose agent got them, when that is not `by`. */
  to?: Caller;
  keys?: string[];
  checkedAt?: Date;
};
/** A session of each person, to write the messages of a test from and to. */
const sessions = new Map<string, Promise<string>>();
const sessionOf = (of: Caller): Promise<string> => {
  const key = `${of.workspaceId} ${of.principalId}`;
  const made = async () => {
    const id = randomUUID();
    await admin.$client`
      insert into agent_sessions (id, workspace_id, address, principal_id, person_id, root_id, job_id,
                                  harness, client_session)
      values (${id}, ${of.workspaceId}, ${`s${id.slice(0, 8)}`}, ${of.principalId}, ${of.principalId},
              ${id}, ${id}, 'claude-code', ${id})`;
    return id;
  };
  if (!sessions.has(key)) sessions.set(key, made());
  return sessions.get(key) as Promise<string>;
};
/** Rows of messages between two agents of `by`, newest first. Answers what they find. */
const write = async (by: Caller, rows: Rows): Promise<string[]> => {
  const { many = 1, ago, words, finds = 'note', found = null, keys = null } = rows;
  const [from, to] = [await sessionOf(by), await sessionOf(rows.to ?? by)];
  // A message for each row, with the same rights. One in a talk is asked beside its talk.
  const made = await admin.$client`
    with words as (
      insert into agent_message_words (id, workspace_id, finds, found_id, at, audience_id, person_ids,
                                       access_keys, access_checked_at, stems)
      select id, ${by.workspaceId}, ${finds}, coalesce(${found}::uuid, id),
             date_trunc('second', now()) - make_interval(secs => ${ago} + n - 1),
             ${rows.audience ?? by.workspaceId}, array[${by.principalId}, ${(rows.to ?? by).principalId}]::uuid[],
             ${keys}::uuid[], ${rows.checkedAt?.toISOString() ?? null}::timestamptz, strip(to_tsvector('english', ${words}))
        from (select gen_random_uuid() as id, n from generate_series(1, ${many}) n) made
      returning *),
    messages as (
      insert into agent_messages (id, workspace_id, kind, state, from_id, from_person_id, to_id, to_person_id,
                                  created_at, audience_id, access_keys, access_checked_at, talk_id)
      select w.id, w.workspace_id, 'note', 'delivered', ${from}, w.person_ids[1], ${to}, w.person_ids[2],
             w.at, w.audience_id, w.access_keys, w.access_checked_at,
             case when w.finds = 'talk' then w.found_id end
        from words w where w.finds <> 'job')
    select found_id, at from words`;
  return [...made].sort((a, b) => b.at - a.at).map((row) => row.found_id);
};
/** The row of a talk, which says who reads it as a whole. */
const talkOf = async (by: Caller, keys: string[] | null = null): Promise<string> => {
  const [row] = await admin.$client`
    insert into agent_talks (workspace_id, audience_id, crosses, job_ids, person_ids, access_keys,
                             access_checked_at)
    values (${by.workspaceId}, ${by.workspaceId}, true, '{}', ${[by.principalId]}::uuid[],
            ${keys}::uuid[], now()) returning id`;
  return row?.id;
};
const analyze = () => admin.$client`vacuum (analyze) agent_message_words`;

/** `query`: whole words, and behind a "+" the start of one more. */
const matching = async (tx: Tx, finds: string, query: string, limit: number): Promise<Hit[]> => {
  const [whole, start] = query.split('+').map((one) => one.trim() || null);
  const hits = await tx.execute<Hit>(sql`
    select found_id as found, hit_id as hit, at::text
      from agent_words_matching(${finds}, ${whole}::tsquery, ${start ?? null}::tsquery, ${limit})`);
  return [...hits];
};
const search = (by: Caller, query: string, limit = 11, finds = 'note') =>
  withPrincipal(app, by, (tx) => matching(tx, finds, query, limit));
const found = async (by: Caller, query: string, limit = 11, finds = 'note') =>
  (await search(by, query, limit, finds)).map((hit) => hit.found);

/** The same search, with what it read: scans of both indexes, and entries of the one by time. */
const counted = (by: Caller, query: string, limit: number) =>
  withPrincipal(app, by, async (tx) => {
    // They also count what this connection did just before, so only the difference says anything.
    const reads = async () => {
      const [row] = await tx.execute<{ time: number; entries: number; words: number }>(sql`
        select pg_stat_get_xact_numscans('agent_message_words_time_idx'::regclass)::int as time,
               pg_stat_get_xact_tuples_returned('agent_message_words_time_idx'::regclass)::int as entries,
               pg_stat_get_xact_numscans('agent_message_words_note_stems_idx'::regclass)::int as words`);
      return row as { time: number; entries: number; words: number };
    };
    const before = await reads();
    const hits = await matching(tx, 'note', query, limit);
    const after = await reads();
    return {
      found: hits.map((hit) => hit.found),
      time: after.time - before.time,
      entries: after.entries - before.entries,
      words: after.words - before.words,
    };
  });

beforeAll(async () => {
  database = await createTestDatabase();
  admin = database.connect('admin');
  app = database.connect('app');
}, 120_000);
afterAll(() => database?.drop());

describe('agent_message_query', () => {
  type Query = { whole: string | null; start: string | null; marks: string[] };
  const query = async (words: string[], names: string[] = [], last = ''): Promise<Query> => {
    const list = (all: string[]) =>
      all.length ? sql`array[${sql.join(all, sql`, `)}]::text[]` : sql`'{}'::text[]`;
    const [row] = await admin.execute<Query>(sql`
      select whole::text, start::text, marks
        from agent_message_query(${list(words)}, ${list(names)}, ${last})`);
    return row as Query;
  };

  it('asks for every word and name, and for the last one as the start of one', async () => {
    expect(await query(['the', 'billing'], ['dev-431', '2261'], 'src')).toEqual({
      whole: "'bill' & 'dev-431' & '2261'",
      start: "'src':*",
      marks: ['billing', 'src'],
    });
    // A name that is still being typed has no stem, and one of them is all there is to ask for.
    expect(await query([], ['packages-db'], 'db-s')).toEqual({
      whole: "'packages-db'",
      start: "'db-s':*",
      marks: ['db-s'],
    });
    expect((await query([], [], '02e74f')).start).toBe("'02e74f':*");
  });

  it('asks for what a word may be kept as before its last letter is typed', async () => {
    const starts = { runn: 'run', settin: 'set', configurat: 'configur', implementat: 'implement' };
    for (const [last, stem] of Object.entries({
      ...starts,
      productio: 'product',
      happy: 'happi',
    })) {
      const { start, marks } = await query([], [], last);
      expect(start?.split(' | '), last).toContain(`'${stem}'`);
      expect(start?.split(' | ')[0], last).toBe(`'${last}':*`);
      expect(marks, last).toContain(stem);
    }
    // Two letters start too many words.
    expect((await query([], [], 'us')).start).toBe("'us':*");
    // What starts with these letters is found by them already.
    expect((await query([], [], 'bill')).start).toBe("'bill':*");
  });

  it('takes a stop word as there, but alone and still typed as the start of a longer one', async () => {
    expect(await query(['the'])).toEqual({ whole: null, start: null, marks: [] });
    expect(await query([])).toEqual({ whole: null, start: null, marks: [] });
    expect((await query(['the'], [], 'th')).start).toBe("'th':*");
    expect((await query([], [], 'the')).start).toBe("'the':*");
    expect(await query(['billing'], [], 'the')).toMatchObject({ whole: "'bill'", start: null });
  });

  it('takes any word for a word', async () => {
    for (const odd of [
      "it's\\x",
      "'",
      '\\',
      "a' | 'b",
      '!x',
      'a:*',
      '<->',
      '&',
      '(',
      '\u{1F600}',
    ]) {
      expect(await query([odd], [odd], odd), odd).not.toBeUndefined();
    }
    expect((await query([], ["a' | 'b"])).whole).toBe("'a'' | ''b'");
  });
});

describe('agent_words_matching', () => {
  it('finds what is older than many rows without the word', async () => {
    const [alice] = await people();
    const old = await write(alice, { many: 3, ago: 100_000, words: 'marigold and rate' });
    await write(alice, { many: 6_000, ago: 1, words: 'the rate is net' });
    await analyze();
    const read = await counted(alice, 'marigold', 11);
    expect(read.found).toEqual(old);
    // The newest 200 gave none, so the word index is asked for the rest and no more are read by time.
    expect(read.words).toBeGreaterThan(0);
    expect(read.entries).toBeLessThanOrEqual(2 * 201);
    expect(await found(alice, 'marigold', 2)).toEqual(old.slice(0, 2));
    expect(await found(alice, 'marigold & net')).toEqual([]);
  });

  // Both with a word that thousands of older rows have: a rare one is found in the word index at once.
  it('reads the newest rows alone, and no further than it takes to fill the page', async () => {
    const [alice] = await people();
    const newest = await write(alice, { many: 12, ago: 1, words: 'marigold' });
    await write(alice, { many: 5_000, ago: 100, words: 'the rate is net' });
    await write(alice, { many: 20_000, ago: 100_000, words: 'marigold' });
    await analyze();
    const read = await counted(alice, 'marigold', 11);
    expect(read.found).toEqual(newest.slice(0, 11));
    expect(read.words).toBe(0);
    expect(read.time).toBe(1);
    expect(read.entries).toBeLessThanOrEqual(11);
  });

  it('reads on when they hold some, and gives the newest of all, each talk once', async () => {
    const [alice] = await people();
    const twice = randomUUID();
    const first = await write(alice, { many: 3, ago: 10, words: 'marigold' });
    await write(alice, { ago: 5, words: 'marigold', found: twice });
    await write(alice, { many: 3_000, ago: 100, words: 'net' });
    await write(alice, { ago: 4_000, words: 'marigold', found: twice });
    const second = await write(alice, { many: 20, ago: 5_000, words: 'marigold' });
    await write(alice, { many: 40_000, ago: 6_000, words: 'net' });
    await write(alice, { many: 60_000, ago: 100_000, words: 'marigold' });
    await analyze();
    const read = await counted(alice, 'marigold', 11);
    expect(read.found).toEqual([twice, ...first, ...second.slice(0, 7)]);
    expect(read.words).toBe(0);
  });

  it('gives a talk once, with its newest message that matches', async () => {
    const [alice] = await people();
    const talk = await talkOf(alice);
    const of = { finds: 'talk', found: talk } as const;
    await write(alice, { ...of, many: 40, ago: 100, words: 'marigold' });
    await write(alice, { ...of, ago: 1, words: 'net' });
    const [newest] = await admin.$client`
      select id, at::text from agent_message_words
       where found_id = ${talk} and stems @@ 'marigold' order by at desc limit 1`;
    expect(await search(alice, 'marigold', 11, 'talk')).toEqual([
      { found: talk, hit: newest?.id, at: newest?.at },
    ]);
    // Each group is asked for on its own.
    expect(await found(alice, 'marigold', 11, 'note')).toEqual([]);
  });

  it('leaves out what the caller may not read, before it cuts', async () => {
    const [alice, bob] = await people();
    const { workspaceId } = alice;
    const word = { words: 'marigold' };
    const checkedAt = new Date();
    const rule = async (...admits: Caller[]) => {
      const [row] = await admin.$client`
        insert into access_rules (workspace_id, sentence_enc, state, principal_ids, created_by, activated_at)
        values (${workspaceId}, '\\x00', 'active', ${admits.map((p) => p.principalId)}::uuid[],
                ${alice.principalId}, now() - interval '1 hour') returning id`;
      return row?.id as string;
    };
    const hidden = await write(alice, { ...word, many: 11, ago: 1, audience: alice.principalId });
    const open = await write(alice, { ...word, many: 11, ago: 100 });
    // A long time without the word, so these come from the word index. Rows of two writes are ten seconds
    // apart in this test: each takes the clock of its own statement, and on a busy machine two statements
    // are easily a second apart, which would put two rows on one second.
    await write(alice, { words: 'net', many: 3_100, ago: 1_000 });
    const [oldHidden] = await write(alice, { ...word, ago: 9_000, audience: alice.principalId });
    const [oldOpen] = await write(alice, { ...word, ago: 9_010 });
    await analyze();
    expect(await found(bob, 'marigold')).toEqual(open);
    expect(await found(alice, 'marigold')).toEqual(hidden);
    expect(await found(bob, 'marigold', 50)).toEqual([...open, oldOpen]);
    expect(await found(alice, 'marigold', 50)).toEqual([...hidden, ...open, oldHidden, oldOpen]);

    // With a rule in force a row that was not checked since is for its people alone.
    const [bobs, nobodys] = [await rule(bob), await rule()];
    expect(await found(bob, 'marigold', 50)).toEqual([]);
    expect(await found(alice, 'marigold', 50)).toHaveLength(24);
    const [may] = await write(alice, { ...word, ago: 20, keys: [bobs], checkedAt });
    await write(alice, { ...word, ago: 30, keys: [nobodys], checkedAt });
    await write(alice, { ...word, ago: 40, keys: [bobs, nobodys], checkedAt });
    const [plain] = await write(alice, { ...word, ago: 50, checkedAt });
    await write(alice, { ...word, ago: 60, checkedAt: new Date(Date.now() - 7_200_000) });
    expect(await found(bob, 'marigold', 50)).toEqual([may, plain]);

    // What his own agent got is his while he holds every key it has, and its sender's in any case.
    const sent = { words: 'crocus', to: bob, checkedAt, audience: alice.principalId };
    const [his1] = await write(alice, { ...sent, ago: 1, keys: [bobs] });
    const [not1] = await write(alice, { ...sent, ago: 10, keys: [nobodys] });
    const [not2] = await write(alice, { ...sent, ago: 20, keys: [bobs, nobodys] });
    const [his2] = await write(alice, { ...sent, ago: 30 });
    expect(await found(bob, 'crocus', 1)).toEqual([his1]);
    expect(await found(bob, 'crocus', 2)).toEqual([his1, his2]);
    expect(await found(bob, 'crocus', 50)).toEqual([his1, his2]);
    expect(await found(alice, 'crocus', 50)).toEqual([his1, not1, not2, his2]);

    // Everybody may read these messages, and not the talks of the newer ones: another message in them
    // has a key Bob does not hold.
    const talks = async (many: number, ago: number, keys: string[] | null) => {
      const made: string[] = [];
      for (let i = 0; i < many; i++) {
        made.push(await talkOf(alice, keys));
        await write(alice, {
          ...word,
          ago: ago + 10 * i,
          finds: 'talk',
          found: made[i],
          checkedAt,
        });
      }
      return made;
    };
    const shut = await talks(4, 1, [nobodys]);
    const his = await talks(4, 100, [bobs]);
    expect(await found(bob, 'marigold', 3, 'talk')).toEqual(his.slice(0, 3));
    expect(await found(alice, 'marigold', 50, 'talk')).toEqual([...shut, ...his]);
  });

  it('gives what reading every row gives, for every reader, word and limit', async () => {
    const [alice, bob] = await people();
    const { workspaceId } = alice;
    const [key] = await admin.$client`
      insert into access_rules (workspace_id, sentence_enc, state, principal_ids, created_by, activated_at)
      values (${workspaceId}, '\\x00', 'active', ${[bob.principalId]}::uuid[], ${alice.principalId},
              now() - interval '100 days') returning id`;
    // 50,000 rows of 9,000 talks, so all three ways are used. Four rows share each second.
    await admin.$client`
      insert into agent_message_words (id, workspace_id, finds, found_id, at, audience_id, person_ids,
                                       access_keys, access_checked_at, stems)
      select md5('row' || n)::uuid, ${workspaceId}, 'talk', md5('talk' || h % 9000)::uuid,
             date_trunc('second', now()) - make_interval(secs => n / 4),
             case when h % 11 = 0 then ${alice.principalId}::uuid else ${workspaceId}::uuid end,
             array[case when h % 7 = 0 then ${bob.principalId}::uuid else ${alice.principalId}::uuid end],
             case when h % 13 = 0 then array[${key?.id}::uuid] when h % 13 = 1 then array[md5('none')::uuid] end,
             case when h % 5 > 0 then now() end,
             array_to_tsvector(array_remove(array['all', case when h % 2 = 0 then 'half' end,
               case when h % 400 = 0 then 'some' end, case when h % 9000 = 0 then 'few' end,
               case when n > 45000 then 'old' end, case when n % 4000 = 1 then 'apart' end,
               case when h % 11 = 0 then 'shut' end], null))
        from (select n, abs(hashint4(n)) as h from generate_series(1, 50000) n) r`;
    // The message of each row, with the same rights: Alice's agent wrote it, or Bob's.
    const [hers, his] = [await sessionOf(alice), await sessionOf(bob)];
    await admin.$client`
      insert into agent_messages (id, workspace_id, kind, state, from_id, from_person_id, to_id, to_person_id,
                                  created_at, audience_id, access_keys, access_checked_at, talk_id)
      select w.id, w.workspace_id, 'note', 'delivered', s.id, w.person_ids[1], s.id, w.person_ids[1],
             w.at, w.audience_id, w.access_keys, w.access_checked_at, w.found_id
        from agent_message_words w
        join (values (${alice.principalId}::uuid, ${hers}::uuid), (${bob.principalId}, ${his})) s(person, id)
          on s.person = w.person_ids[1]
       where w.workspace_id = ${workspaceId}`;
    // A talk has rights of its own, and one in nine has no row at all.
    await admin.$client`
      insert into agent_talks (id, workspace_id, audience_id, crosses, job_ids, person_ids, access_keys,
                               access_checked_at)
      select md5('talk' || t)::uuid, ${workspaceId},
             case when t % 10 = 0 then ${alice.principalId}::uuid else ${workspaceId}::uuid end, true, '{}',
             array[${alice.principalId}::uuid],
             case when t % 12 = 0 then array[${key?.id}::uuid] when t % 12 = 1 then array[md5('none')::uuid] end,
             case when t % 4 > 0 then now() end
        from generate_series(0, 8999) t where t % 9 > 0`;
    await analyze();
    const words = ['all', 'half', 'some', 'few', 'old', 'apart', 'shut', 'none'];
    const starts = ["+'s':*", "half + 's':*", "few + 'a':*", "apart + 'o':*", "none + 'a':*"];
    const queries = [...words, 'half & some', 'old & few', 'old & !half', 'few | apart', ...starts];
    for (const who of [alice, bob]) {
      for (const query of queries) {
        for (const limit of [1, 11, 51]) {
          const may = (row: string) => sql`
            (${who.principalId}::uuid = any(${sql.raw(row)}.person_ids)
             or ${sql.raw(row)}.audience_id = ${workspaceId}::uuid
                and ${sql.raw(row)}.access_checked_at is not null
                and (${sql.raw(row)}.access_keys is null
                     or ${who === bob} and ${sql.raw(row)}.access_keys = array[${key?.id}::uuid]))`;
          const all = await admin.execute<Hit>(sql`
            select w.found_id as found, (array_agg(w.id order by w.at desc, w.id desc))[1] as hit,
                   max(w.at)::text as at
              from agent_message_words w join agent_talks k on k.id = w.found_id
             where w.workspace_id = ${workspaceId}
               and w.stems @@ ${query.replace(/^\+/, '').replace('+', '&')}::tsquery
               and ${may('w')} and ${may('k')}
             group by w.found_id order by max(w.at) desc, hit desc limit ${limit}`);
          const label = `${who === bob ? 'bob' : 'alice'}: ${query}, ${limit}`;
          expect(await search(who, query, limit, 'talk'), label).toEqual([...all]);
        }
      }
    }
  }, 60_000);

  it('gives nothing without a caller or words, and to another workspace', async () => {
    const [alice] = await people();
    const [other] = await people();
    await write(alice, { ago: 1, words: 'marigold' });
    expect(await found(alice, 'marigold')).toHaveLength(1);
    expect(await found(other, 'marigold')).toEqual([]);
    const nobody = { ...alice, principalId: randomUUID(), actsAs: randomUUID() };
    expect(await found(nobody, 'marigold')).toEqual([]);
    await withPrincipal(app, alice, async (tx) => {
      expect([
        ...(await tx.execute(sql`select * from agent_words_matching('note', null, null, 11)`)),
      ]).toEqual([]);
    });
  });

  it('serves the API alone', async () => {
    const [alice] = await people();
    await withPrincipal(app, alice, (tx) => tx.execute(sql`select ensure_loop_agent()`));
    await admin.$client`
      insert into workspace_keys (workspace_id, wrapped_key, key_ref)
      values (${alice.workspaceId}, '\\x00', 'test')`;
    const call = (tx: Tx) =>
      tx.execute(sql`select * from agent_words_matching('note', 'marigold'::tsquery, null, 11)`);
    const code = (run: Promise<unknown>) =>
      run.then(
        () => 'ok',
        (error) => (error.cause ?? error).code,
      );
    const { workspaceId } = alice;
    expect(await code(withPrincipal(app, alice, call))).toBe('ok');
    expect(await code(withWorkspaceWorker(database.connect('worker'), workspaceId, call))).toBe(
      DENIED,
    );
    expect(await code(withLoop(database.connect('loop'), workspaceId, call))).toBe(DENIED);
  });
});
