import { Worker } from 'node:worker_threads';
import { type Redacted, type RedactRules, redact } from './index.ts';

/** A text up to this many characters is redacted on the calling thread, in tens of milliseconds. */
export const INLINE_MAX = 50_000;

/** REDACTION_WORKERS (core/src/env.ts), which the API and the worker pass. */
export const DEFAULT_WORKERS = 2;

export type RedactOptions = RedactRules & {
  /** The request's signal: once it fires the text is not redacted, and its thread is stopped. */
  signal?: AbortSignal;
  /** At most this many threads are alive at once in the process; more texts wait for one. */
  workers?: number;
};

/**
 * redact on a worker thread for a text over INLINE_MAX: an 8 MB session takes about 4 seconds, in which the
 * calling thread would answer nobody. Each thread holds up to about 175 MB at its peak, so `workers` caps the
 * memory: a slot is free only once its thread has ended.
 *
 * A `signal` that fires while waiting leaves the line, one that fires while running stops the thread; both
 * throw AbortError. Without that, every client retry after a timeout added a whole redaction to the line.
 */
export async function redactAsync(text: string, options: RedactOptions = {}): Promise<Redacted> {
  const { signal, workers = DEFAULT_WORKERS, toolOutput } = options;
  const rules: RedactRules = { toolOutput };
  if (signal?.aborted) throw aborted();
  if (text.length <= INLINE_MAX) return redact(text, rules);
  await acquire(workers, signal);
  try {
    return await onThread(text, rules, signal);
  } finally {
    release();
  }
}

/**
 * Settles only once the thread has ended, however it ended, so the slot is freed when its memory is given
 * back: the result arrives while the thread still holds it.
 */
function onThread(
  text: string,
  rules: RedactRules,
  signal: AbortSignal | undefined,
): Promise<Redacted> {
  return new Promise<Redacted>((resolve, reject) => {
    // The slot may have been handed over in the same turn the signal fired.
    if (signal?.aborted) {
      reject(aborted());
      return;
    }
    const worker = new Worker(new URL('./worker.ts', import.meta.url), {
      workerData: { text, rules } satisfies ThreadInput,
    });
    started += 1;
    const stop = () => void worker.terminate();
    signal?.addEventListener('abort', stop, { once: true });
    let result: { value: Redacted } | undefined;
    let failure: { error: unknown } | undefined;
    worker.once('message', (value: Redacted) => {
      result = { value };
    });
    // `on`: a second 'error' with no listener would throw in this process.
    worker.on('error', (error) => {
      failure ??= { error };
    });
    worker.once('exit', (code) => {
      signal?.removeEventListener('abort', stop);
      if (result) resolve(result.value);
      else if (signal?.aborted) reject(aborted());
      else if (failure) reject(failure.error);
      else reject(new Error(`The redaction thread ended with code ${code}`));
    });
  });
}

/** What a thread gets: the text and the rules redact takes for it (worker.ts). */
export type ThreadInput = { text: string; rules: RedactRules };

function aborted(): DOMException {
  return new DOMException('The request ended before its text was redacted', 'AbortError');
}

let running = 0;
let started = 0;
const waiting: (() => void)[] = [];

/** The slots taken, the texts in line for one, and the threads started since the process began. */
export function redactionThreads(): { running: number; waiting: number; started: number } {
  return { running, waiting: waiting.length, started };
}

function acquire(workers: number, signal: AbortSignal | undefined): Promise<void> {
  if (running < workers) {
    running += 1;
    return Promise.resolve();
  }
  // release hands its place straight to the first in line, so the count stays the same.
  return new Promise<void>((resolve, reject) => {
    const leave = () => {
      const at = waiting.indexOf(take);
      if (at !== -1) waiting.splice(at, 1);
      reject(aborted());
    };
    const take = () => {
      signal?.removeEventListener('abort', leave);
      resolve();
    };
    signal?.addEventListener('abort', leave, { once: true });
    waiting.push(take);
  });
}

function release(): void {
  const next = waiting.shift();
  if (next) next();
  else running -= 1;
}
