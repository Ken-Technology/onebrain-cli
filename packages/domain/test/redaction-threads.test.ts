import type * as WorkerThreads from 'node:worker_threads';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { INLINE_MAX, redactAsync, redactionThreads } from '../src/redaction/async.ts';
import { redact } from '../src/redaction/index.ts';
import { sessionLines } from './redaction/session-text.ts';

// DEV-14302. A thread's slot was freed when its result or its error arrived, so the next text
// started a thread while the one before was still ending and giving back its memory (about 175 MB
// for an 8 MB session): `workers` capped the slots, not the threads alive. The real Worker is
// wrapped here to count the threads alive, from their start to their 'exit'.
const threads = vi.hoisted(() => ({
  alive: 0,
  most: 0,
  /** When set, the thread runs this script in place of worker.ts. */
  script: undefined as string | undefined,
}));

vi.mock('node:worker_threads', async (importOriginal) => {
  const real = await importOriginal<typeof WorkerThreads>();
  class Counted extends real.Worker {
    constructor(file: string | URL, options?: WorkerThreads.WorkerOptions) {
      super(threads.script ?? file, threads.script ? { ...options, eval: true } : options);
      threads.alive += 1;
      threads.most = Math.max(threads.most, threads.alive);
      this.once('exit', () => {
        threads.alive -= 1;
      });
    }
  }
  return { ...real, default: { ...real, Worker: Counted }, Worker: Counted };
});

const text = sessionLines(INLINE_MAX * 4);

afterEach(() => {
  threads.script = undefined;
  threads.most = 0;
});

describe('redactAsync threads', () => {
  it('never has more threads alive than `workers`, also while a finished one is still ending', async () => {
    const texts = Array.from({ length: 6 }, (_, i) => `${text}${i}`);
    const results = await Promise.all(texts.map((t) => redactAsync(t, { workers: 2 })));
    expect(threads.most).toBe(2);
    expect(results).toEqual(texts.map((t) => redact(t)));
    expect(threads.alive).toBe(0);
    expect(redactionThreads()).toMatchObject({ running: 0, waiting: 0 });
  }, 60_000);

  it('settles a thread that failed once it has ended, and only then starts the next', async () => {
    // Not a string: redact throws on the thread, which sends an 'error' and then ends.
    const failing = redactAsync({ length: INLINE_MAX + 1 } as unknown as string, { workers: 1 });
    const next = redactAsync(text, { workers: 1 });
    await expect(failing).rejects.toThrow(/toLowerCase/);
    expect(await next).toEqual(redact(text));
    expect(threads.most).toBe(1);
    expect(threads.alive).toBe(0);
    expect(redactionThreads()).toMatchObject({ running: 0, waiting: 0 });
  }, 60_000);

  it('rejects a thread that ended with no result and no error, once it has ended', async () => {
    threads.script = 'process.exit(3)';
    await expect(redactAsync(text, { workers: 1 })).rejects.toThrow(
      'The redaction thread ended with code 3',
    );
    expect(threads.alive).toBe(0);
    expect(redactionThreads()).toMatchObject({ running: 0, waiting: 0 });
  });

  it('keeps a result that arrived before the thread failed', async () => {
    threads.script = [
      "require('node:worker_threads').parentPort.postMessage({ text: 'done', found: {} });",
      "throw new Error('after the result');",
    ].join('\n');
    expect(await redactAsync(text, { workers: 1 })).toEqual({ text: 'done', found: {} });
    expect(threads.alive).toBe(0);
    expect(redactionThreads()).toMatchObject({ running: 0, waiting: 0 });
  });
});
