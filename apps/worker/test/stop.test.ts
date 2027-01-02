import { readFileSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { loadEnv } from '@onebrain/core';
import { afterEach, describe, expect, it } from 'vitest';
import { getEmbedder } from '../src/embed.ts';
import { createEmbedServer } from '../src/server.ts';
import { stopWorker } from '../src/stop.ts';
import { stopBeside } from '../src/wakes.ts';

// The worker's stop (DEV-35560): /embed used to close before the queue stopped, so every search
// ran without vectors for as long as a running job took to end.

let server: Server | undefined;
afterEach(() => {
  server?.closeAllConnections();
  server?.close();
});

/** /embed as startServer serves it, with the fake embedder, and the close startServer returns. */
async function embedServer() {
  const made = createEmbedServer(getEmbedder({ EMBEDDINGS: 'fake' }));
  server = made;
  await new Promise<void>((resolve) => made.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(made.address() as AddressInfo).port}/embed`;
  const embed = () =>
    fetch(url, { method: 'POST', body: JSON.stringify({ text: 'acme', kind: 'query' }) }).then(
      (response) => response.status,
      (error: { cause?: { code?: string } }) => error.cause?.code ?? 'failed',
    );
  const close = () =>
    new Promise<void>((resolve, reject) =>
      made.close((error) => (error ? reject(error) : resolve())),
    );
  return { embed, close };
}

describe('stopWorker', () => {
  it('answers /embed while the jobs end, and closes it after', async () => {
    const { embed, close } = await embedServer();
    const steps: string[] = [];
    let jobsEnded = () => {};
    let batchesEnded = () => {};
    const stopped = stopWorker({
      queue: {
        stop: () =>
          new Promise<void>((resolve) => {
            steps.push('queue.stop');
            jobsEnded = resolve;
          }),
      },
      batchesEnded: () =>
        new Promise<void>((resolve) => {
          steps.push('batchesEnded');
          batchesEnded = resolve;
        }),
      server: {
        close: () => {
          steps.push('server.close');
          return close();
        },
      },
      serverMs: 60_000,
      jobsMs: 60_000,
    });
    // A job is still running: the queue has not stopped.
    expect(await embed()).toBe(200);
    expect(steps).toEqual(['queue.stop']);
    jobsEnded();
    // The batches that were told to stop still put away what they hold.
    expect(await embed()).toBe(200);
    expect(steps).toEqual(['queue.stop', 'batchesEnded']);
    batchesEnded();
    await stopped;
    expect(steps).toEqual(['queue.stop', 'batchesEnded', 'server.close']);
    // Refused, or the connection fetch kept is gone: no answer either way.
    expect(['ECONNREFUSED', 'UND_ERR_SOCKET']).toContain(await embed());
  });

  it('does not wait longer than it was given for a server that does not close', async () => {
    const began = performance.now();
    await stopWorker({
      queue: { stop: async () => {} },
      batchesEnded: async () => {},
      server: { close: () => new Promise(() => {}) },
      serverMs: 100,
      jobsMs: 60_000,
    });
    expect(performance.now() - began).toBeGreaterThanOrEqual(90);
  });

  it('is no longer than the jobs may take, when they took all of it: /embed closes without a wait', async () => {
    // With main's script the API waits for the worker, and 0.5 s more on a stop that already
    // takes 39.6 of the container's 40 s made that deploy longer than before.
    const steps: string[] = [];
    const began = performance.now();
    await stopWorker({
      queue: { stop: () => new Promise<void>((resolve) => setTimeout(resolve, 500)) },
      batchesEnded: async () => {},
      server: {
        close: () => {
          steps.push('server.close');
          return new Promise(() => {});
        },
      },
      serverMs: 3_000,
      jobsMs: 500,
    });
    const took = performance.now() - began;
    expect(steps).toEqual(['server.close']);
    expect(took).toBeGreaterThanOrEqual(490);
    // 3.5 s when the wait for /embed comes on top.
    expect(took).toBeLessThan(3_000);
  });

  it('with 0 is the stop from before: /embed closes first, and is closed while a job ends', async () => {
    // Two servers alike. One is stopped by the three lines index.ts had on main, one by stopWorker.
    // Both have the wake webhooks beside the queue (stopBeside), as index.ts hands them over.
    async function stopped(by: (parts: Parameters<typeof stopWorker>[0]) => Promise<void>) {
      const { embed, close } = await embedServer();
      const steps: string[] = [];
      let jobsEnded = () => {};
      const stopping = new AbortController();
      stopping.signal.addEventListener('abort', () => steps.push('stopping'));
      const wakes = { stop: async () => void steps.push('wakes.stop') };
      const queue = {
        stop: () =>
          new Promise<void>((resolve) => {
            steps.push('queue.stop');
            jobsEnded = resolve;
          }),
      };
      const done = by({
        queue: { stop: () => stopBeside(wakes, queue, stopping) },
        batchesEnded: async () => {
          steps.push('batchesEnded');
        },
        server: {
          close: () => {
            steps.push('server.close');
            return close();
          },
        },
        serverMs: 0,
        jobsMs: 34_000,
      });
      await new Promise((resolve) => setTimeout(resolve, 100));
      // A job is still running.
      const whileAJobEnds = await embed();
      jobsEnded();
      await done;
      server?.closeAllConnections();
      return { steps, whileAJobEnds: whileAJobEnds === 200 ? 200 : 'no answer' };
    }
    const main = await stopped(async (parts) => {
      await parts.server.close();
      await parts.queue.stop();
      await parts.batchesEnded();
    });
    const now = await stopped(stopWorker);
    expect(main).toEqual({
      steps: ['server.close', 'stopping', 'wakes.stop', 'queue.stop', 'batchesEnded'],
      whileAJobEnds: 'no answer',
    });
    expect(now).toEqual(main);
  });

  it('gives /embed what the jobs left of their time, when that is less than its own', async () => {
    const began = performance.now();
    await stopWorker({
      queue: { stop: async () => {} },
      batchesEnded: async () => {},
      server: { close: () => new Promise(() => {}) },
      serverMs: 4_000,
      jobsMs: 300,
    });
    const took = performance.now() - began;
    expect(took).toBeGreaterThanOrEqual(290);
    expect(took).toBeLessThan(3_500);
  });
});

describe("the worker's entry file", () => {
  it('closes /embed nowhere but in stopWorker, and hands it the wake webhooks with the queue', () => {
    const source = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');
    const stop = source.slice(source.indexOf('async function shutdown('));
    const handed = /await stopWorker\(\{([\s\S]*?)\n {2}\}\);/.exec(stop)?.[1] ?? '';
    // The queue alone would leave the webhooks calling: stop-process.test.ts shows what that does.
    expect(handed).toContain('queue: { stop: () => stopBeside(wakes, queue, stopping) },');
    expect(handed).toMatch(/^\s*server,$/m);
    expect(stop.indexOf('await stopWorker(')).toBeLessThan(stop.indexOf('closeDb(deps.db)'));
    expect(source).not.toMatch(/server\.close\(|queue\.stop\(/);
    // The stop as a whole: the jobs' 34 s, as on main, and /embed's wait inside them.
    expect(stop).toMatch(/jobsMs: QUEUE_MS \+ STOPPED_MS,/);
    // The setting: 500 unless set, never more, and 0 is the stop from before.
    expect(stop).toMatch(/serverMs: env\.WORKER_EMBED_DRAIN_MS,/);
    expect(loadEnv({}).WORKER_EMBED_DRAIN_MS).toBe(500);
    expect(loadEnv({ WORKER_EMBED_DRAIN_MS: '0' }).WORKER_EMBED_DRAIN_MS).toBe(0);
    expect(() => loadEnv({ WORKER_EMBED_DRAIN_MS: '501' })).toThrow(/WORKER_EMBED_DRAIN_MS/);
    expect(() => loadEnv({ WORKER_EMBED_DRAIN_MS: '-1' })).toThrow(/WORKER_EMBED_DRAIN_MS/);
    expect(source).toMatch(/const QUEUE_MS = 30_000;/);
    expect(source).toMatch(/const STOPPED_MS = 4_000;/);
  });
});
