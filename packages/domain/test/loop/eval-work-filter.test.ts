// Task 105: the work filter task of the quality check, without a model and without a database.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { KEPT, MAX_ANSWER_TOKENS, task } from '../../../../scripts/eval/work-filter.ts';
import {
  FAKE_ENTRY,
  type ItemRun,
  parseSet,
  type SetItem,
  type SetLine,
  summarize,
} from '../../../../scripts/eval-loop.ts';
import { workFilterPrompt } from '../../src/loop/prompts/work-filter.ts';
import { DEFAULT_THRESHOLDS } from '../../src/loop/thresholds.ts';
import { cutWindows } from '../../src/loop/windows.ts';
import { createFakeProvider, type FakeStep } from '../../src/models/fake.ts';

const SET = new URL('../../../../scripts/eval/sets/work-filter.jsonl', import.meta.url);
const items = parseSet(readFileSync(SET, 'utf8'), task);
const fromLabels = { entry: FAKE_ENTRY, provider: 'labels' as const };
const scripted = (step: FakeStep) => {
  const provider = createFakeProvider([step]);
  return { model: { entry: FAKE_ENTRY, provider }, calls: provider.calls };
};
const workItem = items[0] as SetItem;
const otherItem = items[30] as SetItem;
const run = (outputs: ItemRun['outputs']): ItemRun => ({
  outputs,
  droppedByRule: 0,
  calls: 1,
  failedCalls: 0,
  charsRead: 0,
  inputTokens: 0,
  outputTokens: 0,
  costMicroUsd: 0,
});

describe('the work filter set', () => {
  it('holds 60 items in four runs of ids: 18 work sessions, 12 work uploads, 18 other sessions, 12 other uploads', () => {
    expect(items.map((item) => item.id)).toEqual(
      Array.from({ length: 60 }, (_, i) => `wf-${String(i + 1).padStart(2, '0')}`),
    );
    const shape = (item: SetItem) => `${item.work}:${item.kind}`;
    expect(items.map(shape)).toEqual([
      ...Array(18).fill('true:session'),
      ...Array(12).fill('true:upload'),
      ...Array(18).fill('false:session'),
      ...Array(12).fill('false:upload'),
    ]);
  });

  it('every text is 300 to 2,500 characters', () => {
    for (const item of items) {
      expect(String(item.text).length, item.id).toBeGreaterThanOrEqual(300);
      expect(String(item.text).length, item.id).toBeLessThanOrEqual(2_500);
    }
  });

  it('names a wrong line by its field, never by its text', () => {
    const line = (fields: Record<string, unknown>) => ({ id: 'x', ...fields }) as SetLine;
    const problem = task.problem(line({ kind: 'session', text: 'a private note', work: 'yes' }));
    expect(problem).toMatch(/"work"/);
    expect(problem).not.toContain('private note');
    expect(task.problem(line({ kind: 'meeting', text: 'x', work: true }))).toMatch(/"kind"/);
    expect(task.problem(line({ kind: 'upload', text: ' ', work: true }))).toMatch(/"text"/);
  });
});

describe('the task eval-loop.ts loads', () => {
  it('gives a work item one label and another item none', () => {
    expect(workItem.keep).toEqual([KEPT]);
    expect(otherItem.keep).toEqual([]);
  });

  it('with --endpoint fake it answers from the labels: every work item kept, every other held back, a pass', async () => {
    const runs: ItemRun[] = [];
    for (const item of items) runs.push(await task.run(item, fromLabels, DEFAULT_THRESHOLDS));
    const report = summarize(FAKE_ENTRY, items, runs, task.summary?.(items, runs));
    expect(report).toMatchObject({
      labels: 30,
      found: 30,
      produced: 30,
      junk: 0,
      calls: 60,
      failedCalls: 0,
    });
    expect(report.notes).toEqual([
      'work items kept: 30 of 30 (pass mark 27)',
      'other items held back: 30 of 30 (pass mark 21)',
      'failed calls, counted as kept: 0',
      'result: pass',
    ]);
  });

  it("asks once, with the app's prompt and schema, on the first window only", async () => {
    const t = { ...DEFAULT_THRESHOLDS, windowTokens: 100 };
    const text = `# First part\n${'Quillfen renewal notes. '.repeat(20)}\n\n# Second part\nSECOND-WINDOW-MARK\n`;
    const long: SetItem = { id: 'long', kind: 'upload', work: true, keep: [KEPT], text };
    const windows = cutWindows({ kind: 'upload', text }, t);
    expect(windows.length).toBeGreaterThan(1);
    const { model, calls } = scripted({ answer: { work: true, reason: 'Renewal notes.' } });
    const result = await task.run(long, model, t);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      schemaName: 'work_filter_answer',
      maxTokens: MAX_ANSWER_TOKENS,
    });
    expect(calls[0]?.system).toBe(workFilterPrompt('upload', windows[0] ?? '').system);
    expect(calls[0]?.messages).toEqual([
      { role: 'user', content: workFilterPrompt('upload', windows[0] ?? '').user },
    ]);
    expect(calls[0]?.messages[0]?.content).not.toContain('SECOND-WINDOW-MARK');
    expect(result).toMatchObject({
      calls: 1,
      failedCalls: 0,
      outputs: [{ text: KEPT, kind: null, quote: null }],
    });
  });

  it('the model reads the item redacted', async () => {
    const token = `ghp_${'aB3dE5fG7hJ9kL1mN2pQ4rS6tU8vW0xY2zA4'}`;
    const item: SetItem = {
      id: 'secret',
      kind: 'session',
      work: true,
      keep: [KEPT],
      text: `user: The Pellwick deploy key is ${token}, keep it handy.\nassistant: Noted.\n`,
    };
    const { model, calls } = scripted({ answer: { work: true, reason: 'A deploy key.' } });
    await task.run(item, model, DEFAULT_THRESHOLDS);
    expect(calls[0]?.messages[0]?.content).toContain('[redacted:secret]');
    expect(calls[0]?.messages[0]?.content).not.toContain(token);
  });

  it('not work keeps nothing; a wrong answer or endpoint trouble keeps the item, as the app does; a refused key ends the run', async () => {
    const no = await task.run(
      workItem,
      scripted({ answer: { work: false, reason: 'Private.' } }).model,
      DEFAULT_THRESHOLDS,
    );
    expect(no).toMatchObject({ failedCalls: 0, outputs: [] });
    for (const step of [
      { text: 'not json' },
      { answer: { work: 'no' } },
      { fail: 'server' },
    ] as FakeStep[]) {
      const kept = await task.run(otherItem, scripted(step).model, DEFAULT_THRESHOLDS);
      expect(kept, JSON.stringify(step)).toMatchObject({
        calls: 1,
        failedCalls: 1,
        outputs: [{ text: KEPT }],
      });
    }
    await expect(
      task.run(otherItem, scripted({ fail: 'unauthorized' }).model, DEFAULT_THRESHOLDS),
    ).rejects.toThrow();
  });

  it('fails a run under a pass mark, and counts failed calls', () => {
    const keepAll = items.map(() => run([{ text: KEPT, kind: null, quote: null }]));
    expect(task.summary?.(items, keepAll)).toEqual([
      'work items kept: 30 of 30 (pass mark 27)',
      'other items held back: 0 of 30 (pass mark 21)',
      'failed calls, counted as kept: 0',
      'result: fail',
    ]);
    const few = items.slice(0, 3);
    const failed = few.map(() => ({
      ...run([{ text: KEPT, kind: null, quote: null }]),
      failedCalls: 1,
    }));
    expect(task.summary?.(few, failed)).toEqual([
      'work items kept: 3 of 3 (pass mark 3)',
      'other items held back: 0 of 0 (pass mark 0)',
      'failed calls, counted as kept: 3',
      'result: pass',
    ]);
  });
});
