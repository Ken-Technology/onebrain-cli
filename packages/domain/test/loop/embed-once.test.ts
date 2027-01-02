// DEV-32887: a new memory's text is embedded three times, by the extraction's screen, the merge and
// the chunk job. On a remote endpoint the first vector is kept (embedderFor, embeddings/settings.ts).
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { indexOwner } from '../../src/chunks/index-owner.ts';
import { decryptField } from '../../src/crypto/index.ts';
import { remoteModelId } from '../../src/embeddings/remote.ts';
import { embedderFor } from '../../src/embeddings/settings.ts';
import { type Candidate, runExtraction } from '../../src/loop/extract.ts';
import { mergeExtraction } from '../../src/loop/merge.ts';
import { queueExtractions } from '../../src/loop/tick/queue-extractions.ts';
import { fakeEmbedding } from '../../src/search/embed.ts';
import type { Embedder, LoopDeps, WorkerDeps } from '../../src/types.ts';
import { type FakeEndpoint, fakeEndpoint, SERVER_KEY } from '../embeddings/helpers.ts';
import { type LoopFixture, loopFixture } from './helpers.ts';

const HOUR = 3_600_000;
const MODEL = 'text-embedding-3-small';
// Never asked: the workspace is on the remote endpoint.
const local: Embedder = { modelId: 'fake', embed: async () => [] };

let fx: LoopFixture;
let endpoint: FakeEndpoint;
let worker: WorkerDeps;
let loop: LoopDeps;
beforeAll(async () => {
  endpoint = await fakeEndpoint(fakeEmbedding);
  fx = await loopFixture({
    env: {
      EMBEDDINGS_ALLOW_PRIVATE: 'true',
      EMBEDDINGS_REMOTE_URL: endpoint.url,
      EMBEDDINGS_REMOTE_KEY: SERVER_KEY,
    },
  });
  await fx.admin.execute(sql`
    insert into embedding_settings (workspace_id, provider, endpoint, model, model_id, reindexing)
    values (${fx.kenso}, 'remote', ${endpoint.url}, ${MODEL}, ${remoteModelId(MODEL, endpoint.url)}, false)`);
  // As the worker wires them (apps/worker/src/loop.ts): each job reads its embedder with embedderFor.
  worker = { db: fx.worker, keys: fx.keys, env: fx.deps.env };
  loop = {
    ...fx.deps,
    embedder: async (workspaceId) => (await embedderFor(worker, workspaceId, local)).embedder,
  };
});
afterAll(async () => {
  endpoint?.close();
  await fx?.close();
});
beforeEach(() => {
  endpoint.reset();
  fx.clock.now = new Date();
});

/** A session in clients/acme whose extraction keeps `texts`, each its own quote. */
async function extract(texts: string[]) {
  const sourceId = await fx.addSource(`user: any news?\nassistant: ${texts.join(' ')}`);
  await queueExtractions(loop, await fx.state());
  const { id } = await fx.one<{ id: string }>(
    sql`select id from extractions where source_item_id = ${sourceId}`,
  );
  fx.provider.script([
    { answer: { items: texts.map((text) => ({ text, quote: text, kind: 'fact' })) } },
  ]);
  await runExtraction(loop, { workspaceId: fx.kenso, extractionId: id });
  return { sourceId, extractionId: id };
}
const merge = (extractionId: string) =>
  mergeExtraction(loop, { workspaceId: fx.kenso, extractionId });
/** The chunk job of the one memory a source gave, as apps/worker/src/jobs/chunk.ts runs it. */
async function chunk(sourceId: string) {
  const { id } = await fx.one<{ id: string }>(
    sql`select id from memories where source_item_id = ${sourceId}`,
  );
  const { embed, embedMany, modelId } = (await embedderFor(worker, fx.kenso, local)).embedder;
  await indexOwner(
    { ...worker, embed, embedMany, modelId, loop },
    { workspaceId: fx.kenso, ownerKind: 'memory', ownerId: id },
  );
  return id;
}
const vectorsOf = async (memoryId: string) =>
  (
    await fx.sql`
      select e.embedding::text as vector from chunk_embeddings e join chunks c on c.id = e.chunk_id
      where c.owner_id = ${memoryId} and e.model_id = ${remoteModelId(MODEL, endpoint.url)}`
  ).map((row) => JSON.parse(row.vector as string) as number[]);
/** The requests that reached the endpoint while `run` ran. */
async function requests<T>(run: () => Promise<T>): Promise<{ sent: number; result: T }> {
  const before = endpoint.seen.length;
  const result = await run();
  return { sent: endpoint.seen.length - before, result };
}

describe('a new memory on a remote embeddings endpoint', () => {
  it('sends its text once, through its extraction, merge and chunk job', async () => {
    const text = 'The Acme renewal moved to April.';
    const extracted = await requests(() => extract([text]));
    const merged = await requests(() => merge(extracted.result.extractionId));
    const chunked = await requests(() => chunk(extracted.result.sourceId));

    expect({ extract: extracted.sent, merge: merged.sent, chunk: chunked.sent }).toEqual({
      extract: 1,
      merge: 0,
      chunk: 0,
    });
    // The stored vector is this text's own.
    const [stored] = await vectorsOf(chunked.result);
    const expected = fakeEmbedding(text);
    expect(stored?.reduce((sum, n, i) => sum + n * (expected[i] as number), 0)).toBeCloseTo(1, 3);
  });

  it('gets its vector although the endpoint went down after the merge', async () => {
    const { sourceId, extractionId } = await extract(['Globex pays its invoices in sixty days.']);
    await merge(extractionId);
    endpoint.state.status = 503;
    expect(await vectorsOf(await chunk(sourceId))).toHaveLength(1);
  });
});

describe('an outage after the probe got through', () => {
  it('drops nothing: the probe asks the endpoint every time', async () => {
    const bad = 'Initech signs its contracts in Berlin.';
    const last = 'Umbrella renews its licence every March.';
    // The endpoint refuses this text from the start, and the probe gets through.
    endpoint.state.statusFor = (input) => (input.includes(bad) ? 503 : null);
    const { sourceId, extractionId } = await extract([bad, last]);
    const waiting = async () => {
      const { enc } = await fx.one<{ enc: Buffer }>(
        sql`select candidates_enc as enc from extractions where id = ${extractionId}`,
      );
      const plain = await fx.admin.transaction((tx) =>
        decryptField(tx, fx.ctx, fx.kenso, 'extractions.candidates_enc', extractionId, enc),
      );
      return (JSON.parse(plain) as Candidate[]).map(({ text, refusedAt }) => ({ text, refusedAt }));
    };

    // The time of its first refusal is noted.
    await merge(extractionId);
    const noted = [
      { text: bad, refusedAt: fx.clock.now.toISOString() },
      { text: last, refusedAt: undefined },
    ];
    expect(await waiting()).toEqual(noted);
    expect(endpoint.seen.at(-1)?.body.input).toEqual(['One Brain']);

    // A day on by the loop's clock, seconds on by the process's: nothing embeds. A kept probe would
    // say the endpoint works, and the refused candidate would be dropped.
    endpoint.state.statusFor = null;
    endpoint.state.status = 503;
    fx.clock.now = new Date(fx.clock.now.getTime() + 25 * HOUR);
    await merge(extractionId);
    expect(await waiting()).toEqual(noted);
    expect(
      await fx.sql`select 1 from audit_events
                   where action = 'loop.merge.drop' and resource_id = ${sourceId}`,
    ).toHaveLength(0);
  });
});
