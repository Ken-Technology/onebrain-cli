// Task 48 (erasure-core, D28): the erasure job deletes the memories that hold the term, with
// their chunks and forgotten vectors, masks it in sources, quotes and pending candidates, deletes
// any chunk still holding it, and ends with counts only. Text is planted raw, as older data or a
// path around redaction would leave it.
import { randomUUID } from 'node:crypto';
import type { JobSender } from '@onebrain/core';
import { withWorkspaceWorker } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { indexOwner } from '../../src/chunks/index-owner.ts';
import { decryptField, encryptField } from '../../src/crypto/index.ts';
import { runErasure } from '../../src/erasure/run.ts';
import { pgErrorCode } from '../../src/errors.ts';
import { basis, type Fixture, setup } from '../chunks/fixture.ts';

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
const encrypt = (workspaceId: string, column: string, id: string, text: string) =>
  fx.admin.transaction(async (tx) =>
    Buffer.from(await encryptField(tx, fx.ctx, workspaceId, column, id, text)),
  );
const decrypt = (column: string, id: string, bytes: Buffer) =>
  fx.admin.transaction((tx) => decryptField(tx, fx.ctx, fx.kenso, column, id, bytes));
const exists = async (table: string, id: string) =>
  (
    await one<{ n: number }>(
      sql`select count(*)::int as n from ${sql.identifier(table)} where id = ${id}`,
    )
  ).n === 1;
/** An erasure row as requestErasure leaves it: queued, the term encrypted. */
const ask = async (term: string, kind: 'email' | 'name' = 'name', workspaceId = fx.kenso) => {
  const id = randomUUID();
  const termEnc = await encrypt(workspaceId, 'erasures.term_enc', id, term);
  await fx.admin.execute(sql`
    insert into erasures (id, workspace_id, requested_by, term_kind, term_enc)
    values (${id}, ${workspaceId}, ${fx.a}, ${kind}, ${termEnc})`);
  return id;
};
const run = (erasureId: string, workspaceId = fx.kenso) =>
  runErasure(fx.deps, { workspaceId, erasureId });
const ended = (id: string) =>
  one<{ state: string; term_enc: Buffer | null; counts: unknown; finished_at: Date | null }>(
    sql`select state, term_enc, counts, finished_at from erasures where id = ${id}`,
  );
const indexed = async (memoryId: string) => {
  await indexOwner(fx.deps, { workspaceId: fx.kenso, ownerKind: 'memory', ownerId: memoryId });
  return memoryId;
};
const addSource = async (text: string, externalRef: string | null) => {
  const id = randomUUID();
  const content = await encrypt(fx.kenso, 'source_items.content_enc', id, text);
  await fx.admin.execute(sql`
    insert into source_items (id, workspace_id, kind, folder_node_id, owner_principal_id, external_ref, content_enc, content_hash)
    values (${id}, ${fx.kenso}, 'session', null, ${fx.a}, ${externalRef}, ${content}, ${randomUUID()})`);
  return id;
};

describe('runErasure', () => {
  it('queues a full sweep when it took chunks, and none when it took no chunk', async () => {
    const sent: { name: string; data: unknown }[] = [];
    const queue = {
      send: async (name: string, data: unknown) => {
        sent.push({ name, data });
        return 'job-id';
      },
    } as unknown as JobSender;
    // Its chunks go with it. A masked file version's go too, and the version stays: the full sweep
    // indexes it again, however old it is.
    await indexed(await fx.addMemory('Kim Reyes approved the plan.', null, 'accepted'));
    await runErasure(
      { ...fx.deps, queue },
      { workspaceId: fx.kenso, erasureId: await ask('Kim Reyes') },
    );
    expect(sent).toEqual([{ name: 'rebuild-index', data: { sweep: true, full: true } }]);

    sent.length = 0;
    await runErasure(
      { ...fx.deps, queue },
      { workspaceId: fx.kenso, erasureId: await ask('Nobody At All') },
    );
    expect(sent).toEqual([]);
  });

  it('deletes every memory that holds the name, with its chunks and forgotten vector, and keeps the rest', async () => {
    const owns = await indexed(
      await fx.addMemory('Jane Doe owns the Acme renewal.', null, 'accepted'),
    );
    const forgot = await fx.addMemory('Ask jane   doe before you quote.', null, 'retired');
    await fx.admin.execute(sql`
      insert into forgotten_memories (workspace_id, memory_id, model_id, embedding, dedupe_key)
      values (${fx.kenso}, ${forgot}, 'fake', ${`[${basis(1).join(',')}]`}::halfvec, ${randomUUID()})`);
    const near = await indexed(await fx.addMemory('Janet Doer handles billing.', null, 'accepted'));
    const id = await ask('Jane Doe');

    await run(id);

    expect(await exists('memories', owns)).toBe(false);
    expect(await exists('memories', forgot)).toBe(false);
    expect(await exists('memories', near)).toBe(true);
    expect(await fx.chunksOf(owns)).toEqual([]);
    expect(await fx.chunksOf(near)).toHaveLength(1);
    expect(
      (
        await one<{ n: number }>(
          sql`select count(*)::int as n from forgotten_memories where memory_id = ${forgot}`,
        )
      ).n,
    ).toBe(0);
    const counts = { ...ZERO, memories: 2, forgotten: 1, chunks: 1 };
    const row = await ended(id);
    expect(row).toMatchObject({ state: 'done', term_enc: null, counts });
    expect(row.finished_at).not.toBeNull();
    const events = await fx.admin.execute<{ actor: string; raw: string }>(sql`
      select actor_principal_id as actor, detail::text as raw from audit_events
       where workspace_id = ${fx.kenso} and action = 'erasure.run' and resource_id = ${id}`);
    expect(events.map((e) => JSON.parse(e.raw))).toEqual([counts]);
    expect(events[0]?.actor).toBe('00000000-0000-0000-0000-000000000000');
  });

  // Task 164: a forget outlives its memory's row (a source delete takes it), with the text it kept.
  it("deletes a forget whose kept text holds the name after its memory's row is gone, and drops the vector of one that kept no text", async () => {
    const vector = (axis: number) => `[${basis(axis).join(',')}]`;
    /** A forget of `text`, its text kept unless `withText` is false, then its memory's row deleted. */
    const forgotOnce = async (text: string, axis: number, withText = true) => {
      const memory = await fx.addMemory(text, null, 'retired');
      const id = randomUUID();
      const textEnc = withText
        ? await encrypt(fx.kenso, 'forgotten_memories.text_enc', id, text)
        : null;
      await fx.admin.execute(sql`
        insert into forgotten_memories
          (id, workspace_id, memory_id, model_id, embedding, owner_principal_id, dedupe_key, text_enc)
        values (${id}, ${fx.kenso}, ${memory}, 'fake', ${vector(axis)}::halfvec, ${fx.a},
                ${randomUUID()}, ${textEnc})`);
      await fx.admin.execute(sql`delete from memories where id = ${memory}`);
      return id;
    };
    const held = await forgotOnce('Ask Nora Vance before you quote.', 11);
    const clean = await forgotOnce('Ask legal before you quote.', 12);
    const blind = await forgotOnce('Ask finance before you quote.', 13, false);
    const id = await ask('Nora Vance');

    await run(id);

    const rows = await fx.admin.execute<{ id: string; vector: boolean; key: string | null }>(sql`
      select id, embedding is not null as vector, dedupe_key as key from forgotten_memories
       where id in (${held}, ${clean}, ${blind})`);
    expect(Object.fromEntries(rows.map((row) => [row.id, row.vector]))).toEqual({
      [clean]: true,
      // No text to test, and no memory: its vector goes, its dedupe key stays.
      [blind]: false,
    });
    expect(rows.every((row) => row.key !== null)).toBe(true);
    expect(await ended(id)).toMatchObject({ state: 'done', counts: { ...ZERO, forgotten: 2 } });

    // The next erasure has nothing left to drop.
    const again = await ask('Nora Vance');
    await run(again);
    expect((await ended(again)).counts).toEqual(ZERO);
  });

  it('masks the term in sources, their external refs, quotes and pending candidates', async () => {
    const source = await addSource(
      'Call notes: Jordan Blake asked about pricing.',
      'crm:Jordan Blake',
    );
    const keep = await fx.addMemory('Pricing questions go to sales.', null, 'accepted');
    const quoteId = randomUUID();
    await fx.admin.execute(sql`
      insert into memory_evidence (id, workspace_id, memory_id, source_item_id, quote_enc)
      values (${quoteId}, ${fx.kenso}, ${keep}, ${source},
              ${await encrypt(fx.kenso, 'memory_evidence.quote_enc', quoteId, 'Jordan Blake asked about pricing.')})`);
    const extraction = randomUUID();
    const candidates = [{ text: 'Jordan Blake wants a discount', kind: 'preference' }];
    await fx.admin.execute(sql`
      insert into extractions (id, workspace_id, source_item_id, state, candidates_enc)
      values (${extraction}, ${fx.kenso}, ${source}, 'extracted',
              ${await encrypt(fx.kenso, 'extractions.candidates_enc', extraction, JSON.stringify(candidates))})`);
    const id = await ask('Jordan Blake');

    await run(id);

    const item = await one<{ content_enc: Buffer; external_ref: string }>(
      sql`select content_enc, external_ref from source_items where id = ${source}`,
    );
    expect(await decrypt('source_items.content_enc', source, item.content_enc)).toBe(
      'Call notes: [erased] asked about pricing.',
    );
    expect(item.external_ref).toBe('crm:[erased]');
    const quote = await one<{ quote_enc: Buffer }>(
      sql`select quote_enc from memory_evidence where id = ${quoteId}`,
    );
    expect(await decrypt('memory_evidence.quote_enc', quoteId, quote.quote_enc)).toBe(
      '[erased] asked about pricing.',
    );
    const pending = await one<{ candidates_enc: Buffer; state: string }>(
      sql`select candidates_enc, state from extractions where id = ${extraction}`,
    );
    expect(pending.state).toBe('extracted');
    expect(
      JSON.parse(await decrypt('extractions.candidates_enc', extraction, pending.candidates_enc)),
    ).toEqual([{ text: '[erased] wants a discount', kind: 'preference' }]);
    expect(await exists('memories', keep)).toBe(true);
    expect((await ended(id)).counts).toEqual({ ...ZERO, sources: 1, evidence: 1, extractions: 1 });
  });

  it('erases an email address, and only that address', async () => {
    const exact = await fx.addMemory('Write to jane@example.com today.', null, 'accepted');
    const spelled = [
      await fx.addMemory('Her link is /?to=jane%40example.com now.', null, 'accepted'),
      await fx.addMemory('The log says "Hi\\njane@example.com" twice.', null, 'accepted'),
    ];
    const others = [
      await fx.addMemory('Write to mary.jane@example.com today.', null, 'accepted'),
      await fx.addMemory('jane@example.com.au is another inbox.', null, 'accepted'),
    ];
    const id = await ask('jane@example.com', 'email');

    await run(id);

    for (const held of [exact, ...spelled]) expect(await exists('memories', held)).toBe(false);
    for (const other of others) expect(await exists('memories', other)).toBe(true);
    expect((await ended(id)).counts).toEqual({ ...ZERO, memories: 3 });
  });

  it('deletes a chunk that still holds the term after its memory changed, and the sweep picks the memory again', async () => {
    const memory = await indexed(
      await fx.addMemory('Priya Raman runs the pilot.', null, 'accepted'),
    );
    // The memory's text changes under its chunk, as an old index would hold it.
    const text = await encrypt(fx.kenso, 'memories.text_enc', memory, 'The pilot runs in May.');
    await fx.admin.execute(sql`update memories set text_enc = ${text} where id = ${memory}`);
    const id = await ask('Priya Raman');

    await run(id);

    expect(await exists('memories', memory)).toBe(true);
    expect(await fx.chunksOf(memory)).toEqual([]);
    expect((await ended(id)).counts).toEqual({ ...ZERO, chunks: 1 });
    await fx.age('memories', memory);
    const owners = await fx.deps.db.execute<{ owner_id: string }>(
      sql`select owner_id from unchunked_owners()`,
    );
    expect(owners.map((owner) => owner.owner_id)).toContain(memory);
  });

  it('resumes a running erasure and adds to its counts; an ended one is left alone', async () => {
    const memory = await fx.addMemory('Lena Park signs the order.', null, 'accepted');
    const id = await ask('Lena Park');
    await fx.admin.execute(sql`
      update erasures set state = 'running', counts = ${JSON.stringify({ ...ZERO, memories: 3 })}::jsonb
       where id = ${id}`);

    await run(id);

    expect(await exists('memories', memory)).toBe(false);
    expect((await ended(id)).counts).toEqual({ ...ZERO, memories: 4 });
    const again = await fx.addMemory('Lena Park signs the order again.', null, 'accepted');
    await run(id);
    expect(await exists('memories', again)).toBe(true);
    const events = await one<{ n: number }>(
      sql`select count(*)::int as n from audit_events where action = 'erasure.run' and resource_id = ${id}`,
    );
    expect(events.n).toBe(1);
  });

  it('refuses the erasure writers outside a running erasure', async () => {
    const id = await ask('Nobody Here'); // queued, not running
    const memory = await fx.addMemory('Nobody Here wrote this.', null, 'accepted');
    const asWorker = await withWorkspaceWorker(fx.deps.db, fx.kenso, (tx) =>
      tx.execute(sql`select * from erase_memories(${id}::uuid, ${`{${memory}}`}::uuid[])`),
    ).catch((error: unknown) => error);
    expect(pgErrorCode(asWorker)).toBe('OB403');
    const asApp = await fx.ctx.db
      .execute(
        sql`select erase_set_source(${id}::uuid, ${randomUUID()}::uuid, '\\x00'::bytea, null)`,
      )
      .catch((error: unknown) => error);
    expect(pgErrorCode(asApp)).toBe('42501');
    expect(await exists('memories', memory)).toBe(true);
  });

  it('skips the extractions still waiting on a source it masks, so a late answer is dropped', async () => {
    const masked = await addSource('Sam Ortiz prefers calls on Fridays.', null);
    const clean = await addSource('The team prefers calls on Fridays.', null);
    const extraction = async (source: string, ordinal: number, state: string) => {
      const id = randomUUID();
      await fx.admin.execute(sql`
        insert into extractions (id, workspace_id, source_item_id, ordinal, state)
        values (${id}, ${fx.kenso}, ${source}, ${ordinal}, ${state})`);
      return id;
    };
    const queued = await extraction(masked, 0, 'queued');
    const submitted = await extraction(masked, 1, 'submitted');
    const untouched = await extraction(clean, 0, 'queued');
    const id = await ask('Sam Ortiz');

    await run(id);

    const states = await fx.admin.execute<{ id: string; state: string; error_kind: string | null }>(
      sql`select id, state, error_kind from extractions
           where id in (${queued}, ${submitted}, ${untouched}) order by ordinal, id`,
    );
    expect(Object.fromEntries(states.map((row) => [row.id, [row.state, row.error_kind]]))).toEqual({
      [queued]: ['skipped', 'erased'],
      [submitted]: ['skipped', 'erased'],
      [untouched]: ['queued', null],
    });
    expect((await ended(id)).counts).toEqual({ ...ZERO, sources: 1 });
  });

  it('keeps a failing erasure running for a retry, and ends it failed with its counts on the last attempt', async () => {
    const source = await addSource('Mia Chen called about the budget.', null);
    // A memory whose text no longer opens: sealed for another row id.
    const broken = await fx.addMemory('Mia Chen approves the budget.', null, 'accepted');
    const sealed = await encrypt(fx.kenso, 'memories.text_enc', randomUUID(), 'Mia Chen');
    await fx.admin.execute(sql`update memories set text_enc = ${sealed} where id = ${broken}`);
    const id = await ask('Mia Chen');
    try {
      await expect(run(id)).rejects.toThrow();
      const waiting = await ended(id);
      expect(waiting).toMatchObject({ state: 'running', counts: { ...ZERO, sources: 1 } });
      expect(waiting.term_enc).not.toBeNull();

      await runErasure(fx.deps, { workspaceId: fx.kenso, erasureId: id }, { last: true });

      const row = await ended(id);
      expect(row).toMatchObject({
        state: 'failed',
        term_enc: null,
        counts: { ...ZERO, sources: 1 },
      });
      expect(row.finished_at).not.toBeNull();
      const item = await one<{ content_enc: Buffer }>(
        sql`select content_enc from source_items where id = ${source}`,
      );
      expect(await decrypt('source_items.content_enc', source, item.content_enc)).toBe(
        '[erased] called about the budget.',
      );
    } finally {
      await fx.admin.execute(sql`delete from memories where id = ${broken}`);
    }
  });

  it('stops before its next page once its signal aborts, and ends failed if that was the last attempt', async () => {
    const memory = await fx.addMemory('Omar Haddad signs the lease.', null, 'accepted');
    const id = await ask('Omar Haddad');
    const stop = new AbortController();
    stop.abort();
    const job = { workspaceId: fx.kenso, erasureId: id };

    await expect(runErasure(fx.deps, job, { signal: stop.signal })).rejects.toThrow();
    expect(await ended(id)).toMatchObject({ state: 'running' });
    await runErasure(fx.deps, job, { signal: stop.signal, last: true });

    expect(await exists('memories', memory)).toBe(true);
    expect(await ended(id)).toMatchObject({ state: 'failed', term_enc: null, counts: ZERO });
  });

  // Last: it revokes the other workspace's key for good.
  it('ends failed, with its term cleared, when the workspace key is revoked', async () => {
    const id = await ask('Jane Doe', 'name', fx.other);
    await fx.admin.execute(
      sql`update workspace_keys set state = 'revoked' where workspace_id = ${fx.other}`,
    );

    await run(id, fx.other);

    const row = await ended(id);
    expect(row).toMatchObject({ state: 'failed', term_enc: null, counts: ZERO });
    expect(row.finished_at).not.toBeNull();
  });
});
