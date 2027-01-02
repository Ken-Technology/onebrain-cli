// DEV-32616: what an extraction found is judged against the access rules before it is merged.
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { applyExtraction, prepareExtraction, runExtraction } from '../../src/loop/extract.ts';
import { mergeExtraction } from '../../src/loop/merge.ts';
import { extractPrompt } from '../../src/loop/prompts/extract.ts';
import { createFolder } from '../../src/tree/folders.ts';
import { type AccessFixture, accessFixture } from './access-fixture.ts';

const PAY = 'What we pay people';
const ACME = 'Anything about Acme';
const SALARY = 'Dana earns 95,000 EUR a year.';
const LUNCH = 'Lunch is at noon on Fridays.';
const VAGUE = 'Dana and money came up again.';

let fx: AccessFixture;
beforeAll(async () => {
  fx = await accessFixture();
});
afterAll(() => fx?.close());
beforeEach(() => fx.reset());

const extract = async (texts: string[], options: Parameters<AccessFixture['session']>[1] = {}) => {
  const job = await fx.session(texts, options);
  await runExtraction(fx.deps, job);
  return job;
};
const access = async (extractionId: string) =>
  (await fx.candidates(extractionId)).map((candidate) => candidate.access);
/** How often this row's merge was sent. Queueing another session sends it once more. */
const merges = (extractionId: string) =>
  fx.sent.filter((job) => job.name === 'loop-merge' && job.data.extractionId === extractionId)
    .length;

describe('the extraction and the access rules', () => {
  it('asks for the same thing with and without rules', async () => {
    await extract([LUNCH]);
    await fx.rule(PAY, [fx.alice]);
    await extract([LUNCH]);
    // Two sessions of the same words differ in the number the fixture gives each.
    const [without, ruled] = fx
      .calls('extract')
      .map((call) => JSON.parse(JSON.stringify(call).replace(/number \d+/, 'number n')));
    expect(ruled).toEqual(without);
    expect(without.system).toBe(extractPrompt('session', '').system);
    expect(JSON.stringify(ruled)).not.toContain(PAY);
  });

  it('without an active rule makes no more calls and stores what it always did', async () => {
    const draft = await fx.rule(PAY, [fx.alice]);
    await fx.sql`update access_rules set state = 'draft' where id = ${draft}`;
    const { extractionId } = await extract([SALARY, LUNCH]);
    expect(fx.provider.calls).toHaveLength(1);
    expect(await access(extractionId)).toEqual([undefined, undefined]);
    expect(merges(extractionId)).toBe(1);
  });

  it('judges all statements in one call for each half of the rules and stores the rule ids and versions', async () => {
    const pay = await fx.rule(PAY, [fx.alice]);
    const acme = await fx.rule(ACME, [fx.bob]);
    await fx.reword(acme);
    const both = 'Acme pays Dana 95,000 EUR.';
    fx.model.covers.set(SALARY, [PAY]).set(both, [ACME, PAY]).set(VAGUE, 'unsure');
    const { extractionId } = await extract([SALARY, LUNCH, both, VAGUE]);
    const versions = { [pay]: 1, [acme]: 2 };
    expect(await access(extractionId)).toEqual([
      { ruleIds: [pay], versions, unsure: false },
      { ruleIds: [], versions, unsure: false },
      { ruleIds: [pay, acme], versions, unsure: false },
      { ruleIds: [], versions, unsure: true },
    ]);
    expect(fx.calls('access')).toHaveLength(2); // the pay rule, then the Acme rule
    expect(
      await fx.sql`select job_kind, count(*)::int as n from model_usage group by 1 order by 1`,
    ).toEqual([
      { job_kind: 'access', n: 2 },
      { job_kind: 'extract', n: 1 },
    ]);
    expect(merges(extractionId)).toBe(1);
  });

  it('asks 20 statements a call, and about every rule in two halves however many there are', async () => {
    const sentences = Array.from({ length: 30 }, (_, i) => `Secret number ${i} of the team`);
    for (const sentence of sentences) await fx.rule(sentence, [fx.alice]);
    const texts = Array.from({ length: 25 }, (_, i) => `The team's fact number ${i} is written.`);
    fx.model.covers.set(texts[24] as string, [sentences[29] as string]);
    const { env } = fx.deps;
    fx.deps.env = { ...env, LOOP_THRESHOLDS: { ...env.LOOP_THRESHOLDS, maxItems: 25 } };
    try {
      const { extractionId } = await extract(texts);
      const judged = await access(extractionId);
      expect(judged).toHaveLength(25);
      expect(judged.map((one) => one?.ruleIds.length)).toEqual([...Array(24).fill(0), 1]);
      expect(Object.keys(judged[0]?.versions ?? {})).toHaveLength(30);
    } finally {
      fx.deps.env = env;
    }
    const asked = fx.calls('access');
    expect(asked).toHaveLength(4); // 25 statements are two batches, each asked about both halves
    const shown = asked.map(({ system }) => sentences.filter((rule) => system?.includes(rule)));
    for (const [even, odd] of [shown.slice(0, 2), shown.slice(2)] as [string[], string[]][]) {
      expect([even.length, odd.length]).toEqual([15, 15]);
      expect([...even, ...odd].sort()).toEqual([...sentences].sort());
    }
  });

  it('takes an answer it cannot use for unsure', async () => {
    await fx.rule(PAY, [fx.alice]);
    fx.model.instead.access = { text: 'not json at all' };
    const { extractionId } = await extract([SALARY]);
    expect(await access(extractionId)).toMatchObject([{ ruleIds: [], unsure: true }]);
  });

  it('goes on undecided when the call cannot be made', async () => {
    await fx.rule(PAY, [fx.alice]);
    fx.model.instead.access = { fail: 'server' };
    const down = await extract([SALARY]);
    expect(await access(down.extractionId)).toEqual([undefined]);
    expect(merges(down.extractionId)).toBe(1);
    // The month reaches its cap with the extraction itself: the check has no room any more.
    fx.model.instead = {};
    fx.model.before.extract = () => fx.spend(500);
    const asked = fx.calls('access').length;
    const capped = await extract([LUNCH]);
    expect(await access(capped.extractionId)).toEqual([undefined]);
    expect(fx.calls('access')).toHaveLength(asked);
    expect(merges(capped.extractionId)).toBe(1);
  });

  it('judges by a rule that is switched on while the extraction call runs', async () => {
    let pay = '';
    fx.model.before.extract = async () => {
      pay = await fx.rule(PAY, [fx.alice]);
    };
    fx.model.covers.set(SALARY, [PAY]);
    const { extractionId } = await extract([SALARY]);
    expect(await access(extractionId)).toEqual([
      { ruleIds: [pay], versions: { [pay]: 1 }, unsure: false },
    ]);
  });

  it.each([
    ['with no folder', null],
    ['in a folder under me/', 'me/notes'],
  ])('asks nothing about a private session %s', async (_where, folder) => {
    if (folder) await createFolder(fx.ctx, fx.alice, { path: folder });
    await fx.rule(PAY, [fx.bob]);
    const job = await extract([SALARY], folder ? { folder } : { private: true });
    expect(await access(job.extractionId)).toEqual([undefined]);
    await mergeExtraction(fx.deps, job);
    // Its text went to no model but the one that read the session.
    expect(fx.calls('access')).toHaveLength(0);
    expect(await fx.only(SALARY)).toMatchObject({ keys: null, state: null, live: true });
    expect(fx.checks()).toEqual([]);
  });

  it('leaves a batch result to its merge job, which judges it first', async () => {
    const pay = await fx.rule(PAY, [fx.alice, fx.bob]);
    fx.model.covers.set(SALARY, [PAY]);
    const job = await fx.session([SALARY]);
    await prepareExtraction(fx.deps, job.extractionId);
    const batch = await fx.one<{ id: string }>(sql`
      insert into loop_batches (workspace_id, endpoint, kind, items, state, submitted_at,
                                estimate_microusd)
      values (${fx.kenso}, 'fake', 'extract', '[]', 'finished', now(), 0) returning id`);
    await fx.sql`update extractions set state = 'submitted', batch_id = ${batch.id}
                  where id = ${job.extractionId}`;
    await applyExtraction(
      fx.deps,
      job.extractionId,
      { items: fx.model.items },
      {
        endpoint: 'fake',
        model: 'fake-model',
        usage: { inputTokens: 1, cachedTokens: 0, outputTokens: 1 },
        batch: true,
      },
    );
    // A batch job writes up to 500 results in a row: a call for each would outlast it.
    expect(fx.provider.calls).toHaveLength(0);
    expect(await access(job.extractionId)).toEqual([undefined]);
    await mergeExtraction(fx.deps, job);
    expect(fx.calls('access')).toHaveLength(1);
    expect(await fx.only(SALARY)).toMatchObject({ keys: [pay], state: 'ruled' });
    expect(await fx.readers(SALARY)).toEqual(['alice', 'bob']);
    expect(fx.checks()).toEqual([]);
  });
});
