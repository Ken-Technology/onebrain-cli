// DEV-35179: with the lists of memories alone and of files alone in place, what is hidden from a caller (by an
// access rule's key, by a restricted folder, private to another person, in another workspace) and lies
// nearest to the question is in no answer: of a search of both kinds, which walks both parts, of memories
// alone and of files alone. The answer is the exact ranking of what the caller may read, without a memory
// that is rejected or has ended. From the security review of #1333.
import { randomUUID } from 'node:crypto';
import type { Caller, Tx } from '@onebrain/db';
import { withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { encryptField } from '../../src/crypto/index.ts';
import {
  FILE_LISTS_INDEX,
  filters,
  LISTS_INDEX,
  listsQuery,
  MEMORY_LISTS_INDEX,
  nearestScored,
  reading,
} from '../../src/search/query.ts';
import { basis, type Fixture, setup } from './fixture.ts';

const MODEL = 'fake';
let fx: Fixture;
let b: Caller;
let rule: string;
let axis = 10;

type Place = { path?: string; mine?: boolean; keys?: string[] };
const unit = (similarity: number) => {
  const vector = basis(axis++).map((v) => v * Math.sqrt(1 - similarity ** 2));
  vector[0] = similarity;
  return vector;
};

/** A memory with one chunk and its vector; the chunk's id. */
async function memory(text: string, similarity: number, place: Place = {}): Promise<string> {
  const vector = unit(similarity);
  const [id, chunk] = [randomUUID(), randomUUID()];
  const path = place.path ?? 'clients/acme';
  await fx.admin.transaction(async (tx) => {
    const sealed = async (column: string, row: string) =>
      Buffer.from(await encryptField(tx, fx.ctx, fx.kenso, column, row, text));
    await tx.execute(sql`
      insert into memories (id, workspace_id, folder_node_id, owner_principal_id, text_enc, status,
                            author_principal_id, dedupe_key, source_tier)
      values (${id}, ${fx.kenso},
              ${place.mine ? null : sql`(select id from nodes where workspace_id = ${fx.kenso} and path = ${path})`},
              ${place.mine ? fx.a : null}, ${await sealed('memories.text_enc', id)}, 'accepted', ${fx.a}, ${id}, 1)`);
    await tx.execute(sql`
      insert into chunks (id, workspace_id, owner_kind, owner_id, node_id, owner_principal_id, ordinal,
                          text_enc, search)
      select ${chunk}, workspace_id, 'memory', id, folder_node_id, owner_principal_id, 0,
             ${await sealed('chunks.text_enc', chunk)}, to_tsvector('english', ${text})
        from memories where id = ${id}`);
    await tx.execute(sql`
      insert into chunk_embeddings (workspace_id, chunk_id, node_id, owner_principal_id, model_id, embedding)
      select workspace_id, id, node_id, owner_principal_id, ${MODEL}, ${`[${vector.join(',')}]`}::halfvec(1024)
        from chunks where id = ${chunk}`);
  });
  if (place.keys) {
    await fx.admin.execute(
      sql`update memories set access_keys = ${`{${place.keys.join(',')}}`}::uuid[] where id = ${id}`,
    );
  }
  return chunk;
}

/** A file with one chunk and its vector; the chunk's id. */
async function file(path: string, similarity: number): Promise<string> {
  await fx.file(path, `file ${path}`, { embedding: unit(similarity), modelId: MODEL });
  const [row] = await fx.admin.execute<{ id: string }>(sql`
    select c.id from chunks c join nodes n on n.id = c.node_id
     where n.workspace_id = ${fx.kenso} and n.path = ${path} and c.owner_kind = 'file_version'`);
  return row?.id as string;
}

const KINDS = {
  'memories and files': ['file', 'skill', 'memory'],
  'memories alone': ['memory'],
  'files alone': ['file'],
} as const;
type Asked = keyof typeof KINDS;
const large = sql`select set_config('enable_seqscan', 'off', true), set_config('enable_bitmapscan', 'off', true)`;
type Scans = { whole: number; memories: number; files: number };
const scans = async (tx: Tx, since: Scans = { whole: 0, memories: 0, files: 0 }) => {
  const [row] = await tx.execute<Scans>(sql`
    select coalesce(pg_stat_get_xact_numscans(to_regclass(${LISTS_INDEX})), 0)::int as whole,
           coalesce(pg_stat_get_xact_numscans(to_regclass(${MEMORY_LISTS_INDEX})), 0)::int as memories,
           coalesce(pg_stat_get_xact_numscans(to_regclass(${FILE_LISTS_INDEX})), 0)::int as files`);
  const { whole, memories, files } = row as Scans;
  return {
    whole: whole - since.whole,
    memories: memories - since.memories,
    files: files - since.files,
  };
};

/** The walk of a search of `asked` as `caller`: the chunks it gives, and which lists it read. */
const searched = (caller: Caller, asked: Asked) =>
  withPrincipal(fx.ctx.db, caller, async (tx: Tx) => {
    await tx.execute(large);
    const of = () => filters([...KINDS[asked]], null, null);
    const known = { ...(await reading(tx, of())), kept: null, many: true };
    // Postgres counts on from the transactions before on the same connection.
    const before = await scans(tx);
    const near = await nearestScored(tx, basis(0), MODEL, of(), known);
    return { apart: known.apart, ids: near.map((row) => row.id), read: await scans(tx, before) };
  });

/** Every vector among `ids` ranked, by the admin. */
const ranked = async (ids: string[]) =>
  (
    await fx.admin.execute<{ id: string }>(sql`
      select e.chunk_id as id from chunk_embeddings e
       where e.chunk_id in (select unnest(${`{${ids.join(',')}}`}::uuid[]))
       order by e.embedding <=> ${`[${basis(0).join(',')}]`}::halfvec(1024), e.chunk_id`)
  ).map((row) => row.id);

const open = { memories: [] as string[], files: [] as string[] };
const gone: string[] = [];
const hidden = {
  rule: [] as string[],
  folder: [] as string[],
  private: [] as string[],
  files: [] as string[],
};

beforeAll(async () => {
  fx = await setup();
  await fx.file('clients/acme/x.md', 'start');
  await fx.file('clients/secret/x.md', 'start');
  const [row] = await fx.admin.execute<{ id: string }>(sql`
    insert into principals (kind, display_name, email) values ('user', 'b@test', 'b@test') returning id`);
  const id = row?.id as string;
  await fx.admin.execute(sql`
    insert into workspace_members (workspace_id, principal_id, role) values (${fx.kenso}, ${id}, 'editor')`);
  b = { ...fx.asA, principalId: id, actsAs: id, displayName: 'b@test', email: 'b@test' };
  // The folder only a@test reads.
  await fx.admin.execute(sql`
    update nodes set access = 'restricted' where workspace_id = ${fx.kenso} and path = 'clients/secret'`);
  await fx.admin.execute(sql`
    insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role, created_by)
    select ${fx.kenso}, id, 'principal', ${fx.a}, 'edit', ${fx.a}
      from nodes where workspace_id = ${fx.kenso} and path = 'clients/secret'`);
  const [made] = await fx.admin.execute<{ id: string }>(sql`
    insert into access_rules (workspace_id, sentence_enc, created_by, state, principal_ids)
    values (${fx.kenso}, '\\x00', ${fx.a}, 'active', ${`{${fx.a}}`}::uuid[])
    returning id`);
  rule = made?.id as string;
  for (let i = 0; i < 20; i++) open.memories.push(await memory(`open ${i}`, 0.6 + i * 0.001));
  for (let i = 0; i < 5; i++)
    open.files.push(await file(`clients/acme/f${i}.md`, 0.65 + i * 0.001));
  // Nearer than all of those, and hidden from b@test.
  for (let i = 0; i < 6; i++) {
    hidden.rule.push(await memory(`rule ${i}`, 0.9 + i * 0.001, { keys: [rule] }));
    hidden.folder.push(await memory(`shut ${i}`, 0.9 + i * 0.001, { path: 'clients/secret' }));
    hidden.private.push(await memory(`mine ${i}`, 0.9 + i * 0.001, { mine: true }));
  }
  for (let i = 0; i < 4; i++)
    hidden.files.push(await file(`clients/secret/h${i}.md`, 0.9 + i * 0.001));
  // Nearer too, where b@test reads, and no longer live: rejected, and ended yesterday.
  for (let i = 0; i < 3; i++) {
    const rejected = await memory(`rejected ${i}`, 0.95 + i * 0.001);
    const ended = await memory(`ended ${i}`, 0.96 + i * 0.001);
    gone.push(rejected, ended);
    await fx.admin.execute(sql`
      update memories set status = 'rejected'
       where id = (select owner_id from chunks where id = ${rejected})`);
    await fx.admin.execute(sql`
      update memories set valid_to = now() - interval '1 day'
       where id = (select owner_id from chunks where id = ${ended})`);
  }
  for (const [name, ops, part] of [
    [LISTS_INDEX, 'halfvec_ip_ops', 'true'],
    [MEMORY_LISTS_INDEX, 'halfvec_cosine_ops', 'file_chunk is not true'],
    [FILE_LISTS_INDEX, 'halfvec_cosine_ops', 'file_chunk is true'],
  ] as const) {
    await fx.admin.execute(
      sql.raw(`create index ${name} on chunk_embeddings
        using ivfflat ((l2_normalize(embedding)::halfvec(1024)) ${ops}) with (lists = 3) where ${part}`),
    );
  }
  await fx.admin.execute(sql.raw('analyze'));
}, 300_000);
afterAll(() => fx?.close());

describe.each(Object.keys(KINDS) as Asked[])(
  'a search of %s on the lists of each part',
  (asked) => {
    const mine = () => [
      ...(asked === 'files alone' ? [] : open.memories),
      ...(asked === 'memories alone' ? [] : open.files),
    ];
    const lists = (read: Scans) => {
      expect(read.whole).toBe(0);
      if (asked !== 'files alone') expect(read.memories).toBeGreaterThan(0);
      if (asked !== 'memories alone') expect(read.files).toBeGreaterThan(0);
    };

    it.each(['rule', 'folder', 'private', 'files'] as const)(
      'gives b@test nothing hidden by %s',
      async (how) => {
        const got = await searched(b, asked);
        expect(got.apart).toBe(true);
        lists(got.read);
        for (const id of hidden[how]) expect(got.ids, how).not.toContain(id);
      },
    );

    it.each(['b@test', 'a@test'] as const)(
      'gives %s no memory that is rejected or has ended',
      async (who) => {
        const got = await searched(who === 'b@test' ? b : fx.asA, asked);
        for (const id of gone) expect(got.ids).not.toContain(id);
      },
    );

    it('gives b@test exactly the nearest of what they may read', async () => {
      const got = await searched(b, asked);
      expect(got.ids).toEqual(await ranked(mine()));
    });

    it('gives a@test in another workspace nothing of this one, their own private memories too', async () => {
      const got = await searched(fx.asAInOther, asked);
      expect(got.apart).toBe(true);
      expect(got.ids).toEqual([]);
    });

    it('gives a@test the hidden ones, so the rows above are not hidden from everyone', async () => {
      const got = await searched(fx.asA, asked);
      lists(got.read);
      const theirs = [
        ...(asked === 'files alone' ? [] : [...hidden.rule, ...hidden.folder, ...hidden.private]),
        ...(asked === 'memories alone' ? [] : hidden.files),
      ];
      for (const id of theirs) expect(got.ids).toContain(id);
    });
  },
);

// The policy on the vectors knows the place alone, so the rule's six are met by the walk and dropped where their
// chunk is looked up. That is before the two parts are merged: merging reads each row's vector to order it, and
// the time of a search would tell how many are hidden.
it('merges the two parts without the memories a rule hides', async () => {
  const merged = (caller: Caller) =>
    withPrincipal(fx.ctx.db, caller, async (tx: Tx) => {
      await tx.execute(large);
      const where = filters([...KINDS['memories and files']], null, null);
      await reading(tx, where);
      await tx.execute(sql`select set_config('enable_sort', 'off', true)`);
      const walk = listsQuery(basis(0), MODEL, where, null, undefined, true);
      const plan = await tx.execute<{ 'QUERY PLAN': string }>(
        sql`explain (analyze, costs off, timing off, summary off) ${walk}`,
      );
      const rows = (of: RegExp) =>
        plan
          .map((row) => row['QUERY PLAN'])
          .filter((line) => of.test(line))
          .map((line) => Number(/rows=([\d.]+)/.exec(line)?.[1]));
      return { met: rows(new RegExp(`using ${MEMORY_LISTS_INDEX}`)), merged: rows(/Merge Append/) };
    });
  // The rejected and the ended are the caller's to read: `where` drops them after the merge.
  const theirs = open.memories.length + gone.length;
  expect(await merged(b)).toEqual({
    met: [theirs + hidden.rule.length],
    merged: [theirs + open.files.length],
  });
});

// DEV-35179: the index of everything taken away, and the graph gone as migrate drops it. Every walk of
// search and recall finds a part's lists, also the one of the chunks a filter keeps: none reads the table.
describe('with the index of everything taken away', () => {
  const GRAPH = 'chunk_embeddings_embedding_hnsw_idx';
  const whole = (ops: string) => `create index ${LISTS_INDEX} on chunk_embeddings
    using ivfflat ((l2_normalize(embedding)::halfvec(1024)) ${ops}) with (lists = 3)`;
  beforeAll(async () => {
    await fx.admin.execute(sql.raw(`drop index ${LISTS_INDEX}`));
    await fx.admin.execute(sql.raw(`drop index if exists ${GRAPH}`));
  });
  afterAll(async () => {
    await fx.admin.execute(sql.raw(whole('halfvec_ip_ops')));
  });

  /** The plan of the walk of `asked` among `only`, as b@test, and what it gives. */
  const walked = (asked: Asked, only: string[] | null) =>
    withPrincipal(fx.ctx.db, b, async (tx: Tx) => {
      await tx.execute(large);
      const where = filters([...KINDS[asked]], null, null);
      await reading(tx, where);
      await tx.execute(sql`select set_config('enable_sort', 'off', true)`);
      const walk = listsQuery(basis(0), MODEL, where, only, undefined, true);
      const plan = await tx.execute<{ 'QUERY PLAN': string }>(sql`explain (costs off) ${walk}`);
      const ids = (await tx.execute<{ id: string }>(walk)).map((row) => row.id);
      return { plan: plan.map((row) => row['QUERY PLAN']).join('\n'), ids };
    });

  it.each(Object.keys(KINDS) as Asked[])(
    'walks %s on the parts, for a search and for a recall, past what is hidden',
    async (asked) => {
      const mine = [
        ...(asked === 'files alone' ? [] : open.memories),
        ...(asked === 'memories alone' ? [] : open.files),
      ];
      // A search (walk) and a recall, which walks with a cursor and ends at `farthest` (nearestWithin).
      for (const farthest of [undefined, 0.7]) {
        const got = await withPrincipal(fx.ctx.db, b, async (tx: Tx) => {
          await tx.execute(large);
          const of = () => filters([...KINDS[asked]], null, null);
          const known = {
            ...(await reading(tx, of(), farthest !== undefined)),
            kept: null,
            many: true,
          };
          const before = await scans(tx);
          const near = await nearestScored(tx, basis(0), MODEL, of(), known, farthest);
          return {
            apart: known.apart,
            ids: near.map((row) => row.id),
            read: await scans(tx, before),
          };
        });
        expect(got.apart).toBe(true);
        expect(got.read.memories > 0).toBe(asked !== 'files alone');
        expect(got.read.files > 0).toBe(asked !== 'memories alone');
        // A recall's ends at 0.7 away, which all of these are within.
        expect(got.ids).toEqual(await ranked(mine));
      }
    },
  );

  // As search walks them when a filter keeps more than it ranks exactly: the chunks it keeps, told the walk.
  it.each(Object.keys(KINDS) as Asked[])(
    'plans the walk of the chunks a filter keeps of %s through the parts',
    async (asked) => {
      const all = [
        ...open.memories,
        ...open.files,
        ...hidden.rule,
        ...hidden.folder,
        ...hidden.files,
      ];
      for (const only of [null, all]) {
        const { plan, ids } = await walked(asked, only);
        expect(plan).not.toContain('Seq Scan on chunk_embeddings');
        expect(plan.includes(`using ${MEMORY_LISTS_INDEX}`)).toBe(asked !== 'files alone');
        expect(plan.includes(`using ${FILE_LISTS_INDEX}`)).toBe(asked !== 'memories alone');
        for (const id of [...hidden.rule, ...hidden.folder, ...hidden.files]) {
          expect(ids).not.toContain(id);
        }
      }
    },
  );
});

// As between the two builds: lists of the memories, and none of the files yet.
it('walks the index of everything for files, alone and with memories, while they have no lists of their own', async () => {
  await fx.admin.execute(sql.raw(`drop index ${FILE_LISTS_INDEX}`));
  for (const [asked, theirs] of [
    ['memories and files', [...open.memories, ...open.files]],
    ['files alone', open.files],
    ['memories alone', open.memories],
  ] as const) {
    const got = await searched(b, asked);
    const own = asked === 'memories alone';
    expect(got.apart, asked).toBe(own);
    expect(got.read.whole > 0, asked).toBe(!own);
    expect(got.read.memories > 0, asked).toBe(own);
    expect(got.ids, asked).toEqual(await ranked([...theirs]));
  }
});
