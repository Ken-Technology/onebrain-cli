// The learning loop's quality check: runs one loop task over a labeled set with one model or more
// and prints, per model, what it found, what was junk, the text it read and what that cost. No
// database and no server: the task files in scripts/eval/ call the worker's own functions. See
// "The quality check" in docs/measurements.md.
import { existsSync, readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { parseArgs } from 'node:util';
import {
  type Env,
  loadEnv,
  type ModelEndpoint,
  type ModelProvider,
} from '../packages/core/src/index.ts';
import { type Thresholds, thresholds } from '../packages/domain/src/loop/thresholds.ts';
import { findEndpoint, serverKey } from '../packages/domain/src/models/endpoints.ts';
import { EndpointTrouble } from '../packages/domain/src/models/errors.ts';
import { FAKE_MODEL } from '../packages/domain/src/models/fake.ts';
import { providerFor } from '../packages/domain/src/models/provider.ts';

/** One line of a set: a unique id; the other fields are the task's. */
export type SetLine = { id: string; [field: string]: unknown };
/** A line that passed, with its labels: what a careful person would keep, as the task reads them. */
export type SetItem = SetLine & { keep: string[] };
/** One thing the worker would have kept from an item, after its own drop rules. */
export type EvalOutput = { text: string; kind: string | null; quote: string | null };
/** --task draft only: what the worker would make of one answer, for a person to read with --json. */
export type DraftView = {
  /**
   * changed: a proposal with a new body; unchanged: the answer said no change; refused: the worker
   * keeps nothing of the answer; not sent: no call, the file is too long; failed call: no answer.
   */
  result: 'changed' | 'unchanged' | 'refused' | 'not sent' | 'failed call';
  /** A code, never text: schema:<kind>, no_edits, apply, check, too_large, or the endpoint trouble. */
  reason: string | null;
  /** The title, the model's why and the new body as the worker would store them, when changed. */
  title: string | null;
  why: string | null;
  newBody: string | null;
  /** The edits the answer held, and how many of them the worker applied. */
  edits: number;
  applied: number;
};
/** What a task did with one item. */
export type ItemRun = {
  outputs: EvalOutput[];
  droppedByRule: number;
  /** The same drops by reason, for a task whose rules name them (extract, draft). */
  droppedBy?: Record<string, number>;
  /** --task draft only: the new body or why there is none (printed with --json). */
  draft?: DraftView;
  calls: number;
  failedCalls: number;
  charsRead: number;
  inputTokens: number;
  outputTokens: number;
  costMicroUsd: number;
};
/** An entry of MODEL_ENDPOINTS and its provider, or the fake: answers made from each item's own labels. */
export type EvalModel = { entry: ModelEndpoint; provider: ModelProvider | 'labels' };
/** What scripts/eval/<task>.ts exports as `task`. */
export type EvalTask = {
  /** What is wrong with one line of the set for this task, or null. Every line is checked before any call. */
  problem(line: SetLine): string | null;
  /** The labels of a line that passed `problem`: what a careful person would keep, as statements. */
  labels(line: SetLine): string[];
  /** Runs the task over one item. Throws only to end the whole run (a refused key). */
  run(item: SetItem, model: EvalModel, t: Thresholds): Promise<ItemRun>;
  /** Optional: lines of the task's own numbers for one endpoint, printed under the table. Never an item's text. `t`: the thresholds the run applied (main passes them; the defaults when left out). */
  summary?(items: SetItem[], runs: ItemRun[], t?: Thresholds): string[];
};

/** An output supports a label when they share at least this share of their words. */
export const SUPPORT_FLOOR = 0.5;
/** A page is 3,000 characters, as GET loop/status counts pagesRead. */
export const CHARS_PER_PAGE = 3_000;
/** --endpoint fake: never fetched; priced like the acceptance stack's fake model, so cost is above 0. */
export const FAKE_ENTRY: ModelEndpoint = {
  name: 'fake',
  url: 'http://fake.invalid/v1',
  shape: 'openai',
  model: FAKE_MODEL,
  batch: 'none',
  prices: { input: 1, cachedInput: 0.5, output: 2 },
};
export const ROUGH_JUDGE =
  "Token overlap is a rough judge: an output supports a label when the two share at least half their words, stop words left out. Read the misses yourself: --json lists every item's labels, outputs and matches.";

const STOP_WORDS = new Set(
  `a an the and or but if then so of to in on at by for with from as into onto than
  is are was were be been being am it its this that these those there here they them their
  we us our you your he him his she her i me my do does did has have had will would can could
  should may might must shall also just about after before over under per each all any some s t`
    .split(/\s+/)
    .filter(Boolean),
);

/** The lowercased words of a text, stop words left out. "not" and "no" stay: they change a statement. */
export function words(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .split(/[^\p{L}\p{N}]+/u)
      .filter((word) => word !== '' && !STOP_WORDS.has(word)),
  );
}

/** Jaccard overlap of two texts: shared words over all their words. 0 when neither has a word. */
export function overlap(a: string, b: string): number {
  const x = words(a);
  const y = words(b);
  const shared = [...x].filter((word) => y.has(word)).length;
  const all = x.size + y.size - shared;
  return all === 0 ? 0 : shared / all;
}

/**
 * Scores one item with no model call. `found`: the labels some output supports, in order.
 * `matches[i]`: the label output i supports best, or null when it supports none (junk).
 */
export function score(
  labels: string[],
  outputs: string[],
): { found: number[]; matches: (number | null)[] } {
  const found = new Set<number>();
  const matches = outputs.map((output) => {
    let best: number | null = null;
    let top = 0;
    for (const [index, label] of labels.entries()) {
      const value = overlap(label, output);
      if (value < SUPPORT_FLOOR) continue;
      found.add(index);
      if (value > top) {
        best = index;
        top = value;
      }
    }
    return best;
  });
  return { found: [...found].sort((a, b) => a - b), matches };
}

/** The items of a set, every line checked before any call. Throws naming the line, never repeating its text. */
export function parseSet(text: string, task: EvalTask): SetItem[] {
  const items: SetItem[] = [];
  const ids = new Set<string>();
  for (const [index, raw] of text.split('\n').entries()) {
    if (raw.trim() === '') continue;
    const at = `line ${index + 1}`;
    let row: unknown;
    try {
      row = JSON.parse(raw);
    } catch {
      throw new Error(`${at}: not JSON`);
    }
    if (typeof row !== 'object' || row === null || Array.isArray(row)) {
      throw new Error(`${at}: not a JSON object`);
    }
    const line = row as SetLine;
    if (typeof line.id !== 'string' || line.id === '' || line.id.length > 100) {
      throw new Error(`${at}: "id" must be a string of 1 to 100 characters`);
    }
    if (ids.has(line.id)) throw new Error(`${at}: the id ${line.id} is used twice`);
    const problem = task.problem(line);
    if (problem) throw new Error(`${at}: ${problem}`);
    ids.add(line.id);
    items.push({ ...line, keep: task.labels(line) });
  }
  return items;
}

/** One item's labels, what was kept, and the label each output supports. */
export type ItemDetail = {
  id: string;
  labels: string[];
  outputs: (EvalOutput & { label: number | null })[];
  found: number[];
  droppedByRule: number;
  failedCalls: number;
  /** --task draft only, from ItemRun.draft. */
  draft?: DraftView;
};
/** One row of the table; with --json, every item behind it too. */
export type EndpointReport = {
  endpoint: string;
  model: string;
  items: number;
  labels: number;
  found: number;
  produced: number;
  supported: number;
  junk: number;
  droppedByRule: number;
  failedCalls: number;
  calls: number;
  charsRead: number;
  pagesRead: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  costPerItemUsd: number;
  costPerPageUsd: number;
  /** The task's own numbers (EvalTask.summary), printed under the table. */
  notes: string[];
  details: ItemDetail[];
};

/** Adds up one endpoint's runs, in the items' order. */
export function summarize(
  entry: ModelEndpoint,
  items: SetItem[],
  runs: ItemRun[],
  notes: string[] = [],
): EndpointReport {
  const details: ItemDetail[] = items.map((item, i) => {
    const run = runs[i] as ItemRun;
    const { found, matches } = score(
      item.keep,
      run.outputs.map((output) => output.text),
    );
    return {
      id: item.id,
      labels: item.keep,
      outputs: run.outputs.map((output, j) => ({ ...output, label: matches[j] ?? null })),
      found,
      droppedByRule: run.droppedByRule,
      failedCalls: run.failedCalls,
      ...(run.draft ? { draft: run.draft } : {}),
    };
  });
  const sum = (pick: (run: ItemRun) => number) => runs.reduce((total, run) => total + pick(run), 0);
  const produced = sum((run) => run.outputs.length);
  const supported = details.reduce(
    (n, detail) => n + detail.outputs.filter((output) => output.label !== null).length,
    0,
  );
  const charsRead = sum((run) => run.charsRead);
  const pagesRead = Math.ceil(charsRead / CHARS_PER_PAGE);
  const costUsd = sum((run) => run.costMicroUsd) / 1_000_000;
  return {
    endpoint: entry.name,
    model: entry.model,
    items: items.length,
    labels: items.reduce((n, item) => n + item.keep.length, 0),
    found: details.reduce((n, detail) => n + detail.found.length, 0),
    produced,
    supported,
    junk: produced - supported,
    droppedByRule: sum((run) => run.droppedByRule),
    failedCalls: sum((run) => run.failedCalls),
    calls: sum((run) => run.calls),
    charsRead,
    pagesRead,
    inputTokens: sum((run) => run.inputTokens),
    outputTokens: sum((run) => run.outputTokens),
    costUsd,
    costPerItemUsd: items.length === 0 ? 0 : costUsd / items.length,
    costPerPageUsd: pagesRead === 0 ? 0 : costUsd / pagesRead,
    notes,
    details,
  };
}

const count = (n: number) => n.toLocaleString('en-US');
const share = (part: number, whole: number) =>
  `${part}/${whole} (${whole === 0 ? '-' : `${((part / whole) * 100).toFixed(1)}%`})`;
const usd = (value: number) => value.toFixed(6);

/** A Markdown table, one row per endpoint, then each endpoint's notes: numbers only, never an item's text. */
export function formatTable(title: string, reports: EndpointReport[]): string {
  const lines = [
    title,
    '',
    '| endpoint | model | items | found | supported | junk | dropped by rule | failed calls | text read (chars) | pages read | input tokens | output tokens | cost USD | cost per item USD | cost per page USD |',
    '|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|',
  ];
  for (const r of reports) {
    lines.push(
      `| ${r.endpoint} | ${r.model} | ${r.items} | ${share(r.found, r.labels)} | ${share(r.supported, r.produced)} | ${r.junk} | ${r.droppedByRule} | ${r.failedCalls} | ${count(r.charsRead)} | ${r.pagesRead} | ${count(r.inputTokens)} | ${count(r.outputTokens)} | ${usd(r.costUsd)} | ${usd(r.costPerItemUsd)} | ${usd(r.costPerPageUsd)} |`,
    );
  }
  const notes = reports.flatMap((r) => r.notes.map((note) => `${r.endpoint}: ${note}`));
  if (notes.length > 0) lines.push('', ...notes);
  lines.push('', ROUGH_JUDGE);
  return lines.join('\n');
}

const USAGE =
  'Usage: node scripts/eval-loop.ts --task <name> --set <file.jsonl> --endpoint <name> [--endpoint <name> ...] [--limit <n>] [--json]';

const HELP = `${USAGE}

Runs one task of the learning loop over a labeled set with each endpoint and prints, per endpoint:
labels found, outputs a label supports, junk, what the worker's own rules dropped, failed calls,
text read, tokens and cost. It needs no database. The tasks are the files in scripts/eval/.

  --task <name>      scripts/eval/<name>.ts, for example extract
  --set <file>       JSON lines, one item each with a unique "id" and the task's fields. extract:
                     {"id", "kind": "session" or "upload", "text", "keep": ["what to keep", ...]}
  --endpoint <name>  Required, no default; repeat it to compare models. A name from MODEL_ENDPOINTS,
                     called with the key in the variable its keyEnv names, or fake: answers made
                     from each item's own labels, with no network
  --limit <n>        Only the first n items
  --json             Every item's labels, outputs and matches as JSON on stdout; the table on stderr

${ROUGH_JUDGE}`;

function readArgs(argv: string[]) {
  return parseArgs({
    args: argv,
    options: {
      task: { type: 'string' },
      set: { type: 'string' },
      endpoint: { type: 'string', multiple: true },
      limit: { type: 'string' },
      json: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  }).values;
}

/** scripts/eval/<name>.ts, or null when there is no such task. The name cannot leave the folder. */
async function loadTask(name: string): Promise<EvalTask | null> {
  if (!/^[a-z][a-z0-9-]{0,40}$/.test(name)) return null;
  const file = new URL(`./eval/${name}.ts`, import.meta.url);
  if (!existsSync(file)) return null;
  const loaded = (await import(file.href)) as { task?: EvalTask };
  return typeof loaded.task?.run === 'function' ? loaded.task : null;
}

/**
 * The model behind one --endpoint, or what is wrong with it. The key goes only to the provider,
 * which is built as the worker builds it (apps/worker/src/loop.ts): a private address only with
 * MODEL_ALLOW_PRIVATE.
 */
function modelFor(env: Env, name: string, t: Thresholds): EvalModel | string {
  if (name === 'fake') return { entry: FAKE_ENTRY, provider: 'labels' };
  const entry = findEndpoint(env, name);
  if (!entry) return `No endpoint named ${name} in MODEL_ENDPOINTS`;
  const key = serverKey(entry);
  if (!key) return `The endpoint ${name} has no key: set the variable its keyEnv names`;
  const options = { timeoutMs: t.callTimeoutMs, allowPrivate: env.MODEL_ALLOW_PRIVATE };
  return { entry, provider: providerFor(entry, key, options) };
}

type Prepared = { task: EvalTask; items: SetItem[]; models: EvalModel[]; t: Thresholds };

/** Everything a run needs, checked before the first call, or what is wrong. */
async function prepare(
  name: string,
  set: string,
  endpoints: string[],
  limit: number | undefined,
  source: NodeJS.ProcessEnv,
): Promise<Prepared | string> {
  const task = await loadTask(name);
  if (!task) return `No task named ${name} in scripts/eval`;
  const env = loadEnv(source);
  const t = thresholds(env);
  const models: EvalModel[] = [];
  for (const endpoint of endpoints) {
    const model = modelFor(env, endpoint, t);
    if (typeof model === 'string') return model;
    models.push(model);
  }
  const items = parseSet(readFileSync(set, 'utf8'), task).slice(0, limit);
  return { task, items, models, t };
}

/**
 * The command. 0: done; 1: a run failed; 2: wrong arguments, settings or set. It never prints a
 * key, and prints an item's text only with --json.
 */
export async function main(argv: string[], source: NodeJS.ProcessEnv): Promise<number> {
  let args: ReturnType<typeof readArgs>;
  try {
    args = readArgs(argv);
  } catch (error) {
    console.error(`${(error as Error).message}\n${USAGE}`);
    return 2;
  }
  if (args.help) {
    console.log(HELP);
    return 0;
  }
  const { task: name, set, endpoint } = args;
  if (!name || !set || !endpoint || endpoint.length === 0) {
    console.error(USAGE);
    return 2;
  }
  const limit = args.limit === undefined ? undefined : Number(args.limit);
  if (limit !== undefined && !(Number.isInteger(limit) && limit > 0)) {
    console.error('--limit must be a whole number above 0');
    return 2;
  }
  let prepared: Prepared | string;
  try {
    prepared = await prepare(name, set, endpoint, limit, source);
  } catch (error) {
    prepared = error instanceof Error ? error.message : 'The run could not start';
  }
  if (typeof prepared === 'string') {
    console.error(prepared);
    return 2;
  }
  const { task, items, models, t } = prepared;
  const reports: EndpointReport[] = [];
  let current = '';
  try {
    for (const model of models) {
      current = model.entry.name;
      const runs: ItemRun[] = [];
      for (const [i, item] of items.entries()) {
        if (process.stderr.isTTY) {
          process.stderr.write(`\r${current}: item ${i + 1} of ${items.length}`);
        }
        runs.push(await task.run(item, model, t));
      }
      if (process.stderr.isTTY) process.stderr.write('\n');
      reports.push(summarize(model.entry, items, runs, task.summary?.(items, runs, t) ?? []));
    }
  } catch (error) {
    if (error instanceof EndpointTrouble && error.kind === 'unauthorized') {
      console.error(
        `${current} refused the key (HTTP ${error.status ?? 'unknown'}): check it and run again`,
      );
    } else {
      console.error(`${current}: ${error instanceof Error ? error.message : 'the run failed'}`);
    }
    return 1;
  }
  const labels = items.reduce((n, item) => n + item.keep.length, 0);
  const table = formatTable(
    `${name} on ${basename(set)}: ${items.length} items, ${labels} labels`,
    reports,
  );
  if (args.json) {
    console.log(JSON.stringify({ task: name, set: basename(set), endpoints: reports }, null, 2));
    console.error(table);
  } else {
    console.log(table);
  }
  return 0;
}

// No top-level await: scripts/eval/<task>.ts imports this module, so a top-level await on that
// import would wait on itself (an ESM cycle) and never settle.
if (import.meta.main) {
  main(process.argv.slice(2), process.env).then((code) => {
    process.exitCode = code;
  });
}
