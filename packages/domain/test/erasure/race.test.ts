// Task 143 (erasure-resends-and-race): a dream rewrite (dream/steps/time.ts) inserts a memory with
// a random id that copies its source's words. One that commits while the erasure's memory pass runs,
// with an id below the page the pass is on, is not seen by that pass: the pass runs again from the
// first id until one erases nothing, so the erasure never ends done with the term still in a memory.
// Task 164: the dream merge (dream/steps/merge.ts) copies quotes the same way, so the quote pass
// runs again too, and locks the memories of the quotes it masks, which the merge holds while it
// copies.
import { randomUUID } from 'node:crypto';
import type { Db, Tx } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { decryptField, encryptField } from '../../src/crypto/index.ts';
import { runErasure } from '../../src/erasure/run.ts';
import { putFile } from '../../src/files/put.ts';
import { type Fixture, setup } from '../chunks/fixture.ts';

let fx: Fixture;
beforeAll(async () => {
  fx = await setup();
});
afterAll(() => fx?.close());

const ZERO = {
  memories: 0,
  sources: 0,
  forgotten: 0,
  chunks: 0,
  evidence: 0,
  extractions: 0,
  fileVersions: 0,
  improvements: 0,
  descriptions: 0,
  skillVersions: 0,
  messages: 0,
};
const one = async <T>(query: SQL) => (await fx.admin.execute(query))[0] as T;
const exists = async (id: string) =>
  (await one<{ n: number }>(sql`select count(*)::int as n from memories where id = ${id}`)).n === 1;
const ask = async (term: string) => {
  const id = randomUUID();
  const termEnc = await fx.admin.transaction(async (tx) =>
    Buffer.from(await encryptField(tx, fx.ctx, fx.kenso, 'erasures.term_enc', id, term)),
  );
  await fx.admin.execute(sql`
    insert into erasures (id, workspace_id, requested_by, term_kind, term_enc)
    values (${id}, ${fx.kenso}, ${fx.a}, 'name', ${termEnc})`);
  return id;
};
/** What the time step commits: a rewrite of `source`, with the id given, its words copied. */
const rewrite = (id: string, source: string, text: string) =>
  fx.admin.transaction(async (tx) => {
    const textEnc = Buffer.from(
      await encryptField(tx, fx.ctx, fx.kenso, 'memories.text_enc', id, text),
    );
    await tx.execute(sql`
      update memories set status = 'retired', valid_to = now(), prior_status = status
       where id = ${source}`);
    await tx.execute(sql`
      insert into memories (id, workspace_id, folder_node_id, owner_principal_id, text_enc, status,
                            valid_from, supersedes_id, author_principal_id, dedupe_key)
      values (${id}, ${fx.kenso}, null, ${fx.a}, ${textEnc}, 'unreviewed', now(), ${source}, ${fx.a},
              ${randomUUID()})`);
  });

const dialect = new PgDialect();
const pageOf = (table: RegExp) => (query: SQL) => table.test(dialect.sqlToQuery(query).sql);
const isMemoryPage = pageOf(
  /select id, text_enc from memories\s+where workspace_id = \$1 and id > \$2::uuid/,
);
const isQuotePage = pageOf(
  /select id as id, null as at, quote_enc\s+from memory_evidence\s+where workspace_id = \$1 and \(id\) > \$2::uuid/,
);
/**
 * The worker's connection, with `during` run once, right after the first page that `isPage` tells
 * (the memory pass's, unless told otherwise) has read its rows and before that page's transaction
 * commits.
 */
function racing(db: Db, during: () => Promise<void>, isPage = isMemoryPage): Db {
  let pending = true;
  const hooked = (tx: Tx) =>
    new Proxy(tx, {
      get(target, prop) {
        const value = Reflect.get(target, prop);
        if (prop !== 'execute') return typeof value === 'function' ? value.bind(target) : value;
        return async (query: SQL) => {
          const rows = await target.execute(query);
          if (pending && rows.length > 0 && isPage(query)) {
            pending = false;
            await during();
          }
          return rows;
        };
      },
    });
  return new Proxy(db, {
    get(target, prop) {
      const value = Reflect.get(target, prop);
      if (prop !== 'transaction') return typeof value === 'function' ? value.bind(target) : value;
      return (fn: (tx: Tx) => Promise<unknown>, config?: unknown) =>
        (target.transaction as (f: (tx: Tx) => Promise<unknown>, c?: unknown) => Promise<unknown>)(
          (tx) => fn(hooked(tx)),
          config,
        );
    },
  });
}

describe('an erasure and a dream rewrite that commits during its memory pass', () => {
  it('erases a rewrite that copies the term and commits below the page the pass is on, and ends done', async () => {
    const source = await fx.addMemory('Uma Reyes signs the renewal by May 3.', null, 'accepted');
    const kept = await fx.addMemory('The renewal is signed by the client.', null, 'accepted');
    const id = await ask('Uma Reyes');
    // The lowest id there is: below every page the pass reads after its first.
    const copy = '00000000-0000-4000-8000-000000000001';

    await runErasure(
      {
        ...fx.deps,
        db: racing(fx.deps.db, () =>
          rewrite(copy, source, 'Uma Reyes signed the renewal on May 3.'),
        ),
      },
      { workspaceId: fx.kenso, erasureId: id },
    );

    expect(await exists(source)).toBe(false);
    expect(await exists(copy)).toBe(false);
    expect(await exists(kept)).toBe(true);
    expect(
      await one(sql`select state, term_enc, counts from erasures where id = ${id}`),
    ).toMatchObject({ state: 'done', term_enc: null, counts: { ...ZERO, memories: 2 } });
  });
});

/** A quote of `memoryId` from `sourceId` with the id given, encrypted for it, in `tx`. */
const quoteIn = async (tx: Tx, id: string, memoryId: string, sourceId: string, text: string) => {
  const quoteEnc = Buffer.from(
    await encryptField(tx, fx.ctx, fx.kenso, 'memory_evidence.quote_enc', id, text),
  );
  await tx.execute(sql`
    insert into memory_evidence (id, workspace_id, memory_id, source_item_id, quote_enc)
    values (${id}, ${fx.kenso}, ${memoryId}, ${sourceId}, ${quoteEnc})`);
};
const quote = (id: string, memoryId: string, sourceId: string, text: string) =>
  fx.admin.transaction((tx) => quoteIn(tx, id, memoryId, sourceId, text));
const source = async () => {
  const id = randomUUID();
  const contentEnc = await fx.admin.transaction(async (tx) =>
    Buffer.from(
      await encryptField(tx, fx.ctx, fx.kenso, 'source_items.content_enc', id, 'Call notes.'),
    ),
  );
  await fx.admin.execute(sql`
    insert into source_items (id, workspace_id, kind, folder_node_id, owner_principal_id, content_enc, content_hash)
    values (${id}, ${fx.kenso}, 'session', null, ${fx.a}, ${contentEnc}, ${randomUUID()})`);
  return id;
};
const said = async (id: string) => {
  const [row] = await fx.admin.execute<{ quote_enc: Buffer }>(
    sql`select quote_enc from memory_evidence where id = ${id}`,
  );
  return fx.admin.transaction((tx) =>
    decryptField(tx, fx.ctx, fx.kenso, 'memory_evidence.quote_enc', id, row?.quote_enc as Buffer),
  );
};

describe('an erasure and a dream merge that copies quotes during its quote pass', () => {
  it('masks a copy that commits below the page the pass is on, in a second pass, and ends done', async () => {
    const from = await source();
    const retired = await fx.addMemory('Pricing goes through sales.', null, 'accepted');
    const kept = await fx.addMemory('Sales handles every pricing question.', null, 'accepted');
    const original = randomUUID();
    await quote(original, retired, from, 'Vera Lind asked about pricing.');
    const id = await ask('Vera Lind');
    // Below every page the pass reads after its first.
    const copy = '00000000-0000-4000-8000-000000000002';

    await runErasure(
      {
        ...fx.deps,
        db: racing(
          fx.deps.db,
          () => quote(copy, kept, from, 'Vera Lind asked about pricing.'),
          isQuotePage,
        ),
      },
      { workspaceId: fx.kenso, erasureId: id },
    );

    expect(await said(original)).toBe('[erased] asked about pricing.');
    expect(await said(copy)).toBe('[erased] asked about pricing.');
    expect(
      await one(sql`select state, term_enc, counts from erasures where id = ${id}`),
    ).toMatchObject({ state: 'done', term_enc: null, counts: { ...ZERO, evidence: 2 } });
  });

  it('waits for a merge that holds the quoted memory, so the copy it commits is masked too', async () => {
    const from = await source();
    const retired = await fx.addMemory('Renewals go through legal.', null, 'accepted');
    const kept = await fx.addMemory('Legal handles every renewal.', null, 'accepted');
    const original = randomUUID();
    await quote(original, retired, from, 'Ezra Holt asked about the renewal.');
    const id = await ask('Ezra Holt');
    const copy = '00000000-0000-4000-8000-000000000003';
    /** Whether a connection to this test's database waits for a lock. */
    const waiting = async () =>
      (
        await one<{ waits: boolean }>(sql`
          select exists (
            select 1 from pg_locks l join pg_stat_activity a on a.pid = l.pid
             where not l.granted and a.datname = current_database()) as waits`)
      ).waits;

    let erasure: Promise<void> = Promise.resolve();
    // What mergePair holds: both memories' rows, while it reads the retired one's quotes and copies
    // them to the other. The erasure's quote page waits for it, then masks the original, and its
    // next pass finds the copy.
    await fx.admin.transaction(async (tx) => {
      await tx.execute(sql`
        select id from memories where id in (${retired}, ${kept}) order by id for update`);
      erasure = runErasure(fx.deps, { workspaceId: fx.kenso, erasureId: id });
      for (let i = 0; i < 100 && !(await waiting()); i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(await waiting()).toBe(true);
      await quoteIn(tx, copy, kept, from, 'Ezra Holt asked about the renewal.');
    });
    await erasure;

    expect(await said(original)).toBe('[erased] asked about the renewal.');
    expect(await said(copy)).toBe('[erased] asked about the renewal.');
    expect(
      await one(sql`select state, term_enc, counts from erasures where id = ${id}`),
    ).toMatchObject({ state: 'done', term_enc: null, counts: { ...ZERO, evidence: 2 } });
  });
});

// DEV-39686: what lands on a row after a pass read it is not written over with the older text. It is read
// again: masked where it holds the term, and left and not counted where it does not.
const sealed = (column: string, id: string, text: string) =>
  fx.admin.transaction(async (tx) =>
    Buffer.from(await encryptField(tx, fx.ctx, fx.kenso, column, id, text)),
  );
const put = async (table: string, column: string, id: string, text: string) => {
  const bytes = await sealed(`${table}.${column}`, id, text);
  await fx.admin.execute(
    sql`update ${sql.raw(table)} set ${sql.raw(column)} = ${bytes} where id = ${id}`,
  );
};
const held = async (table: string, column: string, id: string) => {
  const row = await one<{ bytes: Buffer }>(
    sql`select ${sql.raw(column)} as bytes from ${sql.raw(table)} where id = ${id}`,
  );
  return fx.admin.transaction((tx) =>
    decryptField(tx, fx.ctx, fx.kenso, `${table}.${column}`, id, row.bytes),
  );
};
const file = async (body: string) => {
  const path = `race/${randomUUID()}.md`;
  await putFile(fx.ctx, fx.asA, { path, body, baseVersion: 0 });
  return { node: await fx.nodeId(path), version: await fx.versionId(path) };
};

/** A write of the erasure: its page, its column, and how the column holds a text. */
type Spot = {
  what: string;
  table: string;
  column: string;
  count: keyof typeof ZERO;
  page: (query: SQL) => boolean;
  /** A row that holds `text`, and its id. */
  seed: (text: string) => Promise<string>;
  holds?: (text: string) => string;
  /** What lands meanwhile and holds the term no more. */
  without: string;
};
const SPOTS: Spot[] = [
  {
    what: "an extraction's candidates",
    table: 'extractions',
    column: 'candidates_enc',
    count: 'extractions',
    page: pageOf(/select id as id, null as at, candidates_enc\s+from extractions/),
    holds: (text) => JSON.stringify([text]),
    without: '[]', // a merge applied them
    seed: async (text) => {
      const id = randomUUID();
      const bytes = await sealed('extractions.candidates_enc', id, JSON.stringify([text]));
      await fx.admin.execute(sql`
        insert into extractions (id, workspace_id, source_item_id, state, candidates_enc)
        values (${id}, ${fx.kenso}, ${await source()}, 'extracted', ${bytes})`);
      return id;
    },
  },
  {
    what: 'a proposal',
    table: 'improvements',
    column: 'title_enc',
    count: 'improvements',
    page: pageOf(/select id as id, null as at, title_enc, why_enc, new_body_enc, edits_enc/),
    without: '', // the loop emptied it
    seed: async (text) => {
      const id = randomUUID();
      const { node } = await file('A note.');
      const enc = (column: string, value: string) => sealed(`improvements.${column}`, id, value);
      await fx.admin.execute(sql`
        insert into improvements (id, workspace_id, node_id, base_version, title_enc, why_enc,
                                  new_body_enc, proposed_by)
        values (${id}, ${fx.kenso}, ${node}, 1, ${await enc('title_enc', text)},
                ${await enc('why_enc', 'Asked.')}, ${await enc('new_body_enc', 'A note.')}, ${fx.a})`);
      return id;
    },
  },
  {
    what: 'a quote',
    table: 'memory_evidence',
    column: 'quote_enc',
    count: 'evidence',
    page: isQuotePage,
    without: '[erased] was here.',
    seed: async (text) => {
      const id = randomUUID();
      const memory = await fx.addMemory('A fact with a quote.', null, 'accepted');
      await quote(id, memory, await source(), text);
      return id;
    },
  },
  {
    what: "a source's body",
    table: 'source_items',
    column: 'content_enc',
    count: 'sources',
    page: pageOf(/select id, content_enc, content_blob/),
    without: '[erased] was here.',
    seed: async (text) => {
      const id = await source();
      await put('source_items', 'content_enc', id, text);
      return id;
    },
  },
  {
    what: "a source's summary",
    table: 'source_items',
    column: 'summary_enc',
    count: 'sources',
    page: pageOf(/select id, content_enc, content_blob/),
    holds: (text) => JSON.stringify({ title: 'Call', text, refs: [] }),
    without: JSON.stringify({ title: 'Call', text: '[erased] was here.', refs: [] }),
    seed: async (text) => {
      const id = await source();
      await put(
        'source_items',
        'summary_enc',
        id,
        JSON.stringify({ title: 'Call', text, refs: [] }),
      );
      return id;
    },
  },
  {
    what: 'a file version',
    table: 'file_versions',
    column: 'body_enc',
    count: 'fileVersions',
    page: pageOf(/select id, node_id, version, body_enc from file_versions/),
    without: '[erased] was here.',
    seed: async (text) => (await file(text)).version,
  },
];

describe.each(SPOTS.map((spot, i) => ({ ...spot, i })))(
  'a write to $what that lands after the erasure read it',
  ({ i, table, column, count, page, seed, holds = (text: string) => text, without }) => {
    const erase = async (term: string, meanwhile: (id: string) => Promise<void>) => {
      const row = await seed(`${term} was here.`);
      const id = await ask(term);
      await runErasure(
        { ...fx.deps, db: racing(fx.deps.db, () => meanwhile(row), page) },
        { workspaceId: fx.kenso, erasureId: id },
      );
      const done = await one<{ state: string; counts: typeof ZERO }>(
        sql`select state, counts from erasures where id = ${id}`,
      );
      expect(done.state).toBe('done');
      return { now: await held(table, column, row), counted: done.counts[count] };
    };

    it('stays, masked, where it holds the term', async () => {
      const term = `Oona Varga${'abcdef'[i]}`;
      const found = await erase(term, (row) =>
        put(table, column, row, holds(`${term} came back.`)),
      );
      expect(found).toEqual({ now: holds('[erased] came back.'), counted: 1 });
    });

    it('stays as it is, and is not counted, where it holds the term no more', async () => {
      const term = `Ivo Sandor${'abcdef'[i]}`;
      const found = await erase(term, (row) => put(table, column, row, without));
      expect(found).toEqual({ now: without, counted: 0 });
    });
  },
);

describe('a source whose body is removed after the erasure read it', () => {
  it('is counted, for the summary that still holds the term', async () => {
    const row = await source();
    await put('source_items', 'content_enc', row, 'Nils Okoro was here.');
    const summary = JSON.stringify({ title: 'Call', text: 'Nils Okoro called.', refs: [] });
    await put('source_items', 'summary_enc', row, summary);
    const id = await ask('Nils Okoro');
    // What the transcripts' expiry does.
    const expire = async () => {
      await fx.admin.execute(sql`
        update source_items set content_enc = null, content_removed_at = now() where id = ${row}`);
    };

    await runErasure(
      {
        ...fx.deps,
        db: racing(fx.deps.db, expire, pageOf(/select id, content_enc, content_blob/)),
      },
      { workspaceId: fx.kenso, erasureId: id },
    );

    expect(await held('source_items', 'summary_enc', row)).not.toContain('Okoro');
    expect(await one(sql`select state, counts from erasures where id = ${id}`)).toMatchObject({
      state: 'done',
      counts: { sources: 1 },
    });
  });
});
