// Cloud task 03 (DEV-20381): the summary's shape and a transcript's store key.
import { expect, it } from 'vitest';
import { sourceSummarySchema, transcriptKey } from '../../src/index.ts';

it('names a transcript object <workspace id>/<content_blob>', () => {
  expect(transcriptKey('w1', 'b1')).toBe('w1/b1');
});

it('takes a title, a text and at most 50 refs, and nothing else', () => {
  const ok = { title: 'Cloud', text: 'Moved the store.', refs: ['apps/api/src/app.ts', 'DEV-1'] };
  expect(sourceSummarySchema.parse(ok)).toEqual(ok);
  for (const bad of [
    { ...ok, title: '' },
    { ...ok, title: 'x'.repeat(201) },
    { ...ok, text: 'x'.repeat(1501) },
    { ...ok, refs: Array.from({ length: 51 }, (_, i) => `r${i}`) },
    { ...ok, refs: ['x'.repeat(301)] },
    { ...ok, extra: true },
  ]) {
    expect(sourceSummarySchema.safeParse(bad).success).toBe(false);
  }
});
