import { createTestDatabase } from '@onebrain/db/testing';
import { expect, it } from 'vitest';
import { countText, EXACT_BELOW, memoriesText } from '../src/count.ts';

it('says "roughly" from where the database begins to estimate, and only then', async () => {
  const database = await createTestDatabase();
  try {
    const [row] = await database.connect('admin').$client`select exact_below() as n`;
    expect(EXACT_BELOW).toBe(row?.n);
  } finally {
    await database.drop();
  }
  expect(countText(EXACT_BELOW - 1)).toBe('999');
  expect(countText(EXACT_BELOW)).toBe('roughly 1,000');
});

it('shows two digits of an estimate, and every one of a number that was counted', () => {
  expect(memoriesText(1)).toBe('1 memory');
  expect(memoriesText(340)).toBe('340 memories');
  expect(memoriesText(19_043)).toBe('roughly 19,000 memories');
  expect(memoriesText(1_249_000)).toBe('roughly 1,200,000 memories');
  // A small part of an estimate is one too, and a big number may have been counted.
  expect(memoriesText(343, true)).toBe('roughly 340 memories');
  expect(memoriesText(19_043, false)).toBe('19,043 memories');
});
