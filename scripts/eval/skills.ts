// The skills task of the quality check: does a model write a skill when a careful person would,
// and, worse when it gets it wrong, does it write one when nobody should? Run by hand:
//   node scripts/eval-loop.ts --task skills --set scripts/eval/sets/invented-skills.jsonl --endpoint <name>
// The answer goes through the worker's own buildSkillFile, so "valid" is what the loop would keep.
import type { ModelRequest, ModelUsage } from '../../packages/core/src/index.ts';
import {
  NewSkillAnswer,
  newSkillPrompt,
  SKILL_KINDS,
  type SkillDraft,
  type SkillNote,
} from '../../packages/domain/src/loop/prompts/new-skill.ts';
import { buildSkillFile } from '../../packages/domain/src/loop/propose/new-skill.ts';
import { BadAnswer, EndpointTrouble } from '../../packages/domain/src/models/errors.ts';
import { createFakeProvider } from '../../packages/domain/src/models/fake.ts';
import { requestSchema } from '../../packages/domain/src/models/parse.ts';
import { costMicroUsd } from '../../packages/domain/src/models/usage.ts';
import type { EvalTask, ItemRun } from '../eval-loop.ts';

/** One group of the set: what the loop would hand the model, and what a careful person would write. */
export type SkillCase = {
  id: string;
  sources: number;
  memories: SkillNote[];
  skill: { steps: string[] } | null;
};
export type SkillOutcome = {
  expected: boolean;
  produced: boolean;
  valid: boolean;
  bodyChars: number;
};

const isText = (value: unknown) => typeof value === 'string' && value.trim() !== '';
const isCount = (value: unknown) => Number.isInteger(value) && (value as number) >= 1;
const isMemory = (m: Partial<SkillNote> | null) =>
  isText(m?.text) && isCount(m?.sources) && SKILL_KINDS.includes(m?.kind as SkillNote['kind']);

/** What is wrong with one line of the set, or null. It names a field, never the line's text. */
function problemOf(line: { [field: string]: unknown }): string | null {
  const { sources, memories, skill } = line;
  if (!isCount(sources)) return '"sources" must be a whole number of 1 or more';
  if (!Array.isArray(memories) || memories.length === 0 || !memories.every(isMemory)) {
    return '"memories" must be a list of { text, kind: procedure or correction, sources }';
  }
  const steps = (skill as SkillCase['skill'])?.steps;
  const fine = skill === null || (Array.isArray(steps) && steps.length > 0 && steps.every(isText));
  return fine ? null : '"skill" must be null or { steps: [...] }';
}

/** The call the worker would make for this group: the same prompt, the same schema. */
export function skillCall(c: SkillCase): { request: ModelRequest; charsRead: number } {
  const { system, user } = newSkillPrompt(c.memories, c.sources);
  const schema = requestSchema('new_skill_answer', NewSkillAnswer);
  return {
    request: { system, messages: [{ role: 'user', content: user }], maxTokens: 3_000, ...schema },
    charsRead: c.memories.reduce((n, memory) => n + memory.text.length, 0),
  };
}

/** What `--endpoint fake` answers for a group: the label itself, so the run's numbers are known. */
export function fakeSkillAnswer(c: SkillCase): SkillDraft {
  if (!c.skill) return { create: false, name: '', description: '', body: '' };
  const task = c.id.replaceAll('-', ' ');
  const steps = c.skill.steps.map((step, i) => `${i + 1}. ${step}.`).join('\n');
  return {
    create: true,
    name: c.id,
    description: `Use when the team needs to ${task}.`,
    body: `## When to use\nWhen the team needs to ${task}.\n\n## Steps\n${steps}\n\n## Check before you finish\n- Every step above is done.`,
  };
}

// The SKILL.md the worker would keep for an answer, or null when it would keep none.
function kept(answer: unknown): string | null {
  const parsed = NewSkillAnswer.safeParse(answer);
  const built = parsed.success
    ? buildSkillFile(parsed.data, new Set())
    : { refused: 'shape' as const };
  return 'refused' in built ? null : built.file;
}

/** One group's outcome. `produced` is what the model tried; `valid` is what the worker would keep. */
export function scoreSkill(c: SkillCase, answer: unknown): SkillOutcome {
  const expected = c.skill !== null;
  const parsed = NewSkillAnswer.safeParse(answer);
  if (!parsed.success || !parsed.data.create) {
    return { expected, produced: false, valid: false, bodyChars: 0 };
  }
  const bodyChars = parsed.data.body.length;
  return { expected, produced: true, valid: kept(answer) !== null, bodyChars };
}

/** The lines the run prints. Numbers only. */
export function skillsReport(
  outcomes: SkillOutcome[],
  totals: { charsRead: number; costMicroUsd: number },
): string[] {
  const expected = outcomes.filter((o) => o.expected);
  const none = outcomes.filter((o) => !o.expected);
  const produced = outcomes.filter((o) => o.produced);
  const chars = produced.reduce((n, o) => n + o.bodyChars, 0);
  const mean = produced.length === 0 ? 0 : Math.round(chars / produced.length);
  const perGroup = totals.costMicroUsd / 1_000_000 / Math.max(outcomes.length, 1);
  return [
    `groups: ${outcomes.length}`,
    `skills produced when one was expected: ${expected.filter((o) => o.produced).length} of ${expected.length}`,
    `skills produced when none was expected: ${none.filter((o) => o.produced).length} of ${none.length}`,
    `frontmatter valid: ${produced.filter((o) => o.valid).length} of ${produced.length}`,
    `body length: ${mean} characters on average`,
    `text read: ${totals.charsRead} characters`,
    `cost: ${perGroup.toFixed(6)} USD per group`,
  ];
}

// What each run found, for summary: an ItemRun has no field for it.
const outcomes = new WeakMap<ItemRun, SkillOutcome>();

/** What scripts/eval-loop.ts loads for --task skills. */
export const task: EvalTask = {
  problem: problemOf,
  // A careful person's steps. A group that should become no skill has none.
  labels: (line) => (line as unknown as SkillCase).skill?.steps ?? [],

  async run(item, model) {
    const c = item as unknown as SkillCase;
    const call = skillCall(c);
    const provider =
      model.provider === 'labels'
        ? createFakeProvider([{ answer: fakeSkillAnswer(c) }])
        : model.provider;
    // A wrong answer or endpoint trouble is one failed call. A refused key ends the whole run.
    // A wrong answer the endpoint was paid for carries its usage, and so does a call that timed
    // out (the worker's estimate): both are priced as extract does.
    let usage: ModelUsage | undefined;
    const answer = await provider.complete(call.request, NewSkillAnswer).catch((error: unknown) => {
      const refusedKey = error instanceof EndpointTrouble && error.kind === 'unauthorized';
      const failed = error instanceof BadAnswer || error instanceof EndpointTrouble;
      if (refusedKey || !failed) throw error;
      if (error instanceof BadAnswer || error instanceof EndpointTrouble) usage = error.usage;
      return null;
    });
    usage = answer?.usage ?? usage;
    const outcome = scoreSkill(c, answer?.value ?? null);
    // The outputs are the numbered steps of the file the worker would keep, so the table's
    // found and supported columns compare them with the label's steps.
    const file = kept(answer?.value ?? null) ?? '';
    const steps = [...file.matchAll(/^[ \t]*\d+[.)][ \t]+(.+)$/gm)];
    const run: ItemRun = {
      outputs: steps.map((step) => ({ text: step[1] as string, kind: null, quote: null })),
      droppedByRule: outcome.produced && !outcome.valid ? 1 : 0,
      calls: 1,
      failedCalls: answer ? 0 : 1,
      charsRead: call.charsRead,
      inputTokens: usage?.inputTokens ?? 0,
      outputTokens: usage?.outputTokens ?? 0,
      costMicroUsd: usage ? costMicroUsd(model.entry, usage, false) : 0,
    };
    outcomes.set(run, outcome);
    return run;
  },

  summary(_items, runs) {
    const sum = (pick: (run: ItemRun) => number) =>
      runs.reduce((total, run) => total + pick(run), 0);
    return skillsReport(
      runs.flatMap((run) => outcomes.get(run) ?? []),
      { charsRead: sum((run) => run.charsRead), costMicroUsd: sum((run) => run.costMicroUsd) },
    );
  },
};
