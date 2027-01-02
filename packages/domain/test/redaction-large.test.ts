import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { decryptField } from '../src/crypto/index.ts';
import { INLINE_MAX, redactAsync } from '../src/redaction/async.ts';
import { redact } from '../src/redaction/index.ts';
import { createSource } from '../src/sources/create.ts';
import { type Fixture, setup } from './improvements/fixture.ts';
import { sessionLines } from './redaction/session-text.ts';

// Hardening 28, part C. redact takes seconds on an 8 MB source, and createSource ran it on the
// event loop, so the API answered nobody meanwhile. redactAsync runs the same redact on a worker
// thread for a long text: the result is the same, and the loop stays free.
const SOURCE_BYTES = 8_000_000;
const jsonLines = sessionLines(SOURCE_BYTES);
// The records' messages as a person reads them (real line breaks, no escapes), repeated to 8 MB.
const messages = jsonLines
  .trimEnd()
  .split('\n')
  .map((line) => `${JSON.parse(line).message.content}\n`)
  .join('');
const plainText = messages.repeat(3).slice(0, messages.repeat(3).lastIndexOf('\n', 7_700_000) + 1);
// One line of 8 MB with no line break: the records side by side.
const oneLine = jsonLines.trimEnd().replaceAll('\n', ' ');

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

describe('redactAsync', () => {
  it.each([
    ['JSON lines', jsonLines],
    ['plain text', plainText],
    ['one line of 8 MB with no line break', oneLine],
  ])(
    'gives what redact gives, text and counts, on %s',
    async (_name, text) => {
      expect(Buffer.byteLength(text, 'utf8')).toBeGreaterThan(SOURCE_BYTES * 0.9);
      expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(SOURCE_BYTES);
      const expected = redact(text);
      expect(expected.found.email).toBeGreaterThan(1000);
      const got = await redactAsync(text);
      expect(got.found).toEqual(expected.found);
      expect(got.text === expected.text).toBe(true);
    },
    300_000,
  );

  it('redacts a short text on the calling thread and a long one on a worker, the same way', async () => {
    const short = jsonLines.slice(0, jsonLines.lastIndexOf('\n', INLINE_MAX) + 1);
    const long = jsonLines.slice(0, jsonLines.lastIndexOf('\n', INLINE_MAX * 2) + 1);
    expect(short.length).toBeLessThanOrEqual(INLINE_MAX);
    expect(long.length).toBeGreaterThan(INLINE_MAX);
    expect(await redactAsync(short)).toEqual(redact(short));
    expect(await redactAsync(long)).toEqual(redact(long));
    // More long texts at once than there are worker threads: each gets its own result.
    const texts = [1, 2, 3, 4, 5].map((n) => `${long}mail n${n}@example.com\n`);
    const results = await Promise.all(texts.map((text) => redactAsync(text)));
    expect(results).toEqual(texts.map((text) => redact(text)));
  }, 120_000);
});

describe('creating a source of 8 MB', () => {
  let fx: Fixture;
  beforeAll(async () => {
    fx = await setup();
  });
  afterAll(() => fx?.close());

  it('stores what redact gives, and never holds the event loop for long', async () => {
    // A source is masked with the tool-output rules too (DEV-14127).
    const expected = redact(jsonLines, { toolOutput: true });
    const watch = watchEventLoop();
    const source = await createSource(fx.ctx, fx.asA, { kind: 'upload', content: jsonLines });
    const worst = watch.stop();
    console.log(`creating an 8 MB source held the event loop for at most ${Math.round(worst)} ms`);

    const [row] = await fx.admin.execute<{ content_enc: Buffer }>(
      sql`select content_enc from source_items where id = ${source.id}`,
    );
    const stored = await fx.admin.transaction((tx) =>
      decryptField(
        tx,
        fx.ctx,
        fx.kenso,
        'source_items.content_enc',
        source.id,
        row?.content_enc as Buffer,
      ),
    );
    expect(stored === expected.text).toBe(true);
    const [event] = await fx.admin.execute<{ detail: { redacted: unknown } }>(
      sql`select detail from audit_events where action = 'source.create' and resource_id = ${source.id}`,
    );
    expect(event?.detail.redacted).toEqual(expected.found);
    // Redacting on the event loop held it for seconds (4.3 s on a loaded machine). Off it, the
    // longest block is hashing and encrypting the text, tens of ms; the bound leaves room for a
    // loaded machine that does not run the process for a while, which the timer counts too.
    expect(worst).toBeLessThan(1000);
  }, 300_000);
});
