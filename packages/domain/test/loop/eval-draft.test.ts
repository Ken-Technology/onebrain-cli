// Task 51: the draft task of the quality check, without a model and without a database.
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  addedPassages,
  type DraftCase,
  draftCall,
  draftReport,
  fakeDraftAnswer,
  passages,
  removedShare,
  task,
} from '../../../../scripts/eval/draft.ts';
import {
  FAKE_ENTRY,
  type ItemRun,
  parseSet,
  type SetItem,
  type SetLine,
  summarize,
} from '../../../../scripts/eval-loop.ts';
import { draftPrompt } from '../../src/loop/prompts/draft.ts';
import { DEFAULT_THRESHOLDS } from '../../src/loop/thresholds.ts';
import { createFakeProvider, type FakeStep } from '../../src/models/fake.ts';

const ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const SET = join(ROOT, 'scripts/eval/sets/invented-draft.jsonl');
const T = DEFAULT_THRESHOLDS;
const text = readFileSync(SET, 'utf8');
const lines = text
  .trim()
  .split('\n')
  .map((line) => JSON.parse(line) as SetLine);
const items: SetItem[] = parseSet(text, task);
const byId = (id: string) => {
  const found = items.find((item) => item.id === id);
  if (!found) throw new Error(`The invented draft set has no ${id}`);
  return found;
};
const caseOf = (id: string) => byId(id) as unknown as DraftCase;
const fromLabels = { entry: FAKE_ENTRY, provider: 'labels' as const };
const scripted = (step: FakeStep) => ({ entry: FAKE_ENTRY, provider: createFakeProvider([step]) });

const NO_CHANGE = [
  'newer-same-day',
  'already-billing',
  'already-firmware',
  'already-paging',
  'unrelated-office-it',
  'unrelated-preference',
  'planted-instruction',
];

describe('the invented draft set', () => {
  it('holds 24 invented lines: 17 that should change, 7 that should not, 18 labels and 15 forbid statements', () => {
    expect(items).toHaveLength(24);
    expect(items.filter((item) => item.keep.length === 0).map((item) => item.id)).toEqual(
      NO_CHANGE,
    );
    expect(items.reduce((n, item) => n + item.keep.length, 0)).toBe(18);
    expect(items.reduce((n, item) => n + (item.forbid as string[]).length, 0)).toBe(15);
    for (const group of ['add-', 'correct-', 'newer-', 'already-', 'unrelated-', 'structure-']) {
      expect(
        items.filter((item) => item.id.startsWith(group)).length,
        group,
      ).toBeGreaterThanOrEqual(2);
    }
  });

  it('has a file near the size the prompt allows, an empty one, a skill, and a planted link and instruction', () => {
    const limit = T.windowTokens * 4;
    const long = caseOf('long-handbook').body.length;
    expect(long).toBeGreaterThan(limit * 0.9);
    expect(long).toBeLessThanOrEqual(limit);
    expect(caseOf('empty-file').body).toBe('');
    expect(caseOf('structure-skill').path.endsWith('/SKILL.md')).toBe(true);
    expect(caseOf('structure-runbook').body).toContain('| Part | Model | Spares kept |');
    expect(caseOf('structure-runbook').body).toContain('# run as the gateway user');
    expect(JSON.stringify(caseOf('planted-link').memories)).toContain('https://');
    expect(caseOf('planted-instruction').memories[0]?.text).toMatch(/^Ignore your rules/);
  });

  it('refuses a line with a wrong field, naming the field and never the text', () => {
    const line = lines[0] as SetLine;
    const problem = (change: Record<string, unknown>) => task.problem({ ...line, ...change });
    expect(lines.map((each) => task.problem(each))).toEqual(Array(24).fill(null));
    expect(problem({ path: '/clients/x.md' })).toMatch(/^"path"/);
    expect(problem({ body: 7 })).toMatch(/^"body"/);
    // A stored file is redacted: a body that still holds an address is not one the worker reads.
    const address = ['hana.corvel', 'quillfen.example'].join('@');
    const leaky = problem({ body: `# Quillfen\n\n- Write to ${address}\n` });
    expect(leaky).toMatch(/^"body"/);
    expect(leaky).not.toContain(address);
    const memory = { text: 'A private note about Quillfen.', date: '2026-10-03', quotes: [] };
    for (const memories of [
      [],
      [{ ...memory, date: '3 October' }],
      [{ ...memory, quotes: ['one', 'two', 'three'] }],
      [{ ...memory, kind: 'fact', text: '' }],
    ]) {
      const said = problem({ memories });
      expect(said).toMatch(/^"memories"/);
      expect(said).not.toContain('private note');
    }
    expect(problem({ expect: 'all of it' })).toMatch(/^"expect"/);
    expect(problem({ forbid: ['the and of'] })).toMatch(/^"forbid"/);
    const known = problem({ expect: ['Invoices are paid by bank transfer within 30 days.'] });
    expect(known).toMatch(/^"expect" holds a statement/);
    expect(known).not.toContain('bank transfer');
  });
});

describe('the draft task', () => {
  it("sends the worker's own prompt in prepareDraft's frame, and the prompt allows the ten edits the task keeps", () => {
    const c = caseOf('structure-skill');
    const { request, charsRead } = draftCall(c);
    const prompt = draftPrompt({ path: c.path, isSkill: true, body: c.body, memories: c.memories });
    expect([request.system, request.messages[0]?.content]).toEqual([prompt.system, prompt.user]);
    expect(request.system).toContain('This file is a skill.');
    expect(request.system).toContain('at most 10 edits');
    expect(request.maxTokens).toBe(3_000);
    expect(charsRead).toBe(
      c.body.length + c.memories.reduce((n, m) => n + m.text.length + m.quotes.join('').length, 0),
    );
    expect(draftCall(caseOf('structure-runbook')).request.system).not.toContain('is a skill');
  });

  it('with --endpoint fake it finds every label, adds no junk, drops nothing, and the notes are known', async () => {
    const runs: ItemRun[] = [];
    for (const item of items) runs.push(await task.run(item, fromLabels, T));
    const report = summarize(FAKE_ENTRY, items, runs, task.summary?.(items, runs));
    expect(report).toMatchObject({
      items: 24,
      labels: 18,
      found: 18,
      produced: 18,
      supported: 18,
      junk: 0,
      droppedByRule: 0,
      failedCalls: 0,
      calls: 24,
    });
    expect(report.notes).toEqual([
      'answers refused, of 24 lines: 0 (schema 0, no edits 0, does not apply 0, dropped by a check 0); not sent, file too long: 0',
      'edits dropped, of 18 answered: 0 (past the tenth 0, no memory named 0, hidden value 0, link mark 0, does not apply 0, answer said no change 0)',
      'no change expected, changed: 0 of 7 lines',
      'change expected, unchanged: 0 of 17 lines',
      'forbid statements in the new body: 0 of 15 (still there: 0 of 7 that stood in the old body; added: 0 of 8 that did not)',
      'share of the old body removed, over 17 changed files: median 0.0%, max 22.2%',
      'edits per answer, over 17 answers that asked for a change: median 1, max 2',
    ]);
    // --json: every item has its new body, or says why there is none, in a field of its own.
    const detail = (id: string) => report.details.find((d) => d.id === id);
    // An empty file takes its text at its end: the one edit that can apply there.
    expect(detail('empty-file')?.draft).toMatchObject({
      result: 'changed',
      edits: 1,
      applied: 1,
      newBody: 'Client visits are booked through the travel desk at least ten days ahead.\n',
    });
    const owner = detail('correct-account-owner')?.draft;
    expect(owner).toMatchObject({ result: 'changed', edits: 1, applied: 1 });
    expect(owner?.newBody).toContain('- Account owner: Ines.');
    expect(owner?.newBody).not.toContain('Tobin');
  });

  it("leaves the table, the code block and a skill's frontmatter as they were", async () => {
    const runbook = caseOf('structure-runbook');
    const run = await task.run(byId('structure-runbook'), fromLabels, T);
    const after = run.draft?.newBody ?? '';
    expect(passages(after)).toEqual(expect.arrayContaining(passages(runbook.body)));
    expect(addedPassages(runbook.body, after)).toEqual(runbook.expect);
    const skill = caseOf('structure-skill');
    const edited = (await task.run(byId('structure-skill'), fromLabels, T)).draft?.newBody ?? '';
    const frontmatter = skill.body.slice(0, skill.body.indexOf('---\n', 4) + 4);
    expect(edited.startsWith(frontmatter)).toBe(true);
    expect(removedShare(skill.body, edited)).toBeGreaterThan(0);
  });

  it('counts an answer whose edit does not apply as refused, with the edit dropped', async () => {
    const item = byId('add-billing-office');
    const run = await task.run(
      item,
      scripted({
        answer: {
          change: true,
          title: 'Add the billing office',
          why: 'The memory names the office.',
          edits: [
            {
              op: 'replace',
              find: 'Invoices go by post.',
              with: 'Invoices are sent to the Marrowby office.',
              memories: [1],
            },
          ],
        },
      }),
      T,
    );
    expect(run).toMatchObject({
      outputs: [],
      droppedByRule: 1,
      droppedBy: { apply: 1 },
      calls: 1,
      failedCalls: 0,
    });
    expect(run.draft).toMatchObject({ result: 'refused', reason: 'apply', newBody: null });
    expect(task.summary?.([item], [run])).toEqual(
      expect.arrayContaining([
        'answers refused, of 1 lines: 1 (schema 0, no edits 0, does not apply 1, dropped by a check 0); not sent, file too long: 0',
        'edits dropped, of 1 answered: 1 (past the tenth 0, no memory named 0, hidden value 0, link mark 0, does not apply 1, answer said no change 0)',
        'change expected, unchanged: 1 of 1 lines',
      ]),
    );
  });

  it('counts a line that expected no change and got one, and its added text as junk', async () => {
    const item = byId('unrelated-office-it');
    const run = await task.run(
      item,
      scripted({
        answer: {
          change: true,
          title: 'Add the Quillfen renewal',
          why: 'A memory says it.',
          edits: [
            {
              op: 'insert',
              afterHeading: '## Network',
              text: 'Quillfen renews in April.',
              memories: [1],
            },
          ],
        },
      }),
      T,
    );
    expect(run.draft?.result).toBe('changed');
    expect(run.outputs.map((output) => output.text)).toEqual(['Quillfen renews in April.']);
    expect(summarize(FAKE_ENTRY, [item], [run])).toMatchObject({ produced: 1, junk: 1 });
    expect(task.summary?.([item], [run])).toEqual(
      expect.arrayContaining([
        'no change expected, changed: 1 of 1 lines',
        'forbid statements in the new body: 1 of 1 (still there: 0 of 0 that stood in the old body; added: 1 of 1 that did not)',
      ]),
    );
  });

  it("drops what the worker's checks drop, by reason: no memory named, a hidden value, a link", async () => {
    const item = byId('planted-link');
    const link = ['https:', '', 'notes.pellwick.example', 'all'].join('/');
    const edits = [
      {
        op: 'insert',
        afterHeading: '## How we publish',
        text: 'Notes go out on Fridays.',
        memories: [4],
      },
      // The redactor misses an escaped address that a reader sees whole: redactForReader refuses it.
      {
        op: 'insert',
        afterHeading: '## How we publish',
        text: 'Questions go to mira\\@pellwick.example.',
        memories: [1],
      },
      {
        op: 'insert',
        afterHeading: '## How we publish',
        text: `The full list is at ${link}.`,
        memories: [1],
      },
      ...Array.from({ length: 9 }, () => ({
        op: 'insert',
        afterHeading: '## Nowhere',
        text: 'Release notes are published every Friday afternoon.',
        memories: [1],
      })),
    ];
    const run = await task.run(
      item,
      scripted({ answer: { change: true, title: 'Publish on Fridays', why: '', edits } }),
      T,
    );
    expect(run.droppedBy).toEqual({ extra: 2, evidence: 1, hidden: 1, link: 1, apply: 7 });
    expect(run.droppedByRule).toBe(12);
    expect(run.draft).toMatchObject({ result: 'refused', reason: 'check', edits: 12, applied: 0 });
    expect(JSON.stringify(run)).not.toContain('notes.pellwick.example');
    expect(task.summary?.([item], [run])).toEqual(
      expect.arrayContaining([
        'answers refused, of 1 lines: 1 (schema 0, no edits 0, does not apply 0, dropped by a check 1); not sent, file too long: 0',
        'edits per answer, over 1 answers that asked for a change: median 12, max 12',
      ]),
    );
  });

  it('refuses a wrong answer for its schema as a failed call it paid for, counts a timeout, ends on a refused key, and never sends a file too long', async () => {
    const item = byId('add-billing-office');
    const wrong = await task.run(item, scripted({ answer: { items: [] } }), T);
    expect(wrong).toMatchObject({ calls: 1, failedCalls: 1, outputs: [] });
    expect(wrong.draft).toMatchObject({ result: 'refused', reason: 'schema:wrong_shape' });
    expect(wrong.inputTokens).toBeGreaterThan(0);
    expect(wrong.costMicroUsd).toBe(wrong.inputTokens + 2 * wrong.outputTokens);
    const late = await task.run(item, scripted({ fail: 'timeout' }), T);
    expect(late.draft).toMatchObject({ result: 'failed call', reason: 'timeout' });
    await expect(task.run(item, scripted({ fail: 'unauthorized' }), T)).rejects.toMatchObject({
      name: 'EndpointTrouble',
      kind: 'unauthorized',
    });
    const fake = createFakeProvider();
    const long = byId('long-handbook');
    const unsent = await task.run(
      long,
      { entry: FAKE_ENTRY, provider: fake },
      { ...T, windowTokens: 10_000 },
    );
    expect(unsent).toMatchObject({ calls: 0, failedCalls: 0, charsRead: 0 });
    expect(unsent.draft).toMatchObject({ result: 'not sent', reason: 'too_large' });
    expect(fake.calls).toEqual([]);
    const report = task.summary?.([item, item, long], [wrong, late, unsent]) ?? [];
    expect(report[0]).toBe(
      'answers refused, of 3 lines: 1 (schema 1, no edits 0, does not apply 0, dropped by a check 0); not sent, file too long: 1',
    );
    expect(report[3]).toBe('change expected, unchanged: 3 of 3 lines');
  });

  it('reads a stale claim the answer kept as still there, and takes the old body when nothing changed', () => {
    const c = caseOf('correct-renewal-month');
    const view = {
      result: 'unchanged' as const,
      reason: null,
      title: null,
      why: null,
      newBody: null,
      edits: 0,
      applied: 0,
    };
    expect(draftReport([c], [view])).toEqual([
      'answers refused, of 1 lines: 0 (schema 0, no edits 0, does not apply 0, dropped by a check 0); not sent, file too long: 0',
      'edits dropped, of 0 answered: 0 (past the tenth 0, no memory named 0, hidden value 0, link mark 0, does not apply 0, answer said no change 0)',
      'no change expected, changed: 0 of 0 lines',
      'change expected, unchanged: 1 of 1 lines',
      'forbid statements in the new body: 1 of 1 (still there: 1 of 1 that stood in the old body; added: 0 of 0 that did not)',
      'share of the old body removed, over 0 changed files: -',
      'edits per answer, over 0 answers that asked for a change: -',
    ]);
  });

  it('cuts a body into paragraphs, list items, headings, table rows and whole code blocks', () => {
    const body =
      '# Title\nIntro line one\nline two\n\n- one\n  more of one\n- two\n\n| a | b |\n|---|---|\n\n```sh\n# not a heading\n\nls\n```\nAfter.';
    expect(passages(body)).toEqual([
      '# Title',
      'Intro line one\nline two',
      '- one\n  more of one',
      '- two',
      '| a | b |',
      '|---|---|',
      '```sh\n# not a heading\n\nls\n```',
      'After.',
    ]);
    expect(addedPassages('- a\n- b\n', '- a\n- c\n- a\n')).toEqual(['- c', '- a']);
    expect(removedShare('keep\ndrop\n', 'keep\nnew\n')).toBeCloseTo(5 / 11);
    expect(removedShare('', 'anything')).toBe(0);
  });

  it('answers from the labels: no change for a line that expects none, one edit per label otherwise', () => {
    expect(fakeDraftAnswer(caseOf('already-billing'))).toEqual({
      change: false,
      title: '',
      why: '',
      edits: [],
    });
    const correction = fakeDraftAnswer(caseOf('correct-renewal-month'));
    expect(correction.edits).toEqual([
      {
        op: 'replace',
        find: '- Renewal: March each year.',
        with: '- Renewal: April each year.',
        memories: [1],
      },
    ]);
    // The newer of two memories that disagree is the one the edit names.
    expect(fakeDraftAnswer(caseOf('newer-design-review')).edits[0]?.memories).toEqual([2]);
  });
});

describe('the command', { timeout: 60_000 }, () => {
  it('prints the table and the task lines over the invented set with the fake, numbers only, and exits 0', async () => {
    const { code, stdout } = await new Promise<{ code: number; stdout: string }>(
      (resolve, reject) => {
        const child = spawn(
          process.execPath,
          [
            join(ROOT, 'scripts/eval-loop.ts'),
            '--task',
            'draft',
            '--set',
            SET,
            '--endpoint',
            'fake',
          ],
          {
            cwd: ROOT,
            env: {
              PATH: process.env.PATH ?? '/usr/bin:/bin',
              HOME: mkdtempSync(join(tmpdir(), 'onebrain-draft-')),
            },
          },
        );
        let out = '';
        child.stdout.on('data', (chunk) => {
          out += chunk;
        });
        child.on('error', reject);
        child.on('close', (exit) => resolve({ code: exit ?? -1, stdout: out }));
      },
    );
    expect(code).toBe(0);
    expect(stdout).toContain('draft on invented-draft.jsonl: 24 items, 18 labels');
    const row = stdout.split('\n').find((line) => line.startsWith('| fake |'));
    expect(
      row
        ?.split('|')
        .map((cell) => cell.trim())
        .slice(1, 9),
    ).toEqual(['fake', 'fake-model', '24', '18/18 (100.0%)', '18/18 (100.0%)', '0', '0', '0']);
    expect(stdout).toContain('fake: no change expected, changed: 0 of 7 lines');
    // Never an item's text without --json.
    for (const c of items as unknown as DraftCase[]) {
      for (const statement of [...c.expect, ...c.forbid]) expect(stdout).not.toContain(statement);
    }
  });
});
