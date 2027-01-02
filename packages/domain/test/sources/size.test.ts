import { loadEnv } from '@onebrain/core';
import type { Db } from '@onebrain/db';
import { describe, expect, it, vi } from 'vitest';
import { DomainError } from '../../src/errors.ts';
import { redact } from '../../src/redaction/index.ts';
import { createSource } from '../../src/sources/create.ts';
import type { Ctx } from '../../src/types.ts';
import { testCaller } from '../helpers.ts';

const env = { ...loadEnv({}), SOURCE_MAX_BYTES: 1000 };

/** A context with no database: the test fails if anything opens a transaction. */
function noDatabase() {
  const transaction = vi.fn(() => {
    throw new Error('no transaction expected');
  });
  const ctx = { env, db: { transaction } as unknown as Db } as unknown as Ctx;
  return { ctx, transaction };
}

const post = (ctx: Ctx, content: string, kind: 'session' | 'upload' = 'session') =>
  createSource(ctx, testCaller(), { kind, content });

describe('the cap on POST sources', () => {
  it('lets a source of exactly SOURCE_MAX_BYTES bytes through and refuses one byte more with 413 source_too_large and both sizes, before a transaction', async () => {
    const { ctx, transaction } = noDatabase();
    for (const kind of ['session', 'upload'] as const) {
      const refused = await post(ctx, 'a'.repeat(1001), kind).catch((error: unknown) => error);
      expect(refused).toBeInstanceOf(DomainError);
      expect(refused).toMatchObject({
        code: 'source_too_large',
        message: 'The source is 1001 bytes. The largest source this server stores is 1000 bytes.',
        extra: { sizeBytes: 1001, maxBytes: 1000 },
      });
    }
    expect(transaction).not.toHaveBeenCalled();
    await expect(post(ctx, 'a'.repeat(1000))).rejects.toThrow('no transaction expected');
    expect(transaction).toHaveBeenCalledTimes(1);
  });

  it('counts UTF-8 bytes as sent, before redaction, and checks the size before the other fields', async () => {
    const { ctx, transaction } = noDatabase();
    // é is two bytes in UTF-8: 501 of them are 1002 bytes.
    await expect(post(ctx, 'é'.repeat(501))).rejects.toMatchObject({
      code: 'source_too_large',
      extra: { sizeBytes: 1002, maxBytes: 1000 },
    });
    // An email address is masked to a shorter text, so as stored this source would fit.
    const email = ' someone.long.name@example.com';
    const content = 'a'.repeat(1001 - email.length) + email;
    expect(Buffer.byteLength(redact(content).text, 'utf8')).toBeLessThanOrEqual(1000);
    await expect(post(ctx, content)).rejects.toMatchObject({ code: 'source_too_large' });
    // An oversize source with a bad date is told it is too large.
    await expect(
      createSource(ctx, testCaller(), {
        kind: 'session',
        content: 'a'.repeat(1001),
        occurredAt: 'not a date',
      }),
    ).rejects.toMatchObject({ code: 'source_too_large' });
    expect(transaction).not.toHaveBeenCalled();
  });

  it('reads SOURCE_MAX_BYTES: 8,000,000 by default, from 1,000 to 8,000,000', () => {
    expect(loadEnv({}).SOURCE_MAX_BYTES).toBe(8_000_000);
    expect(loadEnv({ SOURCE_MAX_BYTES: '1000' }).SOURCE_MAX_BYTES).toBe(1000);
    expect(loadEnv({ SOURCE_MAX_BYTES: '8000000' }).SOURCE_MAX_BYTES).toBe(8_000_000);
    expect(() => loadEnv({ SOURCE_MAX_BYTES: '999' })).toThrow(/SOURCE_MAX_BYTES/);
    expect(() => loadEnv({ SOURCE_MAX_BYTES: '8000001' })).toThrow(/SOURCE_MAX_BYTES/);
  });
});
