// Task 12 owns this file. The indexing itself is tested in packages/domain/test/chunks.
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Job, loadEnv, QUEUES } from '@onebrain/core';
import type { Db } from '@onebrain/db';
import { createTestDatabase, type TestDatabase } from '@onebrain/db/testing';
import {
  createWorkspaceKey,
  encryptField,
  indexMemories,
  LocalKeyStore,
  type WorkerDeps,
} from '@onebrain/domain';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { handle } from '../src/jobs/chunk.ts';
import { sweepMarks } from '../src/jobs/rebuild.ts';
import { type JobDeps, type JobHandler, runBatch } from '../src/work.ts';
import { ID, stubDeps } from './helpers.ts';

// indexMemories itself, with its calls kept: which jobs went through it as a set.
vi.mock('@onebrain/domain', async (original) => {
  const domain = await original<typeof import('@onebrain/domain')>();
  return { ...domain, indexMemories: vi.fn(domain.indexMemories) };
});

let database: TestDatabase;
let admin: Db;
let deps: WorkerDeps;
beforeAll(async () => {
  database = await createTestDatabase();
  admin = database.connect('admin');
  const kekFile = join(mkdtempSync(join(tmpdir(), 'onebrain-kek-')), 'kek.key');
  writeFileSync(kekFile, randomBytes(32).toString('base64'));
  deps = {
    db: database.connect('worker'),
    keys: new LocalKeyStore(kekFile),
    env: loadEnv({ EMBEDDINGS: 'fake' }),
  };
});
afterAll(() => database?.drop());

it('refuses a payload that is not ids only, before it reads anything', async () => {
  await expect(handle(stubDeps(), { workspaceId: 'nope' })).rejects.toMatchObject({
    name: 'ZodError',
  });
  await expect(
    handle(stubDeps(), { workspaceId: ID, ownerKind: 'memory', ownerId: ID, text: 'x' }),
  ).rejects.toMatchObject({ name: 'ZodError' });
});

it('does nothing for ids the database does not hold', async () => {
  await expect(
    handle(deps, { workspaceId: randomUUID(), ownerKind: 'memory', ownerId: randomUUID() }),
  ).resolves.toBeUndefined();
});

it('takes a bulk job, which writes chunks only, and refuses any other value of bulk', async () => {
  const job = { workspaceId: randomUUID(), ownerKind: 'memory', ownerId: randomUUID() };
  await expect(handle(deps, { ...job, bulk: true })).resolves.toBeUndefined();
  await expect(handle(stubDeps(), { ...job, bulk: false })).rejects.toMatchObject({
    name: 'ZodError',
  });
});

/** A workspace with its key and one member, and `texts` as that member's private memories. */
async function workspace(texts: string[]): Promise<{ id: string; memories: string[] }> {
  const slug = `w-${randomUUID().slice(0, 8)}`;
  const [org] = await admin.execute<{ id: string }>(
    sql`insert into organizations (name, region) values (${slug}, 'eu') returning id`,
  );
  const [ws] = await admin.execute<{ id: string }>(sql`
    insert into workspaces (organization_id, name, slug) values (${org?.id}, ${slug}, ${slug}) returning id`);
  const id = ws?.id as string;
  const [person] = await admin.execute<{ id: string }>(sql`
    insert into principals (kind, display_name, email, current_workspace_id)
    values ('user', ${slug}, ${`${slug}@test`}, ${id}) returning id`);
  const memories = await admin.transaction(async (tx) => {
    await createWorkspaceKey(tx, deps, id);
    const ids: string[] = [];
    for (const text of texts) {
      const memory = randomUUID();
      const enc = Buffer.from(await encryptField(tx, deps, id, 'memories.text_enc', memory, text));
      await tx.execute(sql`
        insert into memories (id, workspace_id, owner_principal_id, text_enc, status, valid_from, author_principal_id, dedupe_key)
        values (${memory}, ${id}, ${person?.id}, ${enc}, 'accepted', now(), ${person?.id}, ${memory})`);
      ids.push(memory);
    }
    return ids;
  });
  return { id, memories };
}

const chunksOf = async (ids: string[]) =>
  (
    await admin.execute<{ owner_id: string; vectors: number }>(sql`
      select c.owner_id, (select count(*)::int from chunk_embeddings e where e.chunk_id = c.id) as vectors
      from chunks c where c.owner_id = any (${`{${ids.join(',')}}`}::uuid[])`)
  ).map((row) => ({ ...row }));

/** Runs `payloads` as runBatch runs one fetched batch, and answers what each job threw, or null. */
async function batch(payloads: unknown[], with_: WorkerDeps = deps): Promise<unknown[]> {
  const run = handle.batch?.(payloads) ?? handle;
  const thrown: unknown[] = [];
  for (const payload of payloads) {
    thrown.push(
      await run(with_, payload).then(
        () => null,
        (error: unknown) => error,
      ),
    );
  }
  return thrown;
}

it('works the memory jobs a fetch brought as one set per workspace, and each job still settles by itself', async () => {
  const one = await workspace([
    'Acme renews in April',
    'Globex renews in May',
    'Initech pays late',
  ]);
  const two = await workspace(['A bulk one', 'One that does not open', 'An ordinary one']);
  const alone = await workspace(['The only memory of its workspace in this fetch']);
  await admin.execute(sql`
    update memories set text_enc = set_byte(text_enc, 20, get_byte(text_enc, 20) # 1)
     where id = ${two.memories[1]}`);
  const job = (workspaceId: string, ownerId: string, more = {}) => ({
    workspaceId,
    ownerKind: 'memory',
    ownerId,
    ...more,
  });
  // The three of one workspace, by themselves: two transactions, where job by job takes six.
  const transactions = vi.spyOn(deps.db, 'transaction');
  expect(await batch(one.memories.map((id) => job(one.id, id, { bulk: true })))).toEqual([
    null,
    null,
    null,
  ]);
  expect(transactions).toHaveBeenCalledTimes(2);
  transactions.mockRestore();
  const payloads = [
    job(two.id, two.memories[2] as string),
    { workspaceId: 'nope' },
    job(two.id, two.memories[0] as string, { bulk: true }),
    job(two.id, two.memories[1] as string, { bulk: true }),
    job(alone.id, alone.memories[0] as string),
  ];
  sweepMarks.owners = 'a mark';
  const thrown = await batch(payloads);
  expect(thrown.map((error) => (error as Error | null)?.name ?? null)).toEqual([
    null,
    'ZodError',
    null,
    'IntegrityError',
    null,
  ]);
  expect(sweepMarks.owners).toBeUndefined(); // the job that failed dropped it, as it does alone
  expect((await chunksOf(one.memories)).map((row) => row.vectors)).toEqual([0, 0, 0]);
  expect(await chunksOf(two.memories)).toEqual(
    expect.arrayContaining([
      { owner_id: two.memories[0], vectors: 0 },
      { owner_id: two.memories[2], vectors: 1 },
    ]),
  );
  expect(await chunksOf(two.memories)).toHaveLength(2);
  expect(await chunksOf(alone.memories)).toEqual([{ owner_id: alone.memories[0], vectors: 1 }]);
});

it('runs a set that throws job by job: the memory the write refuses fails alone, the rest are indexed', async () => {
  // More distinct words than one tsvector holds (1 MB): the insert of the whole set fails on it.
  const long = Array.from({ length: 160_000 }, (_, i) => `w${i}x`).join(' ');
  const ws = await workspace(['Before the long one', long, 'After the long one']);
  const logged: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((line) => void logged.push(String(line)));
  let thrown: unknown[];
  try {
    thrown = await batch(
      ws.memories.map((ownerId) => ({
        workspaceId: ws.id,
        ownerKind: 'memory',
        ownerId,
        bulk: true,
      })),
    );
  } finally {
    log.mockRestore();
  }
  expect(thrown.map((error) => (error === null ? null : typeof error))).toEqual([
    null,
    'object',
    null,
  ]);
  expect((await chunksOf(ws.memories)).map((row) => row.owner_id).sort()).toEqual(
    [ws.memories[0], ws.memories[2]].sort(),
  );
  const said = logged.filter((line) => line.includes('A set of chunk jobs runs one by one'));
  expect(said).toHaveLength(1);
  expect(said[0]).toContain('SQLSTATE 54000');
  expect(said[0]).not.toContain('w1x');
});

const bulkJobs = (ws: { id: string; memories: string[] }) =>
  ws.memories.map((ownerId) => ({ workspaceId: ws.id, ownerKind: 'memory', ownerId, bulk: true }));

// A set is for the round trips several jobs share. One job has none to share, so it takes the path
// every chunk job took before there were sets.
it('runs the only bulk job of its workspace in a fetch alone, not as a set of one', async () => {
  const lone = await workspace(['The only bulk memory of its workspace in this fetch']);
  const pair = await workspace(['One of two', 'Two of two']);
  vi.mocked(indexMemories).mockClear();
  const [first, second] = bulkJobs(pair);
  expect(await batch([first, ...bulkJobs(lone), second])).toEqual([null, null, null]);
  expect(
    vi.mocked(indexMemories).mock.calls.map(([, workspaceId, jobs]) => [workspaceId, jobs.length]),
  ).toEqual([[pair.id, 2]]);
  expect(await chunksOf(lone.memories)).toEqual([{ owner_id: lone.memories[0], vectors: 0 }]);
  expect(await chunksOf(pair.memories)).toHaveLength(2);
});

// A set works its jobs at the first of them, ahead of their turn. Worked before the same memory's
// ordinary job, a bulk job would leave that one a current memory to skip, and no vector.
it('keeps a memory with two jobs in the batch out of the set, so its ordinary job still embeds it', async () => {
  const ws = await workspace(['First of the set', 'Second of the set', 'Saved and swept at once']);
  const [first, second, twice] = bulkJobs(ws);
  const payloads = [first, second, { ...twice, bulk: undefined }, twice].map((job) =>
    JSON.parse(JSON.stringify(job)),
  );
  const transactions = vi.spyOn(deps.db, 'transaction');
  try {
    expect(await batch(payloads)).toEqual([null, null, null, null]);
    // The set of two (2), the ordinary job (3: the read, the chunk, the vector; its embedder is read
    // in one trip of its own, which db.transaction does not see), and the bulk job behind it, which
    // finds the memory current (1).
    expect(transactions).toHaveBeenCalledTimes(6);
  } finally {
    transactions.mockRestore();
  }
  expect(await chunksOf(ws.memories)).toEqual(
    expect.arrayContaining([
      { owner_id: ws.memories[0], vectors: 0 },
      { owner_id: ws.memories[1], vectors: 0 },
      { owner_id: ws.memories[2], vectors: 1 },
    ]),
  );
  expect(await chunksOf(ws.memories)).toHaveLength(3);
});

// The way back that needs no deploy (DEV-35560): the same batch, job by job as before it.
it('runs every job alone with CHUNK_SETS false: three transactions a job, and the same chunks', async () => {
  const sets = await workspace([
    'Acme renews in April',
    'Globex renews in May',
    'Initech pays late',
  ]);
  const alone = await workspace([
    'Acme renews in April',
    'Globex renews in May',
    'Initech pays late',
  ]);
  const off = { ...deps, env: loadEnv({ EMBEDDINGS: 'fake', CHUNK_SETS: 'false' }) };
  const transactions = vi.spyOn(deps.db, 'transaction');
  try {
    expect(await batch(bulkJobs(alone), off)).toEqual([null, null, null]);
    // indexOwner's read and write for each; a bulk job has no third.
    expect(transactions).toHaveBeenCalledTimes(6);
    transactions.mockClear();
    expect(await batch(bulkJobs(sets))).toEqual([null, null, null]);
    expect(transactions).toHaveBeenCalledTimes(2);
  } finally {
    transactions.mockRestore();
  }
  const rows = async (ws: { id: string }) =>
    (
      await admin.execute(sql`
        select c.ordinal, c.node_id, c.owner_principal_id, c.context_version, c.search::text as search,
               length(c.text_enc) as bytes
        from chunks c where c.workspace_id = ${ws.id} order by c.search::text`)
    ).map(({ owner_principal_id: owner, ...row }) => ({ ...row, private: owner !== null }));
  expect(await rows(alone)).toHaveLength(3);
  expect(await rows(alone)).toEqual(await rows(sets));
});

// pg-boss aborts a batch's signals when the worker stops or the batch ran past its expiry. A set
// that was written by then is done for every job in it, and runBatch says so; on main the jobs
// behind the first were answered failed although each had its chunk.
it('answers every job of a set written before a stop as completed, and fails only what has work left', async () => {
  const ws = await workspace(['First of the set', 'Does not open', 'Third of the set', 'Fourth']);
  await admin.execute(sql`
    update memories set text_enc = set_byte(text_enc, 20, get_byte(text_enc, 20) # 1)
     where id = ${ws.memories[1]}`);
  const ordinary = await workspace(['An ordinary one behind the set']);
  const payloads = [
    ...bulkJobs(ws),
    { workspaceId: ordinary.id, ownerKind: 'memory', ownerId: ordinary.memories[0] },
  ];
  const stop = new AbortController();
  const jobs = payloads.map((data, i) => ({
    id: `job-${i}`,
    data,
    signal: stop.signal,
  })) as unknown as Job<unknown>[];
  // The chunk handler itself, with the stop arriving as its first job returns: the set is written.
  const stopping: JobHandler = (...args) => handle(...args);
  let real: JobHandler | undefined;
  stopping.batch = (all) => {
    const inner = handle.batch?.(all) as JobHandler;
    real = inner;
    const one: JobHandler = async (...args) => {
      await inner(...args);
      stop.abort();
    };
    one.done = inner.done;
    return one;
  };
  const before = handle.batch?.(payloads) as JobHandler;
  expect(payloads.map((payload) => before.done?.(payload))).toEqual(payloads.map(() => false));
  const results = await runBatch(deps as JobDeps, QUEUES.chunk, stopping, jobs);
  expect(results.map((result) => result.status)).toEqual([
    'completed',
    'failed', // it does not open: its work is left, and it was not started
    'completed',
    'completed',
    'failed', // a job that embeds is never in a set
  ]);
  expect(payloads.map((payload) => real?.done?.(payload))).toEqual([
    true,
    false,
    true,
    true,
    false,
  ]);
  expect((await chunksOf(ws.memories)).map((row) => row.owner_id).sort()).toEqual(
    [ws.memories[0], ws.memories[2], ws.memories[3]].sort(),
  );
  expect(await chunksOf(ordinary.memories)).toEqual([]);
});
