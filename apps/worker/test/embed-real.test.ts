import { monitorEventLoopDelay } from 'node:perf_hooks';
import { describe, expect, it } from 'vitest';
import { getEmbedder, MODEL_ID } from '../src/embed.ts';

const cosine = (a: number[], b: number[]) => a.reduce((sum, v, i) => sum + v * (b[i] ?? 0), 0);

// Skipped unless asked for (ONEBRAIN_REAL_MODEL_TEST=1): the first run downloads the model.
// EMBED_THREADS as the server's default: without it the runtime takes every CPU of the host.
describe.skipIf(process.env.ONEBRAIN_REAL_MODEL_TEST !== '1')('the real embedding model', () => {
  const embedder = getEmbedder({ EMBEDDINGS: 'local', EMBED_THREADS: 3 });

  it('gives normalized 1,024-dimension vectors that rank the right passage first', {
    timeout: 900_000,
  }, async () => {
    expect(embedder.modelId).toBe(MODEL_ID);
    const query = await embedder.embed('acme pricing tier', 'query');
    const right = await embedder.embed(
      'Acme\n\nRenewal is in March. Pricing tier: Growth.',
      'document',
    );
    const wrong = await embedder.embed('The office plants need water on Fridays.', 'document');
    expect(query).toHaveLength(1024);
    expect(Math.hypot(...query)).toBeCloseTo(1, 2);
    expect(cosine(query, right)).toBeGreaterThan(cosine(query, wrong));
    expect(cosine(query, right)).toBeGreaterThan(0.3);
  });

  it('leaves the event loop free while 20 documents embed', { timeout: 300_000 }, async () => {
    await embedder.warm();
    const text = (i: number) =>
      `Note ${i}\n\n${'Acme renewal is in March, on the Growth tier, with a pilot first. '.repeat(8)}`;
    const delay = monitorEventLoopDelay({ resolution: 5 });
    delay.enable();
    const started = performance.now();
    await Promise.all(Array.from({ length: 20 }, (_, i) => embedder.embed(text(i), 'document')));
    const took = performance.now() - started;
    delay.disable();
    const worst = delay.max / 1e6;
    console.log(
      `20 documents took ${Math.round(took)} ms; the event loop was held for at most ${Math.round(worst)} ms`,
    );
    // Each inference is native work (about 170 ms): on the event loop, the longest
    // block would be one whole inference or more. Against the run's own pace, so that a loaded
    // machine, which slows both, does not fail it.
    expect(worst).toBeLessThan(took / 20 / 2);
  });
});
