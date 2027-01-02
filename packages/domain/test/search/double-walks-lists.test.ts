// DEV-34773, DEV-33138: every look for the memories nearest to a vector (nearestSaid) reads the lists
// search reads, once that index is there and valid, and the graph until then: the four for a memory said
// before (the loop's merge, the dream's merge, its links to other folders and a save's duplicate check)
// and the dream's contradictions, its time step, the quality judge's neighbours and the verifier's
// memories. And they go on once migrate has dropped the graph (DEV-32571).
// Each runs as the product runs it, under its own role, and its one statement is explained in
// the transaction it is sent in, right before it. The crowd is archived memories of one folder: more
// vectors than a look reads whole (READ_WHOLE), none of which may count. It has its vectors from the
// lists on: each of the graph's looks reads a graph of its own few (alone, below). What each finds at
// 2.2 million is in the README, "Which walks changed".
import type { Db, Tx } from '@onebrain/db';
import { runMigrations, withLoop, withPrincipal } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { settleContradictions } from '../../src/dream/steps/contradictions.ts';
import { linkDuplicates } from '../../src/dream/steps/links.ts';
import { mergeDuplicates } from '../../src/dream/steps/merge.ts';
import { rewriteTimeBound } from '../../src/dream/steps/time.ts';
import type { DreamRun } from '../../src/dream/steps.ts';
import { runExtraction } from '../../src/loop/extract.ts';
import { mergeExtraction } from '../../src/loop/merge.ts';
import { queueExtractions } from '../../src/loop/tick/queue-extractions.ts';
import { remember } from '../../src/memories/remember.ts';
import { judgeQuality } from '../../src/quality/judge.ts';
import {
  DOUBLE_LISTS,
  HIDDEN_READ_WHOLE,
  LISTS_INDEX,
  type Look,
  MEMORY_LISTS_INDEX,
  MORE_LISTS,
  nearestSaid,
  READ_WHOLE,
} from '../../src/search/query.ts';
import { createFolder } from '../../src/tree/folders.ts';
import { verifyMemory } from '../../src/verify/memory.ts';
import { addRule } from '../access-rules/helpers.ts';
import { axisVector, type LoopFixture, loopFixture } from '../loop/helpers.ts';
import { memoryAt } from '../loop/vectors.ts';

const GRAPH = 'chunk_embeddings_embedding_hnsw_idx';
const CROWD = READ_WHOLE + 100;
const dialect = new PgDialect();

let fx: LoopFixture;
let big: string;
let small: string;
beforeAll(async () => {
  fx = await loopFixture({ calibrated: true });
  big = (await createFolder(fx.ctx, fx.asAdmin, { path: 'sessions' })).id;
  small = (await createFolder(fx.ctx, fx.asAdmin, { path: 'clients/globex' })).id;
  await fx.admin.transaction(async (tx) => {
    await tx.execute(sql`
      insert into memories (workspace_id, folder_node_id, text_enc, status, author_principal_id, dedupe_key)
      select ${fx.kenso}, ${big}, '\\x00'::bytea, 'archived', ${fx.adminId}, 'crowd-' || i
        from generate_series(1, ${CROWD}) i`);
    await tx.execute(sql`
      insert into chunks (workspace_id, owner_kind, owner_id, node_id, ordinal, text_enc, search)
      select workspace_id, 'memory', id, folder_node_id, 0, '\\x00'::bytea, ''::tsvector
        from memories where dedupe_key like 'crowd-%'`);
    // No vector yet, as one the endpoint refused: no index holds these rows.
    await tx.execute(sql`
      insert into chunk_embeddings (workspace_id, chunk_id, node_id, model_id)
      select c.workspace_id, c.id, c.node_id, 'fake'
        from chunks c join memories m on m.id = c.owner_id where m.dedupe_key like 'crowd-%'`);
  });
  await fx.admin.execute(sql`analyze memories, chunks, chunk_embeddings`);
}, 120_000);
afterAll(() => fx?.close());
beforeEach(() => fx.provider.script([]));

/**
 * Gives the graph to one test alone: no vector of an earlier test is left in the table or in the graph.
 * pgvector's graph is approximate. Of 150 vectors saved one by one after a build over the crowd, no
 * link led to 4 to 9, and no walk of any width or length met those (three builds).
 * So a look here missed its double in some runs of CI's tests, and in a later CI run in
 * the file's second run too (DEV-35565). Up to 33 vectors are each linked with every other, as a
 * vector keeps up to 2 m = 32 links, and a walk then reads them all: what a look answers here is what
 * its own conditions keep.
 */
async function alone(): Promise<void> {
  await fx.admin.execute(sql`delete from chunk_embeddings where embedding is not null`);
  await fx.admin.execute(sql.raw(`reindex index ${GRAPH}`));
}

/**
 * The crowd's vectors, once: dense, from a hash, so that no two are alike and every list holds some.
 * The graph is made again over them: to place them in it one by one takes a minute.
 */
async function crowdVectors(): Promise<void> {
  const [crowd] = await fx.admin.execute<{ waits: boolean }>(sql`
    select exists (select from chunk_embeddings e join chunks c on c.id = e.chunk_id
                     join memories m on m.id = c.owner_id
                    where m.dedupe_key like 'crowd-%' and e.embedding is null) as waits`);
  if (!crowd?.waits) return;
  await fx.admin.transaction(async (tx) => {
    const [graph] = await tx.execute<{ def: string }>(
      sql`select pg_get_indexdef(${GRAPH}::regclass) as def`,
    );
    await tx.execute(sql.raw(`drop index ${GRAPH}`));
    await tx.execute(sql`
      update chunk_embeddings e
         set embedding = (select array_agg(((hashint8(substr(m.dedupe_key, 7)::bigint * 1031 + j) & 2147483647) % 20001)
                                           / 10000.0 - 1 order by j) from generate_series(1, 1024) j)::halfvec(1024)
        from chunks c join memories m on m.id = c.owner_id
       where c.id = e.chunk_id and m.dedupe_key like 'crowd-%'`);
    await tx.execute(sql.raw(String(graph?.def)));
  });
  await fx.admin.execute(sql`analyze chunk_embeddings`);
}

/** A look as Postgres planned it, the widths it was sent with, and the memories it answered. */
type Looked = { indexes: string[]; ef: number; probes: number; ids: string[] };
/**
 * Every look `run` makes on `db`. `graph`: with the planner on an index, as on a big table; on one this
 * small it would scan and sort. Without it nothing helps the look but what it sets itself.
 */
async function looks(db: Db, run: (db: Db) => Promise<unknown>, graph = false): Promise<Looked[]> {
  const seen: Promise<Looked>[] = [];
  const watched = (tx: Tx): Tx =>
    new Proxy(tx, {
      get(target, prop, receiver) {
        if (prop !== 'execute') return Reflect.get(target, prop, receiver);
        // Each is sent as it is asked for (`then`), so that the plan is made under the same settings.
        const send = <T>(query: SQL) => target.execute(query).then((rows) => rows as T);
        return (query: SQL) => {
          const text = dialect.sqlToQuery(query).sql;
          // Nothing else these send compares the stored vectors of memories.
          if (!['<=>', 'chunk_embeddings', 'join memories m'].every((it) => text.includes(it)))
            return send(query);
          const plan = send<{ 'QUERY PLAN': unknown }[]>(sql`explain (format json) ${query}`);
          const width = send<{ ef: string; probes: string }[]>(
            sql`select current_setting('hnsw.ef_search', true) as ef,
                       current_setting('ivfflat.probes', true) as probes`,
          );
          const rows = send<{ id: string }[]>(query);
          seen.push(
            Promise.all([plan, width, rows]).then(([[planned], [set], met]) => ({
              indexes: [
                ...JSON.stringify(planned?.['QUERY PLAN']).matchAll(/"Index Name":\s*"([^"]+)"/g),
              ].map(([, name]) => String(name)),
              ef: Number(set?.ef),
              probes: Number(set?.probes),
              ids: met.map(({ id }) => id),
            })),
          );
          return rows;
        };
      },
    });
  await run(
    new Proxy(db, {
      get(target, prop, receiver) {
        if (prop !== 'transaction') return Reflect.get(target, prop, receiver);
        return (fn: (tx: Tx) => Promise<unknown>, config?: Parameters<Db['transaction']>[1]) =>
          target.transaction(async (tx) => {
            if (graph) {
              await tx.execute(sql`select set_config('enable_seqscan', 'off', true),
                                          set_config('enable_sort', 'off', true)`);
            }
            return fn(watched(tx));
          }, config);
      },
    }),
  );
  return Promise.all(seen);
}

type At = { folderNodeId: string | null; ownerPrincipalId?: string };
let said = 0;
/** A statement no other is a double of by its facts, so that no look here ends in a merge or a link. */
const statement = () => {
  said += 1;
  return `Acme has ${said} seats.`;
};
const saved = (place: At, vector: number[]) => memoryAt(fx, place, statement(), vector);
async function dream(place: At): Promise<DreamRun> {
  const [row] = await fx.sql`
    insert into dream_runs (workspace_id, folder_node_id, owner_principal_id, state, started_at)
    values (${fx.kenso}, ${place.folderNodeId}, ${place.ownerPrincipalId ?? null}, 'running', now()) returning id`;
  const { folderNodeId, ownerPrincipalId = null } = place;
  return { id: String(row?.id), workspaceId: fx.kenso, folderNodeId, ownerPrincipalId };
}

/**
 * A finished pass of the place, so that the next one starts at what is saved after it. Its merge has swept
 * the place once, as it does where the verifier is calibrated.
 */
const passed = (place: At) => fx.sql`
  insert into dream_runs (workspace_id, folder_node_id, owner_principal_id, state, started_at, finished_at,
                          merge_sweep)
  values (${fx.kenso}, ${place.folderNodeId}, ${place.ownerPrincipalId ?? null}, 'done', now(), now(), 'done')`;
/** The nearest alone, of a look with no floor: what else it answers lies as far as it may. */
const first = (met?: Looked) => ({ ...(met as Looked), ids: (met as Looked).ids.slice(0, 1) });

/**
 * Each asked in `place` with `vector`. The dream's start from a memory saved there last, and answer for
 * that one: a pass goes through every memory of its place, oldest first.
 */
const LOOKS: Record<string, (place: At, vector: number[], graph?: boolean) => Promise<Looked>> = {
  "a save's duplicate check": async (place, vector, graph) => {
    const embed = async () => ({ embedding: vector, modelId: 'fake' });
    const folder =
      place.folderNodeId === null
        ? undefined
        : place.folderNodeId === big
          ? 'sessions'
          : 'clients/globex';
    const [met] = await looks(
      fx.ctx.db,
      (db) => remember({ ...fx.ctx, db, embed }, fx.asA, { text: statement(), folder }),
      graph,
    );
    return met as Looked;
  },
  "the loop's merge": async (place, vector, graph) => {
    const text = statement();
    fx.vectors.set(text, vector);
    const sourceId = await fx.addSource(`user: any news?\nassistant: ${text}`, {
      folderId: place.folderNodeId,
      ...(place.ownerPrincipalId ? { owner: place.ownerPrincipalId } : {}),
    });
    await queueExtractions(fx.deps, await fx.state());
    const { id } = await fx.one<{ id: string }>(
      sql`select id from extractions where source_item_id = ${sourceId}`,
    );
    const job = { workspaceId: fx.kenso, extractionId: id };
    const different = { answer: { decision: 'different', memoryId: null } };
    fx.provider.script([{ answer: { items: [{ text, quote: text, kind: 'fact' }] } }, different]);
    await runExtraction(fx.deps, job);
    const [met] = await looks(fx.deps.db, (db) => mergeExtraction({ ...fx.deps, db }, job), graph);
    return met as Looked;
  },
  "the dream's merge": async (place, vector, graph) => {
    await passed(place); // else it looks once for every memory saved in the place so far
    await saved(place, vector);
    const run = await dream(place);
    const met = await looks(fx.deps.db, (db) => mergeDuplicates({ ...fx.deps, db }, run), graph);
    return met.at(-1) as Looked;
  },
  "the dream's links to other folders": async (_, vector, graph) => {
    await saved({ folderNodeId: fx.folderId }, vector);
    const run = await dream({ folderNodeId: fx.folderId });
    const met = await looks(fx.deps.db, (db) => linkDuplicates({ ...fx.deps, db }, run), graph);
    return met.at(-1) as Looked;
  },
  "the dream's contradictions": async (place, vector, graph) => {
    await passed(place);
    await saved(place, vector);
    const run = await dream(place);
    const [met] = await looks(
      fx.deps.db,
      (db) => settleContradictions({ ...fx.deps, db }, run),
      graph,
    );
    return met as Looked;
  },
  "the dream's time step": async (place, vector, graph) => {
    said += 1;
    const id = await memoryAt(
      fx,
      place,
      `Acme's audit ${said} is planned for 14 Nov 2025.`,
      vector,
    );
    // Said before the day it names, and before what it is compared with, which has to be newer.
    await fx.sql`update memories set valid_from = '2025-11-10', created_at = created_at - interval '1 day'
                  where id = ${id}`;
    const run = await dream(place);
    const met = await looks(fx.deps.db, (db) => rewriteTimeBound({ ...fx.deps, db }, run), graph);
    return first(met.at(-1));
  },
  "the judge's neighbours": async (place, vector, graph) => {
    // It draws from the last day's live ones: this one alone. The crowd stays as it is: the trigger that
    // counts memories compares every old row of a statement with every new one, in a session that first
    // planned it for a statement of one row (memory_counts_apply), and took 8 s for these.
    await fx.sql`update memories set created_at = created_at - interval '2 days'
                  where status in ('unreviewed', 'accepted') and created_at >= now() - interval '1 day'`;
    await saved(place, vector);
    const [met] = await looks(fx.deps.db, (db) => judgeQuality({ ...fx.deps, db }), graph);
    return first(met);
  },
  "the verifier's memories": async (place, vector, graph) => {
    // Up to 5,000 trusted ones it reads whole. These have no vector.
    await fx.sql`update memories set source_tier = 3 where status = 'unreviewed'`;
    await fx.sql`
      insert into memories (workspace_id, folder_node_id, text_enc, author_principal_id, dedupe_key, source_tier)
      select ${fx.kenso}, ${place.folderNodeId}, '\\x00'::bytea, ${fx.adminId}, 'trusted-' || i, 3
        from generate_series(1, 5001) i`;
    try {
      const memoryId = await saved(place, vector);
      await fx.sql`update memories set source_tier = 4, verify_state = 'waiting' where id = ${memoryId}`;
      const job = { workspaceId: fx.kenso, memoryId };
      const [met] = await looks(fx.deps.db, (db) => verifyMemory({ ...fx.deps, db }, job), graph);
      return met as Looked;
    } finally {
      await fx.sql`delete from memories where dedupe_key like 'trusted-%'`;
    }
  },
};
/** hnsw.ef_search of each on the graph: pgvector's own but for a memory said before (DOUBLE_WALKS). */
const WIDTHS: Record<string, number> = {
  "a save's duplicate check": 1_000,
  "the loop's merge": 1_000,
  "the dream's merge": 1_000,
  "the dream's links to other folders": 1_000,
};
/** The lists each reads, once they are there: DOUBLE_LISTS but for these. */
const LISTS: Record<string, number> = {
  "the dream's time step": MORE_LISTS.time,
  "the judge's neighbours": MORE_LISTS.quality,
  "the verifier's memories": MORE_LISTS.verifier,
};
const EACH = Object.keys(LOOKS);
const look = (name: string) => LOOKS[name] as NonNullable<(typeof LOOKS)[string]>;
/** Vectors of their own for each test: an axis no other uses. */
let axis = 40;
const nextAxis = () => {
  axis += 3;
  return axis;
};

/** Lists that are there and invalid, as in a build: a unique index over rows that repeat fails and leaves its name. */
const invalidLists = () =>
  expect(
    fx.admin.execute(
      sql.raw(`create unique index concurrently ${LISTS_INDEX} on chunk_embeddings (workspace_id)`),
    ),
  ).rejects.toThrow();
const dropLists = () =>
  fx.admin.execute(sql.raw(`drop index concurrently if exists ${LISTS_INDEX}`));

describe('without the lists', () => {
  beforeEach(alone);

  it.each(EACH)('%s walks the graph', async (name) => {
    const at = nextAxis();
    const twin = await saved({ folderNodeId: big }, axisVector(at, 0.1));
    const { indexes, ef, ids } = await look(name)({ folderNodeId: big }, axisVector(at), true);
    expect(indexes).toContain(GRAPH);
    expect(ef).toBe(WIDTHS[name] ?? 40);
    expect(ids).toEqual([twin]);
  });

  it.each(EACH)('%s walks it too while the lists are invalid, as in a build', async (name) => {
    await invalidLists();
    try {
      const at = nextAxis();
      const twin = await saved({ folderNodeId: big }, axisVector(at, 0.1));
      const { indexes, ids } = await look(name)({ folderNodeId: big }, axisVector(at), true);
      expect(indexes).toContain(GRAPH);
      expect(ids).toEqual([twin]);
    } finally {
      await dropLists();
    }
  });
});

/**
 * As onebrain-search-index builds them, with three times the lists that most looks read: the one of every
 * vector, and, once that one is taken away (DEV-35179), the one of the memories alone. The one of everything
 * comes last: the tests after these walk it.
 */
const BUILT = [
  {
    of: 'the lists of the memories alone, the one of everything taken away',
    index: MEMORY_LISTS_INDEX,
    ops: 'halfvec_cosine_ops',
    held: 'file_chunk is not true',
    // inPart (search/query.ts): how many of a part's lists stand for so many of everything's.
    stands: (lists: number) => Math.ceil((lists * 130) / 100),
  },
  {
    of: 'the lists of everything',
    index: LISTS_INDEX,
    ops: 'halfvec_ip_ops',
    held: 'true',
    stands: (lists: number) => lists,
  },
];

/** As onebrain-search-index builds the one of everything, where it is not there. */
const buildLists = () =>
  fx.admin.execute(
    sql.raw(`create index concurrently if not exists ${LISTS_INDEX} on chunk_embeddings
      using ivfflat ((l2_normalize(embedding)::halfvec(1024)) halfvec_ip_ops)
      with (lists = ${3 * DOUBLE_LISTS})`),
  );

describe.each(BUILT)('once $of are there', ({ index, ops, held, stands }) => {
  beforeAll(async () => {
    await crowdVectors();
    for (const { index } of BUILT) {
      await fx.admin.execute(sql.raw(`drop index concurrently if exists ${index}`));
    }
    await fx.admin.execute(
      sql.raw(`create index concurrently ${index} on chunk_embeddings
        using ivfflat ((l2_normalize(embedding)::halfvec(1024)) ${ops})
        with (lists = ${3 * DOUBLE_LISTS}) where ${held}`),
    );
  }, 180_000);

  it.each(EACH)('%s reads them, whatever the settings, and finds the double', async (name) => {
    const at = nextAxis();
    const twin = await saved({ folderNodeId: big }, axisVector(at, 0.1));
    const { indexes, probes, ids } = await look(name)({ folderNodeId: big }, axisVector(at));
    expect(indexes).toContain(index);
    expect(indexes).not.toContain(GRAPH);
    expect(probes).toBe(stands(LISTS[name] ?? DOUBLE_LISTS));
    expect(ids).toEqual([twin]);
  });

  // Those that look in one place read a small one whole; the others drop what is elsewhere.
  it.each(
    [
      "the loop's merge",
      "the dream's merge",
      "the dream's contradictions",
      "the dream's time step",
      "the judge's neighbours",
    ].flatMap((name) => [
      [name, 'a small folder'],
      [name, 'a private place'],
    ]),
  )('%s compares every memory of %s, and finds the double', async (name, where) => {
    const place =
      where === 'a small folder'
        ? { folderNodeId: small }
        : { folderNodeId: null, ownerPrincipalId: fx.a };
    const at = nextAxis();
    const twin = await saved(place, axisVector(at, 0.1));
    const { indexes, ids } = await look(name)(place, axisVector(at));
    expect(indexes).not.toContain(index);
    expect(indexes).not.toContain(GRAPH);
    expect(ids).toEqual([twin]);
  });

  /** The two looks of the dream's contradictions in the big folder: for what all see, and for the hidden. */
  async function hiddenLook(): Promise<{ hidden: string; met: Looked[] }> {
    const place = { folderNodeId: big };
    const at = nextAxis();
    const hidden = await saved(place, axisVector(at, 0.1));
    await fx.sql`update memories set access_keys = array[gen_random_uuid()] where id = ${hidden}`;
    await passed(place);
    // The step asks for them where a rule was ever made. A draft starts no access check.
    await addRule(
      { ...fx.ctx, db: fx.admin },
      { workspaceId: fx.kenso, sentence: 'What people earn.', state: 'draft' },
    );
    try {
      await saved(place, axisVector(at));
      const run = await dream(place);
      const met = await looks(fx.deps.db, (db) => settleContradictions({ ...fx.deps, db }, run));
      return { hidden, met };
    } finally {
      await fx.sql`delete from access_rules`;
    }
  }

  it("the dream's contradictions compare every memory hidden from somebody in a folder of 5,000 too", async () => {
    const { hidden, met } = await hiddenLook();
    expect(met.map(({ ids }) => ids)).toEqual([[], [hidden]]);
    expect(met[0]?.indexes).toContain(index);
    expect(met[1]?.indexes).not.toContain(index);
    for (const { indexes } of met) expect(indexes).not.toContain(GRAPH);
  });

  it('in a bigger one those come from the lists', async () => {
    // Counted like any other, but with no vector, as one the endpoint refused: neither index holds them.
    await fx.admin.execute(sql`
      with more as (
        insert into chunks (workspace_id, owner_kind, owner_id, node_id, ordinal, text_enc, search)
        select c.workspace_id, 'memory', c.owner_id, c.node_id, n, '\\x00'::bytea, ''::tsvector
          from chunks c join memories m on m.id = c.owner_id
         cross join generate_series(1, ${Math.ceil((HIDDEN_READ_WHOLE - READ_WHOLE) / CROWD)}) n
         where m.dedupe_key like 'crowd-%'
        returning workspace_id, id, node_id)
      insert into chunk_embeddings (workspace_id, chunk_id, node_id, model_id)
      select workspace_id, id, node_id, 'fake' from more`);
    try {
      const { hidden, met } = await hiddenLook();
      expect(met.map(({ ids }) => ids)).toEqual([[], [hidden]]);
      expect(met.map(({ probes }) => probes)).toEqual([
        stands(DOUBLE_LISTS),
        stands(MORE_LISTS.hidden),
      ]);
      for (const { indexes } of met) {
        expect(indexes).toContain(index);
        expect(indexes).not.toContain(GRAPH);
      }
    } finally {
      await fx.admin.execute(sql`delete from chunks where owner_kind = 'memory' and ordinal > 0`);
    }
  });

  it.each(["a save's duplicate check", "the dream's links to other folders"])(
    '%s finds the double in a small folder',
    async (name) => {
      const at = nextAxis();
      const twin = await saved({ folderNodeId: small }, axisVector(at, 0.1));
      const { indexes, ids } = await look(name)({ folderNodeId: small }, axisVector(at));
      expect(indexes).toContain(index);
      expect(ids).toEqual([twin]);
    },
  );

  it("a save's duplicate check finds the double in a private place", async () => {
    const at = nextAxis();
    const mine = { folderNodeId: null, ownerPrincipalId: fx.a };
    const twin = await saved(mine, axisVector(at, 0.1));
    const { ids } = await look("a save's duplicate check")(mine, axisVector(at));
    expect(ids).toEqual([twin]);
  });

  /** Memories right beside `at` that may not count, none of them in `place` and live for everyone. */
  async function others(place: At, at: number): Promise<{ elsewhere: string[]; never: string[] }> {
    const near = (tilt: number) => axisVector(at, tilt);
    const archived = await saved(place, near(0.01));
    const ended = await saved(place, near(0.02));
    await fx.sql`update memories set status = 'archived' where id = ${archived}`;
    await fx.sql`update memories set status = 'retired', valid_to = now() where id = ${ended}`;
    const hers = await saved({ folderNodeId: null, ownerPrincipalId: fx.b }, near(0.03));
    const keyed = await saved(place, near(0.04));
    await fx.sql`update memories set access_keys = array[gen_random_uuid()] where id = ${keyed}`;
    const elsewhere = [
      await saved({ folderNodeId: small }, near(0.05)),
      await saved({ folderNodeId: fx.folderId }, near(0.06)),
    ];
    return { elsewhere, never: [archived, ended, hers, keyed] };
  }

  it.each(["the loop's merge", "the dream's merge"])(
    '%s leaves out the archived, the ended, and those of another place',
    async (name) => {
      const place = { folderNodeId: big };
      const at = nextAxis();
      const { elsewhere, never } = await others(place, at);
      const twin = await saved(place, axisVector(at, 0.1));
      const { indexes, ids } = await look(name)(place, axisVector(at));
      expect(indexes).toContain(index);
      expect(ids).toContain(twin);
      for (const id of [...elsewhere, ...never.slice(0, 3)]) expect(ids).not.toContain(id);
    },
  );

  it("the dream's merge leaves out a memory that other people see", async () => {
    const at = nextAxis();
    const { never } = await others({ folderNodeId: big }, at);
    const { ids } = await look("the dream's merge")({ folderNodeId: big }, axisVector(at));
    expect(ids).not.toContain(never[3]);
  });

  it("the dream's links leave out the own folder, the private, the archived and the ended", async () => {
    const at = nextAxis();
    const { elsewhere, never } = await others({ folderNodeId: big }, at);
    const { ids } = await look("the dream's links to other folders")(
      { folderNodeId: big },
      axisVector(at),
    );
    expect(ids).toContain(elsewhere[0]);
    for (const id of [elsewhere[1], ...never.slice(0, 3)]) expect(ids).not.toContain(id);
  });

  it('a save leaves out what its caller may not read, the archived and the ended', async () => {
    const at = nextAxis();
    const { elsewhere, never } = await others({ folderNodeId: big }, at);
    const { ids } = await look("a save's duplicate check")({ folderNodeId: big }, axisVector(at));
    expect(ids).toEqual(elsewhere);
    for (const id of never) expect(ids).not.toContain(id);
  });

  describe('its settings', () => {
    const NAMES = [
      'hnsw.ef_search',
      'ivfflat.probes',
      'ivfflat.iterative_scan',
      'enable_sort',
      'jit',
    ];
    const settings = async (tx: Tx) => {
      const rows = await tx.execute<{ name: string; value: string }>(sql`
        select name, current_setting(name, true) as value
          from unnest(${`{${NAMES.join(',')}}`}::text[]) as name`);
      return Object.fromEntries(rows.map(({ name, value }) => [name, value]));
    };
    const at = (folderNodeId: string | null): Look => ({
      from: sql`${`[${axisVector(9).join(',')}]`}::halfvec(1024)`,
      columns: sql`m.id`,
      rows: sql`join chunks c on c.id = e.chunk_id join memories m on m.id = c.owner_id where true`,
      ...(folderNodeId ? { own: sql`e.node_id = ${folderNodeId}`, whole: READ_WHOLE } : {}),
      limit: 5,
      farthest: 1,
      answer: sql`select id from nearest order by distance + 0, id`,
    });
    const OURS = sql`select set_config('hnsw.ef_search', '77', true), set_config('ivfflat.probes', '7', true),
      set_config('ivfflat.iterative_scan', 'relaxed_order', true), set_config('enable_sort', 'off', true),
      set_config('jit', 'on', true)`;

    it.each([
      ['on the lists', false],
      ['in a small place', true],
    ])('are as they were after a look %s, also what the transaction had set', async (_, few) => {
      const read = (tx: Tx) => nearestSaid(tx, at(few ? small : null), 1_000);
      await withPrincipal(fx.ctx.db, fx.asA, async (tx) => {
        // Loads pgvector, whose settings have no value in a session before that.
        await tx.execute(sql`select '[1]'::halfvec`);
        const before = await settings(tx);
        await read(tx);
        expect(await settings(tx)).toEqual(before);
        await tx.execute(OURS);
        const own = await settings(tx);
        await read(tx);
        expect(await settings(tx)).toEqual(own);
      });
    });

    it("are pgvector's own after the first look of a session", async () => {
      const fresh = fx.database.connect('loop');
      await withLoop(fresh, fx.kenso, async (tx) => {
        await nearestSaid(tx, at(null), 1_000);
        expect(await settings(tx)).toMatchObject({
          'hnsw.ef_search': '40',
          'ivfflat.probes': '1',
          'ivfflat.iterative_scan': 'off',
          enable_sort: 'on',
        });
      });
    });
  });
});

describe('once memories have lists of their own (DEV-35179)', () => {
  beforeAll(async () => {
    await crowdVectors();
    await buildLists();
    await fx.admin.execute(
      sql.raw(`create index concurrently ${MEMORY_LISTS_INDEX} on chunk_embeddings
        using ivfflat ((l2_normalize(embedding)::halfvec(1024)) halfvec_cosine_ops)
        with (lists = ${4 * DOUBLE_LISTS}) where file_chunk is not true`),
    );
  }, 180_000);
  afterAll(() =>
    fx.admin.execute(sql.raw(`drop index concurrently if exists ${MEMORY_LISTS_INDEX}`)),
  );

  it.each(EACH)('%s reads those, 130 where it read 100, and finds the double', async (name) => {
    const at = nextAxis();
    const twin = await saved({ folderNodeId: big }, axisVector(at, 0.1));
    const { indexes, probes, ids } = await look(name)({ folderNodeId: big }, axisVector(at));
    expect(indexes).toContain(MEMORY_LISTS_INDEX);
    expect(indexes).not.toContain(LISTS_INDEX);
    expect(indexes).not.toContain(GRAPH);
    expect(probes).toBe((LISTS[name] ?? DOUBLE_LISTS) * 1.3);
    expect(ids).toEqual([twin]);
  });
});

describe('once migrate has dropped the graph', () => {
  beforeAll(async () => {
    await crowdVectors();
    await buildLists();
    await runMigrations(fx.database.url);
  }, 240_000);

  it.each(EACH)('%s finds the double, what was just written among them', async (name) => {
    const [graph] = await fx.admin.execute<{ there: boolean }>(
      sql`select to_regclass(${GRAPH}) is not null as there`,
    );
    expect(graph?.there).toBe(false);
    const at = nextAxis();
    const twin = await saved({ folderNodeId: big }, axisVector(at, 0.1));
    const { indexes, probes, ids } = await look(name)({ folderNodeId: big }, axisVector(at));
    expect(indexes).toContain(LISTS_INDEX);
    expect(probes).toBe(LISTS[name] ?? DOUBLE_LISTS);
    expect(ids).toEqual([twin]);
  });
});

// Where the graph is gone and somebody drops the lists, or their next build fails half way.
describe('with the graph gone and the lists invalid', () => {
  beforeAll(async () => {
    await crowdVectors();
    await fx.admin.execute(sql.raw(`drop index if exists ${GRAPH}`));
    await dropLists();
    await invalidLists();
  }, 180_000);

  it.each(EACH)('%s reads the table, and finds the double', async (name) => {
    const at = nextAxis();
    const twin = await saved({ folderNodeId: big }, axisVector(at, 0.1));
    const { indexes, ids } = await look(name)({ folderNodeId: big }, axisVector(at));
    expect(indexes).not.toContain(LISTS_INDEX);
    expect(indexes).not.toContain(GRAPH);
    expect(ids).toEqual([twin]);
  });
});
