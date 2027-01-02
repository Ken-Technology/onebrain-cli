import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BLANK_CHUNK_BYTES, indexOwner } from '../../src/chunks/index-owner.ts';
import { fillEmbeddings } from '../../src/embeddings/reembed.ts';
import { putFile } from '../../src/files/put.ts';
import { type Fixture, setup } from './fixture.ts';

const PATH = 'clients/acme/overview.md';
let fx: Fixture;
beforeAll(async () => {
  fx = await setup();
});
afterAll(() => fx?.close());

const fileJob = (ownerId: string, workspaceId = fx.kenso) => ({
  workspaceId,
  ownerKind: 'file_version' as const,
  ownerId,
});
const memoryJob = (ownerId: string) => ({
  workspaceId: fx.kenso,
  ownerKind: 'memory' as const,
  ownerId,
});

describe('a file version', () => {
  it('becomes encrypted chunks with stems and one embedding each', async () => {
    await putFile(fx.ctx, fx.asA, {
      path: PATH,
      body: '# Acme\nRenewal is in March. Pricing tier: Growth.',
      baseVersion: 0,
    });
    const v1 = await fx.versionId(PATH);
    fx.embedded.length = 0;
    expect(await indexOwner(fx.deps, fileJob(v1))).toEqual({ chunks: 1 });
    const [row] = await fx.chunksOf(v1);
    expect(row).toMatchObject({
      node_id: await fx.nodeId(PATH),
      owner_principal_id: null,
      hit: true,
      model_id: 'fake',
      dims: 1024,
    });
    expect(row?.e_node_id).toBe(row?.node_id);
    expect(Buffer.from(row?.text_enc ?? []).toString('latin1')).not.toContain('Renewal');
    expect(await fx.plain(row?.id ?? '', row?.text_enc ?? new Uint8Array())).toBe(
      'Acme\n\nRenewal is in March. Pricing tier: Growth.',
    );
    expect(fx.embedded).toEqual([
      {
        text: 'Context: overview in clients acme\n\nAcme\n\nRenewal is in March. Pricing tier: Growth.',
        kind: 'document',
      },
    ]);
    // Already current: the second run embeds nothing and writes nothing.
    const rows = () =>
      fx.admin.execute<{ chunk: string; embedding: string }>(sql`
        select c.id as chunk, e.id as embedding from chunks c join chunk_embeddings e on e.chunk_id = c.id
        where c.owner_id = ${v1}`);
    const before = [...(await rows())];
    await indexOwner(fx.deps, fileJob(v1));
    expect([...(await rows())]).toEqual(before);
    expect(fx.embedded).toHaveLength(1);
    // force (a rebuild after a chunker change) chunks and embeds it again.
    expect(await indexOwner(fx.deps, { ...fileJob(v1), force: true })).toEqual({ chunks: 1 });
    expect(fx.embedded).toHaveLength(2);
    expect(await fx.chunksOf(v1)).toHaveLength(1);
  });

  it('a new version replaces every chunk of the node, and a stale job writes nothing', async () => {
    const v1 = await fx.versionId(PATH);
    await putFile(fx.ctx, fx.asA, {
      path: PATH,
      body: `# Acme\n${'Renewal moved to April. '.repeat(80)}`,
      baseVersion: 1,
    });
    const v2 = await fx.versionId(PATH);
    await indexOwner(fx.deps, fileJob(v2));
    await indexOwner(fx.deps, fileJob(v1));
    const owners = await fx.admin.execute<{ owner_id: string }>(
      sql`select distinct owner_id from chunks where node_id = ${await fx.nodeId(PATH)}`,
    );
    expect(owners.map((o) => o.owner_id)).toEqual([v2]);
    const rows = await fx.chunksOf(v2);
    expect(rows.length).toBeGreaterThan(1);
    expect(rows.map((r) => r.ordinal)).toEqual(rows.map((_, i) => i));
  });

  it('does nothing when the workspace key is revoked', async () => {
    await putFile(fx.ctx, fx.asAInOther, {
      path: 'notes.md',
      body: 'Renewal notes',
      baseVersion: 0,
    });
    const v = await fx.versionId('notes.md', fx.other);
    await fx.admin.execute(
      sql`update workspace_keys set state = 'revoked' where workspace_id = ${fx.other}`,
    );
    await expect(indexOwner(fx.deps, fileJob(v, fx.other))).resolves.toEqual({ chunks: 0 });
    expect(await fx.chunksOf(v)).toEqual([]);
  });
});

describe('a memory', () => {
  it('is one chunk under its folder, or under its owner when it has no folder, and leaves when retired', async () => {
    const folder = await fx.nodeId('clients/acme');
    const shared = await fx.addMemory('Acme moved its renewal to April', folder);
    const mine = await fx.addMemory('I prefer short renewal emails', null);
    await indexOwner(fx.deps, memoryJob(shared));
    await indexOwner(fx.deps, memoryJob(mine));
    expect(await fx.chunksOf(shared)).toMatchObject([
      { node_id: folder, owner_principal_id: null, hit: true },
    ]);
    expect(await fx.chunksOf(mine)).toMatchObject([
      { node_id: null, owner_principal_id: fx.a, e_owner: fx.a },
    ]);
    await fx.admin.execute(
      sql`update memories set status = 'retired', valid_to = now() where id = ${shared}`,
    );
    await indexOwner(fx.deps, memoryJob(shared));
    expect(await fx.chunksOf(shared)).toEqual([]);
  });
});

describe('an owner already indexed', () => {
  // Task 37: missing vectors alone no longer re-chunk an owner; the fill pass embeds them.
  it('is not re-chunked or embedded again where a chunk lacks a row: the fill pass adds it', async () => {
    const v2 = await fx.versionId(PATH);
    fx.embedded.length = 0;
    await indexOwner(fx.deps, fileJob(v2));
    expect(fx.embedded).toEqual([]);
    await fx.admin.execute(sql`
      delete from chunk_embeddings where chunk_id = (select id from chunks where owner_id = ${v2} and ordinal = 0)`);
    const ids = async () =>
      (await fx.admin.execute<{ id: string }>(sql`select id from chunks where owner_id = ${v2}`))
        .map((row) => row.id)
        .sort();
    const before = await ids();
    await indexOwner(fx.deps, fileJob(v2));
    expect(fx.embedded).toEqual([]);
    expect(await ids()).toEqual(before);
    expect((await fx.chunksOf(v2)).filter((row) => row.model_id === null)).toHaveLength(1);
    const fake = { modelId: 'fake', embed: fx.deps.embed };
    const fill = await fillEmbeddings(fx.deps, fake, fx.kenso, { settleMs: 0 });
    expect(fill).toEqual({ embedded: 1, complete: true });
    expect(fx.embedded).toHaveLength(1);
    expect((await fx.chunksOf(v2)).every((row) => row.model_id === 'fake')).toBe(true);
  });
});

describe('a blank owner', () => {
  it('gets one marker chunk that search cannot match, and is then current', async () => {
    await putFile(fx.ctx, fx.asA, { path: 'clients/acme/blank.md', body: '', baseVersion: 0 });
    const v = await fx.versionId('clients/acme/blank.md');
    fx.embedded.length = 0;
    expect(await indexOwner(fx.deps, fileJob(v))).toEqual({ chunks: 0 });
    const rows = await fx.chunksOf(v);
    expect(rows).toMatchObject([{ ordinal: 0, model_id: null, hit: false }]);
    expect(rows[0]?.text_enc).toHaveLength(BLANK_CHUNK_BYTES);
    expect(await fx.plain(rows[0]?.id ?? '', rows[0]?.text_enc ?? new Uint8Array())).toBe('');
    const [empty] = await fx.admin.execute<{ empty: boolean }>(
      sql`select search = ''::tsvector as empty from chunks where owner_id = ${v}`,
    );
    expect(empty?.empty).toBe(true);
    await indexOwner(fx.deps, fileJob(v));
    expect(await fx.chunksOf(v)).toHaveLength(1);
    expect(fx.embedded).toEqual([]);
  });
});

// Task 38 (DEV-20381): with CHUNK_CONCURRENCY above 1 the worker runs chunk jobs side by side, so
// two for one node may run at once (a rebuild's beside a write's, two readers after a retry).
describe('two jobs for one node at once', () => {
  it('leave the chunks one job leaves, each with its one vector', async () => {
    const path = 'clients/acme/twice.md';
    const body = `# Twice\n${'Renewal comes round twice a year. '.repeat(120)}`;
    await putFile(fx.ctx, fx.asA, { path, body, baseVersion: 0 });
    const v = await fx.versionId(path);
    const node = await fx.nodeId(path);
    const job = { ...fileJob(v), force: true as const };
    // Every chunk on the node, by ordinal: its owner, its text and its rows of chunk_embeddings.
    const held = async () => {
      const rows = await fx.admin.execute<{
        id: string;
        owner_id: string;
        ordinal: number;
        text_enc: Buffer;
        vectors: number;
      }>(sql`
        select c.id, c.owner_id, c.ordinal, c.text_enc,
               (select count(*)::int from chunk_embeddings e where e.chunk_id = c.id) as vectors
        from chunks c where c.node_id = ${node} order by c.ordinal, c.id`);
      const [stray] = await fx.admin.execute<{ count: number }>(sql`
        select count(*)::int as count from chunk_embeddings e where e.node_id = ${node}
          and not exists (select 1 from chunks c where c.id = e.chunk_id)`);
      expect(stray?.count).toBe(0);
      return Promise.all(
        rows.map(async (row) => ({
          owner: row.owner_id,
          ordinal: row.ordinal,
          text: await fx.plain(row.id, row.text_enc),
          vectors: row.vectors,
        })),
      );
    };
    const { chunks } = await indexOwner(fx.deps, job);
    const one = await held();
    expect(chunks).toBeGreaterThan(1);
    expect(one).toHaveLength(chunks);
    expect(one.every((row) => row.vectors === 1)).toBe(true);

    // Both jobs read the owner before either writes: the node's lock, which writeChunks takes
    // before it replaces the chunks, is held here until both wait for it.
    let both: Promise<{ chunks: number }[]> | undefined;
    await fx.admin.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${node}, 0))`);
      both = Promise.all([indexOwner(fx.deps, job), indexOwner(fx.deps, job)]);
      for (let waited = 0; ; waited += 20) {
        const [row] = await fx.admin.execute<{ waiting: number }>(sql`
          select count(*)::int as waiting from pg_locks
          where locktype = 'advisory' and not granted
            and database = (select oid from pg_database where datname = current_database())`);
        if ((row?.waiting ?? 0) >= 2) break;
        if (waited > 10_000) throw new Error('The two jobs never waited for the node');
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    });
    expect(await both).toEqual([{ chunks }, { chunks }]);
    expect(await held()).toEqual(one);
  });
});
