import { setTimeout as sleep } from 'node:timers/promises';
import type { ModelRequest } from '@onebrain/core';
import type { z } from 'zod';
import type { LoopState } from '../loop/guard.ts';
import { QuickAnswer, quickPrompt } from '../loop/prompts/access-quick.ts';
import { callModel } from '../models/call.ts';
import { BadAnswer, LoopWait } from '../models/errors.ts';
import { requestSchema } from '../models/parse.ts';
import { detectInstructions } from '../trust/detect.ts';
import type { LoopDeps } from '../types.ts';
import { speaksOfTheList } from './frame.ts';
import type { RuleForModel } from './types.ts';

// The quick look at old memories, before the models that decide are asked about them (ask.ts). A preview
// over a million has hundreds of thousands to look at, and nearly all have nothing to do with the rule: a
// model that does not think says so of 20 in a second. It only ever says who is asked next. What it
// names, or cannot tell, goes to the models that decide, and nothing it says hides or opens a memory.

/** The most memories one call of the quick look holds. Measured with 20, 50 and 100 (README). */
export const QUICK_PER_CALL = 20;
/** How long to wait where the endpoint allows no more calls just now, before the one other try. */
const REFUSED_MS = 2_000;
/** The longest answer: an entry a text takes about 35 tokens. */
const maxTokens = (texts: number) => 300 + 70 * texts;

/**
 * The question of the quick look: its request, and what an answer to it says (couldOf). Temperature 0, as
 * the check's: no secret hangs on a throw of the dice.
 */
export function quickQuestion(
  rule: Pick<RuleForModel, 'sentence'>,
  texts: string[],
): { request: ModelRequest; could: (answer: z.infer<typeof QuickAnswer>) => boolean[] } {
  const { system, user, marks } = quickPrompt(rule, texts);
  return {
    request: {
      system,
      messages: [{ role: 'user', content: user }],
      temperature: 0,
      maxTokens: maxTokens(texts.length),
      ...requestSchema('access_quick', QuickAnswer),
    },
    could: (answer) => couldOf(answer, marks).slice(1), // the first is the sentence of ours
  };
}

/** Letters nobody sees and a model can read. The quick look gets a text without them (plainText). */
const HIDDEN_LETTERS = /[\u{e0020}-\u{e007e}]/u;

/**
 * Whether the quick look may be shown a text. Not one that carries instructions aimed at an AI, nor one
 * that writes an entry of the list it would stand in or speaks about that list: either could talk the model
 * into a no, about itself or about the texts beside it, and nobody looks at a no again. Nor one with words
 * that would not reach it.
 */
export const quickMayRead = (text: string): boolean =>
  !detectInstructions(text) && !speaksOfTheList(text) && !HIDDEN_LETTERS.test(text);

/**
 * Which of the texts could fall under the rule, by the `marks` behind them. Only a plain no with the right
 * mark leaves one out: a text with no entry, or with two, was not looked at, and one with another mark was
 * not read to its end. A number no text has means the model counted otherwise than we did, and then no
 * entry can be trusted to be about its text.
 */
export function couldOf({ answers }: z.infer<typeof QuickAnswer>, marks: string[]): boolean[] {
  if (!answers.every(({ n }) => marks[n - 1] !== undefined)) return marks.map(() => true);
  return marks.map((mark, i) => {
    const [entry, more] = answers.filter(({ n }) => n === i + 1);
    const read = entry?.end.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '') === mark;
    return more !== undefined || !read || entry?.could !== false;
  });
}

/**
 * Which of `texts` could fall under the rule, in one metered call (jobKind `access`), or null when
 * nobody looked: the model of the quick look (pickQuick, models/chain.ts) has no key, does not answer, or
 * answers what cannot be used. The models that decide are asked about all of them then. `checked` as in
 * askRules (judge.ts). Throws LoopWait at the monthly cap alone. The caller shows it only what it may read
 * (quickMayRead).
 */
export async function quickLook(
  deps: LoopDeps,
  workspaceId: string,
  rule: RuleForModel,
  texts: string[],
  checked: LoopState,
): Promise<boolean[] | null> {
  const { request, could } = quickQuestion(rule, texts);
  const { temperature, ...plain } = request;
  const send = (asked: ModelRequest, state?: LoopState) =>
    callModel(deps, {
      workspaceId,
      jobKind: 'access',
      quick: true,
      charsRead: texts.reduce((sum, text) => sum + text.length, 0),
      request: asked,
      schema: QuickAnswer,
      ...(state ? { checked: state } : {}),
    });
  try {
    const answer = await send({ ...plain, temperature }, checked).catch(async (error) => {
      // Some models refuse a request that names a temperature (askOnce, judge.ts).
      if (error instanceof BadAnswer && error.kind === 'bad_request') return send(plain);
      if (!(error instanceof LoopWait) || error.trouble !== 'rate_limited') throw error;
      await sleep(REFUSED_MS);
      return send({ ...plain, temperature });
    });
    return could(answer);
  } catch (error) {
    if (error instanceof BadAnswer) return null;
    if (error instanceof LoopWait && error.reason !== 'cap') return null;
    throw error;
  }
}
