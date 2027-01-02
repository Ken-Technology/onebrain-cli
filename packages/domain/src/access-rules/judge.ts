import type { z } from 'zod';
import type { LoopState } from '../loop/guard.ts';
import { AccessAnswer, accessPrompt, type KnownBefore } from '../loop/prompts/access.ts';
import { assertCanCall, callModel } from '../models/call.ts';
import { statesFor } from '../models/chain.ts';
import { BadAnswer } from '../models/errors.ts';
import { requestSchema } from '../models/parse.ts';
import { detectInstructions } from '../trust/detect.ts';
import type { LoopDeps } from '../types.ts';
import type { RuleForModel, RuleVerdict } from './types.ts';

/** The most texts one call holds. */
export const TEXTS_PER_CALL = 20;

const UNSURE: RuleVerdict = { ruleIds: [], unsure: true };

/** What one call says of one text: the rules it names, also those it is unsure about. */
type Said = { ruleIds: string[]; unsure: boolean };

/**
 * The texts are messages between agents (DEV-33773): `before[i]` is what the receiver of text i read
 * before it. Somebody waits for the verdict on one, and what it lets through is read at once.
 */
type Messages = { before: (KnownBefore | undefined)[] };

/**
 * Whether a text, or what its receiver read before it, carries instructions aimed at an AI. Such a
 * text is asked about alone, and "no rule" is never taken from the model for it.
 */
export const talksToModel = (text: string, before?: KnownBefore): boolean =>
  detectInstructions(text) || (before ?? []).some((one) => detectInstructions(one.text));

/**
 * What one entry of the answer says of its text, or null when it cannot be used: no entry, two of
 * them, or a rule number that was not in the list.
 */
function saidOf(
  entries: z.infer<typeof AccessAnswer>['answers'],
  rules: RuleForModel[],
): Said | null {
  const [entry] = entries;
  if (!entry || entries.length > 1) return null;
  const ruleIds = entry.rules.map((number) => rules[number - 1]?.id);
  if (!ruleIds.every((id) => id !== undefined)) return null;
  return { ruleIds, unsure: entry.unsure };
}

/**
 * The verdict on one text from what each look said of it, or null when one of them said nothing
 * usable: nobody knows then what it would have named. Every rule a look names counts, once one of
 * them names one for sure. With none for sure, a look that is unsure makes the text unsure. Text
 * that carries instructions aimed at an AI (`talks`) is never taken as covered by no rule: it may have
 * talked the model into it.
 *
 * Of a message one look that is unsure is enough, whatever another names (`message`): its receiver may
 * pass the rule that was named, and would read what nobody could tell about. A memory goes under the
 * named rule then, and a person can still decide about it.
 */
function verdictOf(
  said: (Said | null)[],
  { talks, message }: { talks: boolean; message: boolean },
): RuleVerdict | null {
  const all = said.filter((one) => one !== null);
  if (all.length < said.length) return null;
  if (message && all.some(({ unsure }) => unsure)) return UNSURE;
  if (all.some(({ ruleIds, unsure }) => ruleIds.length > 0 && !unsure)) {
    return { ruleIds: [...new Set(all.flatMap(({ ruleIds }) => ruleIds))], unsure: false };
  }
  if (all.some(({ unsure }) => unsure) || talks) return UNSURE;
  return { ruleIds: [], unsure: false };
}

/**
 * The rules in two halves: every second one, in the order given, oldest first (activeRules). The
 * same rules always give the same halves, and a new one moves no other.
 */
const halvesOf = (rules: RuleForModel[]): RuleForModel[][] =>
  [0, 1].map((half) => rules.filter((_, i) => i % 2 === half)).filter((half) => half.length > 0);

/** One look at the texts: which model, and the rules it is shown. */
type Look = { endpoint: string | null; rules: RuleForModel[] };

/**
 * The looks each text gets, a call each. Of several rules that cover one text, a model now and then
 * names only the first, and another model mostly misses it elsewhere: each model there is for this
 * (MODEL_ACCESS_RULES) sees every rule. One alone sees them in two halves, which mostly parts such
 * rules. Both ways are measured (README, "Access rules quality").
 */
const looksOf = (models: LoopState[], rules: RuleForModel[]): Look[] =>
  models.length > 1
    ? models.map(({ endpoint }) => ({ endpoint, rules }))
    : halvesOf(rules).map((half) => ({ endpoint: null, rules: half }));

/**
 * One call about texts that may share it. A number no text has means the model counted otherwise
 * than we did, and then no entry can be trusted to be about its text: all are null.
 */
async function askOnce(
  deps: LoopDeps,
  workspaceId: string,
  { endpoint, rules }: Look,
  texts: string[],
  before: (KnownBefore | undefined)[],
  checked: LoopState | undefined,
): Promise<(Said | null)[]> {
  const prompt = accessPrompt(rules, texts, before);
  const read = [...texts, ...before.flatMap((one) => (one ?? []).map(({ text }) => text))];
  const send = (extra: { temperature?: number }, state?: LoopState) =>
    callModel(deps, {
      workspaceId,
      jobKind: 'access',
      endpoint,
      charsRead: read.reduce((sum, text) => sum + text.length, 0),
      request: {
        system: prompt.system,
        messages: [{ role: 'user', content: prompt.user }],
        ...extra,
        ...requestSchema('access_answer', AccessAnswer),
      },
      schema: AccessAnswer,
      ...(state ? { checked: state } : {}),
    });
  try {
    // Temperature 0: a secret may not depend on a throw of the dice. Some models refuse a request
    // that names one, which costs nothing, and they are asked without it. An empty answer is asked
    // for once more: now and then a model that thinks goes on until it is cut off, before its first
    // word, and that would leave every text of the call undecided.
    const { answers } = await send({ temperature: 0 }, checked).catch((error) => {
      if (error instanceof BadAnswer && error.kind === 'bad_request') return send({});
      if (error instanceof BadAnswer && error.kind === 'empty') return send({ temperature: 0 });
      throw error;
    });
    const isText = (n: number) => Number.isInteger(n) && n >= 1 && n <= texts.length;
    if (!answers.every(({ n }) => isText(n))) return texts.map(() => null);
    return texts.map((_, i) =>
      saidOf(
        answers.filter(({ n }) => n === i + 1),
        rules,
      ),
    );
  } catch (error) {
    if (error instanceof BadAnswer) return texts.map(() => null);
    throw error;
  }
}

/**
 * judgeTexts, but null for a text the model gave no usable answer for, so the check can ask again
 * and count its tries (check.ts). A text that carries instructions aimed at an AI is asked about in
 * a call of its own: beside others it could talk the model into opening theirs. `checked` is what
 * the caller's own assertCanCall answered for the first call (ModelCall.checked).
 *
 * The looks at memories go out one after the other. Those at `messages` go out at once, as somebody
 * waits: the answer takes as long as the slower look.
 */
export async function askRules(
  deps: LoopDeps,
  workspaceId: string,
  rules: RuleForModel[],
  texts: string[],
  checked?: LoopState,
  messages?: Messages,
): Promise<(RuleVerdict | null)[]> {
  if (texts.length > TEXTS_PER_CALL) {
    throw new Error(`askRules: at most ${TEXTS_PER_CALL} texts a call`);
  }
  // No rule covers anything, and nothing is worth a call.
  if (rules.length === 0 || texts.length === 0)
    return texts.map(() => ({ ruleIds: [], unsure: false }));
  const numbered = texts.map((text, at) => ({ text, at }));
  const talks = ({ text, at }: { text: string; at: number }) =>
    talksToModel(text, messages?.before[at]);
  const alone = numbered.filter(talks);
  const together = numbered.filter((one) => !alone.includes(one));
  const verdicts: (RuleVerdict | null)[] = texts.map(() => null);
  let state: LoopState | undefined =
    checked ?? (await assertCanCall(deps, workspaceId, { jobKind: 'access' }));
  const looks = looksOf(statesFor(deps, state, 'access'), rules);
  for (const group of [together, ...alone.map((one) => [one])]) {
    if (group.length === 0) continue;
    const shown = group.map(({ text }) => text);
    const before = group.map(({ at }) => messages?.before[at]);
    const ask = (look: Look) => {
      const first = state;
      state = undefined; // one cap check a call: that one was for the first
      return askOnce(deps, workspaceId, look, shown, before, first);
    };
    const said: (Said | null)[][] = [];
    if (messages) {
      // Each is waited for, also when one fails: a call that is still out belongs to whoever asked.
      const calls = await Promise.allSettled(looks.map(ask));
      for (const call of calls) {
        if (call.status === 'rejected') throw call.reason;
        said.push(call.value);
      }
    } else {
      for (const look of looks) said.push(await ask(look));
    }
    for (const [i, one] of group.entries()) {
      verdicts[one.at] = verdictOf(
        said.map((call) => call[i] ?? null),
        { talks: talks(one), message: messages !== undefined },
      );
    }
  }
  return verdicts;
}

/**
 * Which of `rules` cover each text, one verdict a text, in order: one metered call (jobKind
 * `access`) for each look (looksOf) at 20 texts or fewer, as many again for each text that
 * carries instructions aimed at an AI, and a second try for an empty answer. The model only
 * picks from the rules it is shown. Anything unexpected is unsure, which shows the text to one
 * person and never to more. Throws LoopWait at the monthly cap, with no endpoint, with the
 * loop off, or when the endpoint is in trouble.
 */
export async function judgeTexts(
  deps: LoopDeps,
  workspaceId: string,
  rules: RuleForModel[],
  texts: string[],
): Promise<RuleVerdict[]> {
  const verdicts = await askRules(deps, workspaceId, rules, texts);
  return verdicts.map((verdict) => verdict ?? UNSURE);
}

/**
 * judgeTexts for messages between agents, each read as somebody reads it who has `before[i]` before
 * them. Stricter than for a memory: one look that is unsure makes the message unsure (verdictOf).
 */
export async function judgeMessages(
  deps: LoopDeps,
  workspaceId: string,
  rules: RuleForModel[],
  texts: string[],
  before: (KnownBefore | undefined)[],
): Promise<RuleVerdict[]> {
  const verdicts = await askRules(deps, workspaceId, rules, texts, undefined, { before });
  return verdicts.map((verdict) => verdict ?? UNSURE);
}
