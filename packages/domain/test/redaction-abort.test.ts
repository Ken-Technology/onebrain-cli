import { describe, expect, it } from 'vitest';
import { INLINE_MAX, redactAsync, redactionThreads } from '../src/redaction/async.ts';
import { sessionLines } from './redaction/session-text.ts';

// DEV-13721. A client that timed out and sent again left its first request in the line for a
// redaction thread, so every retry added a whole redaction: the line only grew. The request's
// signal now takes a text out of the line, or stops its thread.
const long = sessionLines(8_000_000);

/** Waits until `check` holds, or fails after 20 seconds. */
async function until(check: () => boolean): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe('redactAsync with the request signal', () => {
  it('redacts nothing for a request that is already over', async () => {
    const before = redactionThreads();
    const over = AbortSignal.abort();
    await expect(redactAsync(long, { signal: over })).rejects.toMatchObject({ name: 'AbortError' });
    await expect(redactAsync('mail ana@example.com', { signal: over })).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(redactionThreads()).toEqual(before);
  });

  it('takes a waiting text out of the line when its signal fires, and it never gets a thread', async () => {
    const started = redactionThreads().started;
    const first = redactAsync(long, { workers: 1 });
    await until(() => redactionThreads().started === started + 1);
    const client = new AbortController();
    const second = redactAsync(`${long}more`, { workers: 1, signal: client.signal });
    await until(() => redactionThreads().waiting === 1);

    client.abort();
    await expect(second).rejects.toMatchObject({ name: 'AbortError' });
    // Out of the line at once, while the first text still has the only thread.
    expect(redactionThreads()).toMatchObject({ running: 1, waiting: 0 });

    expect((await first).found.email).toBeGreaterThan(1000);
    expect(redactionThreads()).toMatchObject({ running: 0, waiting: 0, started: started + 1 });
  }, 120_000);

  it('stops a running thread when its signal fires, and frees its slot once the thread has ended', async () => {
    const started = redactionThreads().started;
    const client = new AbortController();
    const running = redactAsync(long, { workers: 1, signal: client.signal });
    await until(() => redactionThreads().started === started + 1);

    client.abort();
    // Had the thread run on, its result would have settled the promise first: it takes seconds.
    await expect(running).rejects.toMatchObject({ name: 'AbortError' });
    expect(redactionThreads()).toMatchObject({ running: 0, waiting: 0 });

    // The slot is free again: the next long text gets a thread and its result.
    const next = long.slice(0, long.lastIndexOf('\n', INLINE_MAX * 4) + 1);
    expect((await redactAsync(next, { workers: 1 })).found.email).toBeGreaterThan(0);
    expect(redactionThreads()).toMatchObject({ running: 0, started: started + 2 });
  }, 120_000);
});
