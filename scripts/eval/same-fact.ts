// Whether a forget tells a reworded fact from a correction (task 82, C1). Embeds both texts of each
// pair in scripts/eval/sets/same-fact.jsonl with the worker's own embedder (EMBEDDINGS=local by
// default: Qwen3-Embedding-0.6B q8, each text as a document, as remember and the chunk job embed a
// memory), then prints the similarity spread for each label and kind, and at each floor from 0.70
// to 0.95 what the rule forget and dedupe share (similarity at the floor or more, and sameFacts;
// forgotten-check.ts, memories/dedupe.ts) counts as one statement, the corrections it counts by
// kind, what the vector alone would, and the lowest floor at which the rule (task 126) and the
// vector alone (task 151) count no correction. No database; the model downloads on first use.
//
//   node scripts/eval/same-fact.ts [--set <file.jsonl>]
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { getEmbedder } from '../../apps/worker/src/embed.ts';
import {
  FORGET_SIMILARITY,
  FORGOTTEN_VECTOR_ONLY,
} from '../../packages/domain/src/memories/forgotten-check.ts';
import { sameFacts } from '../../packages/domain/src/salience/facts.ts';
import { DEDUPE_SIMILARITY } from '../../packages/domain/src/salience/weights.ts';

export const SET = join(dirname(fileURLToPath(import.meta.url)), 'sets/same-fact.jsonl');
/** The floors the table walks: 0.70, 0.71, ... 0.95. */
export const FLOORS = Array.from({ length: 26 }, (_, i) => (70 + i) / 100);

/** `same`: one fact in other words. `different`: a correction, or another fact. */
export type Pair = { id: string; label: 'same' | 'different'; kind: string; a: string; b: string };
/** A pair with its cosine similarity and whether sameFacts holds. */
export type Scored = Pair & { similarity: number; facts: boolean };

/** The set's pairs, each checked: a unique id, a label, a kind and two different texts. */
export function readPairs(path: string): Pair[] {
  const seen = new Set<string>();
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line, i) => {
      const pair = JSON.parse(line) as Pair;
      const ok =
        typeof pair.id === 'string' &&
        !seen.has(pair.id) &&
        (pair.label === 'same' || pair.label === 'different') &&
        typeof pair.kind === 'string' &&
        typeof pair.a === 'string' &&
        typeof pair.b === 'string' &&
        pair.a.trim() !== '' &&
        pair.a !== pair.b;
      if (!ok) throw new Error(`Line ${i + 1} of ${path} is not a pair`);
      seen.add(pair.id);
      return pair;
    });
}

/** Each pair scored with `embed`, which answers L2-normalised vectors: a dot product is the cosine. */
export async function scorePairs(
  pairs: Pair[],
  embed: (text: string) => Promise<number[]>,
): Promise<Scored[]> {
  const vectors = new Map<string, number[]>();
  const vector = async (text: string) => {
    let found = vectors.get(text);
    if (!found) {
      found = await embed(text);
      vectors.set(text, found);
    }
    return found;
  };
  const scored: Scored[] = [];
  for (const pair of pairs) {
    const [a, b] = [await vector(pair.a), await vector(pair.b)];
    const similarity = a.reduce((sum, value, i) => sum + value * (b[i] ?? 0), 0);
    scored.push({ ...pair, similarity, facts: sameFacts(pair.a, pair.b) });
  }
  return scored;
}

const at = (sorted: number[], share: number) =>
  sorted[Math.min(sorted.length - 1, Math.floor(share * sorted.length))] ?? Number.NaN;
const fixed = (n: number) => n.toFixed(3);

/** One spread row: the group, its pairs, and min, p10, median, p90 and max similarity. */
function spread(name: string, rows: Scored[]): string {
  const sorted = rows.map((row) => row.similarity).sort((x, y) => x - y);
  const cells = [sorted[0] ?? Number.NaN, at(sorted, 0.1), at(sorted, 0.5), at(sorted, 0.9)];
  cells.push(sorted.at(-1) ?? Number.NaN);
  return [name.padEnd(14), String(rows.length).padStart(5), ...cells.map(fixed)].join('  ');
}

/** The pairs a rule counts as one statement at one floor. */
const countedAt = (scored: Scored[], floor: number, withFacts: boolean) =>
  scored.filter((row) => row.similarity >= floor && (!withFacts || row.facts));

/** What a rule blocks at one floor: rewordings (want all) and corrections (want none). */
export function blockedAt(scored: Scored[], floor: number, withFacts: boolean) {
  const blocked = countedAt(scored, floor, withFacts);
  return {
    same: blocked.filter((row) => row.label === 'same').length,
    different: blocked.filter((row) => row.label === 'different').length,
  };
}

/**
 * The lowest floor of FLOORS at which the rule (the floor and sameFacts), or the vector alone,
 * counts no correction as one statement, or null when every floor counts one (a higher floor
 * counts fewer, never more). DEDUPE_SIMILARITY was the rule's plus 0.01 (task 126), and
 * FORGOTTEN_VECTOR_ONLY is the vector's plus 0.01 (task 151).
 */
export function safeFloor(scored: Scored[], withFacts = true): number | null {
  return FLOORS.find((floor) => blockedAt(scored, floor, withFacts).different === 0) ?? null;
}

/**
 * The report: the spread by label and kind, the floors, the misses at FORGET_SIMILARITY and
 * DEDUPE_SIMILARITY, and the lowest floor that counts no correction.
 */
export function report(scored: Scored[], modelId: string): string {
  const same = scored.filter((row) => row.label === 'same');
  const different = scored.filter((row) => row.label === 'different');
  const kinds = [...new Set(different.map((row) => row.kind))];
  const lines = [
    `${scored.length} pairs (${same.length} same, ${different.length} different), ${modelId}, each text as a document`,
    '',
    ['similarity'.padEnd(14), 'pairs', '  min', '  p10', 'median', '  p90', '  max'].join('  '),
    spread('same', same),
    spread('different', different),
    ...kinds.map((kind) =>
      spread(
        `  ${kind}`,
        different.filter((row) => row.kind === kind),
      ),
    ),
    '',
    'Counted as one statement at each floor: rewordings (same, want all) and corrections',
    "(different, want none; the rule's by kind)",
    ['floor', 'rule: same', 'different', ...kinds, 'vector alone: same', 'different'].join('  '),
  ];
  const marks: [string, number][] = [
    ['FORGET_SIMILARITY', FORGET_SIMILARITY],
    ['DEDUPE_SIMILARITY', DEDUPE_SIMILARITY],
  ];
  const columnMarks: [string, number][] = [
    ...marks,
    ['FORGOTTEN_VECTOR_ONLY (vector alone)', FORGOTTEN_VECTOR_ONLY],
  ];
  for (const floor of FLOORS) {
    const [rule, vector] = [blockedAt(scored, floor, true), blockedAt(scored, floor, false)];
    const wrong = countedAt(different, floor, true);
    const mark = columnMarks.filter(([, value]) => Math.abs(floor - value) < 1e-9);
    lines.push(
      [
        floor.toFixed(2).padEnd(5),
        `${rule.same}/${same.length}`.padStart(10),
        `${rule.different}/${different.length}`.padStart(9),
        ...kinds.map((kind) =>
          String(wrong.filter((row) => row.kind === kind).length).padStart(kind.length),
        ),
        `${vector.same}/${same.length}`.padStart(18),
        `${vector.different}/${different.length}`.padStart(9),
      ].join('  ') + mark.map(([constant]) => `  <- ${constant}`).join(''),
    );
  }
  const name = (row: Scored) => `${row.id} (${row.kind}, ${fixed(row.similarity)})`;
  lines.push('');
  for (const [constant, floor] of marks) {
    const missed = same.filter((row) => !(row.similarity >= floor && row.facts));
    const wrong = countedAt(different, floor, true);
    lines.push(
      `At ${constant} ${floor}: rewordings missed: ${missed.map(name).join(', ') || 'none'}`,
      `At ${constant} ${floor}: corrections counted as same: ${wrong.map(name).join(', ') || 'none'}`,
    );
  }
  const lowest = (safe: number | null) =>
    safe === null
      ? `none up to ${FLOORS.at(-1)}`
      : `${safe.toFixed(2)}; with the 0.01 margin: ${(safe + 0.01).toFixed(2)}`;
  lines.push(
    '',
    `Lowest floor that counts no correction: ${lowest(safeFloor(scored))}`,
    `Lowest floor at which the vector alone counts no correction: ${lowest(safeFloor(scored, false))}`,
  );
  return lines.join('\n');
}

const USAGE =
  'Usage: node scripts/eval/same-fact.ts [--set <file.jsonl>]  (EMBEDDINGS=local by default, or fake)';

/** The command. Returns the exit code. */
export async function main(argv: string[], source: NodeJS.ProcessEnv): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: { set: { type: 'string' }, help: { type: 'boolean' } },
  });
  if (values.help) {
    console.log(USAGE);
    return 0;
  }
  try {
    const embedder = getEmbedder({
      EMBEDDINGS: source.EMBEDDINGS === 'fake' ? 'fake' : 'local',
      EMBED_THREADS: Number(source.EMBED_THREADS) || 3,
    });
    const scored = await scorePairs(readPairs(values.set ?? SET), (text) =>
      embedder.embed(text, 'document'),
    );
    console.log(report(scored, embedder.modelId));
    return 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'The eval failed');
    return 1;
  }
}

// The exit is explicit: the local embedder's thread keeps the process open.
if (import.meta.main) {
  main(process.argv.slice(2), process.env).then((code) => process.exit(code));
}
