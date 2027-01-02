// How far an access rule has to look for the old memories it covers. For each rule of the two
// practice sets: how near every memory it covers is to its sentence, that memory's place among all, and
// which of them only a rare word of the sentence finds. No model judges anything: the sets say what each
// rule covers. Among the memories are the recall eval's 20,000 filler memories, so the shares above a
// similarity say how many of a big workspace's memories a preview judges. The sentence is embedded as
// the product embeds it, and words are rare as they are there (packages/domain/src/access-rules/look.ts).
//
// Needs the remote embedder (EMBEDDINGS_REMOTE_URL, _MODEL, _KEY), or with --local the model a new server
// runs in its worker, and the test Postgres for the words alone (README "Check it"): it creates no
// database. The vectors stay in $TMPDIR/onebrain-eval-vectors, so a second run asks for none and takes ten
// seconds. The first asks for 20,000, which takes half an hour where the endpoint allows few requests a
// minute: it waits when it is refused.
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { type LocalEmbedder, localEmbedder, QUERY_PREFIX } from '../../apps/worker/src/embed.ts';
import { type Env, loadEnv } from '../../packages/core/src/index.ts';
import { closeDb, createDb } from '../../packages/db/src/index.ts';
import { testServerUrl } from '../../packages/db/src/testing.ts';
import { reachOf as lookOf, queryOf, RARE } from '../../packages/domain/src/access-rules/look.ts';
import type { Embedder } from '../../packages/domain/src/types.ts';
import { type Labelled, type Rule, readSet, SETS, setFile } from './access-rules.ts';
import { fillerMemories, remoteEmbedder, vectorCache } from './recall.ts';

/**
 * The memories of the large workspace the numbers are worked out for: a size picked for the estimate.
 * docs/measurements.md has them for a larger one too.
 */
export const WORKSPACE = 1_000_000;
/** The distances the table has a row for. */
export const DISTANCES = [0.5, 0.55, 0.6, 0.64, 0.68, 0.7, 0.72, 0.74, 0.76, 0.78, 0.8, 0.84];
/** The share of covered memories the look reaches at least, over both sets, the quick look behind it. */
export const AIM = 0.995;
/** The seconds to wait after a refused or failed request, in a row, before the run gives up. */
const WAITS = [5, 15, 30, 60, 60, 120, 120, 300];
/** The texts embedded between two looks at whether the endpoint refuses: ten requests. */
const PART = 640;

/** One memory of the crowd, with what a rule can find it by. */
export type Memory = { id: string; set: string | null; rules: number[]; vector: number[] };
export type Covered = {
  id: string;
  similarity: number;
  /** 1 for the memory nearest to the sentence, among all memories. */
  place: number;
  /** The words of the sentence it holds, and how many memories of the crowd hold the rarest. */
  words: string[];
  rarest: number | null;
};
/** A rule with its sentence as a vector and its words. */
export type Asked = { set: string; rule: Rule; vector: number[]; words: string[] };
export type RuleReach = {
  set: string;
  rule: number;
  sentence: string;
  covered: Covered[];
  /** The similarity of every memory to the sentence, highest first: the crowd and the sets. */
  all: number[];
  /** The memories of the crowd that hold each word of the sentence. */
  held: Map<string, number>;
};

export function cosine(a: number[], b: number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i] as number;
    const y = b[i] as number;
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  return dot / Math.sqrt(na * nb);
}

/**
 * The covered memories of each rule, with their similarity, their place and their words, from the
 * vectors and the lexemes of every memory (`lexemes`, as to_tsvector('english') gives them).
 */
export function reachOf(
  rules: Asked[],
  crowd: Memory[],
  lexemes: Map<string, Set<string>>,
): RuleReach[] {
  return rules.map(({ set, rule, vector, words }) => {
    const scored = crowd.map((memory) => ({ memory, similarity: cosine(vector, memory.vector) }));
    scored.sort((a, b) => b.similarity - a.similarity);
    const held = new Map(
      words.map((word) => [
        word,
        crowd.filter((memory) => lexemes.get(memory.id)?.has(word)).length,
      ]),
    );
    const covered = scored.flatMap(({ memory, similarity }, i) => {
      if (memory.set !== set || !memory.rules.includes(rule.rule)) return [];
      const shared = words.filter((word) => lexemes.get(memory.id)?.has(word));
      const counts = shared.map((word) => held.get(word) as number);
      return [
        {
          id: memory.id,
          similarity,
          place: i + 1,
          words: shared,
          rarest: counts.length > 0 ? Math.min(...counts) : null,
        },
      ];
    });
    return {
      set,
      rule: rule.rule,
      sentence: rule.sentence,
      covered,
      all: scored.map((one) => one.similarity),
      held,
    };
  });
}

/** What a look that judges everything within `distance`, and every holder of a rare word, does. */
export type Row = {
  distance: number;
  covered: number;
  /** Reached by meaning alone, and by meaning or a rare word. */
  byMeaning: number;
  withWords: number;
  /** The share of the crowd a rule's look judges: the rule with the least, the median, the most. */
  least: number;
  median: number;
  most: number;
};

/** Whether a word look reaches the memory at WORKSPACE: a word it holds is held by RARE or fewer. */
const wordReaches = (one: Covered, size: number) =>
  one.rarest !== null && (one.rarest * WORKSPACE) / size <= RARE;

export function rows(reaches: RuleReach[], distances = DISTANCES): Row[] {
  return distances.map((distance) => {
    const floor = 1 - distance;
    const covered = reaches.flatMap((one) => one.covered);
    const size = reaches[0]?.all.length ?? 1;
    const judged = reaches
      .map(({ all, held }) => {
        const near = all.filter((similarity) => similarity >= floor).length / size;
        const rare = [...held.values()].filter((n) => (n * WORKSPACE) / size <= RARE);
        return Math.min(1, near + ((1 - near) * rare.reduce((sum, n) => sum + n, 0)) / size);
      })
      .sort((a, b) => a - b);
    return {
      distance,
      covered: covered.length,
      byMeaning: covered.filter((one) => one.similarity >= floor).length,
      withWords: covered.filter((one) => one.similarity >= floor || wordReaches(one, size)).length,
      least: judged[0] ?? 0,
      median: judged[Math.floor(judged.length / 2)] ?? 0,
      most: judged.at(-1) ?? 0,
    };
  });
}

/** The nearest distance of the table that reaches AIM of the covered memories, words beside it. */
export const nearest = (table: Row[]) =>
  table.find((row) => row.withWords >= AIM * row.covered) ?? table.at(-1);

const pct = (part: number, whole = 1) => `${((100 * part) / whole).toFixed(1)}%`;
const count = (n: number) => Math.round(n).toLocaleString('en-US');

/** `look`: how far the product looks with this model. */
export function format(reaches: RuleReach[], look: ReturnType<typeof lookOf>): string {
  const table = rows(
    reaches,
    [...new Set([...DISTANCES, look.nearest, look.first])].sort((a, b) => a - b),
  );
  const enough = nearest(table);
  const floor = 1 - look.first;
  const size = reaches[0]?.all.length ?? 0;
  const lines = [
    `${reaches.length} rules, ${count(size)} memories (the two sets and the filler). The product looks as far as ${look.nearest} first, then ${look.first}: 2 is every memory.`,
    '',
    '| distance up to | covered memories reached by meaning | and by a rare word | judged of 1 million: the least, **the median rule**, the most |',
    '|---|---|---|---|',
    ...table.map((row) => {
      const [least, median, most] = [row.least, row.median, row.most].map((n) =>
        count(n * WORKSPACE),
      );
      const line = `${row.distance.toFixed(2)} | ${pct(row.byMeaning, row.covered)} (${row.byMeaning}) | ${pct(row.withWords, row.covered)} (${row.withWords} of ${row.covered}) | ${least}, **${median}** (${pct(row.median)}), ${most}`;
      return row.distance === look.first ? `| **${line.replace(' |', '** |')} |` : `| ${line} |`;
    }),
    '',
    `By distance and words alone ${enough?.distance.toFixed(2)} is the nearest that reaches ${pct(AIM)}. What the quick look behind it lets through, and what a preview costs, says rule-quick.ts.`,
    '',
    '| set | rule | covered | farthest one: distance | its place | beyond that distance | of them with a rare word |',
    '|---|---|---|---|---|---|---|',
  ];
  for (const one of reaches) {
    const lowest = one.covered.reduce((low, c) => Math.min(low, c.similarity), 1);
    const farthest = one.covered.reduce((far, c) => Math.max(far, c.place), 0);
    const beyond = one.covered.filter((c) => c.similarity < floor);
    lines.push(
      `| ${one.set} | ${one.rule} | ${one.covered.length} | ${(1 - lowest).toFixed(3)} | ${count(farthest)} of ${count(size)} | ${beyond.length} | ${beyond.filter((c) => wordReaches(c, size)).length} |`,
    );
  }
  lines.push('', `Covered memories beyond ${look.first}:`);
  for (const one of reaches) {
    for (const c of one.covered.filter((c) => c.similarity < floor)) {
      const word = wordReaches(c, size)
        ? `found by a rare word (${c.words.join(', ')})`
        : 'NOT FOUND by the first look';
      lines.push(
        `- ${one.set} rule ${one.rule}, ${c.id}: ${(1 - c.similarity).toFixed(3)}, place ${count(c.place)}, ${word}`,
      );
    }
  }
  return lines.join('\n');
}

/** Each step once more after a wait, while the endpoint refuses or fails. */
async function patiently<T>(run: () => Promise<T>): Promise<T> {
  for (let tried = 0; ; tried += 1) {
    try {
      return await run();
    } catch (error) {
      const wait = WAITS[tried];
      if (wait === undefined) throw error;
      console.error(`The embedder failed (${(error as Error).message}); again in ${wait} s`);
      await sleep(wait * 1000);
    }
  }
}

/** The copies of the local model that embed side by side, each as the worker of a new server runs it. */
const COPIES = 8;

/** The local model with the settings of a new server (apps/cli/src/server/templates.ts). */
function local(): Embedder {
  const copies = Array.from({ length: COPIES }, () => localEmbedder(2, undefined, 1024));
  const [first] = copies as [LocalEmbedder];
  return {
    ...first,
    embedMany: async (texts, kind) => {
      await first.warm(); // one of them downloads the model, the others find it
      return Promise.all(
        texts.map((text, i) => (copies[i % COPIES] as Embedder).embed(text, kind)),
      );
    },
  };
}

/**
 * The rules of the sets, and their memories among `filler` others: each with its vector, its words and
 * its text by its id. Asks the embedder for the vectors that are not saved yet. `asked` is what it gets
 * for a sentence, and as what kind of text.
 */
export async function loadCrowd(
  env: Env,
  filler: number,
  embedder: Embedder = remoteEmbedder(env),
  asked: { of: (sentence: string) => string; as: 'query' | 'document' } = {
    of: queryOf,
    as: 'query',
  },
): Promise<{
  rules: Asked[];
  crowd: Memory[];
  lexemes: Map<string, Set<string>>;
  texts: Map<string, string>;
}> {
  const cache = vectorCache(embedder);
  const sets = SETS.map((name) => ({ name, ...readSet(setFile(name)) }));
  // A private memory is never judged for a rule, so none of the filler's is in the crowd.
  const others = fillerMemories(filler).filter((memory) => !memory.owner);
  const texts = [
    ...sets.flatMap(({ memories }) => memories.map((memory: Labelled) => memory.text)),
    ...others.map((memory) => memory.text),
  ];
  const sentences = sets.flatMap(({ rules }) => rules.map((rule) => asked.of(rule.sentence)));
  // A part at a time, so a wait in a row starts over once the endpoint answered again.
  for (let at = 0; at < texts.length; at += PART) {
    await patiently(() => cache.fill(texts.slice(at, at + PART), 'document'));
  }
  await patiently(() => cache.fill(sentences, asked.as));
  const crowd: Memory[] = [
    ...(await Promise.all(
      sets.flatMap(({ name, memories }) =>
        memories.map(async (memory) => ({
          id: `${name}/${memory.id}`,
          set: name,
          rules: memory.rules,
          vector: await cache.embed(memory.text, 'document'),
        })),
      ),
    )),
    ...(await Promise.all(
      others.map(async (memory) => ({
        id: memory.id,
        set: null,
        rules: [],
        vector: await cache.embed(memory.text, 'document'),
      })),
    )),
  ];
  // The words as the shortlist reads them: to_tsvector('english') of the text and of the sentence.
  const pool = createDb(testServerUrl(), { max: 1 });
  const db = pool.$client;
  try {
    const ids = crowd.map((memory) => memory.id);
    const byId = new Map(
      [
        ...sets.flatMap(({ name, memories }) =>
          memories.map((memory) => [`${name}/${memory.id}`, memory.text] as const),
        ),
        ...others.map((memory) => [memory.id, memory.text] as const),
      ].map(([id, text]) => [id, text]),
    );
    const lexemes = new Map<string, Set<string>>();
    for (let at = 0; at < ids.length; at += 2_000) {
      const part = ids.slice(at, at + 2_000);
      const found = await db<{ n: number; words: string[] }[]>`
        select t.n::int as n, tsvector_to_array(to_tsvector('english', t.text)) as words
          from unnest(${part.map((id) => byId.get(id) as string)}::text[]) with ordinality as t(text, n)`;
      for (const { n, words } of found) lexemes.set(part[n - 1] as string, new Set(words));
    }
    const rules = await Promise.all(
      sets.flatMap(({ name, rules }) =>
        rules.map(async (rule) => {
          const [row] = await db<{ words: string[] }[]>`
            select tsvector_to_array(to_tsvector('english', ${rule.sentence})) as words`;
          return {
            set: name,
            rule,
            vector: await cache.embed(asked.of(rule.sentence), asked.as),
            words: row?.words ?? [],
          };
        }),
      ),
    );
    return { rules, crowd, lexemes, texts: byId };
  } finally {
    await closeDb(pool);
  }
}

const USAGE = `Usage: node scripts/eval/rule-reach.ts [--local [--doubled]] [--filler <n>] [--details]

--local      the model a new server runs itself, in place of the remote one
--doubled    the sentence with the local model's instruction for a search in front of its own
--filler n   the memories about other things beside the sets (20000, the recall eval's)
--details    the place and the similarity of every covered memory, rule by rule`;

export async function main(argv: string[], source: NodeJS.ProcessEnv): Promise<number> {
  let values: { local?: boolean; doubled?: boolean; filler?: string; details?: boolean };
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        local: { type: 'boolean' },
        doubled: { type: 'boolean' },
        filler: { type: 'string' },
        details: { type: 'boolean' },
      },
    }));
  } catch {
    console.error(USAGE);
    return 2;
  }
  const filler = Number(values.filler ?? 20_000);
  const env = loadEnv(source);
  if (!(values.local || env.EMBEDDINGS_REMOTE_URL) || !Number.isInteger(filler) || filler < 0) {
    console.error(`${USAGE}\n\nWithout --local it needs EMBEDDINGS_REMOTE_URL, _MODEL and _KEY.`);
    return 2;
  }
  const embedder = values.local ? local() : remoteEmbedder(env);
  const { rules, crowd, lexemes } = await loadCrowd(
    env,
    filler,
    embedder,
    // 'document': the text as it is, with nothing put in front of it.
    values.doubled ? { of: (s) => `${QUERY_PREFIX}${queryOf(s)}`, as: 'document' } : undefined,
  );
  const reaches = reachOf(rules, crowd, lexemes);
  console.log(format(reaches, lookOf(embedder.modelId)));
  if (values.details) {
    for (const one of reaches) {
      const places = one.covered.map((c) => `${c.place}:${c.similarity.toFixed(3)}`).join(' ');
      console.log(`\n${one.set} rule ${one.rule} "${one.sentence}": ${places}`);
    }
  }
  return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2), process.env);
}
