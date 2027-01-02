// DEV-32888: the check "a file in this folder already says this" (filesThatSay) reads the vectors
// of the folder's own files, for the loop's candidates and for a save. It walked the whole HNSW
// index and threw away the rows of every other folder: hundreds of thousands of pages a call on a
// large table.
// DEV-33592: it reads them from chunk_embeddings_file_read_idx alone (367-file-read-index.sql),
// which holds the vectors, and answers what it answers without that index. DEV-33568: it reads the
// folder once for all the statements of a session window. What the answers are is the job of
// known-in-file.test.ts and loop/screen.test.ts.
import type { Db, Tx } from '@onebrain/db';
import { withLoop, withPrincipal } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { screenCandidates } from '../../src/loop/screen.ts';
import { filesThatSay } from '../../src/memories/precision.ts';
import { remember } from '../../src/memories/remember.ts';
import { axisVector, type LoopFixture, loopFixture } from '../loop/helpers.ts';
import { fileAt } from '../loop/vectors.ts';

type PlanNode = {
  'Node Type': string;
  'Relation Name'?: string;
  'Index Name'?: string;
  Plans?: PlanNode[];
};
const walk = (node: PlanNode): PlanNode[] => [node, ...(node.Plans ?? []).flatMap(walk)];

const dialect = new PgDialect();
const CHECK = /as materialized[\s\S]*parent_id = /;
/**
 * On a table this small Postgres scans and sorts whatever the statement says. With both priced out
 * it takes an HNSW index wherever the statement lets it, as it does by itself on a large table.
 */
const PUSHED = ['enable_seqscan', 'enable_bitmapscan', 'enable_sort'];
const push = (value: 'on' | 'off') =>
  sql.raw(`select ${PUSHED.map((name) => `set_config('${name}', '${value}', true)`).join(', ')}`);

const literal = (value: unknown) => `'${String(value).replaceAll("'", "''")}'`;
/** Postgres plans a statement for its values at first and may keep one plan for any values later. */
const MODES = ['force_custom_plan', 'force_generic_plan'];

/**
 * `db` that explains the check as the real role, in the real transaction, and then runs it. Two
 * plans a check: the custom one and the generic one.
 */
function explaining(db: Db): { db: Db; plans: PlanNode[] } {
  const plans: PlanNode[] = [];
  const wrap = (tx: Tx): Tx =>
    new Proxy(tx, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target);
        if (prop !== 'execute') return typeof value === 'function' ? value.bind(target) : value;
        return async (query: SQL) => {
          const check = dialect.sqlToQuery(query);
          if (CHECK.test(check.sql)) {
            await target.execute(push('off'));
            await target.execute(sql.raw(`prepare folder_check as ${check.sql}`));
            for (const mode of MODES) {
              await target.execute(sql`select set_config('plan_cache_mode', ${mode}, true)`);
              const [row] = await target.execute<{ 'QUERY PLAN': unknown }>(
                sql.raw(
                  `explain (analyze, buffers, format json) execute folder_check(${check.params.map(literal).join(', ')})`,
                ),
              );
              const raw = row?.['QUERY PLAN'];
              const [plan] = (typeof raw === 'string' ? JSON.parse(raw) : raw) as {
                Plan: PlanNode;
              }[];
              if (plan) plans.push(plan.Plan);
            }
            await target.execute(sql`deallocate folder_check`);
            await target.execute(sql`select set_config('plan_cache_mode', 'auto', true)`);
            await target.execute(push('on'));
          }
          return target.execute(query);
        };
      },
    });
  const wrapped = new Proxy(db, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (prop !== 'transaction') return typeof value === 'function' ? value.bind(target) : value;
      return (fn: (tx: Tx) => Promise<unknown>, config?: Parameters<Db['transaction']>[1]) =>
        target.transaction((tx) => fn(wrap(tx)), config);
    },
  });
  return { db: wrapped, plans };
}

const INDEX = 'chunk_embeddings_file_read_idx';

/** How each plan reads the vectors: the scan and its index. */
const reads = (plans: PlanNode[]) =>
  plans.map((plan) =>
    walk(plan)
      .filter((node) => node['Relation Name'] === 'chunk_embeddings')
      .map((node) => `${node['Node Type']} ${node['Index Name']}`),
  );

/** One check, its custom and its generic plan: the vectors come from the index, with no row read. */
function expectFolderRead(plans: PlanNode[]) {
  expect(reads(plans)).toEqual(MODES.map(() => [`Index Only Scan ${INDEX}`]));
}

const LOTS = 8;
const lotAxis = (lot: number) => 100 + 2 * lot;

let fx: LoopFixture;
beforeAll(async () => {
  fx = await loopFixture();
  await fileAt(fx, 'clients/acme/seats.md', axisVector(10), { body: 'Acme has 40 seats.\n' });
  // Two files that say the same of each lot, a little apart, so the nearer one is the answer.
  for (let lot = 0; lot < LOTS; lot++) {
    for (const [name, tilt] of [
      ['a', 0],
      ['b', 0.2],
    ] as const) {
      const body = `Lot ${lot} is sold.\n`;
      await fileAt(fx, `clients/acme/lot-${lot}-${name}.md`, axisVector(lotAxis(lot), tilt), {
        body,
      });
    }
  }
  // Most rows of the table are memories', as on a server in use, and a vacuum has seen its pages: an
  // index-only scan reads the row where one has not, so Postgres prices it by the pages seen.
  await fx.sql`
    with chunk as (
      insert into chunks (workspace_id, owner_kind, owner_id, node_id, ordinal, text_enc, search)
      select ${fx.kenso}, 'memory', gen_random_uuid(), ${fx.folderId}, 0, '\\x00', ''
        from generate_series(1, 2000)
      returning workspace_id, id, node_id)
    insert into chunk_embeddings (workspace_id, chunk_id, node_id, model_id)
    select workspace_id, id, node_id, 'fake' from chunk`;
  await fx.sql`vacuum (analyze) chunk_embeddings`;
});
afterAll(() => fx?.close());

it("reads the folder's own vectors for a candidate of the loop, and no HNSW index", async () => {
  const text = 'Acme bought 40 seats.';
  fx.vectors.set(text, axisVector(10, 0.2));
  const { db, plans } = explaining(fx.deps.db);
  const { dropped } = await withLoop(db, fx.kenso, (tx) =>
    screenCandidates(tx, fx.deps, { folderNodeId: fx.folderId, ownerPrincipalId: null }, [
      { text, quote: text, kind: 'fact' },
    ]),
  );
  expect(dropped).toEqual({ already_known: 1 });
  expectFolderRead(plans);
});

// Each vector is stored outside its row, in the table's TOAST table, so a statement that compares it
// five times fetches it five times, with the same plan nodes. The pages of the TOAST table tell, as
// this connection counts them. A plan's own pages do not: they hold what Postgres reads of its
// catalog, several hundred when the tests that run beside this one make tables at that moment.
// Without the index, which holds the vectors itself: with it no page of that table is read.
it('reads each vector once, however many statements the window has', async () => {
  const [index] = await fx.sql`select pg_get_indexdef(${INDEX}::regclass) as made`;
  await fx.sql`drop index ${fx.sql(INDEX)}`;
  const fetched = async (tx: Tx) => {
    const [row] = await tx.execute<{ pages: number }>(sql`
      select pg_stat_get_xact_blocks_fetched(reltoastrelid)::int as pages
        from pg_class where oid = 'chunk_embeddings'::regclass`);
    return Number(row?.pages);
  };
  const pages = async (statements: number) => {
    const { db, plans } = explaining(fx.deps.db);
    const items = Array.from({ length: statements }, (_, n) => `Globex has ${n} offices.`);
    const read = await withLoop(db, fx.kenso, async (tx) => {
      const before = await fetched(tx);
      await screenCandidates(
        tx,
        fx.deps,
        { folderNodeId: fx.folderId, ownerPrincipalId: null },
        items.map((text) => ({ text, quote: text, kind: 'fact' })),
      );
      return (await fetched(tx)) - before;
    });
    expect(reads(plans)).toEqual(MODES.map(() => ['Index Scan chunk_embeddings_node_idx']));
    return read;
  };
  try {
    const lots = Array.from({ length: 50 }, (_, lot) => `## Lot ${lot}\n\nLot ${lot} is sold.\n`);
    await fileAt(fx, 'clients/acme/lots.md', axisVector(20), { body: lots.join('\n') });
    const one = await pages(1);
    expect(one).toBeGreaterThan(0);
    expect(await pages(5)).toBe(one);
  } finally {
    await fx.sql.unsafe(index?.made);
  }
});

it("reads the folder's own vectors for a save, under the app role's policies", async () => {
  const { db, plans } = explaining(fx.ctx.db);
  const embed = async () => ({ embedding: axisVector(10, 0.2), modelId: 'fake' });
  const save = { text: 'Acme bought 40 seats.', folder: 'clients/acme' };
  await expect(remember({ ...fx.ctx, db, embed }, fx.asA, save)).rejects.toMatchObject({
    code: 'already_known',
  });
  expectFolderRead(plans);
});

it('answers the same file, or none, as without the index, for 112 statements', async () => {
  const where = { workspaceId: fx.kenso, folderNodeId: fx.folderId, modelId: 'fake' };
  // Each statement's tilt from its lot's axis, and the file that says it: a is at 0, b at 0.2.
  const near = { a: [-0.3, -0.2, -0.1, 0, 0.05], b: [0.12, 0.25, 0.4, 0.5] };
  const statements = Array.from({ length: LOTS }, (_, lot) => {
    const says = `Lot ${lot} was sold.`;
    const known = (['a', 'b'] as const).flatMap((name) =>
      near[name].map((tilt) => ({ says, axis: lotAxis(lot), tilt, file: name })),
    );
    return [
      ...known.map((one) => ({ ...one, file: `clients/acme/lot-${lot}-${one.file}.md` })),
      // Under the floor on either side, near with another number, and near no file.
      { says, axis: lotAxis(lot), tilt: -0.5, file: null },
      { says, axis: lotAxis(lot), tilt: 0.7, file: null },
      { says: `Lot ${lot + LOTS} was sold.`, axis: lotAxis(lot), tilt: 0, file: null },
      { says: `Lot ${lot + LOTS} was sold.`, axis: lotAxis(lot), tilt: 0.2, file: null },
      { says, axis: lotAxis(lot + LOTS), tilt: 0, file: null },
    ];
  }).flat();
  const ask = async (tx: Tx, asked: typeof statements) => {
    const files = await filesThatSay(
      tx,
      fx.ctx,
      where,
      asked.map(({ says, axis, tilt }) => ({ text: says, vector: axisVector(axis, tilt) })),
    );
    return files.map((file) => file?.path ?? null);
  };
  const asBoth = async (loop: Db, app: Db, asked: typeof statements) => ({
    loop: await withLoop(loop, fx.kenso, (tx) => ask(tx, asked)),
    app: await withPrincipal(app, fx.asA, (tx) => ask(tx, asked)),
  });
  const answersAndReads = async () => {
    const loop = explaining(fx.deps.db);
    const app = explaining(fx.ctx.db);
    await asBoth(loop.db, app.db, statements.slice(0, 1));
    const answers = await asBoth(fx.deps.db, fx.ctx.db, statements);
    return { answers, reads: reads([...loop.plans, ...app.plans]) };
  };
  const fourOf = (scan: string) => Array.from({ length: 2 * MODES.length }, () => [scan]);

  const indexed = await answersAndReads();
  const [index] = await fx.sql`select pg_get_indexdef(${INDEX}::regclass) as made`;
  await fx.sql`drop index ${fx.sql(INDEX)}`;
  const without = await answersAndReads().finally(() => fx.sql.unsafe(index?.made));

  expect(indexed.reads).toEqual(fourOf(`Index Only Scan ${INDEX}`));
  expect(without.reads).toEqual(fourOf('Index Scan chunk_embeddings_node_idx'));
  expect(indexed.answers).toEqual(without.answers);
  const files = statements.map(({ file }) => file);
  expect(files).toHaveLength(112);
  expect(indexed.answers).toEqual({ loop: files, app: files });
});
