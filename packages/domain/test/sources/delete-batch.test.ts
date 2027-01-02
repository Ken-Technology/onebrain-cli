import { randomUUID } from 'node:crypto';
import type { Caller } from '@onebrain/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { authenticateAgentKey, createKey } from '../../src/agents/keys.ts';
import { remember } from '../../src/memories/remember.ts';
import { createSource } from '../../src/sources/create.ts';
import { BATCH_CHUNK, BATCH_LIMIT, deleteSourceBatch } from '../../src/sources/delete-batch.ts';
import { type Fixture, lifecycleFixture } from '../loop/lifecycle-fixture.ts';

let f: Fixture;
let acme = '';
beforeAll(async () => {
  f = await lifecycleFixture();
  acme = await f.nodeId('clients/acme');
}, 60_000);
afterAll(() => f?.close());

let n = 0;
/** A memory imported in `batch` by `caller`, into clients/acme or private (folder null); its id. */
async function imported(
  batch: string,
  caller: Caller = f.asA,
  folder: string | null = 'clients/acme',
) {
  n += 1;
  const text = `Imported fact number ${n}.`;
  const source = { kind: 'import', ref: `line-${n}`, batch };
  const { memory } = await remember(
    f.ctx,
    caller,
    folder ? { text, folder, source } : { text, source },
  );
  return memory.id;
}
const alive = async (id: string) =>
  (await f.seed`select 1 from memories where id = ${id}`).length === 1;
/** `count` import sources of `batch` in clients/acme, each the own source of one memory, written straight. */
const bulk = (batch: string, count: number) => f.seed`
  with s as (
    insert into source_items (workspace_id, kind, folder_node_id, content_enc, content_hash, batch_id)
    select ${f.ws}, 'import', ${acme}, ${Buffer.from([0])}, gen_random_uuid()::text, ${batch}::uuid
      from generate_series(1, ${count}::int)
    returning id)
  insert into memories (workspace_id, folder_node_id, text_enc, author_principal_id, dedupe_key, source_item_id)
  select ${f.ws}, ${acme}, ${Buffer.from([0])}, ${f.agentId}, gen_random_uuid()::text, s.id from s`;
const left = async (batch: string) =>
  Number(
    (
      await f.seed`
        select count(*) as n from source_items s join memories m on m.source_item_id = s.id
         where s.batch_id = ${batch}::uuid`
    )[0]?.n,
  );
const chunkEvents = async (batch: string) =>
  (
    await f.seed`
      select detail from audit_events
       where action = 'source.delete' and detail ->> 'batch' = ${batch} order by seq`
  ).map((row) => row.detail.sources as number);
/**
 * Runs `call` while this test holds the row of source `id`, and deletes that source itself once
 * `call` waits for it: the call read the source and finds it gone when it gets there.
 */
async function deletedUnderneath<T>(id: string, call: () => Promise<T>): Promise<T> {
  let pending: Promise<T> | undefined;
  await f.seed.begin(async (tx) => {
    await tx`select 1 from source_items where id = ${id} for update`;
    pending = call();
    pending.catch(() => {}); // awaited below
    for (let i = 0; i < 200; i++) {
      const [row] = await f.seed`
        select count(*)::int as n from pg_stat_activity
         where datname = current_database() and wait_event_type = 'Lock'`;
      if (row?.n) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    await tx`delete from source_items where id = ${id}`;
  });
  return pending as Promise<T>;
}

describe('deleteSourceBatch (DELETE sources?batch=)', () => {
  it('deletes the import sources of one batch and every memory only they supported; another batch stays', async () => {
    const batch = randomUUID();
    const one = await imported(batch);
    const two = await imported(batch);
    const other = await imported(randomUUID());
    expect(await deleteSourceBatch(f.ctx, f.asA, { batch })).toEqual({
      sources: 2,
      memories: 2,
      remaining: 0,
    });
    expect([await alive(one), await alive(two), await alive(other)]).toEqual([false, false, true]);
    const [event] = await f.seed`
      select resource_id, detail from audit_events
       where action = 'source.delete' and detail ->> 'batch' = ${batch}`;
    expect(event).toMatchObject({
      resource_id: null,
      detail: { kind: 'import', batch, sources: 2, quotes: 0, memories: 2 },
    });
  });

  it('answers not_found for a batch the caller cannot see, an empty batch and a batch that is not a uuid', async () => {
    const batch = randomUUID();
    await imported(batch);
    for (const [caller, asked] of [
      [f.asB, batch],
      [f.asA, randomUUID()],
      [f.asA, 'run-1'],
    ] as const) {
      await expect(deleteSourceBatch(f.ctx, caller, { batch: asked })).rejects.toMatchObject({
        code: 'not_found',
      });
    }
  });

  it('refuses the whole batch when one source is in a folder the caller may not write, deleting nothing', async () => {
    const batch = randomUUID();
    const shared = await imported(batch);
    await expect(deleteSourceBatch(f.ctx, f.asC, { batch })).rejects.toMatchObject({
      code: 'forbidden',
    });
    expect(await alive(shared)).toBe(true);
  });

  it("deletes only what the caller can see: another person's private import in the same batch stays", async () => {
    const batch = randomUUID();
    const mine = await imported(batch);
    const theirs = await imported(batch, f.asB, null);
    expect(await deleteSourceBatch(f.ctx, f.asA, { batch })).toEqual({
      sources: 1,
      memories: 1,
      remaining: 0,
    });
    expect(await alive(mine)).toBe(false);
    expect(await alive(theirs)).toBe(true);
  });

  it('keeps an imported memory that a session also quoted', async () => {
    const batch = randomUUID();
    const id = await imported(batch);
    const session = await createSource(f.ctx, f.asA, {
      kind: 'session',
      folder: 'clients/acme',
      content: 'user: the imported fact\nassistant: noted.',
    });
    await f.seed`
      insert into memory_evidence (workspace_id, memory_id, source_item_id, quote_enc)
      values (${f.ws}, ${id}, ${session.id}, ${Buffer.from([0])})`;
    expect(await deleteSourceBatch(f.ctx, f.asA, { batch })).toEqual({
      sources: 1,
      memories: 0,
      remaining: 0,
    });
    expect(await alive(id)).toBe(true);
  });

  it('deletes a batch larger than one chunk fully, one source.delete event per chunk of 200', async () => {
    const batch = randomUUID();
    await bulk(batch, 450);
    expect(await deleteSourceBatch(f.ctx, f.asA, { batch })).toEqual({
      sources: 450,
      memories: 450,
      remaining: 0,
    });
    expect(await left(batch)).toBe(0);
    expect(await chunkEvents(batch)).toEqual([200, 200, 50]);
  });

  it('keeps the chunks a failed run committed, and a retry deletes the rest', async () => {
    const batch = randomUUID();
    await bulk(batch, 450);
    const [stop] = await f.seed`
      select id from source_items where batch_id = ${batch}::uuid order by id offset 250 limit 1`;
    // A delete of the 251st source fails: the second chunk rolls back.
    await f.seed.unsafe(`
      create function stier36_stop() returns trigger language plpgsql as $$
      begin
        if old.id = '${stop?.id}' then raise exception 'stier36 stop'; end if;
        return old;
      end $$`);
    await f.seed.unsafe(`
      create trigger stier36_stop before delete on source_items
        for each row execute function stier36_stop()`);
    try {
      await expect(deleteSourceBatch(f.ctx, f.asA, { batch })).rejects.toThrow();
    } finally {
      await f.seed.unsafe('drop trigger stier36_stop on source_items');
      await f.seed.unsafe('drop function stier36_stop()');
    }
    expect(await left(batch)).toBe(250); // the first chunk committed, the second rolled back
    expect(await deleteSourceBatch(f.ctx, f.asA, { batch })).toEqual({
      sources: 250,
      memories: 250,
      remaining: 0,
    });
    expect(await left(batch)).toBe(0);
    expect(await chunkEvents(batch)).toEqual([200, 200, 50]);
  });

  it('counts only the sources it deleted, and answers not_found when another call deleted them all', async () => {
    const batch = randomUUID();
    const first = await imported(batch);
    const second = await imported(batch);
    const ids = await f.seed`
      select id from source_items where batch_id = ${batch}::uuid order by id`;
    const result = await deletedUnderneath(ids[0]?.id, () =>
      deleteSourceBatch(f.ctx, f.asA, { batch }),
    );
    expect(result).toEqual({ sources: 1, memories: 1, remaining: 0 });
    expect(await chunkEvents(batch)).toEqual([1]);
    expect([await alive(first), await alive(second)]).toContain(false);

    const alone = randomUUID();
    await imported(alone);
    const [only] = await f.seed`select id from source_items where batch_id = ${alone}::uuid`;
    await expect(
      deletedUnderneath(only?.id, () => deleteSourceBatch(f.ctx, f.asA, { batch: alone })),
    ).rejects.toMatchObject({ code: 'not_found' });
    expect(await chunkEvents(alone)).toEqual([]);
  });

  // DEV-17153: a whole batch in one request can run past a proxy's request limit (4.5 ms a source,
  // so minutes for 100,000), and a retry then starts a second run over the same batch.
  it('deletes at most BATCH_LIMIT sources a call and answers how many are left; calls again delete the rest', async () => {
    expect(BATCH_LIMIT).toBe(2_000);
    const batch = randomUUID();
    await bulk(batch, BATCH_LIMIT + 1);
    expect(await deleteSourceBatch(f.ctx, f.asA, { batch })).toEqual({
      sources: BATCH_LIMIT,
      memories: BATCH_LIMIT,
      remaining: 1,
    });
    expect(await left(batch)).toBe(1);
    expect(await chunkEvents(batch)).toEqual(Array(BATCH_LIMIT / BATCH_CHUNK).fill(BATCH_CHUNK));
    expect(await deleteSourceBatch(f.ctx, f.asA, { batch })).toEqual({
      sources: 1,
      memories: 1,
      remaining: 0,
    });
    expect(await left(batch)).toBe(0);
    await expect(deleteSourceBatch(f.ctx, f.asA, { batch })).rejects.toMatchObject({
      code: 'not_found',
    });
    // 2,001 sources: 28.6 s of the usual 30 on a busy CI runner.
  }, 120_000);

  it('takes the sources of a call in id order, BATCH_CHUNK per transaction, under a smaller limit', async () => {
    const batch = randomUUID();
    await bulk(batch, 450);
    const ids = (
      await f.seed`select id from source_items where batch_id = ${batch}::uuid order by id`
    ).map((row) => row.id as string);
    expect(await deleteSourceBatch(f.ctx, f.asA, { batch }, { limit: 250 })).toEqual({
      sources: 250,
      memories: 250,
      remaining: 200,
    });
    const kept = (
      await f.seed`select id from source_items where batch_id = ${batch}::uuid order by id`
    ).map((row) => row.id as string);
    expect(kept).toEqual(ids.slice(250));
    expect(await deleteSourceBatch(f.ctx, f.asA, { batch }, { limit: 250 })).toEqual({
      sources: 200,
      memories: 200,
      remaining: 0,
    });
    expect(await chunkEvents(batch)).toEqual([200, 50, 200]);
  });

  it("counts an agent key's guard events for the sources of the call only, before it deletes any", async () => {
    const made = await createKey(f.ctx, f.asA, { agentId: f.asAgent.principalId });
    const key = await authenticateAgentKey(f.ctx, made.key, 'kenso', 'rest');
    const events = async () =>
      Number(
        (
          await f.seed`select cardinality(guard_events) as n from agent_keys where key_id = ${made.keyId}`
        )[0]?.n,
      );
    const batch = randomUUID();
    await bulk(batch, 30);
    expect(await deleteSourceBatch(f.ctx, key, { batch }, { limit: 10 })).toEqual({
      sources: 10,
      memories: 10,
      remaining: 20,
    });
    expect(await events()).toBe(10);
  });

  it('needs the write scope', async () => {
    await expect(
      deleteSourceBatch(f.ctx, { ...f.asA, scopes: ['read', 'remember'] }, { batch: randomUUID() }),
    ).rejects.toMatchObject({ code: 'insufficient_scope' });
  });
});
