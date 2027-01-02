// DEV-32571: what a rule hides from somebody leaves no trace in a search or a read. The same
// workspace twice: as it is, and a copy of its database without the hidden memories. Carol, whom the
// rule does not admit, asks both the same and must get the same answer, byte for byte: which results,
// their order, how many, every score, every error. By words only, by meaning only and by both, one
// question and five in one call (DEV-32859), 20 memories in one read, with the index of lists
// (DEV-33138) and without it.
//
// Two things may differ:
// - Which words of a question choose the chunks that are ranked rests on how common each is in the
//   whole table (400-search-telling-words.sql). The last test shows it.
// - Without the lists, whoever may read more than 20,000 vectors is answered from the graph, which is
//   approximate: two builds of it over the same rows differ too. Hidden memories close to each other
//   can be an island in it, and a walk that lands there brings back few by meaning, or none. The
//   server builds the lists from 20,000 vectors on, so this is for the time until the first build.
//   There only this is held: words answer the same, and nothing hidden comes back.
import { randomUUID } from 'node:crypto';
import { closeDb, createDb, type Db } from '@onebrain/db';
import { type Ask, eachTransaction } from '@onebrain/db/testing';
import type { Ctx } from '@onebrain/domain';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { encryptField } from '../../../../packages/domain/src/crypto/index.ts';
import { LISTS_INDEX } from '../../../../packages/domain/src/search/query.ts';
import { createApp } from '../../src/app.ts';
import { type Json, rest, type Stack, startStack } from '../acceptance/helpers.ts';

const GRAPH_INDEX = 'chunk_embeddings_embedding_hnsw_idx';
/** hnsw.max_scan_tuples, 20,000 on a server: who may read more vectors than this walks an index. */
const CUT = 1_000;
const UNCUT = 20_000;
const MODEL = 'qwen3-embedding-0.6b-int8'; // one recall has its own bar for
/** More than the 100 search reads at once, so that it leaves some of them unread. */
const LISTS = 120;
/** The chunks ANALYZE's estimate gives the table where it is to be a large one: words are then common. */
const LARGE = 500_000;
const OPEN = 1_200;
/** As many as chunks_matching gives a search: a leak there would leave Carol nothing. */
const HIDDEN = 600;

/** Each question has an axis: the memories about it lie near that axis, the hidden ones nearest. */
const QUESTIONS = {
  // Common words only.
  common: 'client campaign report account',
  // A common word and a rare one, which 20 of the memories Carol may read hold, and 60 hidden ones.
  rare: 'client escrow',
  // Words no memory holds: found by meaning alone.
  meaning: 'zebra quokka',
  // What only hidden memories are about, in words and in meaning.
  hidden: 'severance',
  // One common word, and a word more of the hidden ones hold than of hers.
  ledger: 'client ledger',
};
const ASKED = Object.values(QUESTIONS);
const AXES = [0, 1, 2, 4]; // about the hidden question (3) nobody else has a memory

type Seeded = { id: string; text: string; axis: number; near: number };
type Side = {
  app: ReturnType<typeof createApp>;
  db: Db;
  admin: Db;
  walks: { graph: number; lists: number };
  /** Whether a question is embedded: without that a search is by words only. */
  embeds: boolean;
  /** hnsw.max_scan_tuples. */
  cut: number;
};

let stack: Stack;
let copyName: string;
let ours: Side; // the workspace as it is
let copy: Side; // the same without the hidden memories
let carol: { key: string; token: string };
let boss: { key: string; token: string };
let open: Seeded[];
let hidden: Seeded[];

const both = <T>(run: (side: Side) => Promise<T>) => Promise.all([run(ours), run(copy)]);

/** `db` with the walk cut to `side.cut`, counting the walks of each index. */
function walking(db: Db, side: Side): Db {
  const { walks } = side;
  /** Adds the index scans of the transaction so far, `times` over. */
  const count = async (ask: Ask, times: 1 | -1) => {
    const [row] = (await ask(`
      select coalesce(pg_stat_get_xact_numscans(to_regclass('${GRAPH_INDEX}')), 0)::int as graph,
             coalesce(pg_stat_get_xact_numscans(to_regclass('${LISTS_INDEX}')), 0)::int as lists`)) as [
      { graph: number; lists: number },
    ];
    walks.graph += times * row.graph;
    walks.lists += times * row.lists;
  };
  return eachTransaction(db, {
    start: (ask) =>
      Promise.all([
        // On a table this small the planner may read it whole, which is exact.
        ask(`select set_config('hnsw.max_scan_tuples', '${side.cut}', true),
                    set_config('enable_seqscan', 'off', true), set_config('enable_sort', 'off', true)`),
        count(ask, -1),
      ]),
    end: (ask) => count(ask, 1),
  });
}

/** The API on this database. Both sides share everything else: the keys, the issuer, the embedder. */
function sideOn(appDb: Db, admin: Db): Side {
  const walks = { graph: 0, lists: 0 };
  const real = stack.ctx as Ctx;
  const side = { db: appDb, admin, walks, embeds: true, cut: CUT } as Side;
  const ctx: Ctx = {
    ...real,
    db: walking(appDb, side),
    embed: async (text) => {
      const axis = ASKED.indexOf(text);
      if (axis < 0) throw new Error(`no vector for ${text}`);
      return side.embeds
        ? { embedding: Array.from({ length: 1024 }, (_, i) => Number(i === axis)), modelId: MODEL }
        : null;
    },
    env: { ...real.env, RATE_LIMIT_SEARCHES_PER_MINUTE: 0 },
  };
  side.app = createApp({ ctx });
  return side;
}

/** Memories in `team` with their chunks and vectors, as a save and the chunk job leave them. */
async function seed(admin: Db, memories: Seeded[], rule: string | null) {
  const { keys } = stack.ctx as Ctx;
  const [at] = await stack.adminSql`
    select w.id as workspace, n.id as folder, n.owner_principal_id as owner
      from workspaces w join nodes n on n.workspace_id = w.id and n.path = 'team'
     where w.slug = 'kenso'`;
  const workspace = at?.workspace as string;
  const rows = await admin.transaction((tx) =>
    Promise.all(
      memories.map(async ({ id, text, axis, near }, n) => {
        const chunk = randomUUID();
        const sealed = async (column: 'memories.text_enc' | 'chunks.text_enc', row: string) =>
          Buffer.from(await encryptField(tx, { keys }, workspace, column, row, text)).toString(
            'hex',
          );
        return {
          id,
          chunk,
          text,
          axis,
          near,
          seed: n + (rule ? 1_000_000 : 1),
          sealed: await sealed('memories.text_enc', id),
          chunk_sealed: await sealed('chunks.text_enc', chunk),
        };
      }),
    ),
  );
  // `near` on the question's axis and dense noise on the axes from 30 up, so no two distances tie.
  await stack.adminSql`
    with one as materialized (
      select * from json_to_recordset(${JSON.stringify(rows)}::text::json)
        as r(id uuid, chunk uuid, text text, axis int, near float8, seed bigint, sealed text, chunk_sealed text)
    ), saved as (
      insert into memories (id, workspace_id, folder_node_id, text_enc, status, author_principal_id,
                            dedupe_key, access_keys, created_at, valid_from)
      select id, ${workspace}, ${at?.folder}, decode(sealed, 'hex'), 'accepted', ${at?.owner},
             id::text, ${rule ? `{${rule}}` : null}::uuid[], '2026-12-01', '2026-12-01' from one
      returning id
    )
    select count(*) from saved`;
  await stack.adminSql`
    with one as materialized (
      select * from json_to_recordset(${JSON.stringify(rows)}::text::json)
        as r(id uuid, chunk uuid, text text, axis int, near float8, seed bigint, sealed text, chunk_sealed text)
    ), chunked as (
      insert into chunks (id, workspace_id, owner_kind, owner_id, node_id, ordinal, text_enc, search)
      select chunk, ${workspace}, 'memory', id, ${at?.folder}, 0, decode(chunk_sealed, 'hex'),
             to_tsvector('english', text) from one
      returning id
    )
    insert into chunk_embeddings (workspace_id, chunk_id, node_id, model_id, embedding)
    select ${workspace}, one.chunk, ${at?.folder}, ${MODEL},
           (select array_agg(case when j = one.axis then one.near else 0 end
                     + case when j >= 30 then sqrt(1 - one.near ^ 2) * 0.0549
                         * (((hashint8(one.seed * 1031 + j) & 2147483647) % 20001) / 10000.0 - 1)
                       else 0 end order by j)
              from generate_series(0, 1023) j)::halfvec(1024)
      from one join chunked on chunked.id = one.chunk`;
}

/** The database on this server under another name, as the role in `url`. */
const under = (url: string, name: string) =>
  Object.assign(new URL(url), { pathname: `/${name}` }).href;

/** On a connection of its own to no test's database: one in use cannot be copied. */
async function onServer(run: (server: Db['$client']) => Promise<unknown>) {
  const db = createDb(under(stack.adminUrl, 'postgres'), { max: 1 });
  await run(db.$client).finally(() => closeDb(db));
}

beforeAll(async () => {
  stack = await startStack();
  await stack.bootstrap('Kenso', 'admin@test', 'kenso');
  const signedIn = async (email: string) => {
    const token = await stack.token(email);
    return { token, api: rest(stack, token) };
  };
  const [admin, hers] = [await signedIn('admin@test'), await signedIn('carol@test')];
  await admin.api.post('members', { email: 'carol@test', role: 'editor' });
  await admin.api.post('folders', { path: 'team' });
  for (const [path, body] of [
    ['team/handbook.md', 'How a client signs, and who keeps the ledger.'],
    ['team/zoo.md', 'Animals of the campaign.'],
  ]) {
    await admin.api.put('files', { path, body, baseVersion: 0 });
  }
  await stack.runQueue('chunk');
  const keyOf = async ({ api, token }: typeof admin, owner: string) => {
    const agent = await api.post('agents', { name: `agent-of-${owner.split('@')[0]}`, owner });
    const { body } = await api.post(`agents/${agent.body.id}/keys`, {});
    return { key: body.key as string, token };
  };
  boss = await keyOf(admin, 'admin@test');
  carol = await keyOf(hers, 'carol@test');

  const [rule] = await stack.adminSql`
    insert into access_rules (workspace_id, sentence_enc, created_by, state, principal_ids)
    select w.id, '\\x00', p.id, 'active', array[p.id] from workspaces w, principals p
     where w.slug = 'kenso' and p.email = 'admin@test' returning id`;
  const WORDS = ['client', 'campaign', 'report'];
  open = Array.from({ length: OPEN }, (_, i) => ({
    id: randomUUID(),
    axis: AXES[i % AXES.length] as number,
    near: 0.32 + (0.5 * i) / OPEN,
    text: [
      i % 20 === 8 ? 'client campaign report account' : WORDS[i % 3],
      i % 2 ? 'account' : 'note',
      i % 60 === 0 ? 'escrow' : 'plan',
      i % 17 === 0 ? 'ledger' : 'page',
      `number ${i}`,
    ].join(' '),
  }));
  hidden = Array.from({ length: HIDDEN }, (_, i) => ({
    id: randomUUID(),
    axis: i % ASKED.length,
    near: 0.9 + (0.09 * i) / HIDDEN,
    text: [
      'client campaign report account ledger, client campaign report account ledger',
      i % 10 === 0 ? 'escrow escrow severance' : 'salary',
      `number ${i}`,
    ].join(' '),
  }));
  // The statistics change only where a test says so.
  await stack.adminSql.unsafe(`alter table chunks set (autovacuum_enabled = off);
    alter table chunk_embeddings set (autovacuum_enabled = off);
    alter table memories set (autovacuum_enabled = off)`);
  const seeding = createDb(stack.adminUrl, { max: 1 });
  await seed(seeding, open, null);
  await seed(seeding, hidden, rule?.id);
  await closeDb(seeding);
  await stack.adminSql.unsafe('analyze');

  // The copy: the database as it is, then without the hidden memories, its index built without them.
  const name = new URL(stack.adminUrl).pathname.slice(1);
  copyName = `${name}_copy`;
  await onServer(async (server) => {
    await server`select pg_terminate_backend(pid) from pg_stat_activity where datname = ${name}`;
    await server.unsafe(`create database ${copyName} template ${name}`);
  });
  const pool = (url: string, database: string) => createDb(under(url, database), { max: 3 });
  ours = sideOn(pool(stack.appUrl, name), pool(stack.adminUrl, name));
  copy = sideOn(pool(stack.appUrl, copyName), pool(stack.adminUrl, copyName));
  const gone = `{${hidden.map((one) => one.id).join(',')}}`;
  // Their vectors go with their chunks.
  await copy.admin.execute(sql`delete from chunks where owner_id = any(${gone}::uuid[])`);
  await copy.admin.execute(sql`delete from memories where id = any(${gone}::uuid[])`);
  await copy.admin.execute(sql.raw(`reindex index ${GRAPH_INDEX}`));
}, 180_000);

afterAll(async () => {
  for (const side of [ours, copy].filter(Boolean)) {
    await Promise.all([closeDb(side.admin), closeDb(side.db)]);
  }
  if (copyName) {
    await onServer((server) => server.unsafe(`drop database if exists ${copyName} with (force)`));
  }
  await stack?.stop();
});

/** What a request got: the status and the body as it came. */
type Got = { status: number; body: Json };
const got = async (response: Response): Promise<Got> => ({
  status: response.status,
  body: JSON.parse(await response.text()),
});
const post = (side: Side, path: string, bearer: string, body: unknown) =>
  side.app.request(path, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${bearer}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify(body),
  });
/** One MCP tool call: what the tool answered. */
async function tool(side: Side, name: string, args: Json, who = carol): Promise<Json> {
  const { status, body } = await got(
    await post(side, '/mcp', who.key, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args },
    }),
  );
  expect(status, JSON.stringify(body)).toBe(200);
  return JSON.parse(body.result.content[0].text);
}
const searched = async (side: Side, body: Json, who = carol) =>
  got(await post(side, '/v1/workspaces/kenso/search', who.token, body));

/** Every search Carol makes, by its name. */
async function searches(side: Side): Promise<Record<string, Json>> {
  const all: Record<string, Json> = {};
  const [query, ...also] = ASKED;
  for (const words of [true, false]) {
    side.embeds = !words;
    const how = words ? 'words only' : 'words and meaning';
    for (const more of [
      { limit: 50 },
      {},
      { kinds: ['memory'], limit: 50 },
      { folder: 'team', limit: 50 },
      { scope: ['team'], includeArchived: true, limit: 20 },
      { minConfidence: 0.2 },
    ]) {
      const asked = `${how} ${JSON.stringify(more)}`;
      // full: a hit's score and how it was found are compared too, and the lean hit has neither.
      const whole = { ...more, full: true };
      all[`five at once, ${asked}`] = await tool(side, 'search', { query, also, ...whole });
      all[`one, ${asked}`] = await tool(side, 'search', { query: QUESTIONS.rare, ...whole });
    }
  }
  for (const mode of ['words', 'hybrid', 'recall']) {
    for (const one of ASKED) {
      all[`${mode}: ${one}`] = await searched(side, {
        query: one,
        mode,
        limit: mode === 'recall' ? 3 : 50,
      });
    }
  }
  return all;
}

type Hit = { id: string; match?: string };

const setStatistics = (side: Side, chunks: number) =>
  side.admin.execute(
    sql`update pg_class set reltuples = ${chunks} where oid = 'public.chunks'::regclass`,
  );
/** What the question's telling words are, which the statistics of the whole table say; null for all. */
const telling = async (side: Side, question: string, budget = 40_000) => {
  const [row] = await side.admin.execute<{ pick: string | null }>(sql`
    select telling_query(replace(plainto_tsquery('english', ${question})::text, ' & ', ' | ')::tsquery,
                         ${budget}::int)::text as pick`);
  return row?.pick ?? null;
};

/** All of Carol's searches on both sides, and how her side was read: which index, how often. */
async function compared(how: 'exact' | 'lists' | 'graph') {
  for (const side of [ours, copy]) {
    Object.assign(side.walks, { graph: 0, lists: 0 });
    side.cut = how === 'exact' ? UNCUT : CUT;
  }
  const [as, without] = await both(searches);
  for (const { walks } of [ours, copy]) {
    if (how !== 'exact') expect(walks[how]).toBeGreaterThan(20);
    for (const index of ['graph', 'lists'] as const)
      if (index !== how) expect(walks[index]).toBe(0);
  }
  expect(Object.keys(as)).toHaveLength(39);
  const shown = JSON.stringify(as);
  expect(hidden.filter(({ id }) => shown.includes(id))).toEqual([]);
  return { as, without };
}

// The large table first: there the copy has the statistics of the whole workspace, so how common a
// word is reads the same on both sides. The small one after an ANALYZE of its own: no word of a
// question is left out there, so the statistics may differ.
describe.each(['large', 'small'] as const)('in a %s table, a search', (table) => {
  beforeAll(() =>
    both(async (side) => {
      if (table === 'large') await setStatistics(side, LARGE);
      else await side.admin.execute(sql.raw('analyze'));
      await side.admin.execute(sql.raw(`drop index concurrently if exists ${LISTS_INDEX}`));
    }),
  );

  it('leaves words out of the choice only when it is large, and the same ones on both sides', async () => {
    const [picks, others] = await both((side) =>
      Promise.all(ASKED.map((one) => telling(side, one))),
    );
    expect(picks).toEqual(others);
    expect(picks?.filter(Boolean)).toHaveLength(table === 'large' ? 3 : 0);
  });

  it.each(['exact', 'lists'] as const)(
    'tells nothing of what is hidden: results, order, count and scores (%s)',
    async (how) => {
      if (how === 'lists') {
        await both((side) =>
          side.admin.execute(
            sql.raw(`create index concurrently ${LISTS_INDEX} on chunk_embeddings
              using ivfflat ((l2_normalize(embedding)::halfvec(1024)) halfvec_ip_ops) with (lists = ${LISTS})`),
          ),
        );
      }
      const { as, without } = await compared(how);
      for (const [name, answer] of Object.entries(as)) expect(answer, name).toEqual(without[name]);

      // And they are answers: full lists, found by words, by meaning and by both.
      const { data, more } = as['five at once, words and meaning {"limit":50}'];
      const lists = [data, ...more.map((one: Json) => one.data)];
      expect(lists.map((list: Hit[]) => list.length)).toEqual([50, 50, 50, 0, 50]);
      expect(new Set(data.map((hit: Hit) => hit.match))).toEqual(
        new Set(['words', 'meaning', 'both']),
      );
      expect(new Set(lists[2].map((hit: Hit) => hit.match))).toEqual(new Set(['meaning']));
      expect(as[`recall: ${QUESTIONS.rare}`].body.data).toHaveLength(3);
    },
    120_000,
  );
});

it('from the graph, words tell nothing of what is hidden either, and nothing hidden comes back', async () => {
  await both((side) =>
    side.admin.execute(sql.raw(`drop index concurrently if exists ${LISTS_INDEX}`)),
  );
  const { as, without } = await compared('graph');
  const byWords = Object.keys(as).filter((name) => /words only|^words:/.test(name));
  expect(byWords).toHaveLength(17);
  for (const name of byWords) expect(as[name], name).toEqual(without[name]);
}, 120_000);

describe('20 memories in one read', () => {
  const unknown = randomUUID();
  /** 20 ids of hers with a hidden one in the 8th place and one of nothing in the 14th. */
  const twenty = () => {
    const ids = open.slice(0, 20).map(({ id }) => id);
    ids[7] = hidden[0]?.id as string;
    ids[13] = unknown;
    return ids;
  };

  it('answer a hidden one in its place as an id of nothing, and the others as ever', async () => {
    const ids = twenty();
    const [as, without] = await both((side) => tool(side, 'read', { ids }));
    expect(as).toEqual(without);
    expect(as.data.map((item: Hit) => item.id)).toEqual(ids);
    expect(as.data[7]).toEqual({ ...as.data[13], id: ids[7] });
    expect(as.data[13].error.code).toBe('not_found');
    expect(as.data.filter((item: Json) => item.error)).toHaveLength(2);
    expect(as.data[0]).toMatchObject({ kind: 'memory', text: open[0]?.text });
  });

  it('do so wherever it stands, twice, and when all 20 are hidden', async () => {
    const [first] = hidden as [Seeded];
    const hers = open[0]?.id as string;
    const lists = [
      twenty().reverse(),
      [first.id, hers, first.id],
      [hers, first.id],
      hidden.slice(0, 20).map(({ id }) => id),
    ];
    for (const ids of lists) {
      const [as, without] = await both((side) => tool(side, 'read', { ids }));
      expect(as).toEqual(without);
      const nothing = await tool(ours, 'read', {
        ids: ids.map((id) => (open.some((one) => one.id === id) ? id : unknown)),
      });
      expect(as.data).toEqual(
        nothing.data.map((item: Json, i: number) => ({ ...item, id: ids[i] })),
      );
    }
  });

  it('are all there for who the rule admits', async () => {
    const { data } = await tool(ours, 'read', { ids: twenty() }, boss);
    expect(data[7]).toMatchObject({ kind: 'memory', text: hidden[0]?.text });
    expect(data.filter((item: Json) => item.error)).toHaveLength(1);
  });
});

it('every error about a hidden memory is the one about an id of nothing', async () => {
  const { id } = hidden[0] as Seeded;
  const nothing = randomUUID();
  const asks = (one: string): [string, Json][] => [
    ['read', { id: one }],
    ['read', { id: one, feedback: 'useful' }],
    ['read', { ids: [one], feedback: 'useful' }],
    ['read', { ids: [one, 'not an id'] }],
    ['forget', { id: one, reason: 'wrong' }],
    ['forget', { id: one, reason: 'wrong', correction: 'Something else' }],
    [
      'search',
      {
        query: QUESTIONS.hidden,
        also: [QUESTIONS.rare],
        feedback: { kind: 'memory', id: one, verdict: 'wrong' },
      },
    ],
  ];
  const raw = async (side: Side, one: string) => {
    const answers: string[] = [];
    for (const [name, args] of asks(one)) {
      const params = { name, arguments: args };
      const { status, body } = await got(
        await post(side, '/mcp', carol.key, {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params,
        }),
      );
      answers.push(`${name} ${status} ${JSON.stringify(body)}`.replaceAll(one, 'ID'));
    }
    return answers;
  };
  const there = await raw(ours, id);
  expect(there).toEqual(await raw(copy, id));
  expect(there).toEqual(await raw(ours, nothing));
});

// A decision: which words of a question choose what is ranked may rest on how common they are in
// text the caller may not read.
it('how common a word is in hidden memories may move which of her own she gets, and nothing else', async () => {
  await both(async (side) => {
    side.embeds = false;
    await side.admin.execute(sql.raw('analyze'));
    await setStatistics(side, 2 * LARGE);
  });
  // Few of her memories hold "ledger" and every hidden one does: a rare word alone, a common one here,
  // at the widest budget chunks_telling tries too.
  const [as, without] = await both((side) => telling(side, QUESTIONS.ledger, 320_000));
  expect(without).toContain("'ledger' | ");
  expect(as).not.toBe(without);
  const [found, alone] = await both(async (side) => {
    const { status, body } = await searched(side, { query: QUESTIONS.ledger, limit: 50 });
    expect(status).toBe(200);
    return body.data as Hit[];
  });
  expect(found).not.toEqual(alone);
  expect(found).toHaveLength(alone?.length ?? 0);
  const hers = new Set(open.map(({ id }) => id));
  const files = await ours.admin.execute<{ id: string }>(
    sql`select id from nodes where kind = 'file'`,
  );
  for (const { id } of files) hers.add(id);
  expect(found?.filter(({ id }) => !hers.has(id))).toEqual([]);
  // For who may see them nothing changed: the hidden ones are the best there are.
  const all = await searched(ours, { query: QUESTIONS.ledger, limit: 50 }, boss);
  expect(all.body.data.every((hit: Hit) => hidden.some(({ id }) => id === hit.id))).toBe(true);
  await both((side) => side.admin.execute(sql.raw('analyze')));
});
