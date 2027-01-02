// DEV-33138: a search ends when its caller leaves, and keeps nothing. A verdict sent with it is about an
// earlier result: written is written, so it stays, whether the caller waits, leaves or had already left.
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { search } from '../../src/search/search.ts';
import type { Feedback } from '../../src/types.ts';
import { type Fixture, setup } from './fixture.ts';

let fx: Fixture;
beforeAll(async () => {
  fx = await setup();
});
afterAll(() => fx?.close());

/** What is stored of one memory's use, and how many searches the audit log holds. */
async function written(id: string): Promise<{ events: string[]; searches: number }> {
  const [row] = await fx.admin.execute<{ events: string[]; searches: number }>(sql`
    select coalesce((select array_agg(event order by event) from usage_events where item_id = ${id}), '{}') as events,
           (select count(*)::int from audit_events where action = 'search') as searches`);
  return row as { events: string[]; searches: number };
}

/** A search with a verdict on `id`; `embedding` runs while it waits for the prompt's vector. */
const searching = (id: string, signal: AbortSignal | undefined, embedding: () => void) =>
  search(
    {
      ...fx.ctx,
      embed: async () => {
        embedding();
        await new Promise((resolve) => setTimeout(resolve, 50));
        return null;
      },
    },
    { ...fx.asA, via: 'mcp' },
    {
      query: 'acme',
      feedback: { kind: 'memory', id, verdict: 'wrong' },
      ...(signal ? { signal } : {}),
    },
  );

it('is kept with a search whose caller waits for it', async () => {
  const id = await fx.memory('Acme renews in March', null, 'accepted');
  const before = await written(id);
  await searching(id, undefined, () => {});
  expect(await written(id)).toEqual({
    events: ['feedback_wrong', 'shown'],
    searches: before.searches + 1,
  });
});

it('is kept when the caller leaves in the middle, and nothing of the search is', async () => {
  const id = await fx.memory('Acme renews in April', null, 'accepted');
  const before = await written(id);
  const gone = new AbortController();
  const work = searching(id, gone.signal, () => gone.abort());
  await expect(work).rejects.toMatchObject({ name: 'AbortError' });
  expect(await written(id)).toEqual({ events: ['feedback_wrong'], searches: before.searches });
});

it('is kept when the caller had left before the search began', async () => {
  const id = await fx.memory('Acme renews in May', null, 'accepted');
  const work = searching(id, AbortSignal.abort(), () => {});
  await expect(work).rejects.toMatchObject({ name: 'AbortError' });
  expect((await written(id)).events).toEqual(['feedback_wrong']);
});

it('on what the caller may not read is refused, and no search runs', async () => {
  const before = await written(crypto.randomUUID());
  const feedback: Feedback = { kind: 'memory', id: crypto.randomUUID(), verdict: 'wrong' };
  const refused = search(fx.ctx, { ...fx.asA, via: 'mcp' }, { query: 'acme', feedback });
  await expect(refused).rejects.toMatchObject({ code: 'not_found' });
  expect((await written(feedback.id)).searches).toBe(before.searches);
});

// DEV-35567: the MCP server's hit of a file has no id, so a verdict names the file by its path.
it('on a file by its path, as a hit names it, is the verdict on that file', async () => {
  await fx.file('clients/acme/verdict.md', 'Acme renews in June');
  const [node] = await fx.admin.execute<{ id: string }>(
    sql`select id from nodes where path = 'clients/acme/verdict.md'`,
  );
  const id = (node as { id: string }).id;
  const by = (path: string) =>
    search(
      fx.ctx,
      { ...fx.asA, via: 'mcp' },
      { query: 'acme', feedback: { kind: 'file', path, verdict: 'not_relevant' } },
    );
  await by('clients/acme/verdict.md');
  expect((await written(id)).events).toContain('feedback_not_relevant');
  // With the parts a hit prints after the path, too.
  await fx.admin.execute(sql`delete from usage_events where item_id = ${id}`);
  await by('clients/acme/verdict.md:1+3-4');
  expect((await written(id)).events).toContain('feedback_not_relevant');
  // No such file: refused as a missing one, and no search runs.
  const before = await written(id);
  await expect(by('clients/acme/nothing.md')).rejects.toMatchObject({ code: 'not_found' });
  expect((await written(id)).searches).toBe(before.searches);
});
