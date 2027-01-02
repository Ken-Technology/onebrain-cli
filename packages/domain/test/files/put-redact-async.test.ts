import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { decryptField } from '../../src/crypto/index.ts';
import { putFile } from '../../src/files/put.ts';
import { INLINE_MAX } from '../../src/redaction/async.ts';
import { redact } from '../../src/redaction/index.ts';
import { type Fixture, setup } from '../improvements/fixture.ts';
import { sessionLines } from '../redaction/session-text.ts';

// Hardening 36: putFile redacted the body on the event loop, about half a second for a 1 MB file
// (hardening 28's report). It now calls redactAsync (redaction/async.ts), which redacts a long
// text on a worker thread with the same function, as createSource does since hardening 28.

// The length of every text redacted on this thread. The worker thread loads its own copy of the
// module, so a text it redacts is not recorded here.
const { onThisThread } = vi.hoisted(() => ({ onThisThread: [] as number[] }));
vi.mock('../../src/redaction/index.ts', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/redaction/index.ts')>();
  return {
    ...real,
    redact: (text: string) => {
      onThisThread.push(text.length);
      return real.redact(text);
    },
  };
});

/** Starts a timer that fires every 5 ms; stop() gives the most it was ever late, in ms. */
function watchEventLoop(): { stop: () => number } {
  let worst = 0;
  let last = performance.now();
  const timer = setInterval(() => {
    const now = performance.now();
    worst = Math.max(worst, now - last - 5);
    last = now;
  }, 5);
  return {
    stop: () => {
      clearInterval(timer);
      return worst;
    },
  };
}

let fx: Fixture;
beforeAll(async () => {
  fx = await setup();
}, 60_000);
afterAll(() => fx?.close());

describe('writing a file of 1 MB', () => {
  it('stores what redact gives, and redacts it off the event loop', async () => {
    const body = sessionLines(1_000_000); // FILE_MAX_BYTES by default
    expect(Buffer.byteLength(body, 'utf8')).toBeGreaterThan(900_000);
    expect(Buffer.byteLength(body, 'utf8')).toBeLessThanOrEqual(1_000_000);
    const expected = redact(body);
    expect(expected.found.email).toBeGreaterThan(100);

    onThisThread.length = 0;
    const watch = watchEventLoop();
    const file = await putFile(fx.ctx, fx.asA, { path: 'big/session.md', body, baseVersion: 0 });
    const worst = watch.stop();
    console.log(`writing a 1 MB file held the event loop for at most ${Math.round(worst)} ms`);
    if (!('version' in file)) throw new Error('A person writes, nothing is proposed');

    // Nothing longer than the inline limit was redacted on this thread.
    expect(Math.max(0, ...onThisThread)).toBeLessThanOrEqual(INLINE_MAX);
    expect(file.body === expected.text).toBe(true);
    const [row] = await fx.admin.execute<{ id: string; body_enc: Buffer }>(
      sql`select v.id, v.body_enc from file_versions v join nodes n on n.id = v.node_id
           where n.path = 'big/session.md' and v.version = 1`,
    );
    const stored = await fx.admin.transaction((tx) =>
      decryptField(
        tx,
        fx.ctx,
        fx.kenso,
        'file_versions.body_enc',
        row?.id as string,
        row?.body_enc as Buffer,
      ),
    );
    expect(stored === expected.text).toBe(true);
    const [event] = await fx.admin.execute<{ detail: { redacted: unknown } }>(
      sql`select detail from audit_events where action = 'file.write' and resource_id = ${file.id}`,
    );
    expect(event?.detail.redacted).toEqual(expected.found);
    // Redacting on the event loop held it for about half a second. Off it, the longest block is
    // hashing and encrypting the body; the bound leaves room for a loaded machine that does not
    // run the process for a while, which the timer counts too.
    expect(worst).toBeLessThan(1000);
  }, 120_000);
});
