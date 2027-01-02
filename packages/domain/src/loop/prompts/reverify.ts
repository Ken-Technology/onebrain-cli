import type { ModelRequest } from '@onebrain/core';
import { requestSchema } from '../../models/parse.ts';
import { type DraftMemory, DraftRequest, draftPrompt } from './draft.ts';

/**
 * What the reverify prompt reads: the file (a skill's SKILL.md takes the skill rules) and the
 * memories saved about it since its last check. `window`: the body is window n of a file too long
 * for one call (task 205).
 */
export type ReverifyInput = {
  path: string;
  isSkill?: boolean;
  body: string;
  memories: DraftMemory[];
  window?: { n: number; of: number };
};

const CHECK_RULE = `
- This is the file's periodic check. The memories are everything the team saved about this file since it was last reviewed. If the file still holds against them, answer "change": false: that renews the file's review date. Change only a statement that a memory shows to be wrong or out of date.`;

/** A window of a long file: what the other windows hold is out of sight, so the answer only replaces (applyReverify drops the rest). */
const windowRule = (window: { n: number; of: number }) => `
- The file is too long for one read: you see part ${window.n} of ${window.of}, and each part is checked on its own. Judge only the statements in this part. Answer "change": false when they hold against the memories, or when this part does not touch what the memories say. Change only by "replace": another part may already say what you would add.`;

/**
 * The call of one check (S-tier D25): the draft's rules and material, with the check rule added,
 * and the window rule for one window of a long file. Its answer is checked with DraftAnswer:
 * `change: false` means the file, or that window of it, is consistent.
 */
export function reverifyPrompt(input: ReverifyInput): ModelRequest {
  const { system, user } = draftPrompt({
    path: input.path,
    isSkill: input.isSkill ?? false,
    body: input.body,
    memories: input.memories,
  });
  return {
    system: system + CHECK_RULE + (input.window ? windowRule(input.window) : ''),
    messages: [{ role: 'user', content: user }],
    maxTokens: 3_000,
    ...requestSchema('reverify_answer', DraftRequest),
  };
}
