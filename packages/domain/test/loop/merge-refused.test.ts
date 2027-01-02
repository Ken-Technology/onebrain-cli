import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { decryptField } from '../../src/crypto/index.ts';
import {
  createRemoteEmbedder,
  EndpointError,
  RefusedInputError,
} from '../../src/embeddings/remote.ts';
import type { Candidate } from '../../src/loop/extract.ts';
import { runExtraction } from '../../src/loop/extract.ts';
import { mergeExtraction } from '../../src/loop/merge.ts';
import { queueExtractions } from '../../src/loop/tick/queue-extractions.ts';
import type { LoopDeps } from '../../src/types.ts';
import { fakeEndpoint } from '../embeddings/helpers.ts';
import { type LoopFixture, loopFixture } from './helpers.ts';

// DEV-16987: an embeddings endpoint answered 503 for two candidates' texts at every tick while it
// embedded everything else, so their rows never finished.

// Each test's own texts: the fixture is shared, and a text a test before saved is a repeat here.
let FIRST = '';
let BAD = '';
let LAST = '';
let round = 0;
const HOUR = 3_600_000;
const unavailable = () => new EndpointError('The embeddings endpoint answered 503');

let fx: LoopFixture;
let t0 = 0;
beforeAll(async () => {
  fx = await loopFixture();
});
afterAll(() => fx?.close());
beforeEach(() => {
  round += 1;
  FIRST = `The Acme renewal moved to April, round ${round}.`;
  BAD = `Globex pays its invoices within sixty days, round ${round}.`;
  LAST = `Initech signs its contracts in Berlin, round ${round}.`;
  t0 = Date.now();
  fx.clock.now = new Date(t0);
  fx.sent.length = 0;
});

/** The fixture's deps, with an embedder that throws what `fails` answers for a text. `sent` lists every text it was asked for. */
function failing(fails: (text: string) => Error | null): { deps: LoopDeps; sent: string[] } {
  const sent: string[] = [];
  const deps: LoopDeps = {
    ...fx.deps,
    embedder: async (workspaceId) => {
      const embedder = await fx.deps.embedder(workspaceId);
      return {
        ...embedder,
        embed: async (text, kind) => {
          sent.push(text);
          const error = fails(text);
          if (error) throw error;
          return embedder.embed(text, kind);
        },
      };
    },
  };
  return { deps, sent };
}

/** A session in clients/acme whose extraction keeps `texts`, each its own quote. Answers the source and the extraction. */
async function extracted(texts: string[]) {
  const sourceId = await fx.addSource(`user: any news?\nassistant: ${texts.join(' ')}`);
  await queueExtractions(fx.deps, await fx.state());
  const { id } = await fx.one<{ id: string }>(
    sql`select id from extractions where source_item_id = ${sourceId}`,
  );
  fx.provider.script([
    { answer: { items: texts.map((text) => ({ text, quote: text, kind: 'fact' })) } },
  ]);
  await runExtraction(fx.deps, { workspaceId: fx.kenso, extractionId: id });
  return { sourceId, extractionId: id };
}

const merge = (deps: LoopDeps, extractionId: string, at: number) => {
  fx.clock.now = new Date(at);
  return mergeExtraction(deps, { workspaceId: fx.kenso, extractionId });
};

/** The row's state and its waiting candidates, read back as the merge stores them. */
async function row(extractionId: string) {
  const { state, enc } = await fx.one<{ state: string; enc: Buffer | null }>(
    sql`select state, candidates_enc as enc from extractions where id = ${extractionId}`,
  );
  const candidates: Candidate[] = enc
    ? JSON.parse(
        await fx.admin.transaction((tx) =>
          decryptField(tx, fx.ctx, fx.kenso, 'extractions.candidates_enc', extractionId, enc),
        ),
      )
    : [];
  return { state, waiting: candidates.map(({ text, refusedAt }) => ({ text, refusedAt })) };
}

const saved = async (sourceId: string) =>
  (await fx.sql`select id from memories where source_item_id = ${sourceId}`).length;
const drops = async (sourceId: string) =>
  (
    await fx.sql`
      select detail::text as raw from audit_events
      where action = 'loop.merge.drop' and resource_id = ${sourceId} order by seq`
  ).map((event) => JSON.parse(event.raw as string));

describe('a candidate the embedder refuses while it embeds other text', () => {
  it('waits a day from its first refusal, then is dropped and counted, and the rest of its row is saved', async () => {
    const { sourceId, extractionId } = await extracted([FIRST, BAD, LAST]);
    const { deps, sent } = failing((text) => (text === BAD ? unavailable() : null));

    await merge(deps, extractionId, t0);
    // The probe got through, so the refusal is the text's own: its time is noted in the row, in
    // the transaction that saved the candidate before it.
    expect(sent).toEqual([FIRST, BAD, 'One Brain']);
    const refusedAt = new Date(t0).toISOString();
    expect(await row(extractionId)).toEqual({
      state: 'extracted',
      waiting: [
        { text: BAD, refusedAt },
        { text: LAST, refusedAt: undefined },
      ],
    });
    expect(await saved(sourceId)).toBe(1);

    // Still refused 23 hours on: it waits, and its first refusal stays the one noted.
    await merge(deps, extractionId, t0 + 23 * HOUR);
    expect((await row(extractionId)).waiting[0]).toEqual({ text: BAD, refusedAt });
    expect(await saved(sourceId)).toBe(1);
    expect(await drops(sourceId)).toEqual([]);

    // A day after it: dropped, and the candidate behind it is saved.
    await merge(deps, extractionId, t0 + 24 * HOUR);
    expect(await row(extractionId)).toEqual({ state: 'done', waiting: [] });
    expect(await saved(sourceId)).toBe(2);
    expect(await drops(sourceId)).toEqual([{ extractionId, droppedRefused: 1 }]);
  });

  it('is dropped at once when the endpoint refused it as an input (413)', async () => {
    const { sourceId, extractionId } = await extracted([BAD, LAST]);
    const { deps } = failing((text) => (text === BAD ? new RefusedInputError(413) : null));

    await merge(deps, extractionId, t0);
    expect(await row(extractionId)).toEqual({ state: 'done', waiting: [] });
    expect(await saved(sourceId)).toBe(1);
    expect(await drops(sourceId)).toEqual([{ extractionId, droppedRefused: 1 }]);
  });

  it('is sent again and saved when the endpoint embeds it at the next tick', async () => {
    const { sourceId, extractionId } = await extracted([BAD, LAST]);
    let down = true;
    const { deps } = failing((text) => (text === BAD && down ? unavailable() : null));

    await merge(deps, extractionId, t0);
    expect((await row(extractionId)).waiting[0]?.refusedAt).toBe(new Date(t0).toISOString());
    down = false;
    await merge(deps, extractionId, t0 + 5 * 60_000);
    expect(await row(extractionId)).toEqual({ state: 'done', waiting: [] });
    expect(await saved(sourceId)).toBe(2);
    expect(await drops(sourceId)).toEqual([]);
  });
});

describe('an embedder that fails for every text, the probe included', () => {
  it.each([
    ['an outage (503)', unavailable],
    ['a model that refuses every request (400)', () => new RefusedInputError(400)],
  ])('%s drops nothing and notes no refusal, two days on too', async (_, error) => {
    const { sourceId, extractionId } = await extracted([BAD, LAST]);
    const { deps, sent } = failing(error);

    await merge(deps, extractionId, t0);
    expect(sent).toEqual([BAD, 'One Brain']);
    await merge(deps, extractionId, t0 + 48 * HOUR);
    expect(await row(extractionId)).toEqual({
      state: 'extracted',
      waiting: [
        { text: BAD, refusedAt: undefined },
        { text: LAST, refusedAt: undefined },
      ],
    });
    expect(await saved(sourceId)).toBe(0);
    expect(await drops(sourceId)).toEqual([]);
  });
});

// DEV-32886: the probe after a 429 is one more request to an endpoint that just asked for fewer.
describe('an endpoint that answers 429 (too many requests)', () => {
  it('gets one request a tick and no probe; nothing is noted or dropped two days on, and all is saved once it answers', async () => {
    const { sourceId, extractionId } = await extracted([BAD, LAST]);
    const endpoint = await fakeEndpoint();
    try {
      // Any other text would get through, the probe included: the 429 alone says to wait.
      endpoint.state.statusFor = (input) => (input.includes(BAD) ? 429 : null);
      const embedder = createRemoteEmbedder({
        endpoint: endpoint.url,
        model: 'test-model',
        apiKey: null,
        allowPrivate: true,
      });
      const deps: LoopDeps = { ...fx.deps, embedder: async () => embedder };
      const sent = () => endpoint.seen.map(({ body }) => body.input);
      const untouched = {
        state: 'extracted',
        waiting: [
          { text: BAD, refusedAt: undefined },
          { text: LAST, refusedAt: undefined },
        ],
      };

      await merge(deps, extractionId, t0);
      expect(sent()).toEqual([[BAD]]);
      expect(await row(extractionId)).toEqual(untouched);
      await merge(deps, extractionId, t0 + 48 * HOUR);
      expect(sent()).toEqual([[BAD], [BAD]]);
      expect(await row(extractionId)).toEqual(untouched);
      expect(await saved(sourceId)).toBe(0);
      expect(await drops(sourceId)).toEqual([]);

      endpoint.state.statusFor = null;
      await merge(deps, extractionId, t0 + 49 * HOUR);
      expect(await row(extractionId)).toEqual({ state: 'done', waiting: [] });
      expect(await saved(sourceId)).toBe(2);
      expect(await drops(sourceId)).toEqual([]);
    } finally {
      endpoint.close();
    }
  });
});
