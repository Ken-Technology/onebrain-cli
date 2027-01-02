// DEV-35000: a file's new version keeps the chunk and the vector of every piece that did not change
// (clearChunks, src/chunks/index-owner.ts), and what it leaves is what a forced re-index leaves.
import { createHash } from 'node:crypto';
import type { Db, Tx } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type IndexDeps, indexOwner } from '../../src/chunks/index-owner.ts';
import { rebuildIndex } from '../../src/chunks/rebuild.ts';
import { splitMarkdown } from '../../src/chunks/split.ts';
import { fillEmbeddings, reembedWorkspace } from '../../src/embeddings/reembed.ts';
import { putFile } from '../../src/files/put.ts';
import { restoreFile } from '../../src/files/restore.ts';
import { deleteNode } from '../../src/tree/delete.ts';
import { moveNode } from '../../src/tree/move.ts';
import { restoreNode } from '../../src/tree/restore.ts';
import { recordingDb } from '../loop/helpers.ts';
import { type Fixture, setup } from './fixture.ts';

let fx: Fixture;
let deps: IndexDeps;
/** A vector of its own for each text, so a vector of another text shows. */
const vectorOf = (text: string) => {
  const out: number[] = [];
  for (let i = 0; out.length < 1024; i++) {
    for (const byte of createHash('sha256').update(`${i}${text}`).digest())
      out.push(byte / 128 - 1);
  }
  return out;
};
beforeAll(async () => {
  fx = await setup();
  await fx.admin.execute(sql`update workspace_members set role = 'admin'`); // a move needs manage
  deps = {
    ...fx.deps,
    embed: async (text, kind) => {
      fx.embedded.push({ text, kind });
      return vectorOf(text);
    },
  };
});
afterAll(() => fx?.close());

const WORDS = 'renewal pricing client budget launch server index search memory folder'.split(' ');
/** About 700 characters of its own, so each section is one piece. */
const para = (n: number) =>
  Array.from({ length: 90 }, (_, i) => `${WORDS[(n * 7 + i * i) % 10]}${(n * 31 + i) % 97}`).join(
    ' ',
  );
const comment = (n: number) => `### Comment ${n}\n\n${para(n)}`;
const issue = (comments: number, title = 'A title') =>
  [`# ${title}`, ...Array.from({ length: comments }, (_, i) => comment(i))].join('\n\n');

const put = async (path: string, body: string, baseVersion = 0) => {
  await putFile(fx.ctx, { ...fx.asA, role: 'admin' }, { path, body, baseVersion });
  return fx.versionId(path);
};
const move = (path: string, to: string) =>
  moveNode(fx.ctx, { ...fx.asA, role: 'admin' }, { path, to });
/** Runs the version's chunk job and answers the texts it sent to the embedder. */
const run = async (
  ownerId: string,
  options: { force?: true; bulk?: true } = {},
  given: IndexDeps = deps,
) => {
  fx.embedded.length = 0;
  await indexOwner(given, {
    workspaceId: fx.kenso,
    ownerKind: 'file_version',
    ownerId,
    ...options,
  });
  return fx.embedded.map(({ text }) => text);
};

type Row = {
  id: string;
  vector_id: string | null;
  text_enc: Buffer;
  created_at: string;
  ordinal: number;
};
/** Every chunk on the file's node with its vectors, by ordinal. */
const rowsOf = (path: string) =>
  fx.admin.execute<Row>(sql`
    select c.id, e.id as vector_id, c.text_enc, c.created_at::text as created_at, c.ordinal,
           c.owner_id, c.node_id, c.owner_principal_id, c.access_keys, c.context_version,
           c.search::text as search, e.model_id, md5(e.embedding::text) as vector,
           e.node_id as vector_node, e.owner_principal_id as vector_owner
      from chunks c join nodes n on n.id = c.node_id
      left join chunk_embeddings e on e.chunk_id = c.id
     where n.path = ${path} order by c.ordinal, e.model_id`);
const idsOf = async (path: string) =>
  (await rowsOf(path)).map((row) => ({ id: row.id, vector: row.vector_id }));
/** What must not depend on how the chunks were made: all but the ids and created_at. */
const stateOf = async (path: string) =>
  Promise.all(
    (await rowsOf(path)).map(async ({ id, vector_id: _, created_at: __, text_enc, ...rest }) => ({
      ...rest,
      text: await fx.plain(id, text_enc),
    })),
  );
/** The file's chunks equal what a forced re-index of its current version then leaves. */
const expectAsForced = async (path: string, label = path) => {
  const got = await stateOf(path);
  const all = await run(await fx.versionId(path), { force: true });
  expect(all, label).toHaveLength(got.filter((row) => row.text !== '').length);
  expect(got, label).toEqual(await stateOf(path));
};

/** `db` that runs `hook` once, before the first statement of a transaction that matches. */
const before = (db: Db, match: RegExp, hook: () => Promise<unknown>): Db => {
  const dialect = new PgDialect();
  let ran = false;
  const watched = (tx: Tx): Tx =>
    new Proxy(tx, {
      get(target, prop, receiver) {
        if (prop !== 'execute') return Reflect.get(target, prop, receiver);
        return async (query: SQL) => {
          if (!ran && match.test(dialect.sqlToQuery(query).sql.replace(/\s+/g, ' ').trim())) {
            ran = true;
            await hook();
          }
          return target.execute(query);
        };
      },
    });
  return new Proxy(db, {
    get(target, prop, receiver) {
      if (prop !== 'transaction') return Reflect.get(target, prop, receiver);
      return (work: (tx: Tx) => Promise<unknown>, config?: never) =>
        target.transaction((tx) => work(watched(tx)), config);
    },
  });
};
const noQueue = { insert: async () => null } as never;
const gate = () => {
  let open = () => {};
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, opened };
};
/** Resolves when `n` backends of this test's database wait for a lock; fails after 20 seconds. */
const untilWaiting = async (n: number) => {
  for (let tries = 0; tries < 800; tries++) {
    const [row] = await fx.admin.execute<{ n: number }>(sql`
      select count(*)::int as n from pg_stat_activity
       where datname = current_database() and wait_event_type = 'Lock'`);
    if ((row?.n ?? 0) >= n) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Fewer than ${n} backends waited for a lock`);
};
/** Runs the fill pass and answers the texts of this file it embedded. */
const fill = async (name: string) => {
  fx.embedded.length = 0;
  await fillEmbeddings(deps, { modelId: 'fake', embed: deps.embed }, fx.kenso, {
    settleMs: 0,
    since: new Date(Date.now() - 60_000).toISOString(), // what the 15-minute sweep looks at
  });
  return fx.embedded.map(({ text }) => text).filter((text) => text.startsWith(`Context: ${name} `));
};

describe('a new version of a file', () => {
  it('embeds the one piece an added comment makes, and keeps every other chunk and vector', async () => {
    const path = 'linear/added.md';
    await run(await put(path, issue(50)));
    const old = await rowsOf(path);
    expect(old).toHaveLength(50);
    const v2 = await put(path, `${issue(50)}\n\n${comment(50)}`, 1);
    expect(await run(v2)).toEqual([
      `Context: added in linear\n\nA title > Comment 50\n\n${para(50)}`,
    ]);
    const now = await rowsOf(path);
    expect(now).toHaveLength(51);
    expect(await idsOf(path)).toEqual([
      ...old.map((row) => ({ id: row.id, vector: row.vector_id })),
      { id: expect.any(String), vector: expect.any(String) },
    ]);
    expect(now).toEqual(now.map((row) => expect.objectContaining({ owner_id: v2, id: row.id })));
    // A kept chunk is as old as it was, so the 15-minute sweep passes over it (DEV-38780).
    expect(now.slice(0, 50).map((row) => row.created_at)).toEqual(old.map((row) => row.created_at));
    // One that loses its vector later still gets one, from the pass that looks at every chunk.
    await fx.admin.execute(sql`delete from chunk_embeddings where chunk_id = ${now[0]?.id}`);
    await fillEmbeddings(deps, { modelId: 'fake', embed: deps.embed }, fx.kenso, { settleMs: 0 });
    expect((await rowsOf(path)).filter((row) => row.vector_id === null)).toEqual([]);
    await expectAsForced(path);
  });

  it('ends as a forced re-index does, for every kind of edit', async () => {
    const path = 'linear/edits.md';
    const base = issue(8);
    const parts = base.split('\n\n'); // the title, then a heading and its text for each comment
    const again = [comment(20), comment(20)];
    // Each body follows the one before it; `made` is the pieces it has to embed.
    const edits: [name: string, body: string, made: number][] = [
      ['early', base.replace(para(0), `Changed. ${para(0)}`), 1],
      ['back', base, 1],
      ['middle', [...parts.slice(0, 9), 'A new line.', ...parts.slice(9)].join('\n\n'), 1],
      ['swapped', [...parts.slice(0, 1), ...parts.slice(5), ...parts.slice(1, 5)].join('\n\n'), 1],
      ['one duplicate', [base, again[0]].join('\n\n'), 1],
      ['two duplicates', [base, ...again].join('\n\n'), 1],
      // Both stay: each old chunk is used for one piece only.
      ['duplicates that stay', [base, ...again, comment(21)].join('\n\n'), 1],
      ['fewer', parts.slice(0, 7).join('\n\n'), 0],
      ['title', issue(3, 'Another title'), 3],
      ['blank', ' ', 0],
      ['text again', issue(2), 2],
    ];
    await run(await put(path, base));
    let version = 1;
    for (const [name, body, made] of edits) {
      const texts = await run(await put(path, body, version));
      expect(texts, name).toHaveLength(made);
      expect(
        (await stateOf(path)).map((row) => row.text),
        name,
      ).toEqual(body.trim() ? splitMarkdown(body) : ['']);
      await expectAsForced(path, name);
      version += 1;
    }
  });

  it('embeds everything again after a rename of the file or its folder', async () => {
    await run(await put('birds/heron.md', issue(5)));
    await move('birds/heron.md', 'birds/pelican.md');
    const renamed = await run(await put('birds/pelican.md', `${issue(5)}\n\n${comment(6)}`, 1));
    expect(renamed).toHaveLength(6);
    expect(renamed.every((text) => text.startsWith('Context: pelican in birds\n\n'))).toBe(true);
    const [left] = await fx.admin.execute<{ n: number }>(sql`
      select count(*)::int as n from chunks where search @@ to_tsquery('english', 'heron')`);
    expect(left?.n).toBe(0);

    await move('birds', 'animals');
    const moved = await run(await put('animals/pelican.md', issue(5), 2));
    expect(moved).toHaveLength(5);
    expect(moved.every((text) => text.startsWith('Context: pelican in animals\n\n'))).toBe(true);
    await expectAsForced('animals/pelican.md');
  });

  it('makes anew a chunk whose vector, context or text it cannot trust', async () => {
    const path = 'linear/doubt.md';
    await run(await put(path, issue(7)));
    const old = await rowsOf(path);
    const at = (ordinal: number) => old[ordinal]?.id as string;
    await fx.admin.execute(sql`delete from chunk_embeddings where chunk_id = ${at(0)}`);
    await fx.admin.execute(
      sql`update chunk_embeddings set model_id = 'old-model' where chunk_id = ${at(1)}`,
    );
    // The endpoint refused this one (63-fill-skips.sql): a new version tries it again.
    await fx.admin.execute(
      sql`update chunk_embeddings set embedding = null where chunk_id = ${at(2)}`,
    );
    await fx.admin.execute(sql`update chunks set context_version = null where id = ${at(3)}`);
    // In the middle of a model change this one has both: it stays, with the current model's alone.
    await fx.admin.execute(sql`
      insert into chunk_embeddings (workspace_id, chunk_id, node_id, model_id, embedding)
      select workspace_id, chunk_id, node_id, 'old-model', embedding from chunk_embeddings where chunk_id = ${at(6)}`);
    // Its bytes belong to another row, so they do not open: the job goes on without it.
    await fx.admin.execute(sql`
      update chunks set text_enc = (select text_enc from chunks where id = ${at(5)}) where id = ${at(4)}`);
    const texts = await run(await put(path, `${issue(7)}\n\n${comment(7)}`, 1));
    expect(texts).toHaveLength(6);
    const now = await rowsOf(path);
    expect(now.map((row) => old.some((was) => was.id === row.id))).toEqual([
      ...[false, false, false, false, false],
      ...[true, true, false],
    ]);
    await expectAsForced(path);
  });

  it('keeps what a restore brings back, and a late job of an old version changes nothing', async () => {
    const path = 'linear/restored.md';
    const v1 = await put(path, issue(6));
    await run(v1);
    const v2 = await put(path, `${issue(5)}\n\n${comment(9)}`, 1);
    expect(await run(v2)).toHaveLength(1);
    await restoreFile(fx.ctx, { ...fx.asA, role: 'admin' }, { path, version: 1 });
    expect(await run(await fx.versionId(path))).toEqual([
      `Context: restored in linear\n\nA title > Comment 5\n\n${para(5)}`,
    ]);
    const now = await rowsOf(path);
    expect(await run(v1)).toEqual([]);
    expect(await run(v2)).toEqual([]);
    expect([...(await rowsOf(path))]).toEqual([...now]);
    await expectAsForced(path);
  });

  it('leaves one set of chunks when the jobs of two versions run at once', async () => {
    const path = 'linear/at-once.md';
    await run(await put(path, issue(6)));
    const v2 = await put(path, `${issue(6)}\n\n${comment(7)}`, 1);
    const v3 = await put(path, `${issue(6)}\n\n${comment(8)}`, 2);
    await Promise.all([run(v3), run(v2), run(v3)]);
    expect((await stateOf(path)).map((row) => row.text)).toEqual(
      splitMarkdown(`${issue(6)}\n\n${comment(8)}`),
    );
    await expectAsForced(path);
  });
});

describe('the write of the chunks', () => {
  it('locks the nodes, then goes from vectors to chunks, and updates what stays last', async () => {
    const path = 'linear/order.md';
    const steps = async (ownerId: string) => {
      const { db, statements } = recordingDb(deps.db);
      await run(ownerId, {}, { ...deps, db });
      const from = statements.findIndex(({ sql: text }) => text.includes('lock_chunk_nodes'));
      const to = statements.findIndex(({ sql: text }) => text === 'insert into chunks');
      return statements.slice(from, to + 1).map(({ sql: text }) => text.split(' ', 3).join(' '));
    };
    expect(await steps(await put(path, issue(4)))).toEqual([
      expect.stringMatching(/^select lock_chunk_nodes/),
      'select c.id, c.text_enc',
      'with kept as',
      'delete from chunks',
      'insert into chunks',
    ]);
    expect(await steps(await put(path, `${issue(3)}\n\n${comment(9)}`, 1))).toEqual([
      expect.stringMatching(/^select lock_chunk_nodes/),
      'select c.id, c.text_enc',
      'with kept as',
      'delete from chunks',
      'update chunks c',
      'insert into chunks',
    ]);
  });
});

describe('chunks that go away in the middle of the job', () => {
  it('are made anew, before they are chosen or before they are updated', async () => {
    for (const [name, match] of [
      ['read', /^with kept as/],
      ['chosen', /^update chunks/],
    ] as const) {
      const path = `gone/${name}.md`;
      await run(await put(path, issue(5)));
      // Only an addition, so the job itself deletes nothing and holds no row this delete waits for.
      const v2 = await put(path, `${issue(5)}\n\n${comment(5)}`, 1);
      let deleted = 0;
      const db = before(deps.db, match, async () => {
        const gone = await fx.admin.execute(sql`
          delete from chunks where node_id = ${await fx.nodeId(path)} returning id`);
        deleted = gone.length;
      });
      expect(await run(v2, {}, { ...deps, db }), name).toHaveLength(6);
      expect(deleted, name).toBe(5);
      await expectAsForced(path, name);
    }
  });
});

describe('a rebuild at the same time as the job', () => {
  const orphans = () => rebuildIndex({ db: deps.db, queue: noQueue }, fx.kenso);

  it('takes no chunk that a version written during its delete kept', async () => {
    const [held, path] = ['rebuild/held.md', 'rebuild/next.md'];
    await run(await put(held, issue(1)));
    await run(await put(path, issue(5)));
    const [first] = await rowsOf(held);
    // Every chunk of both files is an orphan now, until the job of its file's version 2 runs.
    await put(held, `${issue(1)} more`, 1);
    await put(path, `${issue(5)}\n\n${comment(5)}`, 1);
    // The rebuild's delete stops at the first file's chunk, before it comes to the second file's.
    const locked = gate();
    const release = gate();
    const holder = fx.admin.transaction(async (tx) => {
      await tx.execute(sql`select 1 from chunks where id = ${first?.id} for update`);
      locked.open();
      await release.opened;
    });
    await locked.opened;
    const rebuild = orphans();
    try {
      await untilWaiting(1);
      const body = `${issue(5)}\n\n${comment(5)}\n\n${comment(6)}`;
      const job = run(await put(path, body, 2));
      await Promise.race([job, untilWaiting(2)]);
      release.open();
      await Promise.all([job, rebuild]);
      expect((await stateOf(path)).map((row) => row.text)).toEqual(splitMarkdown(body));
      await expectAsForced(path);
    } finally {
      release.open();
      await holder;
    }
  });

  it('waits for the job, and then takes neither a chunk nor a vector that stayed', async () => {
    const path = 'rebuild/waits.md';
    await run(await put(path, issue(5)));
    const old = await idsOf(path);
    await orphans(); // what the tests before left
    const v2 = await put(path, `${issue(5)}\n\n${comment(5)}`, 1);
    let rebuild: Promise<{ orphans: number }> | undefined;
    const db = before(deps.db, /^update chunks/, async () => {
      rebuild = orphans();
      await Promise.race([rebuild, untilWaiting(1)]);
    });
    expect(await run(v2, {}, { ...deps, db })).toHaveLength(1);
    expect((await rebuild)?.orphans).toBe(0);
    expect((await idsOf(path)).slice(0, 5)).toEqual(old);
    await expectAsForced(path);
  });

  it('keeps every chunk and vector of a file brought back after the rebuild listed it', async () => {
    const path = 'rebuild/back.md';
    await run(await put(path, issue(4)));
    const old = await idsOf(path);
    expect(old).toEqual(Array(4).fill({ id: expect.any(String), vector: expect.any(String) }));
    await orphans(); // what the tests before left
    const id = await fx.nodeId(path);
    const admin = { ...fx.asA, role: 'admin' as const };
    await deleteNode(fx.ctx, admin, { path });
    let back = false;
    const db = before(deps.db, /^select pg_advisory_xact_lock/, async () => {
      await restoreNode(fx.ctx, admin, { id });
      // Its own job comes first and finds it current, so nothing makes the chunks again later.
      expect(await run(await fx.versionId(path))).toEqual([]);
      back = true;
    });
    expect((await rebuildIndex({ db, queue: noQueue }, fx.kenso)).orphans).toBe(0);
    expect(back).toBe(true);
    expect(await idsOf(path)).toEqual(old);
    await expectAsForced(path);
  });
});

describe('a late job of the old version at the same time as the job of the new one', () => {
  it('takes no vector the new version keeps', async () => {
    const path = 'linear/late.md';
    const v1 = await put(path, issue(5));
    await run(v1);
    const v2 = await put(path, `${issue(5)}\n\n${comment(5)}`, 1);
    // The late job has deleted the vectors of version 1 and not yet its chunks when the new one comes.
    let job: Promise<string[]> | undefined;
    const db = before(deps.db, /^delete from chunks/, async () => {
      job = run(v2);
      await Promise.race([job, untilWaiting(1)]);
    });
    await indexOwner(
      { ...deps, db },
      { workspaceId: fx.kenso, ownerKind: 'file_version', ownerId: v1 },
    );
    await job;
    const now = await rowsOf(path);
    expect(now).toHaveLength(6);
    expect(now.filter((row) => row.vector_id === null)).toEqual([]);
    await expectAsForced(path);
  });
});

describe('what keeps nothing, or no vector of its own', () => {
  it('a forced job, and one on a model the workspace changed to, embed every piece', async () => {
    const path = 'linear/forced.md';
    await run(await put(path, issue(4)));
    const old = await idsOf(path);
    expect(
      await run(await put(path, `${issue(4)}\n\n${comment(4)}`, 1), { force: true }),
    ).toHaveLength(5);
    const forced = await idsOf(path);
    expect(forced.some((row) => old.some((was) => was.id === row.id))).toBe(false);
    await fx.admin.execute(sql`
      insert into embedding_settings (workspace_id, provider, endpoint, model, model_id, reindexing)
      values (${fx.kenso}, 'remote', 'https://203.0.113.10/v1', 'm', 'm@203.0.113.10/v1', true)`);
    try {
      const changed = { ...deps, modelId: 'm@203.0.113.10/v1' };
      expect(await run(await put(path, issue(4), 2), {}, changed)).toHaveLength(4);
      expect(await stateOf(path)).toEqual(
        Array(4).fill(expect.objectContaining({ model_id: 'm@203.0.113.10/v1' })),
      );
    } finally {
      await fx.admin.execute(sql`delete from embedding_settings`);
    }
  });

  it('a model change in the middle of a save leaves only the new piece without a vector', async () => {
    const path = 'linear/model-change.md';
    const modelId = 'm@203.0.113.10/v1';
    await run(await put(path, issue(6)));
    await fx.admin.execute(sql`
      update chunks set created_at = now() - interval '5 days'
       where node_id = ${await fx.nodeId(path)}`);
    const v2 = await put(path, `${issue(6)}\n\n${comment(6)}`, 1);
    // The model changes before the job chooses what stays: the chunks stay, their vectors go.
    const db = before(deps.db, /^with kept as/, () =>
      fx.admin.execute(sql`
        insert into embedding_settings (workspace_id, provider, endpoint, model, model_id, reindexing)
        values (${fx.kenso}, 'remote', 'https://203.0.113.10/v1', 'm', ${modelId}, true)`),
    );
    try {
      await run(v2, {}, { ...deps, db });
      expect((await rowsOf(path)).map((row) => row.vector_id)).toEqual(Array(7).fill(null));
      // The re-embed leaves a chunk younger than FILL_SETTLE_MS to its own job, so a kept one must
      // not look new: only the piece this save made waits for the next fill.
      const embedder = { modelId, embed: deps.embed };
      const pass = await reembedWorkspace(deps, embedder, fx.kenso, Date.now() + 60_000);
      expect(pass.done).toBe(true);
      expect((await rowsOf(path)).map((row) => row.vector_id !== null)).toEqual([
        ...Array(6).fill(true),
        false,
      ]);
    } finally {
      await fx.admin.execute(sql`delete from embedding_settings`);
    }
  });

  it('a bulk job embeds nothing: what stayed has its vector, and the fill embeds the rest', async () => {
    const path = 'linear/bulk.md';
    await run(await put(path, issue(4)));
    const v2 = await put(path, `${issue(4)}\n\n${comment(4)}`, 1);
    expect(await run(v2, { bulk: true })).toEqual([]);
    expect((await rowsOf(path)).map((row) => row.vector_id !== null)).toEqual([
      ...[true, true, true, true],
      false,
    ]);
    expect(await fill('bulk')).toHaveLength(1);
    await expectAsForced(path);
  });

  it('a bulk job keeps the vectors of the workspace own model, which its own embedder is not', async () => {
    const path = 'linear/bulk-own-model.md';
    const modelId = 'm@203.0.113.10/v1';
    await fx.admin.execute(sql`
      insert into embedding_settings (workspace_id, provider, endpoint, model, model_id, reindexing)
      values (${fx.kenso}, 'remote', 'https://203.0.113.10/v1', 'm', ${modelId}, false)`);
    try {
      await run(await put(path, issue(4)), {}, { ...deps, modelId });
      const old = await idsOf(path);
      const v2 = await put(path, `${issue(4)}\n\n${comment(4)}`, 1);
      // The worker gives a bulk job the local embedder, whatever the workspace's model is
      // (apps/worker/src/jobs/chunk.ts): here `deps`, whose model is 'fake'.
      expect(await run(v2, { bulk: true })).toEqual([]);
      const now = await rowsOf(path);
      expect(now.map((row) => ({ id: row.id, vector: row.vector_id }))).toEqual([
        ...old,
        { id: expect.any(String), vector: null },
      ]);
      expect(now.slice(0, 4)).toEqual(
        Array(4).fill(expect.objectContaining({ owner_id: v2, model_id: modelId })),
      );
    } finally {
      await fx.admin.execute(sql`delete from embedding_settings`);
    }
  });
});
