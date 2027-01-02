// apps/api/test/acceptance/markers.ts: an acceptance file finds a marker again only if the masking
// leaves it alone and chunks.search holds it as one whole word.
import { createTestDatabase } from '@onebrain/db/testing';
import { redact } from '@onebrain/domain';
import { describe, expect, it } from 'vitest';
import { marker } from './acceptance/markers.ts';

const markers = Array.from({ length: 10_000 }, marker);

describe('acceptance markers', () => {
  it('hold no digit, and the masking leaves them alone', () => {
    expect(markers.filter((m) => /\d/.test(m))).toEqual([]);
    const text = markers.map((m) => `Acme renewal terms ${m}.`).join('\n');
    expect(redact(text).text).toBe(text);
  });

  it("are each one word that Postgres's english configuration keeps whole", async () => {
    const database = await createTestDatabase();
    try {
      const sql = database.connect('admin').$client;
      const changed = await sql`select m from unnest(${markers}::text[]) m
        where tsvector_to_array(to_tsvector('english', m)) <> array[m]`;
      expect(changed.map((row) => row.m)).toEqual([]);
    } finally {
      await database.drop();
    }
  });
});
