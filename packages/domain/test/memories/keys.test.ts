import { expect, it } from 'vitest';
import { memoryScope } from '../../src/memories/keys.ts';

// Every stored dedupe key and source hash was made from this string, so with no keys it must never
// change (DEV-32585).
it('names a place with no access keys as it always did', () => {
  for (const keys of [undefined, null, []]) {
    expect(memoryScope('f1', null, keys)).toBe('folder:f1');
    expect(memoryScope(null, 'p1', keys)).toBe('private:p1');
  }
  expect(memoryScope('f1', null)).toBe('folder:f1');
  expect(memoryScope(null, 'p1')).toBe('private:p1');
});

it('names a place with access keys by the set of them, in any order, apart from the plain place', () => {
  const keys = ['b', 'a'];
  expect(memoryScope('f1', null, keys)).toBe('folder:f1 keys a,b');
  expect(memoryScope('f1', null, ['a', 'b'])).toBe('folder:f1 keys a,b');
  expect(memoryScope(null, 'p1', ['a'])).toBe('private:p1 keys a');
  expect(keys).toEqual(['b', 'a']); // the caller's list is left as it was
});
