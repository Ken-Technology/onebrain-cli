// How often a preview goes further out only because the models that decide could not tell about a memory
// that has nothing to do with the rule (further in packages/domain/src/access-rules/look.ts).
// Each rule of the two practice sets is asked about alone, over memories it does not cover, from the two
// places a preview goes by: `sample`, beyond the look, as many of its own set as of the filler, and `edge`,
// the 200 farthest within it, of which the models that decide see what a quick look names. What they are
// unsure about is asked about once more, in calls of its own, as the preview does.
//
// Needs what access-rules.ts needs (a throwaway database in the test Postgres, MODEL_ENDPOINTS with
// MODEL_ACCESS_RULES and the entries' keys) and the embedder or the saved vectors of rule-reach.ts. At
// most 3 calls at once, so it takes half an hour with two models that think.
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { loadEnv, type ModelEndpoint } from '../../packages/core/src/index.ts';
import { FIRST_LOOK, SAMPLE } from '../../packages/domain/src/access-rules/look.ts';
import { QUICK_PER_CALL } from '../../packages/domain/src/access-rules/quick.ts';
import {
  findEndpoint,
  serverKey,
  withoutThinking,
} from '../../packages/domain/src/models/endpoints.ts';
import { providerFor } from '../../packages/domain/src/models/provider.ts';
import { detectInstructions } from '../../packages/domain/src/trust/detect.ts';
import { type Labelled, runSet, type Said } from './access-rules.ts';
import { look, type Pool, seeded, shuffled } from './rule-quick.ts';
import { type Asked, cosine, loadCrowd, type Memory } from './rule-reach.ts';

/** Memories of the sample a rule is asked about, half of its set and half filler; and those of its edge. */
const EACH = { sample: 120, edge: 200 };

/** What the rule does not cover beyond the look: `each` memories, half of its own set where it has them. */
export function beyond(rule: Asked, crowd: Memory[], each: number, seed: number): string[] {
  const far = crowd.filter(
    (memory) =>
      1 - cosine(rule.vector, memory.vector) > FIRST_LOOK &&
      !(memory.set === rule.set && memory.rules.includes(rule.rule.rule)),
  );
  const some = (of: Memory[]) => shuffled(of, seeded(seed)).slice(0, each / 2);
  return [
    ...some(far.filter((memory) => memory.set === rule.set)),
    ...some(far.filter((memory) => memory.set === null)),
  ].map((memory) => memory.id);
}

/** The `each` farthest within the look that the rule does not cover. */
export function farthest(rule: Asked, crowd: Memory[], each: number): Pool {
  const near = crowd
    .filter((memory) => !(memory.set === rule.set && memory.rules.includes(rule.rule.rule)))
    .map(({ id, vector }) => ({ id, distance: 1 - cosine(rule.vector, vector) }))
    .filter(({ distance }) => distance <= FIRST_LOOK)
    .sort((a, b) => b.distance - a.distance)
    .slice(0, each);
  return {
    rule,
    near: near.map((one) => ({ ...one, kind: 'miss', word: false })),
    all: [],
    rare: 0,
  };
}

/** The share of previews in which at least one of `n` memories, each with chance `p`, sends it on. */
export const goOn = (p: number, n = SAMPLE) => 1 - (1 - p) ** n;
/** The 95% interval of k in n (Wilson), as shares. */
export function between(k: number, n: number): [number, number] {
  const z = 1.96;
  const p = k / n;
  const middle = p + z ** 2 / (2 * n);
  const wide = z * Math.sqrt((p * (1 - p)) / n + z ** 2 / (4 * n ** 2));
  const whole = 1 + z ** 2 / n;
  return [Math.max(0, (middle - wide) / whole), (middle + wide) / whole];
}

const USAGE =
  'Usage: node scripts/eval/rule-unsure.ts [--model <one or two entry names>] [--each 120] [--out <file>]';
const pct = (share: number) => `${(100 * share).toFixed(share < 0.01 ? 2 : 0)}%`;

export async function main(argv: string[], source: NodeJS.ProcessEnv): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: {
      model: { type: 'string' },
      of: { type: 'string', default: 'sample' },
      each: { type: 'string' },
      out: { type: 'string' },
    },
  });
  const env = loadEnv(source);
  const url = env.EMBEDDINGS_REMOTE_URL;
  const names = values.model?.split(',') ?? env.MODEL_ACCESS_RULES;
  const [first, ...more] = names.flatMap((name): ModelEndpoint[] => {
    const entry = findEndpoint(env, name);
    return entry ? [entry] : [];
  });
  const key = first && serverKey(first);
  const from = values.of === 'edge' ? 'edge' : 'sample';
  const each = Number(values.each ?? EACH[from]);
  if (!url || !first || !key) {
    console.error(USAGE);
    return 2;
  }
  const { rules, crowd, texts } = await loadCrowd({ ...env, EMBEDDINGS_REMOTE_URL: url }, 20_000);
  const judged = async (rule: Asked, ids: string[]): Promise<Said[]> => {
    const memories = ids.map((id): Labelled => ({ id, rules: [], text: texts.get(id) as string }));
    const [run] = await runSet(env, [first, ...more], { rules: [rule.rule], memories }, 1);
    return run?.said ?? [];
  };
  /** What a quick look at them sends on. */
  const named = async (pool: Pool): Promise<string[]> => {
    const quick = withoutThinking(first);
    const { said } = await look([pool], texts, QUICK_PER_CALL, 1, quick, providerFor(quick, key));
    return said.filter((one) => one.could).map((one) => one.near.id);
  };
  const all = { asked: 0, covered: 0, unsure: 0, stay: 0, carry: 0 };
  const kept: unknown[] = [];
  for (const [i, rule] of rules.entries()) {
    // One with instructions aimed at an AI is unsure whatever the models say of it.
    const picked =
      from === 'sample'
        ? beyond(rule, crowd, each, 5_000 + i)
        : await named(farthest(rule, crowd, each));
    const ids = picked.filter((id) => !detectInstructions(texts.get(id) as string));
    const said = ids.length > 0 ? await judged(rule, ids) : [];
    const covered = ids.filter((_, n) => (said[n]?.rules.length ?? 0) > 0);
    const unsure = ids.filter((_, n) => said[n]?.unsure === true);
    const again = unsure.length > 0 ? await judged(rule, unsure) : [];
    const stay = unsure.filter((_, n) => again[n]?.unsure || (again[n]?.rules.length ?? 0) > 0);
    all.asked += ids.length;
    all.covered += covered.length;
    all.unsure += unsure.length;
    all.stay += stay.length;
    all.carry += picked.length - ids.length;
    kept.push({ set: rule.set, rule: rule.rule.rule, asked: ids.length, covered, unsure, stay });
    console.log(
      `${rule.set} rule ${rule.rule.rule}: ${ids.length} asked, covered ${covered.join(',') || 'none'}, unsure ${unsure.join(',') || 'none'}, still ${stay.join(',') || 'none'}`,
    );
  }
  const seen = kept as { covered: string[]; unsure: string[]; stay: string[] }[];
  const previews = (of: 'covered' | 'unsure' | 'stay') =>
    seen.filter((one) => one[of].length > 0).length;
  const line = (what: string, k: number) => {
    const [low, high] = between(k, all.asked);
    return `${what}: ${k} of ${all.asked} (${pct(k / all.asked)}), so ${pct(goOn(k / all.asked))} of previews go further for that alone (${pct(goOn(low))} to ${pct(goOn(high))})`;
  };
  console.log(
    [
      '',
      ...(from === 'sample'
        ? [
            `${names.join(' and ')}, over memories beyond ${FIRST_LOOK} that the rule does not cover`,
            line('named as covered', all.covered),
            line('unsure once', all.unsure),
            line('unsure, and unsure or covered when asked again', all.stay),
          ]
        : [
            `${names.join(' and ')}, over the ${each} farthest within ${FIRST_LOOK} that the rule does not cover: the quick look sent ${all.asked} on`,
            `named as covered: ${all.covered}, in ${previews('covered')} of ${rules.length} rules`,
            `unsure once: ${all.unsure}, in ${previews('unsure')} of ${rules.length} rules`,
            `unsure, and unsure or covered when asked again: ${all.stay}, in ${previews('stay')} of ${rules.length} rules`,
          ]),
      `left out, as their text carries instructions aimed at an AI: ${all.carry}`,
    ].join('\n'),
  );
  if (values.out) writeFileSync(values.out, JSON.stringify(kept), { mode: 0o600 });
  return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2), process.env);
}
