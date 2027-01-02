import type { JobSender } from '@onebrain/core';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  backfillContext,
  CONTEXT_VERSION,
  contextPrefix,
  contextWords,
  searchDocument,
  staleChunks,
  stripContext,
} from '../../src/chunks/context.ts';
import { indexOwner } from '../../src/chunks/index-owner.ts';
import { fillEmbeddings } from '../../src/embeddings/reembed.ts';
import { putFile } from '../../src/files/put.ts';
import { type Fixture, setup } from './fixture.ts';

describe('the context words and prefix', () => {
  it.each([
    [
      { kind: 'file_version', path: 'clients/acme/overview.md', title: null },
      'overview in clients acme',
    ],
    [{ kind: 'file_version', path: 'readme.md', title: null }, 'readme'],
    [
      { kind: 'file_version', path: 'skills/reply-pricing/SKILL.md', title: null },
      'SKILL in skills reply pricing',
    ],
    [{ kind: 'file_version', path: 'notes/q3_plan.v2.md', title: null }, 'q3 plan v2 in notes'],
    [
      { kind: 'memory', path: 'clients/acme', title: null, memoryKind: 'decision' },
      'decision in clients acme',
    ],
    [{ kind: 'memory', path: null, title: null }, 'fact'],
    [{ kind: 'memory', path: 'me/notes', title: null, memoryKind: null }, 'fact in me notes'],
  ] as const)('%j says %s', (owner, words) => {
    expect(contextWords(owner)).toBe(words);
    expect(contextPrefix(owner)).toBe(`Context: ${words}\n\n`);
  });

  it('builds the full-text document without the lead, and the fakes strip the lead line only', () => {
    const owner = { kind: 'file_version', path: 'clients/acme/overview.md', title: null } as const;
    expect(searchDocument(owner, 'Renewal is in March.')).toBe(
      'overview in clients acme\n\nRenewal is in March.',
    );
    expect(stripContext(`${contextPrefix(owner)}Renewal is in March.`)).toBe(
      'Renewal is in March.',
    );
    expect(stripContext('Acme\n\nRenewal is in March.')).toBe('Acme\n\nRenewal is in March.');
    expect(stripContext('Context: no blank line after it')).toBe('Context: no blank line after it');
    expect(CONTEXT_VERSION).toBe(1);
  });
});

let fx: Fixture;
beforeAll(async () => {
  fx = await setup();
});
afterAll(() => fx?.close());

const PATH = 'clients/acme/overview.md';
const BODY = '# Acme\nRenewal is in March. Pricing tier: Growth.';
const PIECE = 'Acme\n\nRenewal is in March. Pricing tier: Growth.';
const PREFIX = 'Context: overview in clients acme\n\n';
const fileJob = (ownerId: string) => ({
  workspaceId: fx.kenso,
  ownerKind: 'file_version' as const,
  ownerId,
});
const memoryJob = (ownerId: string) => ({
  workspaceId: fx.kenso,
  ownerKind: 'memory' as const,
  ownerId,
});
/** Each chunk of the owner: its version, whether its document matches the query, and its vector. */
const state = (ownerId: string, query: string) =>
  fx.admin.execute<{
    id: string;
    text_enc: Buffer;
    version: number | null;
    hit: boolean;
    vectors: number;
  }>(sql`
    select c.id, c.text_enc, c.context_version as version,
           c.search @@ plainto_tsquery('english', ${query}) as hit,
           (select count(*)::int from chunk_embeddings e where e.chunk_id = c.id) as vectors
    from chunks c where c.owner_id = ${ownerId} order by c.ordinal`);

describe('the chunk job', () => {
  it('embeds a file chunk with the prefix, keeps its stored text bare and its document findable by folder and name', async () => {
    await putFile(fx.ctx, fx.asA, { path: PATH, body: BODY, baseVersion: 0 });
    const v1 = await fx.versionId(PATH);
    fx.embedded.length = 0;
    expect(await indexOwner(fx.deps, fileJob(v1))).toEqual({ chunks: 1 });
    expect(fx.embedded).toEqual([{ text: `${PREFIX}${PIECE}`, kind: 'document' }]);
    const [row] = await state(v1, 'clients overview');
    expect(row).toMatchObject({ version: CONTEXT_VERSION, hit: true, vectors: 1 });
    expect(await fx.plain(row?.id ?? '', row?.text_enc ?? new Uint8Array())).toBe(PIECE);
    expect((await state(v1, 'context'))[0]?.hit).toBe(false); // the lead is not in the document
  });

  it('embeds a memory bare, and puts its kind and folder in its document only', async () => {
    const folder = await fx.nodeId('clients/acme');
    const id = await fx.addMemory('Renewal moved to April', folder, 'accepted');
    await fx.admin.execute(sql`update memories set kind = 'decision' where id = ${id}`);
    fx.embedded.length = 0;
    expect(await indexOwner(fx.deps, memoryJob(id))).toEqual({ chunks: 1 });
    expect(fx.embedded).toEqual([{ text: 'Renewal moved to April', kind: 'document' }]);
    expect((await state(id, 'decision acme'))[0]).toMatchObject({ version: 1, hit: true });
  });

  it('rebuilds an owner whose chunks carry another version, and leaves a current one alone', async () => {
    const v1 = await fx.versionId(PATH);
    fx.embedded.length = 0;
    await indexOwner(fx.deps, fileJob(v1));
    expect(fx.embedded).toEqual([]); // current
    await fx.admin.execute(sql`update chunks set context_version = null where owner_id = ${v1}`);
    expect(await indexOwner(fx.deps, fileJob(v1))).toEqual({ chunks: 1 });
    expect(fx.embedded).toHaveLength(1);
    expect((await state(v1, 'overview'))[0]?.version).toBe(1);
  });

  it('keeps the chunks of an archived memory', async () => {
    const id = await fx.addMemory(
      'Archived pricing note',
      await fx.nodeId('clients/acme'),
      'accepted',
    );
    await indexOwner(fx.deps, memoryJob(id));
    await fx.admin.execute(sql`
      update memories set status = 'archived', archived_at = now(), prior_status = 'accepted' where id = ${id}`);
    await indexOwner(fx.deps, { ...memoryJob(id), force: true });
    expect(await state(id, 'pricing')).toHaveLength(1);
    await fx.admin.execute(
      sql`update memories set status = 'retired', valid_to = now() where id = ${id}`,
    );
    await indexOwner(fx.deps, memoryJob(id));
    expect(await state(id, 'pricing')).toHaveLength(0); // retired is not live
  });
});

describe('the fill pass', () => {
  it('embeds a file chunk of this version with the prefix, and a memory chunk bare', async () => {
    const v1 = await fx.versionId(PATH);
    await fx.admin.execute(sql`delete from chunk_embeddings`);
    await fx.settle();
    fx.embedded.length = 0;
    const fake = { modelId: 'fake', embed: fx.deps.embed };
    await fillEmbeddings(fx.deps, fake, fx.kenso, { settleMs: 0 });
    const texts = fx.embedded.map((call) => call.text);
    expect(texts).toContain(`${PREFIX}${PIECE}`);
    expect(texts).toContain('Renewal moved to April');
    expect((await state(v1, 'overview'))[0]?.vectors).toBe(1);
  });
});

/**
 * The backfill's update and delete for the owner's chunks, held open in a transaction of their own
 * until the returned function commits it, as when the owner is early in a batch of 500.
 */
const holdBackfill = async (ownerId: string) => {
  let commit = () => {};
  let held: Promise<unknown> = Promise.resolve();
  await new Promise<void>((moved, failed) => {
    held = fx.admin.transaction(async (tx) => {
      await tx.execute(sql`
        update chunks set context_version = ${CONTEXT_VERSION}
        where owner_id = ${ownerId} and context_version is distinct from ${CONTEXT_VERSION}`);
      await tx.execute(sql`
        delete from chunk_embeddings where chunk_id in (select id from chunks where owner_id = ${ownerId})`);
      moved();
      await new Promise<void>((resolve) => {
        commit = resolve;
      });
    });
    held.catch(failed);
  });
  return async () => {
    commit();
    await held;
  };
};

describe('backfillContext', () => {
  it('rewrites old chunks in place: the document gets the words, a file chunk loses its vector, a memory keeps its own', async () => {
    const v1 = await fx.versionId(PATH);
    const memory = await fx.addMemory('Globex prefers annual billing', null, 'accepted');
    await indexOwner(fx.deps, memoryJob(memory));
    await indexOwner(fx.deps, { ...fileJob(v1), force: true });
    // As a chunk written before this task: no version, a document of the bare text, a vector.
    await fx.admin.execute(sql`
      update chunks c set context_version = null, search = to_tsvector('english', 'Acme Renewal is in March')
      where c.owner_id in (${v1}, ${memory})`);
    expect((await state(v1, 'overview'))[0]).toMatchObject({ hit: false, vectors: 1 });
    // The jobs it sends: a full sweep, since the file chunk it took a vector from may be older
    // than the day the 15-minute sweep looks at.
    const sent: { name: string; data: unknown }[] = [];
    const queue = {
      send: async (name: string, data: unknown) => {
        sent.push({ name, data });
        return 'job-id';
      },
    } as unknown as JobSender;
    const worker = { db: fx.deps.db, keys: fx.deps.keys, env: fx.deps.env, queue };
    expect((await backfillContext(worker)).owners).toBeGreaterThanOrEqual(2);
    expect(sent).toEqual([{ name: 'rebuild-index', data: { sweep: true, full: true } }]);
    expect((await state(v1, 'overview'))[0]).toMatchObject({ version: 1, hit: true, vectors: 0 });
    expect((await state(memory, 'fact'))[0]).toMatchObject({ version: 1, hit: true, vectors: 1 });
    // The next fill pass embeds the file chunk again, with its line.
    await fx.settle();
    fx.embedded.length = 0;
    await fillEmbeddings(fx.deps, { modelId: 'fake', embed: fx.deps.embed }, fx.kenso, {
      settleMs: 0,
    });
    expect(fx.embedded.map((call) => call.text)).toEqual([`${PREFIX}${PIECE}`]);
    // Nothing is left for the next run, and it queues nothing.
    expect(await backfillContext(worker)).toEqual({ owners: 0 });
    expect(sent).toHaveLength(1);
  });

  it("sets the version of a blank owner's marker and leaves its empty document", async () => {
    await putFile(fx.ctx, fx.asA, { path: 'notes/empty.md', body: '', baseVersion: 0 });
    const blank = await fx.versionId('notes/empty.md');
    await indexOwner(fx.deps, fileJob(blank));
    await fx.admin.execute(sql`update chunks set context_version = null where owner_id = ${blank}`);
    await backfillContext({ db: fx.deps.db, keys: fx.deps.keys, env: fx.deps.env });
    const [row] = await fx.admin.execute<{ version: number; empty: boolean }>(sql`
      select context_version as version, search = ''::tsvector as empty from chunks where owner_id = ${blank}`);
    expect(row).toEqual({ version: 1, empty: true });
  });

  it('finds the stale chunks through chunks_stale_context_idx, so a run reads only those', async () => {
    const plan = await fx.admin.transaction(async (tx) => {
      // On a table this small a scan is cheapest; off, the plan shows the index the query can use.
      await tx.execute(sql`set local enable_seqscan = off`);
      return tx.execute<{ 'QUERY PLAN': string }>(sql`explain ${staleChunks(fx.kenso, 500)}`);
    });
    expect(plan.map((line) => line['QUERY PLAN']).join('\n')).toContain('chunks_stale_context_idx');
    const [index] = await fx.admin.execute<{ definition: string }>(sql`
      select pg_get_indexdef('chunks_stale_context_idx'::regclass) as definition`);
    expect(index?.definition).toContain(`IS DISTINCT FROM ${CONTEXT_VERSION}`);
  });

  it('keeps a fill from writing a bare vector for a chunk the backfill moved to this version while it embedded', async () => {
    const v1 = await fx.versionId(PATH);
    await indexOwner(fx.deps, { ...fileJob(v1), force: true });
    // A chunk written before task 52: no version, so the fill reads it as one to embed bare.
    await fx.admin.execute(sql`update chunks set context_version = null where owner_id = ${v1}`);
    await fx.admin.execute(sql`delete from chunk_embeddings`);
    await fx.settle();
    const worker = { db: fx.deps.db, keys: fx.deps.keys, env: fx.deps.env };
    let raced = false;
    // The backfill runs between the fill's read and its write: it sets version 1 and deletes the
    // chunk's vectors, of which there are none yet.
    const racing = {
      modelId: 'fake',
      embed: async (text: string, kind: 'query' | 'document') => {
        if (!raced) {
          raced = true;
          await backfillContext(worker);
        }
        return fx.deps.embed(text, kind);
      },
    };
    fx.embedded.length = 0;
    await fillEmbeddings(fx.deps, racing, fx.kenso, { settleMs: 0 });
    expect(fx.embedded.map((call) => call.text)).toContain(PIECE); // read bare, as the race has it
    expect((await state(v1, 'overview'))[0]).toMatchObject({ version: 1, vectors: 0 });
    // The next pass reads it at version 1 and embeds it with its line.
    fx.embedded.length = 0;
    await fillEmbeddings(fx.deps, { modelId: 'fake', embed: fx.deps.embed }, fx.kenso, {
      settleMs: 0,
    });
    expect(fx.embedded.map((call) => call.text)).toEqual([`${PREFIX}${PIECE}`]);
    expect((await state(v1, 'overview'))[0]).toMatchObject({ version: 1, vectors: 1 });
  });

  it('keeps a fill from writing a bare vector for a chunk the backfill moved but has not committed yet', async () => {
    const v1 = await fx.versionId(PATH);
    await indexOwner(fx.deps, { ...fileJob(v1), force: true });
    await fx.admin.execute(sql`update chunks set context_version = null where owner_id = ${v1}`);
    await fx.admin.execute(sql`delete from chunk_embeddings`);
    await fx.settle();
    let release: (() => Promise<void>) | undefined;
    const racing = {
      modelId: 'fake',
      embed: async (text: string, kind: 'query' | 'document') => {
        if (text === PIECE && !release) release = await holdBackfill(v1);
        return fx.deps.embed(text, kind);
      },
    };
    fx.embedded.length = 0;
    try {
      // The fill does not wait for the backfill: it skips the chunk the backfill holds.
      await fillEmbeddings(fx.deps, racing, fx.kenso, { settleMs: 0 });
    } finally {
      await release?.();
    }
    expect(fx.embedded.map((call) => call.text)).toContain(PIECE); // read bare, as the race has it
    expect((await state(v1, 'overview'))[0]).toMatchObject({ version: 1, vectors: 0 });
    // The next pass reads it at version 1 and embeds it with its line.
    fx.embedded.length = 0;
    await fillEmbeddings(fx.deps, { modelId: 'fake', embed: fx.deps.embed }, fx.kenso, {
      settleMs: 0,
    });
    expect(fx.embedded.map((call) => call.text)).toEqual([`${PREFIX}${PIECE}`]);
    expect((await state(v1, 'overview'))[0]).toMatchObject({ version: 1, vectors: 1 });
  });
});
