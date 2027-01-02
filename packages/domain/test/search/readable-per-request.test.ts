import { withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { filters, fullText } from '../../src/search/query.ts';
import { search } from '../../src/search/search.ts';
import { type Fixture, setup } from './fixture.ts';

let fx: Fixture;
beforeAll(async () => {
  fx = await setup();
  await fx.file('notes/acme.md', 'Acme renewal terms.');
});
afterAll(() => fx?.close());

const setting = sql`select current_setting('app.readable_per_request', true) as value`;

describe('the readable set once per request', () => {
  it('is asked for by fullText, for the rest of its transaction only', async () => {
    const inside = await withPrincipal(fx.ctx.db, fx.asA, async (tx) => {
      await fullText(tx, 'acme', filters(['file', 'skill', 'memory'], null, null));
      return (await tx.execute<{ value: string | null }>(setting))[0]?.value;
    });
    expect(inside).toBe('on');
    const next = await withPrincipal(
      fx.ctx.db,
      fx.asA,
      async (tx) => (await tx.execute<{ value: string | null }>(setting))[0]?.value ?? '',
    );
    expect(next).not.toBe('on');
  });

  it('leaves what search finds as it was', async () => {
    const result = await search({ ...fx.ctx, embed: async () => null }, fx.asA, {
      query: 'acme renewal',
    });
    expect(result.data.map((item) => item.path)).toEqual(['notes/acme.md']);
  });
});
