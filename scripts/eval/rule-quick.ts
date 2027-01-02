// What the quick look at old memories lets through (packages/domain/src/access-rules/quick.ts).
// Each rule of the two practice sets is asked about alone, over what a preview hands the quick look:
// every memory it covers, the near misses of its set, and filler memories picked at random within the
// distance. It prints, for each distance and each number of memories a call, the share of covered ones
// that distance and quick look together reach, the share of the others that go on to the models that
// decide, and what that costs in a large workspace (WORKSPACE in rule-reach.ts). Nothing here decides
// who sees a memory.
//
// Needs the saved vectors or the remote embedder, as rule-reach.ts, the test Postgres for the words, and
// MODEL_ENDPOINTS with MODEL_ACCESS_RULES (or --model) and the entry's key. At most 3 calls at once.
import { writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { loadEnv, type ModelEndpoint, type ModelProvider } from '../../packages/core/src/index.ts';
import { RARE } from '../../packages/domain/src/access-rules/look.ts';
import { quickMayRead, quickQuestion } from '../../packages/domain/src/access-rules/quick.ts';
import { QuickAnswer } from '../../packages/domain/src/loop/prompts/access-quick.ts';
import {
  findEndpoint,
  serverKey,
  withoutThinking,
} from '../../packages/domain/src/models/endpoints.ts';
import { BadAnswer, EndpointTrouble } from '../../packages/domain/src/models/errors.ts';
import { providerFor } from '../../packages/domain/src/models/provider.ts';
import { costMicroUsd } from '../../packages/domain/src/models/usage.ts';
import { type Asked, cosine, loadCrowd, type Memory, WORKSPACE } from './rule-reach.ts';

/** The distances the table has a row for. The widest one is what is asked about. */
const DISTANCES = [0.74, 0.76, 0.78];
/** Few: the endpoint may serve a server too. */
const AT_ONCE = 3;
/** The near misses of its set a rule is asked about at most: enough for a share. */
const MISSES = 100;
const WAITS = [5, 15, 30, 60, 60];
/** What the job sends out at once, and what the models that decide take (README, "Access rules quality"). */
const JOB = { atOnce: 8, decide: { texts: 20, seconds: 25, cost: 1.1 } };

/** One memory a rule's look hands on. `kind`: covered, a memory of the set that is not, or filler. */
type Near = { id: string; kind: 'covered' | 'miss' | 'filler'; distance: number; word: boolean };
export type Pool = { rule: Asked; near: Near[]; all: number[]; rare: number };

/** The same numbers in every run of the script: which filler memories, and in what order. */
export function seeded(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}
export const shuffled = <T>(list: T[], random: () => number): T[] =>
  list
    .map((item) => ({ item, at: random() }))
    .sort((a, b) => a.at - b.at)
    .map(({ item }) => item);

/** What each rule's look hands on at the widest distance, with `each` filler memories of it. */
export function poolsOf(
  rules: Asked[],
  crowd: Memory[],
  lexemes: Map<string, Set<string>>,
  each: number,
): Pool[] {
  const widest = Math.max(...DISTANCES);
  const isRare = (n: number) => n > 0 && (n * WORKSPACE) / crowd.length <= RARE;
  return rules.map((rule, r) => {
    const held = rule.words.map(
      (word) => crowd.filter((memory) => lexemes.get(memory.id)?.has(word)).length,
    );
    const rare = rule.words.filter((_, i) => isRare(held[i] as number));
    const scored = crowd.map((memory) => ({
      memory,
      distance: 1 - cosine(rule.vector, memory.vector),
      word: rare.some((word) => lexemes.get(memory.id)?.has(word)),
    }));
    const within = scored.filter((one) => one.distance <= widest || one.word);
    const own = scored.flatMap(({ memory, distance, word }): Near[] => {
      if (memory.set !== rule.set) return [];
      const covered = memory.rules.includes(rule.rule.rule);
      if (!covered && distance > widest && !word) return [];
      return [{ id: memory.id, kind: covered ? 'covered' : 'miss', distance, word }];
    });
    const some = seeded(1_000 + r);
    const covered = own.filter((one) => one.kind === 'covered');
    const misses = shuffled(
      own.filter((one) => one.kind === 'miss'),
      some,
    ).slice(0, MISSES);
    const filler = shuffled(
      within.filter(({ memory }) => memory.set === null),
      some,
    )
      .slice(0, each)
      .map(
        ({ memory, distance, word }): Near => ({ id: memory.id, kind: 'filler', distance, word }),
      );
    return {
      rule,
      near: [...covered, ...misses, ...filler],
      all: scored.map((one) => one.distance),
      rare: held.filter(isRare).reduce((sum, n) => sum + n, 0) / crowd.length,
    };
  });
}

type Said = { rule: number; near: Near; could: boolean };
type Run = {
  said: Said[];
  took: number[];
  calls: number;
  unusable: string[];
  retried: number;
  microUsd: number;
  asked: number;
};

/** One run over every rule, `per` memories a call, each rule in an order of its own. */
export async function look(
  pools: Pool[],
  texts: Map<string, string>,
  per: number,
  run: number,
  entry: ModelEndpoint,
  provider: ModelProvider,
): Promise<Run> {
  const out: Run = {
    said: [],
    took: [],
    calls: 0,
    unusable: [],
    retried: 0,
    microUsd: 0,
    asked: 0,
  };
  const batches = pools.flatMap(({ near }, rule) => {
    const order = shuffled(near, seeded(run * 100 + rule));
    const plain = order.filter(({ id }) => quickMayRead(texts.get(id) as string));
    // What could talk the model into a no skips the quick look.
    for (const one of order)
      if (!plain.includes(one)) out.said.push({ rule, near: one, could: true });
    return Array.from({ length: Math.ceil(plain.length / per) }, (_, i) => ({
      rule,
      some: plain.slice(i * per, (i + 1) * per),
    }));
  });
  const ask = async ({ rule, some }: (typeof batches)[number]): Promise<void> => {
    const sentence = (pools[rule] as Pool).rule.rule.sentence;
    const { request, could: couldOf } = quickQuestion(
      { sentence },
      some.map(({ id }) => texts.get(id) as string),
    );
    for (const seconds of [...WAITS, null]) {
      const sent = performance.now();
      out.calls += 1;
      try {
        const answer = await provider.complete(request, QuickAnswer);
        out.took.push(performance.now() - sent);
        out.microUsd += costMicroUsd(entry, answer.usage, false);
        const could = couldOf(answer.value);
        for (const [i, near] of some.entries())
          out.said.push({ rule, near, could: could[i] as boolean });
        out.asked += some.length;
        return;
      } catch (error) {
        if (error instanceof BadAnswer) {
          out.unusable.push(error.kind);
          if (error.usage) out.microUsd += costMicroUsd(entry, error.usage, false);
          for (const near of some) out.said.push({ rule, near, could: true });
          return;
        }
        if (!(error instanceof EndpointTrouble) || error.kind === 'unauthorized' || !seconds)
          throw error;
        out.retried += 1;
        await sleep(seconds * 1_000);
      }
    }
  };
  const worker = async () => {
    for (let next = batches.shift(); next; next = batches.shift()) await ask(next);
  };
  await Promise.all(Array.from({ length: AT_ONCE }, worker));
  return out;
}

const pct = (part: number, whole: number, digits = 1) =>
  whole === 0 ? '-' : `${((100 * part) / whole).toFixed(digits)}%`;
const count = (n: number) => Math.round(n).toLocaleString('en-US');
const median = (list: number[]) =>
  [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)] ?? 0;

/** What a preview of each rule costs at WORKSPACE, by what this run let through. */
function costs(pools: Pool[], run: Run, per: number, distance: number) {
  const seconds = run.took.reduce((sum, ms) => sum + ms, 0) / run.took.length / 1_000;
  const quickCost = run.microUsd / 1_000_000 / run.asked;
  return pools
    .map((pool, rule) => {
      const near = pool.all.filter((one) => one <= distance).length / pool.all.length;
      const judged = Math.min(1, near + (1 - near) * pool.rare) * WORKSPACE;
      const filler = run.said.filter(
        (one) =>
          one.rule === rule &&
          one.near.kind === 'filler' &&
          (one.near.distance <= distance || one.near.word),
      );
      const share = filler.filter((one) => one.could).length / Math.max(1, filler.length);
      const on = judged * share + 200;
      const hours =
        ((judged / per) * seconds + (on / JOB.decide.texts) * JOB.decide.seconds) /
        JOB.atOnce /
        3_600;
      return {
        rule,
        judged,
        share,
        on,
        hours,
        cost: judged * quickCost + (on / 1_000) * JOB.decide.cost,
      };
    })
    .sort((a, b) => a.judged - b.judged);
}

export function format(pools: Pool[], runs: Run[], per: number): string {
  const lines = [
    '',
    `## ${per} memories a call`,
    '',
    '| distance | run | covered let through by the quick look | **distance and quick look together** | near misses sent on | filler sent on |',
    '|---|---|---|---|---|---|',
  ];
  for (const distance of DISTANCES) {
    for (const [i, run] of runs.entries()) {
      const reached = (one: Said) => one.near.distance <= distance || one.near.word;
      const of = (kind: Near['kind']) => run.said.filter((one) => one.near.kind === kind);
      const covered = of('covered');
      const seen = covered.filter(reached);
      const kept = seen.filter((one) => one.could);
      const [misses, filler] = [of('miss').filter(reached), of('filler').filter(reached)];
      const on = (list: Said[]) =>
        `${pct(list.filter((one) => one.could).length, list.length)} (${list.filter((one) => one.could).length} of ${list.length})`;
      lines.push(
        `| ${distance} | ${i + 1} | ${pct(kept.length, seen.length, 2)} (${kept.length} of ${seen.length}) | **${pct(kept.length, covered.length, 2)}** (${kept.length} of ${covered.length}) | ${on(misses)} | ${on(filler)} |`,
      );
    }
  }
  for (const [i, run] of runs.entries()) {
    const sorted = [...run.took].sort((a, b) => a - b);
    lines.push(
      '',
      `Run ${i + 1}: ${run.calls} calls (${run.retried} again, ${run.unusable.length} unusable ${run.unusable.join(',')}), median ${(median(run.took) / 1_000).toFixed(1)} s, longest ${((sorted.at(-1) ?? 0) / 1_000).toFixed(1)} s, $${((run.microUsd / 1_000_000 / run.asked) * 1_000).toFixed(3)} for 1,000`,
    );
    for (const one of run.said.filter((said) => said.near.kind === 'covered' && !said.could)) {
      const { rule } = pools[one.rule] as Pool;
      lines.push(
        `- missed ${one.near.id} by rule ${rule.rule.rule}, distance ${one.near.distance.toFixed(3)}${one.near.word ? ', holds a rare word' : ''}`,
      );
    }
  }
  lines.push(
    '',
    '| at 1 million, the worst of the runs | looked at | judged by the two | hours | cost |',
    '|---|---|---|---|---|',
  );
  for (const distance of DISTANCES) {
    const all = runs.map((run) => costs(pools, run, per, distance));
    for (const [name, at] of [
      ['the least', 0],
      ['the median rule', Math.floor(pools.length / 2)],
      ['the most', pools.length - 1],
    ] as const) {
      const worst = all
        .map((run) => run[at] as (typeof run)[number])
        .reduce((a, b) => (b.cost > a.cost ? b : a));
      lines.push(
        `| ${distance}, ${name} (rule ${(pools[worst.rule] as Pool).rule.rule.rule} of ${(pools[worst.rule] as Pool).rule.set}) | ${count(worst.judged)} | ${count(worst.on)} (${pct(worst.share, 1)}) | ${worst.hours.toFixed(1)} | $${count(worst.cost)} |`,
      );
    }
    const dearest = all.flat().reduce((a, b) => (b.cost > a.cost ? b : a));
    const { rule: which } = pools[dearest.rule] as Pool;
    lines.push(
      `| ${distance}, the dearest (rule ${which.rule.rule} of ${which.set}) | ${count(dearest.judged)} | ${count(dearest.on)} (${pct(dearest.share, 1)}) | ${dearest.hours.toFixed(1)} | $${count(dearest.cost)} |`,
    );
    const dollars = all.map((run) => median(run.map((one) => one.cost)));
    const hours = all.map((run) => median(run.map((one) => one.hours)));
    lines.push(
      `| ${distance}, the median cost of all rules | | | ${Math.max(...hours).toFixed(1)} | $${count(Math.max(...dollars))} |`,
    );
  }
  return lines.join('\n');
}

const USAGE = `Usage: node scripts/eval/rule-quick.ts [--per 20,50,100] [--repeat 3] [--each 150] [--model <endpoint name>]

--per     how many memories a call, one or several
--repeat  runs of each
--each    filler memories a rule, picked at random within the widest distance
--model   an entry of MODEL_ENDPOINTS, asked with thinking off; when left out the first of
          MODEL_ACCESS_RULES
--out     a file for every answer, as JSON`;

export async function main(argv: string[], source: NodeJS.ProcessEnv): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: {
      per: { type: 'string', default: '20,50,100' },
      repeat: { type: 'string', default: '3' },
      each: { type: 'string', default: '150' },
      model: { type: 'string' },
      out: { type: 'string' },
    },
  });
  const env = loadEnv(source);
  const url = env.EMBEDDINGS_REMOTE_URL;
  const named = findEndpoint(env, values.model ?? env.MODEL_ACCESS_RULES[0] ?? '');
  const key = named && serverKey(named);
  if (!url || !named || !key) {
    console.error(USAGE);
    return 2;
  }
  const entry = withoutThinking(named);
  const { rules, crowd, lexemes, texts } = await loadCrowd(
    { ...env, EMBEDDINGS_REMOTE_URL: url },
    20_000,
  );
  const pools = poolsOf(rules, crowd, lexemes, Number(values.each));
  console.log(
    `${entry.name} (${entry.model}), thinking off: ${pools.length} rules, ${count(pools.reduce((sum, { near }) => sum + near.length, 0))} pairs of a rule and a memory`,
  );
  const kept: unknown[] = [];
  for (const per of values.per.split(',').map(Number)) {
    const runs: Run[] = [];
    while (runs.length < Number(values.repeat)) {
      runs.push(await look(pools, texts, per, runs.length + 1, entry, providerFor(entry, key)));
    }
    console.log(format(pools, runs, per));
    kept.push({ per, runs });
  }
  if (values.out) writeFileSync(values.out, JSON.stringify(kept), { mode: 0o600 });
  return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2), process.env);
}
