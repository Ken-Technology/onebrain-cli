// Web wiring, Stage 3, task 69b: POST search with tags and sensitivity finds files and skills only,
// never a memory, in the words half and in the meaning half.
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { search } from '../../src/search/search.ts';
import { basis, type Fixture, setup } from './fixture.ts';

type Input = Parameters<typeof search>[2];
type Failure = { code: string };
let fx: Fixture;

const meta = (path: string, tags: string[], sensitivity: string | null) =>
  fx.admin.execute(sql`
    insert into node_meta (node_id, workspace_id, tags, sensitivity, updated_by)
    select id, workspace_id, ${`{${tags.map((tag) => `"${tag}"`).join(',')}}`}::text[], ${sensitivity}, ${fx.a}
      from nodes where workspace_id = ${fx.kenso} and path = ${path} and deleted_at is null`);
/** kind:path of each result, sorted, for a words search of "holiday" as a@test. */
const found = async (input: Partial<Input>) =>
  (await search(fx.ctx, fx.asA, { query: 'holiday', mode: 'words', ...input } as Input)).data
    .map((result) => `${result.kind}:${result.path}`)
    .sort();
/** The meaning half alone: no word matches "zzzz", and the query embeds as basis(1). */
const byMeaning = async (input: Partial<Input>) =>
  (
    await search(
      { ...fx.ctx, embed: async () => ({ embedding: basis(1), modelId: 'fake' }) },
      fx.asA,
      { query: 'zzzz', ...input } as Input,
    )
  ).data.map((result) => `${result.kind}:${result.path}`);
const failure = async (promise: Promise<unknown>): Promise<Failure> => {
  try {
    await promise;
  } catch (error) {
    return error as Failure;
  }
  throw new Error('Expected the call to fail');
};

beforeAll(async () => {
  fx = await setup();
  await fx.file('handbook/pto.md', 'Holiday policy: twenty days a year.', { embedding: basis(1) });
  await fx.file('handbook/travel.md', 'Holiday travel needs a booking.', { embedding: basis(2) });
  await fx.file(
    'skills/holiday-helper/SKILL.md',
    '---\nname: holiday-helper\ndescription: Answers holiday questions.\n---\n# Holiday helper',
  );
  await fx.admin.execute(sql`update nodes set kind = 'skill' where path = 'skills/holiday-helper'`);
  await fx.memory('Holiday requests go to Dana', 'handbook', 'accepted');
  await meta('handbook', ['policy', 'hr'], 'confidential'); // the memory's folder carries both
  await meta('handbook/pto.md', ['hr', 'policy', 'null'], 'confidential');
  await meta('handbook/travel.md', ['policy'], 'internal');
  await meta('skills/holiday-helper/SKILL.md', ['policy'], null);
});
afterAll(() => fx?.close());

describe('POST search with tags and sensitivity', () => {
  it('finds files, the skill and the memory with no filter', async () => {
    expect(await found({})).toEqual([
      'file:handbook/pto.md',
      'file:handbook/travel.md',
      'memory:handbook',
      'skill:skills/holiday-helper/SKILL.md',
    ]);
  });

  it('needs every tag, and leaves out every memory, even one whose folder carries the tags', async () => {
    expect(await found({ tags: ['policy', 'hr'] })).toEqual(['file:handbook/pto.md']);
    expect(await found({ tags: ['policy'] })).toEqual([
      'file:handbook/pto.md',
      'file:handbook/travel.md',
      'skill:skills/holiday-helper/SKILL.md',
    ]);
    expect(await found({ tags: ['null'] })).toEqual(['file:handbook/pto.md']); // the word, not a null
    expect(await found({ kinds: ['memory'], tags: ['policy'] })).toEqual([]);
    expect(await found({ kinds: ['memory'], sensitivity: ['confidential'] })).toEqual([]);
  });

  it('takes any of the sensitivities, and combines them with tags', async () => {
    expect(await found({ sensitivity: ['internal'] })).toEqual(['file:handbook/travel.md']);
    expect(await found({ sensitivity: ['internal', 'confidential'] })).toEqual([
      'file:handbook/pto.md',
      'file:handbook/travel.md',
    ]);
    expect(await found({ tags: ['policy'], sensitivity: ['confidential'] })).toEqual([
      'file:handbook/pto.md',
    ]);
  });

  it('takes empty lists as no filter', async () => {
    expect(await found({ tags: [], sensitivity: [] })).toEqual(await found({}));
  });

  it('filters the meaning half too', async () => {
    expect(await byMeaning({})).toEqual(['file:handbook/pto.md']);
    expect(await byMeaning({ tags: ['hr'] })).toEqual(['file:handbook/pto.md']);
    expect(await byMeaning({ tags: ['ops'] })).toEqual([]);
    expect(await byMeaning({ sensitivity: ['internal'] })).toEqual([]);
  });

  it('refuses a bad tag, more than 10 tags and an unknown sensitivity', async () => {
    const eleven = Array.from({ length: 11 }, (_, i) => `t${i}`);
    for (const input of [
      { tags: ['Policy'] },
      { tags: eleven },
      { sensitivity: ['secret' as never] },
    ]) {
      expect((await failure(found(input))).code).toBe('invalid_request');
    }
  });
});
