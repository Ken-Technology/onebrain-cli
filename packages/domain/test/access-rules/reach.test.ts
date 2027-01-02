// DEV-32619: a rule reaches every old memory it covers (access-rules/look.ts). The preview compares all
// of them with the sentence, judges what is near however many that are, and goes on while the rule
// covers anything at the far end or in a sample of the rest. At size, so in a file of its own.
import { withLoop } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { ROUND } from '../../src/access-rules/apply.ts';
import { getPreview, runAccessApply, startPreview } from '../../src/access-rules/index.ts';
import {
  FIRST_LOOK,
  further,
  type Rule,
  throughOf,
  WALK_PAGE,
} from '../../src/access-rules/look.ts';
import { type ApplyFixture, applyFixture, MEASURED_MODEL, recording } from './apply-fixture.ts';

const PAY = 'Only Ana may know what people earn, their salary';

let fx: ApplyFixture;
beforeAll(async () => {
  fx = await applyFixture();
  // No look goes by the vector index, and without it the seeds take half the time.
  await fx.sql`drop index chunk_embeddings_embedding_hnsw_idx`;
}, 120_000);
afterAll(() => fx?.close());
afterEach(() => fx.reset());

/** Covered, with none of the sentence's words. */
const slips = (n: number, from = 0) =>
  Array.from({ length: n }, (_, i) => `Payslip${from + i} xsalaryx of a colleague`);
const unsure = (n: number) =>
  Array.from({ length: n }, (_, i) => `Payslip${i}, perhaps salary, of a colleague`);
const at = (id: string) =>
  fx.one<{ distance: number | null; after: string | null; walked: boolean }>(sql`
    select preview_distance as distance, walk_after as after, walked_at is not null as walked
      from access_rules where id = ${id}`);

describe('how far a preview goes', () => {
  it('judges everything within the first look, however many nearer ones the rule does not cover', async () => {
    const near = await fx.seed(slips(100), { near: true });
    await fx.seed(fx.other(1_500), { distance: 0.3 });
    const behind = await fx.seed(slips(100, 100), { distance: 0.55 });
    await fx.seed(fx.other(250, 2_000), { distance: 0.65 });
    await fx.seed(fx.other(500, 10_000));
    const rule = await fx.draft(PAY);
    const preview = await fx.preview(rule.id);
    expect(preview).toMatchObject({
      ready: true,
      hides: 200,
      judged: 2_150,
      wider: false,
      all: false,
      through: 100,
      sample: { judged: 200, covered: 0 },
    });
    expect((await at(rule.id)).distance).toBe(FIRST_LOOK);
    await fx.activate(rule.id);
    await fx.run(rule.id);
    expect(await fx.sees(fx.asB, [...near, ...behind])).toEqual([]);
  }, 120_000);

  it('goes on past the first look while the rule covers its far end, or may cover it', async () => {
    // Too few behind it for a sample of 200 among 1,255 to be what finds them each time.
    for (const texts of [slips, unsure]) {
      await fx.seed(texts(250), { distance: FIRST_LOOK - 0.02 });
      const behind = await fx.seed(slips(5, 900), { distance: FIRST_LOOK + 0.04 });
      // Then 200 in a row that it does not cover: there it ends.
      await fx.seed(fx.other(250), { distance: FIRST_LOOK + 0.045 });
      await fx.seed(fx.other(1_000, 1_000));
      const rule = await fx.draft('Only Ana may know what is paid, salary');
      await fx.sql`update chunks set search = ''::tsvector where workspace_id = ${fx.kenso}`; // no word leads there
      expect(await fx.preview(rule.id)).toMatchObject({ ready: true, hides: 255, wider: true });
      expect((await at(rule.id)).distance).toBeCloseTo(FIRST_LOOK + 0.05);
      await fx.activate(rule.id);
      await fx.run(rule.id);
      expect(await fx.sees(fx.asB, behind)).toEqual([]);
      await fx.reset();
    }
  }, 120_000);

  it('goes on to what only a sample meets, and leaves none of it open', async () => {
    // 1 in 10 of what is far from the sentence, which a sample of 200 always meets.
    const covered = await fx.seed(slips(200));
    await fx.seed(fx.other(1_800));
    const rule = await fx.draft(PAY);
    const preview = await fx.preview(rule.id);
    expect(preview).toMatchObject({ ready: true, hides: 200, judged: 2_000, all: true });
    expect(preview.notes[0]).toBe('Every memory in the shared folders was looked at: 2,000.');
    // Nothing was asked about twice: the sample at once, the rest after a quick look at it.
    expect(fx.quick.flat()).toHaveLength(1_800);
    const judged = fx.calls.flatMap((call) => call.texts);
    expect(judged).toHaveLength(preview.judged - preview.quick);
    expect(new Set(judged).size).toBe(judged.length);
    await fx.activate(rule.id);
    await fx.run(rule.id);
    expect(await fx.sees(fx.asB, covered)).toEqual([]);
  }, 120_000);

  it('goes on to what is as far from the sentence as a vector can be', async () => {
    const covered = await fx.seed(slips(800), { distance: 2 });
    const rule = await fx.draft(PAY);
    expect(await fx.preview(rule.id)).toMatchObject({ ready: true, hides: covered.length });
  });

  it('judges every memory that has no vector, as nothing says how far it is', async () => {
    const covered = await fx.seed(slips(3));
    await fx.sql`delete from chunk_embeddings where workspace_id = ${fx.kenso}`;
    const bare = await fx.seed(slips(3, 10), { indexed: false });
    await fx.seed(fx.other(600));
    const rule = await fx.draft(PAY);
    expect(await fx.preview(rule.id)).toMatchObject({ ready: true, hides: 6 });
    const judged = (await fx.hits(rule.id)).filter((hit) => !hit.sampled).map((hit) => hit.id);
    expect(judged.sort()).toEqual([...covered, ...bare].sort());
  });

  it('judges every memory that holds a rare word of the sentence, and no word is too far', async () => {
    const covered = await fx.seed(
      Array.from({ length: 700 }, (_, i) => `The salary of person ${i}`),
      { distance: 1.4 },
    );
    await fx.seed(fx.other(600));
    const rule = await fx.draft(PAY);
    expect(await fx.preview(rule.id)).toMatchObject({ ready: true, hides: 700, wider: false });
    await fx.activate(rule.id);
    await fx.run(rule.id);
    expect(await fx.sees(fx.asB, covered)).toEqual([]);
  }, 120_000);

  it('counts a word as rare by how many memories hold it', async () => {
    await fx.seed(['Falcon one', 'Falcon salary two', 'A salary', 'One more salary']);
    const words = (most: number) =>
      withLoop(fx.deps.db, fx.kenso, async (tx) => {
        const [row] = await tx.execute<{ words: string | null }>(
          sql`select access_rule_words('Falcon and its salaries, unheard of', ${most})::text as words`,
        );
        return row?.words;
      });
    expect([await words(3), await words(2), await words(1)]).toEqual([
      "'falcon' | 'salari'",
      "'falcon'",
      null,
    ]);
  });
});

describe('the model that made the vectors', () => {
  it.each([
    // As it was before there were others: a server with this model sends the same statements.
    [MEASURED_MODEL, ['walk 0.6', 'note 0.76', 'walk 0.76']],
    ['qwen3-embedding-0.6b-int8', ['walk 0.65', 'note 2', 'walk 2']],
    ['qwen3-embedding-8b@elsewhere.test/v1', ['walk 2', 'note 2', 'walk 2']],
  ])('says how far the look goes: %s', async (modelId, way) => {
    await fx.useModel(modelId);
    await fx.seed(fx.other(20));
    const rule = await fx.draft(PAY);
    await startPreview(fx.ctx, fx.asAdmin, rule.id);
    const { deps, seen } = recording(fx.deps, /access_rule_progress|page as materialized/);
    expect(await runAccessApply(deps, fx.kenso, rule.id)).toBe('done');
    const went = seen.flatMap((query) => {
      const { sql: text, params } = new PgDialect().sqlToQuery(query);
      const [, walk, note] = /at\.distance <= \$(\d+)|\$(\d+)::double precision/.exec(text) ?? [];
      const distance = params[Number(walk ?? note) - 1];
      return distance === null ? [] : [`${walk ? 'walk' : 'note'} ${distance}`];
    });
    expect(went).toEqual(way);
  });

  it('looks at every memory where nobody measured the model, and no rule goes on before that', async () => {
    await fx.useModel('text-embedding-3-small@api.openai.com/v1');
    // Past every distance that was measured, and too few for a sample of 200 to meet each time.
    const covered = await fx.seed(slips(3), { distance: 1.2 });
    await fx.seed(fx.other(1_500));
    const rule = await fx.draft(PAY);
    await startPreview(fx.ctx, fx.asAdmin, rule.id);
    const early: boolean[] = [];
    fx.model.before = async () => {
      early.push((await getPreview(fx.ctx, fx.asAdmin, rule.id)).canActivate);
    };
    await fx.run(rule.id);
    expect(early).toContain(false);
    expect(early).not.toContain(true);
    expect(await getPreview(fx.ctx, fx.asAdmin, rule.id)).toMatchObject({
      ...{ ready: true, all: true, wider: false, judged: 1_503, hides: 3, sample: { judged: 0 } },
    });
    await fx.activate(rule.id);
    await fx.run(rule.id);
    expect(await fx.sees(fx.asB, covered)).toEqual([]);
  }, 120_000);

  it('goes over every memory when the model changes to such a one while a rule still looks', async () => {
    const covered = await fx.seed(slips(3), { distance: 1.2 });
    await fx.seed(fx.other(600));
    const rule = await fx.draft(PAY);
    await startPreview(fx.ctx, fx.asAdmin, rule.id);
    // What is nearest by the live model's distance is judged, and the walk after it is halfway.
    await fx.sql`
      update access_rules set preview_distance = ${FIRST_LOOK},
                              walk_after = '80000000-0000-4000-8000-000000000000'
       where id = ${rule.id}`;
    await fx.useModel('text-embedding-3-small@api.openai.com/v1');
    await fx.run(rule.id);
    // Nothing is left for a sample, which would meet one of the three only now and then.
    expect(await getPreview(fx.ctx, fx.asAdmin, rule.id)).toMatchObject({
      ...{ ready: true, all: true, judged: 603, hides: covered.length, sample: { judged: 0 } },
    });
  }, 120_000);

  it('does so as well for a rule that is switched on after its preview ended', async () => {
    const covered = await fx.seed(slips(3), { distance: 1.2 });
    const rule = await fx.draft(PAY);
    await fx.sql`
      update access_rules set preview_started_at = now(), previewed_at = now(),
                              preview_distance = ${FIRST_LOOK} where id = ${rule.id}`;
    await fx.useModel('text-embedding-3-small@api.openai.com/v1');
    await fx.activate(rule.id);
    // The checks before the release: the preview said "all" from the first second of that look, and
    // then still that it was ready and through all memories.
    const early: { all: boolean; ready: boolean; through: number }[] = [];
    fx.model.before = async () => {
      const { all, ready, through } = await getPreview(fx.ctx, fx.asAdmin, rule.id);
      early.push({ all, ready, through });
    };
    await fx.run(rule.id);
    expect(early.length).toBeGreaterThan(0);
    for (const one of early) expect(one).toEqual({ all: false, ready: false, through: 0 });
    expect(await getPreview(fx.ctx, fx.asAdmin, rule.id)).toMatchObject({
      ready: true,
      through: 100,
    });
    expect(await fx.sees(fx.asB, covered)).toEqual([]);
  });
});

describe('a memory nobody can measure', () => {
  // The check before the release: its one vector was far, so the walk went past it, and the rule showed
  // applied while the memory stayed readable.
  it('is looked at when one of its chunks has no vector yet, however far the other is', async () => {
    const [half] = await fx.seed(slips(1), { distance: 1.2 });
    await fx.sql`
      insert into chunks (id, workspace_id, owner_kind, owner_id, node_id, owner_principal_id,
                          ordinal, text_enc, search)
      select gen_random_uuid(), workspace_id, owner_kind, owner_id, node_id, owner_principal_id,
             1, text_enc, search from chunks where owner_id = ${half as string}`;
    await fx.seed(fx.other(1_500));
    const rule = await fx.draft(PAY);
    await fx.preview(rule.id);
    // By the walk, not by the luck of the sample.
    const hits = (await fx.hits(rule.id)).filter((hit) => hit.id === half);
    expect(hits).toMatchObject([{ covered: true, sampled: false }]);
    await fx.activate(rule.id);
    await fx.run(rule.id);
    expect(await fx.sees(fx.asB, [half as string])).toEqual([]);
  }, 120_000);

  // The second check: a vector of nothing but zeros is at no distance (NaN), which is not "none".
  it('is looked at when its stored vector is nothing but zeros', async () => {
    const [zero] = await fx.seed(slips(1), { distance: 1.2 });
    await fx.sql`
      update chunk_embeddings set embedding = array_fill(0, array[1024])::halfvec(1024)
       where chunk_id in (select id from chunks where owner_id = ${zero as string})`;
    await fx.seed(fx.other(1_500));
    const rule = await fx.draft(PAY);
    await fx.preview(rule.id);
    const hits = (await fx.hits(rule.id)).filter((hit) => hit.id === zero);
    expect(hits).toMatchObject([{ covered: true, sampled: false }]);
    await fx.activate(rule.id);
    await fx.run(rule.id);
    expect(await fx.sees(fx.asB, [zero as string])).toEqual([]);
  }, 120_000);
});

describe('further', () => {
  /** A look of 300 and a sample of 200, with `hit` on the nth of either, nearest first. 0: on none. */
  const verdicts = async (hit: 'covered' | 'unsure' | null, look: number, sampled: number) => {
    const nth = sampled > 0 ? 300 + sampled : look;
    const ids = await fx.seed(fx.other(500));
    const rule = await fx.draft(PAY);
    await fx.sql`
      insert into access_rule_hits (rule_id, memory_id, workspace_id, rule_version, covered, unsure,
                                    sampled, distance)
      select ${rule.id}, id, ${fx.kenso}, 1, ${hit === 'covered'} and n = ${nth},
             ${hit === 'unsure'} and n = ${nth}, n > 300,
             case when n <= 300 then n * 0.002 else ${FIRST_LOOK}::double precision + (n - 300) * 0.001 end
        from unnest(${ids}::uuid[]) with ordinality as t(id, n)`;
    const state: Rule = {
      ...{ id: rule.id, version: 1, sentence: PAY, workspaceId: fx.kenso, state: 'draft' },
      ...{ replacesId: null, distance: FIRST_LOOK, looked: false, walkAfter: null, walked: true },
      embedderFailed: false,
    };
    const went = await further(fx.deps, state);
    const { distance, walked } = await at(rule.id);
    await fx.reset();
    return { went, distance: distance && Math.round(distance * 1000) / 1000, walked };
  };
  const on = (distance: number) => ({
    went: true,
    distance: Math.round(distance * 1000) / 1000,
    walked: false,
  });
  const ends = { went: false, distance: null, walked: false };
  const next = FIRST_LOOK + 0.05;

  it('goes on for one covered or unsure memory among the farthest 200, or in the sample, and never past nothing', async () => {
    expect(await verdicts(null, 0, 0)).toEqual(ends);
    for (const hit of ['covered', 'unsure'] as const) {
      expect([hit, await verdicts(hit, 101, 0)]).toEqual([hit, on(next)]);
      expect([hit, await verdicts(hit, 100, 0)]).toEqual([hit, ends]); // 200 behind it are not covered
      // At least as far as the one the sample met: it stands for others out there.
      expect([hit, await verdicts(hit, 0, 1)]).toEqual([hit, on(next)]);
      expect([hit, await verdicts(hit, 0, 180)]).toEqual([hit, on(FIRST_LOOK + 0.18)]);
    }
  }, 60_000);
});

describe('the walk', () => {
  it('goes on in the next job where it was, and says how far it is through the workspace', async () => {
    // Two rounds past what is nearest, each of some pages.
    await fx.seed(slips(ROUND + 400), { distance: 0.7 });
    await fx.seed(fx.other(2 * WALK_PAGE));
    const rule = await fx.draft(PAY);
    await startPreview(fx.ctx, fx.asAdmin, rule.id);
    // The first job runs out of time in the second round: at its first call after the walk noted how far
    // the first one came. How many calls that one takes is up to the random ids, 200 at least.
    const job = new AbortController();
    fx.model.before = async () => {
      if (fx.calls.length > ROUND / 20 && (await at(rule.id)).after !== null) job.abort();
    };
    expect(await runAccessApply(fx.deps, fx.kenso, rule.id, job.signal)).toBe('more');
    const { after, walked } = await at(rule.id);
    expect([after === null, walked]).toEqual([false, false]);
    const running = await getPreview(fx.ctx, fx.asAdmin, rule.id);
    expect(running).toMatchObject({ ready: false, canActivate: true, wider: false, all: false });
    expect(running.through).toBeGreaterThan(70);
    expect(running.through).toBeLessThan(100);
    expect(running.notes[0]).toBe(
      `The look at old memories is not done: ${running.judged.toLocaleString('en-US')} memories so far, the ones nearest to the rule first. It is through ${running.through}% of all memories.`,
    );
    await fx.run(rule.id);
    const preview = await getPreview(fx.ctx, fx.asAdmin, rule.id);
    expect(preview).toMatchObject({ ready: true, hides: ROUND + 400, through: 100 });
    // Nothing was judged twice.
    const judged = fx.calls.flatMap((call) => call.texts);
    expect(judged).toHaveLength(preview.judged - preview.quick);
  }, 120_000);

  it('says how far a memory is through the workspace by its id', () => {
    expect(throughOf(null, false)).toBe(0);
    expect(throughOf('80000000-0000-4000-8000-000000000000', false)).toBe(50);
    expect(throughOf('ffffffff-ffff-4fff-bfff-ffffffffffff', false)).toBe(99);
    expect(throughOf(null, true)).toBe(100);
  });
});
