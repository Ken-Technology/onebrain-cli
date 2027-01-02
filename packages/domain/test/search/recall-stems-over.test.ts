// DEV-35179: which stems of a prompt too many memories hold for recall to look them up (stems_over,
// packages/db/sql/443-recall-stems-over.sql). It names a stem exactly when stems_held, which counts, says
// the number asked for: for each reader, and with nothing in it of what another rule hides from that
// reader. It says no without reading a memory, and yes from as small a part of the chunks as has enough.
import { type Caller, type Tx, withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { filters, stemsHeld, stemsOver } from '../../src/search/query.ts';
import { type Fixture, setup, stemIndexes } from './fixture.ts';

/** The number asked for: of the sixteenth, and of the 256th, 5 then say yes (stems_sampled). */
const LIMIT = 16;
const NOBODY = '00000000-0000-0000-0000-000000000000';
/** How a chunk's id starts: in the 256th (so also in the sixteenth), in the sixteenth alone, in neither. */
const [FINE, SAMPLE, REST] = ['00', '01', 'f0'];

type Kind = {
  folder?: string | null; // null: private to `owner`
  owner?: string;
  keys?: string[];
  status?: 'accepted' | 'unreviewed' | 'retired' | 'superseded';
  ends?: string; // valid_to, from now
  chunks?: number; // of one memory
  other?: boolean; // in the other workspace
};

let fx: Fixture;
let b: Caller;
let rule: string;
const folders: Record<string, string> = {};

/** `count` memories that say `word`, whose chunks' ids start with `start`. */
async function say(word: string, count: number, start = REST, kind: Kind = {}) {
  const { folder = 'open', owner = null, keys = null, status = 'accepted', chunks = 1 } = kind;
  const place = folder === null ? null : (folders[folder] ?? null);
  await fx.admin.execute(sql`
    with m as (
      insert into memories (workspace_id, folder_node_id, owner_principal_id, text_enc, status, valid_to,
                            author_principal_id, dedupe_key, access_keys)
      select ${kind.other ? fx.other : fx.kenso}, ${place}::uuid, ${owner}::uuid, decode(repeat('00', 40), 'hex'),
             ${status}, now() + ${kind.ends ?? null}::interval, ${fx.a}, gen_random_uuid()::text,
             ${keys && `{${keys.join(',')}}`}::uuid[]
        from generate_series(1, ${count})
      returning id, workspace_id, folder_node_id, owner_principal_id)
    insert into chunks (id, workspace_id, owner_kind, owner_id, node_id, owner_principal_id, ordinal, text_enc,
                        search)
    select overlay(gen_random_uuid()::text placing ${start} from 1 for 2)::uuid, workspace_id, 'memory', id,
           folder_node_id, owner_principal_id, n, decode(repeat('00', 40), 'hex'), to_tsvector('simple', ${word})
      from m, generate_series(1, ${chunks}) n`);
}

const under = (folder?: string, prefix?: string) =>
  filters(['memory'], folder ?? null, prefix ?? null);
/** What it names, and what stems_held says has the number, of the same stems at the same moment. */
const ask = (caller: Caller, stems: string[], limit = LIMIT, folder?: string, prefix?: string) =>
  withPrincipal(fx.ctx.db, caller, async (tx) => {
    const over = (await stemsOver(tx, stems, limit, under(folder, prefix))).sort();
    const held = await stemsHeld(tx, stems, limit, under(folder, prefix));
    return { over, counted: stems.filter((stem) => (held.get(stem) ?? 0) >= limit).sort() };
  });
/** Asserts that both name `wanted`, and no other of `stems`. */
async function names(
  caller: Caller,
  stems: string[],
  wanted: string[],
  limit?: number,
  at?: string,
) {
  const sorted = [...wanted].sort();
  expect(await ask(caller, stems, limit, at)).toEqual({ over: sorted, counted: sorted });
}

/** How much `run` read: of the memories, of the chunks, and the searches of each index of words. */
const reads = (caller: Caller, run: (tx: Tx) => Promise<unknown>) =>
  withPrincipal(fx.ctx.db, caller, async (tx) => {
    const now = async () => {
      const [row] = await tx.execute<
        Record<'memories' | 'chunks' | 'whole' | 'sample', number>
      >(sql`
        select (pg_stat_get_xact_tuples_fetched('memories'::regclass)
                + pg_stat_get_xact_tuples_returned('memories'::regclass))::int as memories,
               pg_stat_get_xact_tuples_fetched('chunks'::regclass)::int as chunks,
               pg_stat_get_xact_numscans('chunks_search_idx'::regclass)::int as whole,
               pg_stat_get_xact_numscans('chunks_search_sample_idx'::regclass)::int as sample`);
      return row as NonNullable<typeof row>;
    };
    const before = await now();
    await run(tx);
    const after = await now();
    return {
      memories: after.memories - before.memories,
      chunks: after.chunks - before.chunks,
      whole: after.whole - before.whole,
      sample: after.sample - before.sample,
    };
  });
const over = (caller: Caller, ...stems: string[]) =>
  reads(caller, (tx) => stemsOver(tx, stems, LIMIT, under()));

beforeAll(async () => {
  fx = await setup();
  const one = async (query: ReturnType<typeof sql>) =>
    ((await fx.admin.execute<{ id: string }>(query))[0] as { id: string }).id;
  const id = await one(sql`
    insert into principals (kind, display_name, email) values ('user', 'b@test', 'b@test') returning id`);
  await fx.admin.execute(sql`
    insert into workspace_members (workspace_id, principal_id, role) values
      (${fx.kenso}, ${id}, 'editor'), (${fx.other}, ${id}, 'editor')`);
  b = { ...fx.asA, principalId: id, actsAs: id, displayName: 'b@test', email: 'b@test' };
  for (const folder of ['open', 'open/in', 'opener', 'shut']) {
    await fx.file(`${folder}/x.md`, 'start');
    folders[folder] = await one(
      sql`select id from nodes where workspace_id = ${fx.kenso} and path = ${folder}`,
    );
  }
  // A folder that a@test may read and b@test may not, and a rule that admits a@test alone.
  await fx.admin.execute(sql`update nodes set access = 'restricted' where id = ${folders.shut}`);
  await fx.admin.execute(sql`
    insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role, created_by)
    values (${fx.kenso}, ${folders.shut}, 'principal', ${fx.a}, 'view', ${fx.a})`);
  rule = await one(sql`
    insert into access_rules (workspace_id, sentence_enc, created_by, state, principal_ids)
    values (${fx.kenso}, '\\x00', ${fx.a}, 'active', ${`{${fx.a}}`}::uuid[]) returning id`);
  await stemIndexes(fx.admin);

  // Enough in the 256th, enough in the sixteenth with it, and one short of that with enough in all or not.
  await say('fine', 5, FINE);
  await say('sixteenth', 4, FINE);
  await say('sixteenth', 1, SAMPLE);
  await say('full', 4, FINE);
  await say('full', 12);
  await say('short', 4, FINE);
  await say('short', 11);
  await say('few', 10);

  // 15 that both may read beside 60 of each sort that b@test may not, a third of them in each part.
  const sorts: Record<string, Kind> = {
    ruled: { keys: ['rule'] },
    persons: { keys: [fx.a] },
    undecided: { keys: [NOBODY] },
    shut: { folder: 'shut' },
    private: { folder: null, owner: fx.a },
    elsewhere: { folder: null, owner: id, other: true }, // b@test's own, in the other workspace
    retired: { status: 'retired' },
    ended: { ends: '-1 day' },
  };
  for (const [word, kind] of Object.entries(sorts)) {
    if (kind.keys?.[0] === 'rule') kind.keys = [rule];
    for (const start of [FINE, SAMPLE, REST] as string[]) await say(word, 20, start, kind);
    await say(word, 4, SAMPLE);
    await say(word, 11);
  }
  // Live too: one that ends later, and one nobody has looked at.
  await say('later', 5, FINE, { ends: '1 day' });
  await say('unreviewed', 5, FINE, { status: 'unreviewed' });
  // Many that ended before enough that live: the first it meets say too little.
  await say('lapsing', 60, REST, { ends: '-1 day' });
  await say('lapsing', 16);
  // One memory of many chunks.
  await say('long', 1, FINE, { chunks: 40 });
  // In a folder, in one below it, and in one whose name starts the same.
  await say('placed', 10, REST, { folder: 'open/in' });
  await say('placed', 10, REST, { folder: 'opener' });
  // In each part: under two paths, private to each of two people, and a word that only a file's chunks hold.
  for (const start of [FINE, SAMPLE, REST] as string[]) {
    await say('inner', 20, start, { folder: 'open/in' });
    await say('beside', 20, start, { folder: 'opener' });
    await say('ofa', 20, start, { folder: null, owner: fx.a });
    await say('ofb', 20, start, { folder: null, owner: id });
    await fx.admin.execute(sql`
      insert into chunks (id, workspace_id, owner_kind, owner_id, node_id, ordinal, text_enc, search)
      select overlay(gen_random_uuid()::text placing ${start} from 1 for 2)::uuid, ${fx.kenso}, 'file_version',
             gen_random_uuid(), ${folders.open}::uuid, 0, decode(repeat('00', 40), 'hex'), to_tsvector('simple', 'filed')
        from generate_series(1, 20)`);
  }
  // Read at every depth: tens of thousands of chunks in the commonest lists, as in a big table.
  await say('common', 20, FINE);
  await say('common', 300, SAMPLE);
  await say('common', 3_000);
  await fx.admin.execute(sql`vacuum analyze memories, chunks`);
}, 120_000);
afterAll(() => fx?.close());

const READABLE = ['fine', 'sixteenth', 'full', 'later', 'unreviewed', 'lapsing', 'common'];
const HIDDEN_FROM_B = ['ruled', 'persons', 'shut', 'private'];
const FROM_BOTH = ['undecided', 'elsewhere', 'retired', 'ended'];
const NOT = ['short', 'few', 'unheard'];
const ALL = [...READABLE, ...HIDDEN_FROM_B, ...FROM_BOTH, ...NOT, 'long', 'placed'];

describe('the stems it names', () => {
  it('are those enough memories hold, wherever their chunks lie', async () => {
    await names(b, [...READABLE, ...NOT], READABLE);
  });

  it('are none for what the reader may not read, whatever keeps it out, and those of who may', async () => {
    const hidden = [...HIDDEN_FROM_B, ...FROM_BOTH];
    await names(b, hidden, []);
    await names(fx.asA, hidden, HIDDEN_FROM_B);
    // The same of each stem alone: no stem answers for another.
    for (const stem of hidden) await names(b, [stem], []);
  });

  it('are the same at every number asked for, and for a stem as text', async () => {
    for (const limit of [1, 2, 5, 11, 15, 16, 17, 21, 61, 76, 2_001]) {
      for (const caller of [fx.asA, b, { ...b, workspaceId: fx.other, workspaceSlug: 'other' }]) {
        const { over: named, counted } = await ask(caller, ALL, limit);
        expect(named, `${caller.displayName} ${limit}`).toEqual(counted);
      }
    }
    await names(b, ["o'neil", 'a\\b', "it''s", 'fine | few'], []);
  });

  it('count one memory of many chunks as stems_held does', async () => {
    const { over: named, counted } = await ask(b, ['long']);
    expect(named).toEqual(counted);
  });

  it('are of the folder asked for, and none for one that is shut or not there', async () => {
    await names(b, ['placed', 'fine'], ['placed', 'fine']);
    await names(b, ['placed', 'fine'], ['fine'], LIMIT, 'open');
    await names(b, ['placed', 'fine'], ['placed'], 10, 'open/in');
    await names(fx.asA, ['shut'], ['shut'], LIMIT, 'shut');
    for (const folder of ['shut', 'gone']) await names(b, ALL, [], 1, folder);
    // Private memories are in no folder.
    await names(fx.asA, ['private'], [], LIMIT, 'open');
  });

  it("are none from outside the path of the caller's key, which comes after the folder asked for", async () => {
    // A memory counts only when it is under both.
    const stems = ['inner', 'beside'];
    const none = { over: [], counted: [] };
    expect(await ask(b, stems, LIMIT, 'open/in', 'opener')).toEqual(none);
    expect(await ask(b, stems, LIMIT, 'opener', 'open/in')).toEqual(none);
    const inner = { over: ['inner'], counted: ['inner'] };
    expect(await ask(b, stems, LIMIT, 'open', 'open/in')).toEqual(inner);
  });

  it("count the private memories of whom the caller acts for, not the caller's own", async () => {
    await names(b, ['ofa', 'ofb'], ['ofb']);
    await names({ ...b, actsAs: fx.a }, ['ofa', 'ofb'], ['ofa']);
  });

  it('are none that only the chunks of files hold', async () => {
    await names(b, ['filed'], []);
  });
});

describe('what it reads', () => {
  it('is no memory for a stem that too few chunks hold, live or not', async () => {
    for (const stem of ['few', 'unheard']) expect((await over(b, stem)).memories).toBe(0);
  });

  it('is a few chunks of the 256th for a common one, and no other index', async () => {
    const read = await over(b, 'common');
    expect(read).toMatchObject({ whole: 0, sample: 0 });
    // Six give the 5 it needs, and none of the live memories is looked up in the big table.
    expect(read.chunks).toBeLessThanOrEqual(20); // the bitmap reads whole pages of the list's 20
    expect(read.memories).toBe(0);
  });

  it('goes on to the sixteenth and to all only for the stems still open', async () => {
    expect(await over(b, 'fine', 'sixteenth')).toMatchObject({ whole: 0, sample: 1 });
    expect(await over(b, 'fine', 'sixteenth', 'full', 'short')).toMatchObject({
      whole: 2,
      sample: 3,
    });
  });

  it('is no memory more for those another rule hides', async () => {
    for (const stem of [...HIDDEN_FROM_B, 'undecided', 'elsewhere']) {
      expect((await over(b, stem)).memories, stem).toBe(0);
    }
  });
});

describe('until its indexes are there', () => {
  const INDEXES = ['chunks_search_fine_idx', 'chunks_search_sample_idx', 'memories_not_live_idx'];

  it.each(INDEXES)(
    'it names what stems_held counts without a valid %s, and does not read it',
    async (index) => {
      const whole = await ask(b, ALL);
      const valid = (is: boolean) =>
        fx.admin.execute(
          sql`update pg_index set indisvalid = ${is} where indexrelid = ${index}::regclass`,
        );
      const scans = () =>
        withPrincipal(fx.ctx.db, b, async (tx) => {
          // From before it: a session's own counts run on into its next transaction.
          const now = async () => {
            const [row] = await tx.execute<{ n: number }>(
              sql`select pg_stat_get_xact_numscans(${index}::regclass)::int as n`,
            );
            return row?.n as number;
          };
          const before = await now();
          await stemsOver(tx, ALL, LIMIT, under());
          return (await now()) - before;
        });
      expect(await scans()).toBeGreaterThan(0);
      await valid(false); // as a build that was cut off leaves it
      try {
        expect(await scans()).toBe(0);
        const now = await ask(b, ALL);
        expect(now.over).toEqual(now.counted);
        // Without the sixteenth stems_held counts in full: 5 there are then 5, and no longer 16.
        if (index !== 'chunks_search_sample_idx') expect(now).toEqual(whole);
      } finally {
        await valid(true);
      }
    },
  );
});

// It looks a chunk's folder up by halves then, and no longer in a hash of the reader's folders.
it('names the same for who reads more than 8,000 folders and files', async () => {
  const before = { a: await ask(fx.asA, ALL), b: await ask(b, ALL) };
  await fx.admin.execute(sql`
    insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id, visibility)
    select ${fx.kenso}, ${folders.open}, 'folder', 'n' || i, 'open/n' || i, array[${folders.open}::uuid], ${fx.a},
           'workspace'
      from generate_series(1, 8001) i`);
  expect({ a: await ask(fx.asA, ALL), b: await ask(b, ALL) }).toEqual(before);
  expect(before.b.over).toEqual(before.b.counted);
  await names(b, ['placed', 'fine'], ['fine'], LIMIT, 'open');
});

it('runs for the API alone', async () => {
  const [row] = await fx.admin.execute(sql`
    select has_function_privilege('onebrain_app', f, 'execute') as app,
           has_function_privilege('onebrain_worker', f, 'execute') as worker,
           has_function_privilege('onebrain_loop', f, 'execute') as loop,
           has_function_privilege('public', f, 'execute') as open
      from (values ('stems_over(text[], integer, text[])')) v(f)`);
  expect(row).toEqual({ app: true, worker: false, loop: false, open: false });
});
