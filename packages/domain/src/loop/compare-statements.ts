import { callModel } from '../models/call.ts';
import { BadAnswer } from '../models/errors.ts';
import { requestSchema } from '../models/parse.ts';
import type { LoopDeps } from '../types.ts';
import { MergeAnswer, mergePrompt } from './prompts/merge.ts';

/** How one statement stands to the stored memories it was offered; `id` is always one of them. */
export type Compared = { decision: 'same' | 'corrects'; id: string } | { decision: 'different' };

/**
 * The merge call (prompts/merge.ts), one direct call: same, corrects or different. Only a memory
 * that was offered can be named; any other id, a missing one or a wrong answer (BadAnswer) is
 * `different`, so nothing the model says reaches a memory outside the offer. A LoopWait goes up.
 */
export async function compareStatements(
  deps: LoopDeps,
  workspaceId: string,
  jobKind: 'merge' | 'dream',
  subject: { text: string; kind: string | null },
  offered: { id: string; text: string }[],
): Promise<Compared> {
  // A saved memory has no kind: the prompt reads it as a fact.
  const prompt = mergePrompt({ text: subject.text, kind: subject.kind ?? 'fact' }, offered);
  try {
    const answer = await callModel(deps, {
      workspaceId,
      jobKind,
      charsRead: offered.reduce((sum, other) => sum + other.text.length, subject.text.length),
      request: {
        system: prompt.system,
        messages: [{ role: 'user', content: prompt.user }],
        ...requestSchema('merge_answer', MergeAnswer),
      },
      schema: prompt.answer,
    });
    const named = offered.find((other) => other.id === answer.memoryId);
    if (answer.decision === 'different' || !named) return { decision: 'different' };
    return { decision: answer.decision, id: named.id };
  } catch (error) {
    if (error instanceof BadAnswer) return { decision: 'different' };
    throw error;
  }
}
