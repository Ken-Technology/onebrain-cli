import { describe, expect, it } from 'vitest';
import { DomainError } from '../../src/errors.ts';
import {
  GUARD_BURST_EVENTS,
  GUARD_WINDOW_MINUTES,
  isLargeDeletion,
  keptPercent,
  LARGE_DELETION_KEEP_PERCENT,
  LARGE_DELETION_MIN_BYTES,
  largeDeletionError,
} from '../../src/files/guard.ts';

const a = (bytes: number) => 'a'.repeat(bytes);

describe('isLargeDeletion', () => {
  it('is true when the old body has 1,000 bytes or more and the new one keeps fewer than 20% of them', () => {
    expect(isLargeDeletion(a(2000), a(100))).toBe(true);
    expect(isLargeDeletion(a(13200), a(800))).toBe(true);
    expect(isLargeDeletion(a(1000), a(199))).toBe(true);
    expect(isLargeDeletion(a(1000), '')).toBe(true);
  });

  it('is false for an edit that keeps 20% or more, for a stub under 1,000 bytes, and for a new file', () => {
    expect(isLargeDeletion(a(1000), a(200))).toBe(false); // exactly 20% kept
    expect(isLargeDeletion(a(2000), a(1900))).toBe(false);
    expect(isLargeDeletion(a(2000), a(5000))).toBe(false);
    expect(isLargeDeletion(a(999), '')).toBe(false);
    expect(isLargeDeletion('', a(10))).toBe(false);
  });

  it('counts UTF-8 bytes, not characters', () => {
    const old = 'é'.repeat(500); // 1,000 bytes in 500 characters
    expect(isLargeDeletion(old, 'é'.repeat(99))).toBe(true); // 198 bytes
    expect(isLargeDeletion(old, 'é'.repeat(100))).toBe(false); // 200 bytes
    expect(isLargeDeletion('é'.repeat(499), '')).toBe(false); // 998 bytes: a stub
  });
});

describe('the messages and the four numbers', () => {
  it('keeps the four numbers', () => {
    expect([
      LARGE_DELETION_MIN_BYTES,
      LARGE_DELETION_KEEP_PERCENT,
      GUARD_BURST_EVENTS,
      GUARD_WINDOW_MINUTES,
    ]).toEqual([1000, 20, 50, 10]);
  });

  it('names the share kept, rounded down, the path and the bytes on a large_deletion error', () => {
    expect(keptPercent({ oldBytes: 13200, newBytes: 800 })).toBe(6);
    expect(keptPercent({ oldBytes: 1000, newBytes: 199 })).toBe(19);
    expect(keptPercent({ oldBytes: 2000, newBytes: 0 })).toBe(0);
    const error = largeDeletionError('handbook/one.md', { oldBytes: 2000, newBytes: 100 });
    expect(error).toBeInstanceOf(DomainError);
    expect(error).toMatchObject({
      code: 'large_deletion',
      message:
        'This change would keep 5% of handbook/one.md (100 of 2000 bytes). A write by an agent or through MCP cannot remove most of a file: change only the parts that are wrong.',
      extra: { path: 'handbook/one.md', keptPercent: 5 },
    });
  });
});
