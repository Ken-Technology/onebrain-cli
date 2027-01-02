import { loadEnv } from '@onebrain/core';
import type { Db } from '@onebrain/db';
import { describe, expect, it, vi } from 'vitest';
import { DomainError } from '../../src/errors.ts';
import { putFile } from '../../src/files/put.ts';
import { assertFileSize } from '../../src/files/size.ts';
import { acceptImprovement } from '../../src/improvements/accept.ts';
import { redact } from '../../src/redaction/index.ts';
import type { Ctx } from '../../src/types.ts';
import { testCaller } from '../helpers.ts';

const env = { ...loadEnv({}), FILE_MAX_BYTES: 1000 };
const ID = '00000000-0000-4000-8000-000000000007';

/** A context with no database: the test fails if anything opens a transaction. */
function noDatabase() {
  const transaction = vi.fn(() => {
    throw new Error('no transaction expected');
  });
  const ctx = { env, db: { transaction } as unknown as Db } as unknown as Ctx;
  return { ctx, transaction };
}

/** What assertFileSize throws for this body, or null. */
function refusal(body: string): unknown {
  try {
    assertFileSize({ env }, body);
  } catch (error) {
    return error;
  }
  return null;
}

describe('assertFileSize', () => {
  it('lets a body of exactly FILE_MAX_BYTES bytes through and refuses one byte more with 413 file_too_large and both sizes', () => {
    expect(refusal('a'.repeat(1000))).toBeNull();
    const refused = refusal('a'.repeat(1001));
    expect(refused).toBeInstanceOf(DomainError);
    expect(refused).toMatchObject({
      code: 'file_too_large',
      message: 'The file is 1001 bytes. The largest file this server stores is 1000 bytes.',
      extra: { sizeBytes: 1001, maxBytes: 1000 },
    });
  });

  it('counts UTF-8 bytes, not characters', () => {
    // é is two bytes in UTF-8: 500 of them are 1000 bytes, 501 are 1002.
    expect(refusal('é'.repeat(500))).toBeNull();
    expect(refusal('é'.repeat(501))).toMatchObject({
      code: 'file_too_large',
      extra: { sizeBytes: 1002, maxBytes: 1000 },
    });
  });

  it('reads FILE_MAX_BYTES: 1,000,000 by default, from 1,000 to 8,000,000', () => {
    expect(loadEnv({}).FILE_MAX_BYTES).toBe(1_000_000);
    expect(loadEnv({ FILE_MAX_BYTES: '1000' }).FILE_MAX_BYTES).toBe(1000);
    expect(loadEnv({ FILE_MAX_BYTES: '8000000' }).FILE_MAX_BYTES).toBe(8_000_000);
    expect(() => loadEnv({ FILE_MAX_BYTES: '999' })).toThrow(/FILE_MAX_BYTES/);
    expect(() => loadEnv({ FILE_MAX_BYTES: '8000001' })).toThrow(/FILE_MAX_BYTES/);
  });
});

describe('the cap on the write paths', () => {
  it('putFile refuses an oversize body before it opens a transaction, measured as sent, before redaction', async () => {
    const { ctx, transaction } = noDatabase();
    // An email address is masked to a shorter text, so as stored this body would fit.
    const email = ' someone.long.name@example.com';
    const body = 'a'.repeat(1001 - email.length) + email;
    expect(Buffer.byteLength(body, 'utf8')).toBe(1001);
    expect(Buffer.byteLength(redact(body).text, 'utf8')).toBeLessThanOrEqual(1000);
    await expect(
      putFile(ctx, testCaller(), { path: 'me/big.md', body, baseVersion: 0 }),
    ).rejects.toMatchObject({
      code: 'file_too_large',
      extra: { sizeBytes: 1001, maxBytes: 1000 },
    });
    expect(transaction).not.toHaveBeenCalled();
    // A body at the cap goes on to the database.
    await expect(
      putFile(ctx, testCaller(), { path: 'me/ok.md', body: 'a'.repeat(1000), baseVersion: 0 }),
    ).rejects.toThrow('no transaction expected');
    expect(transaction).toHaveBeenCalledTimes(1);
  });

  it('acceptImprovement refuses an oversize edited body before it opens a transaction, and checks nothing without one', async () => {
    const { ctx, transaction } = noDatabase();
    await expect(
      acceptImprovement(ctx, testCaller(), { id: ID, body: 'a'.repeat(1001) }),
    ).rejects.toMatchObject({
      code: 'file_too_large',
      extra: { sizeBytes: 1001, maxBytes: 1000 },
    });
    expect(transaction).not.toHaveBeenCalled();
    await expect(acceptImprovement(ctx, testCaller(), { id: ID })).rejects.toThrow(
      'no transaction expected',
    );
    expect(transaction).toHaveBeenCalledTimes(1);
  });
});
