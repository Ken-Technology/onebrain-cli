// Task 39. Fix B: every workspace with work, re-embeds and fills together, gets a share of every
// pass, starting where the last pass left off. Fix C: a fill leaves a chunk younger than two
// minutes to the chunk job that wrote it.
import { NEXT_SWEEP_KEY, type PgBoss, QUEUES, type WorkerQueue } from '@onebrain/core';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type IndexDeps, indexOwner } from '../../src/chunks/index-owner.ts';
import { sweepIndex } from '../../src/chunks/sweep.ts';
import { createWorkspaceKey } from '../../src/crypto/index.ts';
import { continueEmbeddings, fillEmbeddings } from '../../src/embeddings/reembed.ts';
import { putFile } from '../../src/files/put.ts';
import type { Embedder } from '../../src/types.ts';
import { type Fixture, setup } from './fixture.ts';

let fx: Fixture;
let worker: PgBoss;
let fake: Embedder;
const slugs: Record<string, string> = {}; // workspace id to slug
beforeAll(async () => {
  fx = await setup();
  worker = await fx.queue('worker');
  fake = { modelId: 'fake', embed: fx.deps.embed };
  slugs[fx.kenso] = 'kenso';
  slugs[fx.other] = 'other';
});
afterAll(() => fx?.close());
beforeEach(async () => {
  await fx.admin.execute(sql`delete from chunks`);
  await fx.admin.execute(sql`delete from embedding_settings`);
  await fx.admin.execute(sql`delete from pgboss.job where name = ${QUEUES.rebuildIndex}`);
});

const noQueue = { send: async () => null, insert: async () => null } as unknown as WorkerQueue;
/**
 * The passes' clock. Only the embedder moves it, so how fast the database answers on a loaded
 * machine never spends a pass's time: each test reads the same shares every run.
 */
let clock = 0;
const now = () => clock;
/** The fixture's embedder, `ms` of the clock per text, recording which workspace each text came from. */
const slow = (ms: number, seen: string[] = []): IndexDeps => ({
  ...fx.deps,
  embed: async (text, kind) => {
    seen.push(/(\w+) text \d+/.exec(text)?.[1] ?? text);
    clock += ms;
    return fx.deps.embed(text, kind);
  },
});
const sweep = (deps: IndexDeps, passMs: number, queue = noQueue) =>
  sweepIndex({ ...deps, queue }, undefined, { passMs, now });

/** Another workspace in the fixture's organization, a@test an editor in it. */
const workspace = async (slug: string) => {
  const [row] = await fx.admin.execute<{ id: string }>(sql`
    insert into workspaces (organization_id, name, slug)
    select organization_id, ${slug}, ${slug} from workspaces where id = ${fx.kenso} returning id`);
  const id = (row as { id: string }).id;
  await fx.admin.transaction((tx) => createWorkspaceKey(tx, fx.ctx, id));
  await fx.admin.execute(
    sql`insert into workspace_members (workspace_id, principal_id, role) values (${id}, ${fx.a}, 'editor')`,
  );
  slugs[id] = slug;
  return id;
};
let files = 0;
/** A file of `pieces` pieces in the workspace, chunked by a bulk job: no vectors. Each text starts with the slug. */
const backlog = async (workspaceId: string, pieces: number) => {
  const slug = slugs[workspaceId] as string;
  files += 1;
  const path = `notes/backlog-${files}.md`;
  const body = Array.from({ length: pieces }, (_, i) => `# ${slug} part ${i}\n${slug} text ${i}.`);
  const caller = { ...fx.asA, workspaceId, workspaceSlug: slug };
  await putFile(fx.ctx, caller, { path, body: body.join('\n'), baseVersion: 0 });
  const ownerId = await fx.versionId(path, workspaceId);
  await indexOwner(fx.deps, { workspaceId, ownerKind: 'file_version', ownerId, bulk: true });
};
const vectors = async (workspaceId: string, model = 'fake') =>
  (
    await fx.admin.execute<{ n: number }>(sql`
      select count(*)::int as n from chunk_embeddings
      where workspace_id = ${workspaceId} and model_id = ${model}`)
  )[0]?.n ?? 0;
/** kenso re-embeds to the local model ('fake'): its chunks have no row of it yet. */
const reembedKenso = () =>
  fx.admin.execute(sql`
    insert into embedding_settings (workspace_id, provider, model_id, reindexing)
    values (${fx.kenso}, 'local', 'fake', true)`);
const reindexing = async () =>
  (
    await fx.admin.execute<{ reindexing: boolean }>(
      sql`select reindexing from embedding_settings where workspace_id = ${fx.kenso}`,
    )
  )[0]?.reindexing;

describe('a re-embed larger than a pass, beside a workspace with missing vectors', () => {
  it('leaves the other workspace its share: one pass embeds chunks in both', async () => {
    // 80 texts at 100 ms: twice the pass. kenso stops at its half of the 4 s, and other's 3
    // texts fit in the rest, whichever of the two goes first.
    await backlog(fx.kenso, 80);
    await backlog(fx.other, 3);
    await fx.settle();
    await reembedKenso();
    await sweep(slow(100), 4_000);
    expect(await vectors(fx.other)).toBe(3);
    // kenso got its share, and no more: it stopped within one text of it.
    const kenso = await vectors(fx.kenso);
    expect(kenso).toBeGreaterThan(0);
    expect(kenso).toBeLessThan(80);
    expect(await reindexing()).toBe(true);
  });

  it('queues the next pass when it ran out of time having embedded something', async () => {
    await backlog(fx.kenso, 40);
    await fx.settle();
    await reembedKenso();
    await sweep(slow(100), 1_000, worker);
    expect(await vectors(fx.kenso)).toBeGreaterThan(0);
    const waiting = await fx.admin.execute<{ singleton_key: string }>(sql`
      select singleton_key from pgboss.job where name = ${QUEUES.rebuildIndex} and state = 'created'`);
    expect(waiting.map((row) => row.singleton_key)).toEqual([NEXT_SWEEP_KEY]);
  });
});

describe('5 backlogged workspaces and a pass that reaches only some', () => {
  it('starts the next pass with the ones that got nothing', async () => {
    const ids = [fx.kenso, fx.other];
    for (const slug of ['third', 'fourth', 'fifth']) ids.push(await workspace(slug));
    for (const id of ids) await backlog(id, 3);
    await fx.settle();
    const cycle = [...ids].sort().map((id) => slugs[id] as string);
    // 700 ms a text, 2 s a pass: each workspace takes one text, past its share, and the deadline
    // comes after three of them.
    const passes: string[][] = [];
    for (let i = 0; i < 2; i++) {
      const seen: string[] = [];
      await sweep(slow(700, seen), 2_000);
      passes.push(seen);
    }
    const [first, second] = passes as [string[], string[]];
    expect(first).toHaveLength(3);
    expect(new Set(first).size).toBe(first.length);
    // The next pass starts with the workspace after the last one the first reached.
    const next = cycle[(cycle.indexOf(first.at(-1) as string) + 1) % 5];
    expect(second[0]).toBe(next);
    expect(first).not.toContain(second[0]);
  });
});

describe('a chunk written now', () => {
  it('is not taken by a fill pass, and is taken once it is older than two minutes', async () => {
    await backlog(fx.kenso, 1);
    const listed = async () =>
      (await fx.admin.execute(sql`select * from fill_pending('fake')`)).length;
    expect(await fillEmbeddings(fx.deps, fake, fx.kenso)).toEqual({ embedded: 0, complete: true });
    expect(await listed()).toBe(0);
    await sweep(fx.deps, 2_000);
    expect(await vectors(fx.kenso)).toBe(0);
    // The test parameter: a fill that leaves no chunk alone.
    expect(await fillEmbeddings(fx.deps, fake, fx.kenso, { settleMs: 0 })).toEqual({
      embedded: 1,
      complete: true,
    });
    // As the sweep sees it, once the chunk has waited.
    await backlog(fx.kenso, 1);
    expect(await listed()).toBe(0);
    await fx.settle();
    expect(await listed()).toBe(1);
    await sweep(fx.deps, 2_000);
    expect(await vectors(fx.kenso)).toBe(2);
  });

  it('does not hold a model change open: the re-embed ends, and the ordinary fill takes it later', async () => {
    await backlog(fx.kenso, 2);
    await fx.admin.execute(sql`
      insert into chunk_embeddings (workspace_id, chunk_id, node_id, owner_principal_id, model_id, embedding)
      select workspace_id, id, node_id, owner_principal_id, 'old-model', ${`[${Array(1024).fill(0.5)}]`}::halfvec
      from chunks where workspace_id = ${fx.kenso}`);
    await fx.settle();
    await reembedKenso();
    await backlog(fx.kenso, 1); // written after the save, before its own job embeds it
    const [fresh] = await fx.admin.execute<{ id: string }>(sql`
      select id from chunks where workspace_id = ${fx.kenso} order by created_at desc limit 1`);
    const models = async () =>
      (
        await fx.admin.execute<{ chunk_id: string; model_id: string }>(sql`
          select chunk_id, model_id from chunk_embeddings where workspace_id = ${fx.kenso}`)
      ).map((row) => [row.chunk_id === fresh?.id ? 'fresh' : 'old', row.model_id]);
    await sweep(fx.deps, 2_000);
    expect(await reindexing()).toBe(false);
    expect(await models()).toEqual([
      ['old', 'fake'],
      ['old', 'fake'],
    ]);
    await fx.settle();
    await sweep(fx.deps, 2_000);
    expect((await models()).sort()).toEqual([
      ['fresh', 'fake'],
      ['old', 'fake'],
      ['old', 'fake'],
    ]);
  });
});

describe('a pass given its own clock and no deadline', () => {
  it('reads the default budget on that clock', async () => {
    await backlog(fx.other, 3);
    await fx.settle();
    clock = Date.now() + 86_400_000; // a day ahead of the wall clock
    expect(await continueEmbeddings(fx.deps, fake, undefined, undefined, now)).toEqual({
      embedded: 3,
      more: false,
      clean: true,
    });
  });
});
