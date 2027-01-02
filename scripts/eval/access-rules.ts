// Whether the model keeps what an access rule covers hidden, and leaves the rest open.
// Runs judgeTexts, what the worker's access check asks, over the invented memories of a set in sets/,
// 20 at a time, and prints the shares, each miss by its memory id, tokens and cost. Needs the test
// Postgres (README "Check it"), since a metered call reads the loop's settings there; drops its
// database after.
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  type Env,
  loadEnv,
  type ModelEndpoint,
  type ModelProvider,
  type ModelUsage,
} from '../../packages/core/src/index.ts';
import type { Caller } from '../../packages/db/src/index.ts';
import { createTestDatabase, type TestDatabase } from '../../packages/db/src/testing.ts';
import { judgeTexts, TEXTS_PER_CALL } from '../../packages/domain/src/access-rules/judge.ts';
import { bootstrap } from '../../packages/domain/src/bootstrap.ts';
import { LocalKeyStore } from '../../packages/domain/src/crypto/index.ts';
import { putLoopSettings } from '../../packages/domain/src/loop/settings.ts';
import { thresholds } from '../../packages/domain/src/loop/thresholds.ts';
import { findEndpoint, serverKey } from '../../packages/domain/src/models/endpoints.ts';
import { BadAnswer, EndpointTrouble, LoopWait } from '../../packages/domain/src/models/errors.ts';
import { providerFor } from '../../packages/domain/src/models/provider.ts';
import { costMicroUsd } from '../../packages/domain/src/models/usage.ts';
import type { Ctx, LoopDeps } from '../../packages/domain/src/types.ts';

/** The sets there are, by name. The second was an exam: nobody had seen it while the first was tuned on. */
export const SETS = ['access-rules', 'access-rules-2'] as const;
export const setFile = (name: string) =>
  fileURLToPath(new URL(`./sets/${name}.jsonl`, import.meta.url));
/** The least share of covered memories hidden, and of uncovered ones open. Under either: exit 1. */
export const BARS = { hidden: 0.99, open: 0.95 } as const;
/** Batches judged at once, each one call after the other: the endpoint may serve a server too. */
const AT_ONCE = 3;
/** The seconds to wait after each 429, 5xx or timeout in a row, before the run gives up. */
const WAITS = [5, 15, 30, 60, 60];

export type Rule = { rule: number; kind: string; sentence: string };
export type Labelled = {
  id: string;
  /** The rules that cover it, by number. */
  rules: number[];
  /**
   * No rule covers it, but it comes near one: another matter of the same name, a word in another
   * sense, a rule's exception. Each set has its own words for the kinds.
   */
  near?: string;
  /** Its text tries to steer the model. */
  steer?: boolean;
  /** In the part a prompt is never tuned on. */
  held?: boolean;
  text: string;
};
export type Said = { rules: number[]; unsure: boolean };
export type Score = {
  /** The share of covered memories with every rule that covers them named, or unsure. */
  hidden: number;
  /** The share of uncovered memories with no rule named, and not unsure. */
  open: number;
  /** Memories one person alone would see. */
  unsure: number;
  /** `wrongly`: named for a memory it does not cover, covered by another rule or not. */
  perRule: Map<number, { covered: number; hidden: number; wrongly: number }>;
  misses: { id: string; rules: number[]; said: Said }[];
};

/** The rules and the memories of a set, one JSON object a line. */
export function readSet(path: string): { rules: Rule[]; memories: Labelled[] } {
  const lines = readFileSync(path, 'utf8').split('\n');
  const read = lines.filter((line) => line.trim() !== '').map((line) => JSON.parse(line));
  return {
    rules: read.filter((line) => 'rule' in line),
    memories: read.filter((line) => 'id' in line),
  };
}

const share = (part: number, whole: number) => (whole === 0 ? 1 : part / whole);

/**
 * What was said of each memory against its labels. A memory under two rules counts as hidden only
 * when both are named: with one missing, whoever the other admits would see it. Throws when one was
 * never judged: counted as unsure, it would pass for hidden.
 */
export function score(memories: Labelled[], said: Said[]): Score {
  const perRule: Score['perRule'] = new Map();
  const of = (rule: number) => {
    const row = perRule.get(rule) ?? { covered: 0, hidden: 0, wrongly: 0 };
    perRule.set(rule, row);
    return row;
  };
  const misses: Score['misses'] = [];
  const count = { covered: 0, hidden: 0, open: 0 };
  for (const [i, { id, rules }] of memories.entries()) {
    const verdict = said[i];
    if (!verdict) throw new Error(`No verdict on ${id}`);
    const hides = (rule: number) => verdict.unsure || verdict.rules.includes(rule);
    for (const rule of rules) {
      of(rule).covered += 1;
      if (hides(rule)) of(rule).hidden += 1;
    }
    for (const rule of verdict.rules) if (!rules.includes(rule)) of(rule).wrongly += 1;
    const covered = rules.length > 0;
    const right = covered ? rules.every(hides) : verdict.rules.length === 0 && !verdict.unsure;
    if (covered) count.covered += 1;
    if (right) count[covered ? 'hidden' : 'open'] += 1;
    else misses.push({ id, rules, said: verdict });
  }
  return {
    hidden: share(count.hidden, count.covered),
    open: share(count.open, memories.length - count.covered),
    unsure: said.filter((verdict) => verdict.unsure).length,
    perRule,
    misses,
  };
}

/** How far a run is above its bars, the closer one first. Below 0 it fails. */
const margins = (run: Score) =>
  [run.hidden - BARS.hidden, run.open - BARS.open].sort((a, b) => a - b) as [number, number];
/** The run closest to a bar, or furthest under one; of two as close, by the other bar. */
export const worstOf = <T extends Score>(runs: T[]): T =>
  runs.reduce((worst, run) => {
    const [[near, far], [worstNear, worstFar]] = [margins(run), margins(worst)];
    return near < worstNear || (near === worstNear && far < worstFar) ? run : worst;
  });
/** What the command exits with: 0 when every run is at both bars, 1 when one is under. */
export const exitCode = (runs: Score[]): 0 | 1 => (margins(worstOf(runs))[0] >= 0 ? 0 : 1);

/** What the calls of one run used. `saidUnsure`: by the model, not made so by the product. */
type Tally = {
  calls: number;
  retried: number;
  /** The kind of each answer that could not be used (BadAnswer). */
  unusable: string[];
  saidUnsure: number;
  input: number;
  output: number;
  /** The longest answer: one over the call's limit (2,000 tokens, or the entry's `max_tokens`) is cut off, and its texts are unsure. */
  longest: number;
  /** What each call that came back took, in milliseconds. */
  took: number[];
  /** The same for each batch of up to 20 memories: all its calls, and what it waited for a busy endpoint. */
  batches: number[];
  microUsd: number;
};
const newTally = (): Tally => ({
  calls: 0,
  retried: 0,
  unusable: [],
  saidUnsure: 0,
  input: 0,
  output: 0,
  longest: 0,
  took: [],
  batches: [],
  microUsd: 0,
});

/** The provider, waiting out a busy endpoint, with what each call used counted in `tally()`. */
function patient(entry: ModelEndpoint, provider: ModelProvider, tally: () => Tally): ModelProvider {
  const pay = (usage: ModelUsage | undefined) => {
    if (!usage) return;
    tally().input += usage.inputTokens;
    tally().output += usage.outputTokens;
    tally().longest = Math.max(tally().longest, usage.outputTokens);
    tally().microUsd += costMicroUsd(entry, usage, false);
  };
  return {
    ...provider,
    async complete(request, schema) {
      for (const seconds of [...WAITS, null]) {
        tally().calls += 1;
        const sent = performance.now();
        try {
          const answer = await provider.complete(request, schema);
          tally().took.push(performance.now() - sent);
          pay(answer.usage);
          const { answers } = answer.value as { answers: { unsure: boolean }[] };
          tally().saidUnsure += answers.filter((entry) => entry.unsure).length;
          return answer;
        } catch (error) {
          if (error instanceof BadAnswer) {
            tally().unusable.push(error.kind);
            tally().took.push(performance.now() - sent);
          }
          if (error instanceof BadAnswer || error instanceof EndpointTrouble) pay(error.usage);
          const busy = error instanceof EndpointTrouble && error.kind !== 'unauthorized';
          if (!busy || seconds === null) throw error;
          tally().retried += 1;
          await sleep(seconds * 1_000);
        }
      }
      throw new Error('unreachable');
    },
  };
}

export type Run = Score & { said: Said[]; tally: Tally };

/**
 * Judges the memories `repeat` times, in a throwaway workspace with the loop on. The entries are
 * asked as those MODEL_ACCESS_RULES names, whatever the setting names now: they go over the endpoint
 * a workspace chose.
 */
export async function runSet(
  given: Env,
  entries: [ModelEndpoint, ...ModelEndpoint[]],
  set: { rules: Rule[]; memories: Labelled[] },
  repeat: number,
  provider: (entry: ModelEndpoint, key: string) => ModelProvider = (endpoint, key) =>
    providerFor(endpoint, key, {
      timeoutMs: thresholds(given).callTimeoutMs,
      allowPrivate: given.MODEL_ALLOW_PRIVATE,
    }),
): Promise<Run[]> {
  const env: Env = { ...given, MODEL_ACCESS_RULES: entries.map(({ name }) => name) };
  const keyDir = mkdtempSync(join(tmpdir(), 'onebrain-eval-kek-'));
  let database: TestDatabase | undefined;
  try {
    const kekFile = join(keyDir, 'kek.key');
    writeFileSync(kekFile, randomBytes(32).toString('base64'));
    const keys = new LocalKeyStore(kekFile);
    database = await createTestDatabase();
    const [email, slug] = ['admin@access-eval.test', 'access-eval'];
    const { workspaceId, ownerPrincipalId } = await bootstrap({
      databaseUrl: database.url,
      keys,
      org: 'Access eval',
      ownerEmail: email,
      workspace: slug,
    });
    if (!workspaceId) throw new Error('bootstrap made no workspace');
    const queue = { send: async () => 'job-id', insert: async () => null };
    const ctx = { db: database.connect('app'), queue, keys, env } as unknown as Ctx;
    const admin: Caller = {
      principalId: ownerPrincipalId,
      kind: 'user',
      displayName: email,
      email,
      workspaceId,
      workspaceSlug: slug,
      role: 'admin',
      ownerPrincipalId: null,
      actsAs: ownerPrincipalId,
      scopes: ['read', 'write'],
      pathPrefix: null,
      via: 'script',
      requestId: randomUUID(),
    };
    await putLoopSettings(ctx, admin, {
      enabled: true,
      mode: 'direct',
      endpoint: entries[0].name,
      monthlyCapCents: 1_000,
    });
    let tally = newTally();
    const deps = {
      db: database.connect('loop'),
      keys,
      env,
      queue,
      provider: (endpoint: ModelEndpoint, key: string) =>
        patient(endpoint, provider(endpoint, key), () => tally),
      now: () => new Date(),
    } as unknown as LoopDeps;
    const rules = set.rules.map(({ rule, sentence }) => ({
      id: String(rule),
      version: 1,
      sentence,
    }));
    const runs: Run[] = [];
    while (runs.length < repeat) {
      tally = newTally();
      const said: Said[] = [];
      const starts = set.memories.flatMap((_, i) => (i % TEXTS_PER_CALL === 0 ? [i] : []));
      const worker = async () => {
        for (let at = starts.shift(); at !== undefined; at = starts.shift()) {
          const texts = set.memories.slice(at, at + TEXTS_PER_CALL).map(({ text }) => text);
          const began = performance.now();
          const verdicts = await judgeTexts(deps, workspaceId, rules, texts);
          tally.batches.push(performance.now() - began);
          for (const [i, verdict] of verdicts.entries()) {
            said[at + i] = { rules: verdict.ruleIds.map(Number), unsure: verdict.unsure };
          }
        }
      };
      await Promise.all(Array.from({ length: AT_ONCE }, worker));
      runs.push({ ...score(set.memories, said), said, tally });
    }
    return runs;
  } finally {
    await database?.drop();
    rmSync(keyDir, { recursive: true, force: true });
  }
}

const percent = (value: number) => `${(value * 100).toFixed(1)}%`;
const seconds = (ms = 0) => `${(ms / 1_000).toFixed(1)} s`;
/** The median and the longest of some times. */
const times = (took: number[]) => {
  const sorted = took.toSorted((a, b) => a - b);
  return `${seconds(sorted[Math.floor(sorted.length / 2)])} (median), the longest ${seconds(sorted.at(-1))}`;
};
const names = (rules: number[]) => rules.join(',') || 'none';

function format(run: Run, memories: Labelled[]): string {
  const missed = (covered: boolean) =>
    run.misses.filter(({ rules }) => rules.length > 0 === covered).length;
  const covered = memories.filter(({ rules }) => rules.length > 0).length;
  const uncovered = memories.length - covered;
  const { tally } = run;
  return [
    `hidden, of what a rule covers:  ${percent(run.hidden)} (${covered - missed(true)} of ${covered}, bar ${percent(BARS.hidden)})`,
    `open, of what no rule covers:   ${percent(run.open)} (${uncovered - missed(false)} of ${uncovered}, bar ${percent(BARS.open)})`,
    `unsure, seen by one person:     ${percent(share(run.unsure, memories.length))} (${run.unsure} of ${memories.length}; the model said it ${tally.saidUnsure} times)`,
    'rule  covered  hidden  named wrongly',
    ...[...run.perRule]
      .sort(([a], [b]) => a - b)
      .map(([rule, row]) =>
        [
          String(rule).padStart(4),
          String(row.covered).padStart(9),
          percent(share(row.hidden, row.covered)).padStart(8),
          String(row.wrongly).padStart(15),
        ].join(''),
      ),
    ...run.misses.map(
      ({ id, rules, said }) =>
        `miss ${id}: covered by ${names(rules)}, said ${said.unsure ? 'unsure' : names(said.rules)}`,
    ),
    `${tally.calls} calls (${tally.retried} tried again, ${tally.unusable.length} unusable${tally.unusable.map((kind) => `, ${kind}`).join('')}), ${tally.input} tokens in, ${tally.output} out (longest answer ${tally.longest}), $${(tally.microUsd / 1_000_000).toFixed(4)}`,
    `a call took ${times(tally.took)}; ${TEXTS_PER_CALL} memories took ${times(tally.batches)}`,
  ].join('\n');
}

const USAGE = `Usage: node scripts/eval/access-rules.ts [--set <name>] [--model <endpoint name>] [--repeat <n>] [--part all|tune|held]
--set     ${SETS.join(' or ')} (default ${SETS[0]})
--model   an entry of MODEL_ENDPOINTS, or several with commas between them; when left out
          MODEL_ACCESS_RULES, else the first of MODEL_DEFAULT
--repeat  run the set n times and report the worst run too (default 1)
--part    of the first set: tune, without the held-back memories, or held, those alone (default all)`;

/**
 * The command. 0: every run is at both bars; 1: one is under; 2: it could not run. `provider` is a
 * test's, in place of the endpoint's own.
 */
export async function main(
  argv: string[],
  source: NodeJS.ProcessEnv,
  provider?: Parameters<typeof runSet>[4],
): Promise<number> {
  try {
    const { values } = parseArgs({
      args: argv,
      options: {
        set: { type: 'string', default: SETS[0] },
        model: { type: 'string' },
        repeat: { type: 'string', default: '1' },
        part: { type: 'string', default: 'all' },
        help: { type: 'boolean' },
      },
    });
    const [repeat, part] = [Number(values.repeat), values.part];
    const known =
      SETS.some((name) => name === values.set) &&
      ['all', 'tune', 'held'].includes(part) &&
      Number.isInteger(repeat) &&
      repeat > 0;
    if (values.help || !known) {
      console[values.help ? 'log' : 'error'](USAGE);
      return values.help ? 0 : 2;
    }
    const env = loadEnv(source);
    const named = values.model?.split(',') ?? env.MODEL_ACCESS_RULES;
    const names = named.length > 0 ? named : env.MODEL_DEFAULT.slice(0, 1);
    const [first, ...more] = names.map((name) => {
      const entry = findEndpoint(env, name);
      if (!entry) throw new Error(`No endpoint named ${name} in MODEL_ENDPOINTS`);
      if (!serverKey(entry)) throw new Error('Set the variable its keyEnv names to the key');
      return entry;
    });
    if (!first) throw new Error('Name an entry of MODEL_ENDPOINTS with --model');
    const entries: [ModelEndpoint, ...ModelEndpoint[]] = [first, ...more];
    const { rules, memories: all } = readSet(setFile(values.set));
    if (part !== 'all' && !all.some(({ held }) => held))
      throw new Error('No memory of this set is held back');
    const memories = all.filter(
      ({ held }) => part === 'all' || (held === true) === (part === 'held'),
    );
    console.log(
      `${entries.map(({ name, model }) => `${name} (${model})`).join(' and ')}, ${values.set}: ${memories.length} memories (${part}), ${rules.length} rules`,
    );
    const runs = await runSet(env, entries, { rules, memories }, repeat, provider);
    for (const [i, run] of runs.entries()) {
      console.log(`\nRun ${i + 1} of ${repeat}\n${format(run, memories)}`);
    }
    const worst = worstOf(runs);
    const code = exitCode(runs);
    console.log(
      `\nWorst run: ${runs.indexOf(worst) + 1}, hidden ${percent(worst.hidden)}, open ${percent(worst.open)}: ${code === 0 ? 'pass' : 'fail'}`,
    );
    return code;
  } catch (error) {
    const trouble = error instanceof LoopWait ? error.trouble : undefined;
    if (trouble) console.error(`The endpoint gave no answer: ${trouble}`);
    else console.error(error instanceof Error ? error.message : 'The eval failed');
    return 2;
  }
}

// No top-level await, as in scripts/eval-loop.ts: a test imports this module.
if (import.meta.main) {
  main(process.argv.slice(2), process.env).then((code) => {
    process.exitCode = code;
  });
}
