// DEV-34462: a plain search reads evidence and citations only for the candidates that can still be
// among the results it shows, and shows what it showed when it read them for all. On real rows with
// random evidence, citations, use and links; test/salience/limits.test.ts does it with random factors.
import { randomUUID } from 'node:crypto';
import { withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { type RankOptions, rankResults } from '../../src/salience/rank.ts';
import { search } from '../../src/search/search.ts';
import type { Ranked, SearchResult } from '../../src/types.ts';
import { numbers, oneOf } from '../helpers.ts';
import { basis, type Fixture, setup } from './fixture.ts';

let fx: Fixture;
/** Every item a list of candidates may hold, with one that is gone and one of somebody else. */
const items: { id: string; kind: Ranked['kind'] }[] = [];
const hiddenMemories: string[] = [];
/** Files made 100 days ago; the others are of today. Only a set reverifyDays makes them overdue. */
let oldFiles: string[] = [];

const MEMORIES = 80;
const random = numbers(34462);
const some = (share: number) => random() < share;

beforeAll(async () => {
  fx = await setup();
  const nodeId = async (path: string) =>
    (
      await fx.admin.execute<{ id: string }>(
        sql`select id from nodes where workspace_id = ${fx.kenso} and path = ${path}`,
      )
    )[0]?.id as string;
  const use = (kind: string, id: string) =>
    fx.admin.execute(sql`
      insert into item_usage (workspace_id, item_kind, item_id, reads, acted_ok, acted_failed, reach,
                              wrong_principals, last_used_at)
      values (${fx.kenso}, ${kind}, ${id}, ${oneOf(random, [0, 1, 3, 6])}, ${oneOf(random, [0, 0, 1, 3])},
              ${oneOf(random, [0, 0, 0, 1])}, ${oneOf(random, [0, 1, 3, 6])},
              ${some(0.15) ? `{${fx.a}}` : '{}'}::uuid[],
              now() - make_interval(days => ${Math.floor(random() * 90)}::int))`);

  const files: string[] = [];
  for (let i = 0; i < 10; i += 1) {
    const path = `notes/renewal-${i}.md`;
    await fx.file(path, `Renewal ${'price '.repeat(1 + (i % 4))}of customer ${i}`);
    files.push(await nodeId(path));
  }
  oldFiles = files.filter((_, i) => i % 2 === 0);
  await fx.admin.execute(sql`
    update nodes set created_at = now() - interval '100 days'
     where id = any(${`{${oldFiles.join(',')}}`}::uuid[])`);
  await fx.file(
    'skills/renewal/SKILL.md',
    '---\nname: renewal\ndescription: How a renewal goes.\n---\n# Renewal\nAsk first.',
  );
  await fx.admin.execute(sql`update nodes set kind = 'skill' where path = 'skills/renewal'`);
  const skill = await nodeId('skills/renewal/SKILL.md');
  for (const id of files) {
    if (some(0.5)) await use('file', id);
    items.push({ id, kind: 'file' });
  }
  await use('skill', skill);
  items.push({ id: skill, kind: 'skill' });

  // Four files that a change was applied to, and one whose change was taken back.
  const changes: { node: string; id: string }[] = [];
  for (const [i, node] of files.slice(0, 5).entries()) {
    const [row] = await fx.admin.execute<{ id: string }>(sql`
      insert into improvements (workspace_id, node_id, base_version, title_enc, why_enc, new_body_enc,
                                status, proposed_by, reverted_at)
      values (${fx.kenso}, ${node}, 1, '\\x00'::bytea, '\\x00'::bytea, '\\x00'::bytea, 'accepted',
              ${fx.a}, ${i === 4 ? sql`now()` : null})
      returning id`);
    changes.push({ node, id: row?.id as string });
  }
  const sources: string[] = [];
  for (let i = 0; i < 6; i += 1) sources.push(await fx.sourceItem('session', `call-${i}`));

  const memories: string[] = [];
  for (let i = 0; i < MEMORIES; i += 1) {
    const words = `${'renewal '.repeat(1 + (i % 3))}${'price '.repeat(i % 5)}customer ${i}`;
    const own = some(0.6) ? { sourceItemId: oneOf(random, sources) } : {};
    const id = await fx.memory(words, some(0.7) ? 'notes' : null, 'accepted', own);
    memories.push(id);
    items.push({ id, kind: 'memory' });
    const verify = oneOf(random, [null, null, 'supported', 'supported', 'unsupported', 'capped']);
    await fx.admin.execute(sql`
      update memories set source_tier = ${oneOf(random, [null, 1, 2, 3, 3, 4, 4, 5, 6])},
                          kind = ${oneOf(random, [null, 'decision', 'fact'])},
                          status = ${oneOf(random, ['accepted', 'unreviewed'])},
                          verify_state = ${verify},
                          verifier_confidence = ${verify === 'supported' ? 0.9 : null},
                          created_at = now() - make_interval(days => ${Math.floor(random() * 200)}::int)
       where id = ${id}`);
    if (some(0.4)) await use('memory', id);
    for (const source of sources) {
      if (!some(0.2)) continue;
      await fx.admin.execute(sql`
        insert into memory_evidence (workspace_id, memory_id, source_item_id, quote_enc, person_turn)
        values (${fx.kenso}, ${id}, ${source}, '\\x00'::bytea, ${some(0.3)})`);
    }
    for (const change of changes) {
      if (!some(0.15)) continue;
      await fx.admin.execute(sql`
        insert into memory_targets (workspace_id, memory_id, node_id, state, improvement_id, score)
        values (${fx.kenso}, ${id}, ${change.node}, 'cited', ${change.id}, 0.8)`);
    }
  }
  for (let i = 0; i + 1 < MEMORIES; i += 9) {
    const [one, other] = [memories[i] as string, memories[i + 1] as string].sort();
    await fx.admin.execute(sql`
      insert into memory_links (workspace_id, memory_id, other_id, type, created_by)
      values (${fx.kenso}, ${one as string}, ${other as string}, 'contradicts', ${fx.a})`);
  }
  // Strong, and private to somebody else: neither read may let them take a place.
  const [row] = await fx.admin.execute<{ id: string }>(sql`
    insert into principals (kind, display_name, email) values ('user', 'b@test', 'b@test') returning id`);
  const hidden = row?.id as string;
  for (let i = 0; i < 6; i += 1) {
    const id = await fx.memory(`renewal hidden ${i}`, null, 'accepted');
    await fx.admin.execute(sql`
      update memories set owner_principal_id = ${hidden}, source_tier = 1 where id = ${id}`);
    await fx.admin.execute(
      sql`update chunks set owner_principal_id = ${hidden} where owner_id = ${id}`,
    );
    hiddenMemories.push(id);
    items.push({ id, kind: 'memory' });
  }
  items.push({ id: randomUUID(), kind: 'memory' }, { id: randomUUID(), kind: 'file' });
});
afterAll(() => fx?.close());

const byScore = (a: Ranked, b: Ranked) =>
  b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
const FLOORS = [undefined, undefined, 0, 0.3, 0.5, 0.55, 0.6, 0.65, 0.75];
const flooredAt = (minConfidence: number | undefined) =>
  minConfidence === undefined ? {} : { minConfidence };

describe('a plain search that shows fewer than it found', () => {
  it('ranks the shown ones as when it read the evidence of all, for any limit and floor', async () => {
    const now = new Date();
    let fewer = 0;
    await withPrincipal(fx.ctx.db, fx.asA, async (tx) => {
      const rank = (list: Ranked[], options: RankOptions) =>
        rankResults(tx, fx.asA, list, options).then((ranked) => ranked.sort(byScore));
      for (let round = 0; round < 60; round += 1) {
        const share = 0.1 + random() * 0.9;
        const list = items
          .filter(() => some(share))
          .map(({ id, kind }) => ({
            id,
            kind,
            score: 1 / (61 + Math.floor(random() * 60)) + (some(0.5) ? 1 / 70 : 0),
            accepted: true,
          }));
        const options = {
          now,
          ...flooredAt(oneOf(random, FLOORS)),
          ...(round % 2 === 0 ? {} : { reverifyDays: 90 }),
        };
        const all = await rank(list, options);
        for (const limit of [1, 10, 1 + Math.floor(random() * 50)]) {
          const best = await rank(list, { ...options, limit });
          expect(best.slice(0, limit), `round ${round}, limit ${limit}`).toEqual(
            all.slice(0, limit),
          );
          if (best.length < all.length) fewer += 1;
        }
      }
    });
    expect(fewer).toBeGreaterThan(80);
  });

  // With as many places as candidates a search reads everything about each at once, as it always did:
  // the answer to 50 is what a smaller limit has to be the start of.
  it.each([
    { mode: 'words' as const, folder: undefined },
    { mode: 'hybrid' as const, folder: 'notes' },
  ])('answers the first of the same results, whole: mode $mode', async ({ mode, folder }) => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date() });
    try {
      const run = (limit: number, minConfidence?: number) =>
        search(
          { ...fx.ctx, embed: async () => ({ embedding: basis(0), modelId: 'fake' }) },
          fx.asA,
          {
            query: 'renewal price',
            mode,
            limit,
            ...(folder ? { folder } : {}),
            ...flooredAt(minConfidence),
          },
        ).then(({ data }) => data);
      for (const floor of [undefined, 0.5, 0.6]) {
        const all = await run(50, floor);
        expect(all.length).toBeGreaterThan(10);
        expect(new Set(all.map((hit) => hit.kind)).size).toBeGreaterThan(1);
        expect(all.filter((hit) => hiddenMemories.includes(hit.id))).toEqual([]);
        for (const limit of [1, 2, 3, 5, 10, 17, 33]) {
          expect(await run(limit, floor), `limit ${limit}`).toEqual(all.slice(0, limit));
        }
      }
    } finally {
      vi.useRealTimers();
    }
  });

  // The mark lowers a file's confidence, so without it the file also takes another place. The first of
  // the two reads is the only one that reads a file.
  it('marks an old file overdue by the reverifyDays the server set, as when it shows all', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date() });
    try {
      const run = (limit: number, LOOP_THRESHOLDS: { reverifyDays?: number }) =>
        search({ ...fx.ctx, env: { ...fx.ctx.env, LOOP_THRESHOLDS } }, fx.asA, {
          query: 'renewal price',
          kinds: ['file', 'skill'],
          limit,
        }).then(({ data }) => data);
      const marked = (hits: SearchResult[]) =>
        hits.flatMap((hit) => (hit.kind === 'file' && hit.overdue ? [hit.id] : [])).sort();
      const all = await run(50, { reverifyDays: 90 });
      expect(all).toHaveLength(11);
      expect(marked(all)).toEqual([...oldFiles].sort());
      expect(marked(await run(50, {}))).toEqual([]);
      for (const limit of [1, 3, 5, 8, 10]) {
        expect(await run(limit, { reverifyDays: 90 }), `limit ${limit}`).toEqual(
          all.slice(0, limit),
        );
      }
      // Six are not old, so eight places hold two that are.
      expect(marked(all.slice(0, 8)).length).toBeGreaterThanOrEqual(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
