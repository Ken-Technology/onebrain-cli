// DEV-32614: who may see what, compared for the steps that run as the loop. The rule in words: more
// keys means fewer people, and no key means everyone.
import { randomUUID } from 'node:crypto';
import { createTestDatabase } from '@onebrain/db/testing';
import { sql } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { hasSameKeys, sameKeys, seenByAll, seenByAllWith } from '../../src/access-rules/compare.ts';
import type { AccessKeys } from '../../src/index.ts';

const [pay, acme] = [randomUUID(), randomUUID()];
// a, b, sameKeys(a, b), seenByAll(a, b)
const cases: [AccessKeys, AccessKeys, boolean, boolean][] = [
  [null, null, true, true],
  [null, [], true, true],
  [[], null, true, true],
  [[pay, acme], [acme, pay], true, true],
  [[pay], [pay, pay], true, true],
  [[], [pay], false, true], // an open one, to a hidden one's readers
  [null, [pay], false, true],
  [[pay], [], false, false], // a hidden one, to everyone
  [[pay], null, false, false],
  [[pay], [pay, acme], false, true],
  [[pay, acme], [pay], false, false],
  [[pay], [acme], false, false],
];

it('compares two sets of keys, null read as empty', () => {
  for (const [a, b, same, seen] of cases) {
    expect(sameKeys(a, b), `${a} = ${b}`).toBe(same);
    expect(seenByAll(a, b), `${a} within ${b}`).toBe(seen);
  }
});

it('says the same as a condition on a column', async () => {
  const database = await createTestDatabase();
  try {
    const db = database.connect('admin');
    for (const [a, b, same, seen] of cases) {
      const column = sql`${a ? `{${a.join(',')}}` : null}::uuid[]`;
      const [row] = await db.execute<{ same: boolean; seen: boolean }>(
        sql`select ${hasSameKeys(column, b)} as same, ${seenByAllWith(column, b)} as seen`,
      );
      expect(row, `${a} and ${b}`).toEqual({ same, seen });
    }
  } finally {
    await database.drop();
  }
});
