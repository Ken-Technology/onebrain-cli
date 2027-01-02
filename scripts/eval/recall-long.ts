// The long prompts of the recall eval (`recall.ts --long`): each prompt of recall-questions.jsonl set
// into an agent's brief from sets/recall-briefs.json (a shared opening, rules, the prompt as the task,
// details, house rules), once near the start, once in the middle and once near the end. The prompts held
// back sit in briefs and details of their own, which no choice of what to ask was tuned on.
import { createHash } from 'node:crypto';
import { type Answer, type Prompt, type RecallRun, type Score, score, worst } from './recall.ts';
import briefSet from './sets/recall-briefs.json' with { type: 'json' };

export const PLACES = ['start', 'middle', 'end'] as const;
export type Place = (typeof PLACES)[number];

type Brief = { opening: string; rules: string[]; lead: string; after: string; house: string };
export type Briefs = Record<'tune' | 'held', { briefs: Brief[]; details: string[] }>;

export type LongPrompt = Prompt & { place: Place; part: 'tune' | 'held' };

const SHORTEST = 1_500;
const LONGEST = 8_000;

/** A number that never moves, from what names the prompt. */
const pick = (name: string) => createHash('sha256').update(name).digest().readUInt32BE(0);

export const BRIEFS: Briefs = briefSet;

/** One brief of `length` characters or a little more (as far as the details reach), the prompt at `place`. */
function brief({ briefs, details }: Briefs['tune'], prompt: Prompt, place: Place): string {
  const seed = pick(`${prompt.id} ${place}`);
  const one = briefs[seed % briefs.length];
  if (!one) throw new Error('recall-briefs.json has no brief');
  const { opening, rules, lead, after, house } = one;
  const task = `${lead.replace('{q}', () => prompt.prompt)}\n\n${after}`;
  const length = SHORTEST + (pick(`length ${prompt.id} ${place}`) % (LONGEST - SHORTEST));
  let size = [opening, ...rules, task, house].join('\n\n').length;
  const used: string[] = [];
  for (let i = 0; i < details.length && size < length; i++) {
    const detail = details[(seed + i) % details.length] ?? '';
    used.push(detail);
    size += detail.length + 2;
  }
  const half = Math.ceil(used.length / 2);
  const parts = {
    start: [opening, task, ...rules, ...used, house],
    middle: [opening, ...rules, ...used.slice(0, half), task, ...used.slice(half), house],
    end: [opening, ...rules, ...used, task, house],
  }[place];
  return parts.join('\n\n').slice(0, LONGEST);
}

export function longPrompts(
  prompts: Prompt[],
  briefs: Briefs,
  partOf: (id: string) => 'tune' | 'held',
): LongPrompt[] {
  return prompts.flatMap((prompt) => {
    const part = partOf(prompt.id);
    return PLACES.map((place) => ({
      ...prompt,
      id: `${prompt.id}@${place}`,
      prompt: brief(briefs[part], prompt, place),
      place,
      part,
    }));
  });
}

/** What the long prompts add to the scores: how often a right memory is there, and a wrong one. */
export type Hits = { asked: number; hit: number; wrong: number };

/** `hit`: the share of the prompts that expect a memory where one was shown. `wrong`: the share of all
 * prompts where something neither expected nor acceptable was shown. */
export function hits(prompts: Prompt[], answers: Answer[]): Hits {
  const shownFor = new Map(answers.map((answer) => [answer.prompt, answer.shown]));
  let asked = 0;
  let hit = 0;
  let wrong = 0;
  for (const { id, expected, acceptable } of prompts) {
    const shown = shownFor.get(id) ?? [];
    if (expected.length > 0) {
      asked += 1;
      if (shown.some((one) => expected.includes(one.id))) hit += 1;
    }
    if (shown.some((one) => !(expected.includes(one.id) || acceptable.includes(one.id))))
      wrong += 1;
  }
  return {
    asked,
    hit: asked === 0 ? 0 : hit / asked,
    wrong: prompts.length === 0 ? 0 : wrong / prompts.length,
  };
}

const percent = (value: number) => `${(value * 100).toFixed(1)}%`;
const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor((sorted.length - 1) / 2)] ?? 0;
};

/** The worst of the runs for one set of prompts: of the answers with the embedding, or without. */
function row(
  name: string,
  prompts: LongPrompt[],
  runs: Answer[][],
  others: Set<string>,
): { line: string; leaks: number } {
  const ids = new Set(prompts.map((prompt) => prompt.id));
  const inSet = runs.map((answers) => answers.filter((a) => ids.has(a.prompt)));
  const found = inSet.map((answers) => hits(prompts, answers));
  const s: Score = worst(inSet.map((answers) => score(prompts, answers, others)));
  const hit = Math.min(...found.map((one) => one.hit));
  const wrong = Math.max(...found.map((one) => one.wrong));
  return {
    line: `| ${name} | ${percent(hit)} | ${percent(s.recall)} | ${percent(wrong)} | ${percent(s.junk)} | ${percent(s.quiet)} | ${s.shown} | ${s.leaks} |`,
    leaks: s.leaks,
  };
}

/** The tables of `--long`: each part, all places and each alone, then what was asked and in what time. */
export function formatLong(
  prompts: LongPrompt[],
  parts: readonly ('tune' | 'held')[],
  results: RecallRun[],
  others: Set<string>,
): { text: string; leaked: boolean } {
  const lines: string[] = [];
  let leaked = false;
  for (const part of parts) {
    const inPart = prompts.filter((prompt) => prompt.part === part);
    lines.push(
      `\n${part === 'tune' ? 'Tuned on' : 'Held back'}: ${inPart.length} long prompts`,
      '| the question sits | a right one shown | recall@3 | something wrong shown | junk | quiet when nothing fits | shown | leaks |',
      '|---|---|---|---|---|---|---|---|',
    );
    const rows: [string, LongPrompt[], Answer[][]][] = [];
    const meaning = results.map((result) => result.answers['onebrain recall']);
    rows.push(['anywhere', inPart, meaning]);
    for (const place of PLACES) {
      rows.push([`at the ${place}`, inPart.filter((p) => p.place === place), meaning]);
    }
    rows.push(['anywhere, embedding failed', inPart, results.map((r) => r.wordsOnly.recall)]);
    for (const [name, of, runs] of rows) {
      const made = row(name, of, runs, others);
      leaked ||= made.leaks > 0;
      lines.push(made.line);
    }
  }
  const shown = new Set(prompts.filter((p) => parts.includes(p.part)).map((p) => p.id));
  const asked = (results[0]?.asked ?? []).filter((_, i) => shown.has(prompts[i]?.id ?? ''));
  const queries = asked.flatMap((one) => one.query ?? []);
  const times = asked.map((one) => one.ms);
  lines.push(
    `\nAsked for ${queries.length} of ${asked.length}: median ${median(queries.map((q) => q.length))} characters and ${median(queries.map((q) => q.split(' ').length))} words; ${new Set(queries).size} different queries. The command took ${median(times).toFixed(2)} ms at the median and ${Math.max(0, ...times).toFixed(1)} ms at most to make the query, secrets masked.`,
  );
  return { text: lines.join('\n'), leaked };
}
