// DEV-33138: past 2,000 look-ups recall's walk of the lists stops once it has the three memories recall
// shows (LOOKED_FAR). It counted every chunk that passed the filter, so three memories recall never
// shows, or three chunks of one long memory, ended it before the good one behind them. Here 2,100 nearer
// facts lie between "how do I ..." and the one procedure to show.
import { sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import { LISTS_INDEX } from '../../src/search/query.ts';
import { search } from '../../src/search/search.ts';
import { basis, type Fixture, setup } from './fixture.ts';

/** A model recall has a bar for (RECALL_BARS): similarity 0.6, and 0.66 with the words. */
const MODEL = 'qwen3-embedding-8b@api.melious.ai/v1';

let fx: Fixture;
let good: string;

/** A unit vector at cosine similarity s to basis(0), turned k golden angles around it (vector-index.test.ts). */
const vector = (s: string, k: string) =>
  sql.raw(`(array[${s}, sqrt(1 - (${s}) ^ 2) * cos(${k} * 2.39996323),
    sqrt(1 - (${s}) ^ 2) * sin(${k} * 2.39996323)]::real[] || array_fill(0::real, array[1021]))::halfvec(1024)`);

/** `count` memories of a kind in the folder, at similarity `from` and up to `span` more, one chunk each. */
async function crowd(tag: string, count: number, kind: string | null, from: number, span: number) {
  await fx.admin.execute(sql`
    insert into memories (workspace_id, folder_node_id, text_enc, status, valid_from, kind,
                          author_principal_id, dedupe_key, source_tier)
    select f.workspace_id, f.id, '\\x00'::bytea, 'accepted', now(), ${kind}, ${fx.a},
           ${tag} || '-' || i, 1
      from nodes f, generate_series(1, ${count}) i
     where f.workspace_id = ${fx.kenso} and f.path = 'big'`);
  await fx.admin.execute(sql`
    insert into chunks (workspace_id, owner_kind, owner_id, node_id, ordinal, text_enc, search)
    select m.workspace_id, 'memory', m.id, m.folder_node_id, 0, '\\x00'::bytea, to_tsvector('english', 'x')
      from memories m where m.workspace_id = ${fx.kenso} and starts_with(m.dedupe_key, ${`${tag}-`})`);
  await fx.admin.execute(sql`
    insert into chunk_embeddings (workspace_id, chunk_id, node_id, model_id, embedding)
    select workspace_id, id, node_id, ${MODEL}, ${vector(`${from} + ${span} * random()`, 'k')}
      from (select c.*, row_number() over () as k from chunks c join memories m on m.id = c.owner_id
             where starts_with(m.dedupe_key, ${`${tag}-`})) c`);
}

/** A procedure with a text of its own, in one chunk for each similarity given. */
async function procedure(text: string, similarities: number[]): Promise<string> {
  const id = await fx.memory(text, 'big', 'accepted');
  await fx.admin.execute(
    sql`update memories set kind = 'procedure', source_tier = 1 where id = ${id}`,
  );
  await fx.admin.execute(sql`
    insert into chunks (workspace_id, owner_kind, owner_id, node_id, ordinal, text_enc, search)
    select workspace_id, owner_kind, owner_id, node_id, o, text_enc, search
      from chunks, generate_series(1, ${similarities.length - 1}) o where owner_id = ${id}`);
  for (const [ordinal, similarity] of similarities.entries()) {
    await fx.admin.execute(sql`
      insert into chunk_embeddings (workspace_id, chunk_id, node_id, model_id, embedding)
      select workspace_id, id, node_id, ${MODEL}, ${vector(String(similarity), String(ordinal + 1))}
        from chunks where owner_id = ${id} and ordinal = ${ordinal}`);
  }
  return id;
}

beforeAll(async () => {
  fx = await setup();
  await fx.admin.execute(sql`
    insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id,
                       visibility, access, write_policy)
    values (${fx.kenso}, null, 'folder', 'big', 'big', '{}'::uuid[], ${fx.a}, 'workspace', 'open', 'inherit')`);
  await fx.admin.execute(sql`drop index chunk_embeddings_embedding_hnsw_idx`);
  await crowd('fact', 2_100, null, 0.8, 0.05);
  // Far from the prompt, and more procedures than recall ranks without a walk (chunks_kept).
  await crowd('far', 10_100, 'procedure', -0.5, 0.3);
  good = await procedure('Restart the ferry pump by hand', [0.75]);
  await fx.admin.execute(
    sql.raw(`create index ${LISTS_INDEX} on chunk_embeddings
      using ivfflat ((l2_normalize(embedding)::halfvec(1024)) halfvec_ip_ops) with (lists = 20)`),
  );
  await fx.admin.execute(sql`analyze`);
  // As on a table of over twice what a walk of the graph visits, for the pool search opens next.
  const [row] = await fx.admin.execute<{ name: string }>(sql`select current_database() as name`);
  await fx.admin.execute(sql.raw(`alter database ${row?.name} set hnsw.max_scan_tuples = 1000`));
}, 120_000);
afterAll(() => fx?.close());

const nearer: string[] = [];
afterEach(async () => {
  for (const id of nearer.splice(0)) {
    await fx.admin.execute(sql`delete from chunks where owner_id = ${id}`);
    await fx.admin.execute(sql`delete from memories where id = ${id}`);
  }
});

/** What recall shows for "how do I ...": the ids. Its words are in no memory. */
async function shown(): Promise<string[]> {
  const embed = async () => ({ embedding: basis(0), modelId: MODEL });
  const input = { query: 'how do I get zumba wibble', mode: 'recall' as const };
  return (await search({ ...fx.ctx, embed }, fx.asA, input)).data.map((hit) => hit.id);
}

it('shows the one procedure behind 2,100 nearer facts', async () => {
  expect(await shown()).toEqual([good]);
}, 60_000);

it('shows it behind three nearer procedures that recall never shows', async () => {
  for (const similarity of [0.9, 0.905, 0.91]) {
    nearer.push(await procedure(`Not so any more ${similarity}`, [similarity]));
  }
  await fx.admin.execute(
    sql`update memories set verify_state = 'unsupported' where id = any(${`{${nearer.join(',')}}`}::uuid[])`,
  );
  expect(await shown()).toEqual([good]);
}, 60_000);

it('shows it behind more of those than it ranks at first', async () => {
  const hidden = await Promise.all(
    Array.from({ length: 40 }, (_, i) => procedure(`Not so any more ${i}`, [0.86 + i / 1_000])),
  );
  nearer.push(...hidden);
  await fx.admin.execute(
    sql`update memories set verify_state = 'unsupported' where id = any(${`{${nearer.join(',')}}`}::uuid[])`,
  );
  expect(await shown()).toEqual([good]);
}, 60_000);

it('shows it behind one long procedure whose three chunks are nearer', async () => {
  const long = await procedure('A long procedure', [0.84, 0.838, 0.836]);
  nearer.push(long);
  expect(await shown()).toEqual([long, good]);
}, 60_000);

it('shows it behind three imports, which share too few of the words', async () => {
  for (const similarity of [0.86, 0.865, 0.87]) {
    nearer.push(await procedure(`A note of a harness ${similarity}`, [similarity]));
  }
  await fx.admin.execute(
    sql`update memories set source_tier = 5 where id = any(${`{${nearer.join(',')}}`}::uuid[])`,
  );
  expect(await shown()).toEqual([good]);
}, 60_000);

it('stops at three it may show, nearer than that one', async () => {
  const three = [];
  for (const similarity of [0.9, 0.895, 0.89]) {
    three.push(await procedure(`Another way ${similarity}`, [similarity]));
  }
  nearer.push(...three);
  expect(await shown()).toEqual(three);
}, 60_000);
