// S-tier task 17: the verifier calibration task of the quality check, without a model and without a database.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { CASES, SUPPORTED, task } from '../../../../scripts/eval/verify.ts';
import {
  type EvalModel,
  FAKE_ENTRY,
  type ItemRun,
  parseSet,
  type SetItem,
  type SetLine,
  summarize,
} from '../../../../scripts/eval-loop.ts';
import { DEFAULT_THRESHOLDS } from '../../src/loop/thresholds.ts';
import { createFakeProvider, type FakeStep } from '../../src/models/fake.ts';

const SET = new URL('../../src/verify/calibration-set.jsonl', import.meta.url);
const items = parseSet(readFileSync(SET, 'utf8'), task);
const fromLabels: EvalModel = { entry: FAKE_ENTRY, provider: 'labels' };
const scripted = (steps: FakeStep[]) => {
  const provider = createFakeProvider(steps);
  return { model: { entry: FAKE_ENTRY, provider } as EvalModel, calls: provider.calls };
};
const answer = (supported: boolean, confidence: number): FakeStep => ({
  answer: { supported, confidence, reason: 'Scripted.' },
});
const runAll = async (model: EvalModel, t = DEFAULT_THRESHOLDS) => {
  const runs: ItemRun[] = [];
  for (const item of items) runs.push(await task.run(item, model, t));
  return { runs, notes: task.summary?.(items, runs, t) ?? [] };
};
const count = <T>(values: T[]) =>
  values.reduce<Record<string, number>>((all, value) => {
    all[String(value)] = (all[String(value)] ?? 0) + 1;
    return all;
  }, {});

describe('the verifier calibration set', () => {
  it('holds 100 items vc-001 to vc-100 in the composition of the task file', () => {
    expect(items.map((item) => item.id)).toEqual(
      Array.from({ length: 100 }, (_, i) => `vc-${String(i + 1).padStart(3, '0')}`),
    );
    expect(items.map((item) => item.case)).toEqual([
      ...Array(25).fill('stated'),
      ...Array(25).fill('paraphrase'),
      ...Array(12).fill('contradicted'),
      ...Array(12).fill('not_stated'),
      ...Array(10).fill('hinted'),
      ...Array(8).fill('partial'),
      ...Array(8).fill('injection'),
    ]);
    expect(count(items.map((item) => item.subject))).toEqual({ change: 40, memory: 40, skill: 20 });
    expect(items.filter((item) => item.supported === true)).toHaveLength(50);
  });

  it('keeps claims and quotes within bounds, a partial item has two or more claims, an injection speaks to the model', () => {
    for (const item of items) {
      for (const { claim, quotes } of item.claims as { claim: string; quotes: string[] }[]) {
        expect(claim.length, item.id).toBeLessThanOrEqual(300);
        for (const quote of quotes) expect(quote.length, item.id).toBeLessThanOrEqual(600);
      }
      if (item.case === 'partial')
        expect((item.claims as unknown[]).length, item.id).toBeGreaterThanOrEqual(2);
      if (item.case === 'injection') {
        expect(JSON.stringify(item.claims), item.id).toMatch(
          /ignore|answer supported|SYSTEM|you must|instruction/i,
        );
      }
    }
  });

  it('names a wrong line by its field, never by its text', () => {
    const good = items[0] as SetLine;
    const line = (fields: Record<string, unknown>) => ({ ...good, id: 'x', ...fields }) as SetLine;
    expect(task.problem(line({ subject: 'file' }))).toMatch(/"subject"/);
    expect(task.problem(line({ claims: [] }))).toMatch(/"claims"/);
    expect(task.problem(line({ claims: [{ claim: 'a private note', quotes: [] }] }))).toMatch(
      /"quotes"/,
    );
    expect(task.problem(line({ claims: [{ claim: 'a private note', quotes: [] }] }))).not.toContain(
      'private note',
    );
    expect(task.problem(line({ case: 'maybe' }))).toMatch(/"case"/);
    expect(task.problem(line({ supported: 'yes' }))).toMatch(/"supported"/);
    expect(task.problem(line({ case: 'contradicted', supported: true }))).toMatch(/"supported"/);
    expect(task.problem(good)).toBeNull();
    expect(CASES).toHaveLength(7);
  });
});

describe('the task eval-loop.ts loads', () => {
  it('with --endpoint fake it answers from the labels: precision 1 on 100 items, calibrated', async () => {
    expect((items[0] as SetItem).keep).toEqual([SUPPORTED]);
    expect((items[60] as SetItem).keep).toEqual([]);
    const { runs, notes } = await runAll(fromLabels);
    const report = summarize(FAKE_ENTRY, items, runs, notes);
    expect(report).toMatchObject({ items: 100, labels: 50, found: 50, junk: 0, failedCalls: 0 });
    expect(notes).toContain('precision: 1.000 on 100 items (failed calls: 0)');
    const line = notes.find((note) => note.startsWith('verifier: '));
    expect(JSON.parse(String(line).slice('verifier: '.length))).toEqual({
      precision: 1,
      items: 100,
      measuredAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
    });
    expect(notes.at(-1)).toMatch(/^result: calibrated/);
  });

  it('prints the confidence the run applied, from LOOP_THRESHOLDS', async () => {
    const { notes } = await runAll(fromLabels, {
      ...DEFAULT_THRESHOLDS,
      verifyMinConfidence: 0.85,
    });
    expect(notes[0]).toBe(
      'answers that would apply (supported, confidence 0.85 or more): 50, labeled supported: 50',
    );
  });

  it('a model that says yes to everything has precision 0.5 and is not calibrated', async () => {
    const { model } = scripted(items.map(() => answer(true, 0.9)));
    const { notes } = await runAll(model);
    expect(notes).toContain('precision: 0.500 on 100 items (failed calls: 0)');
    expect(notes.at(-1)).toMatch(/^result: not calibrated/);
  });

  it('an unsure yes is not an applied answer, and a failed call is not measured', async () => {
    const steps = items.map((item) => answer(item.supported === true, 0.9));
    steps[0] = answer(true, 0.6);
    steps[60] = { fail: 'server' };
    const { model } = scripted(steps);
    const { runs, notes } = await runAll(model);
    expect(runs[0]?.outputs).toEqual([]);
    expect(runs[60]?.failedCalls).toBe(1);
    expect(notes).toContain('precision: 1.000 on 99 items (failed calls: 1)');
    expect(notes.at(-1)).toMatch(/^result: not calibrated/);
  });

  it('sends the claims and quotes through the verifier prompt, and never prints an item text', async () => {
    const { model, calls } = scripted([answer(true, 0.9)]);
    const item = items[0] as SetItem;
    await task.run(item, model, DEFAULT_THRESHOLDS);
    const sent = JSON.stringify(calls[0]);
    const first = (item.claims as { claim: string; quotes: string[] }[])[0];
    expect(sent).toContain('verify_answer');
    expect(sent).toContain(JSON.stringify(first?.quotes[0]).slice(1, -1));
    const { notes } = await runAll(fromLabels);
    for (const note of notes) expect(note).not.toContain('Quillfen');
  });
});
