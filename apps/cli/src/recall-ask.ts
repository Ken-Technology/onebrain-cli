import { parseArgs } from 'node:util';
import { hookInput, hookOutput, oneLine, scopeFlags, typedWords } from './hook.ts';
import { quietPrompt } from './recall-quiet.ts';
import { type BadScope, isClosed, scopeFor } from './scope.ts';

// What onebrain recall asks the server, for both ways it goes there (commands/recall.ts and, first,
// recall-quick.ts). It imports no SDK: a prompt waits for every file read before the question is out.

/** D32: recall gives up this long after the process started. */
export const RECALL_BUDGET_MS = 1_500;
export const RECALL_USAGE =
  'Usage: onebrain recall [<prompt...>] [--scope <path>]... [--limit <n>] [--hook <client>] [--json]';
const QUERY_MAX = 500; // the API's query limit
/** How much of a prompt is looked through for secrets: one that the cut at QUERY_MAX would halve is whole in it. */
const LOOKED_MAX = 8_000;
/** A word, or as much of one as fills a query. */
const WORD = new RegExp(`\\S{1,${QUERY_MAX}}`, 'g');

type Flags = { scope?: string[]; limit?: string; hook?: string; json?: boolean };
export type RecallArgs = { values: Flags; words: string[]; limit: number };

/** The arguments of `onebrain recall`, or null when they are not ones it takes. */
export function parseRecall(args: string[]): RecallArgs | null {
  try {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: {
        scope: { type: 'string', multiple: true },
        limit: { type: 'string' },
        hook: { type: 'string' },
        json: { type: 'boolean' },
      },
    });
    const limit = values.limit === undefined ? 3 : Number(values.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 10) return null;
    return { values, words: positionals, limit };
  } catch {
    return null;
  }
}

/** RECALL_MIN_CONFIDENCE when set to a number from 0 to 1: a floor someone chose. Else null. */
export function chosenFloor(env: Record<string, string | undefined>): number | null {
  const raw = env.RECALL_MIN_CONFIDENCE?.trim();
  const value = raw ? Number(raw) : Number.NaN;
  return value >= 0 && value <= 1 ? value : null;
}

/**
 * The start of a prompt as one line, as long as a query may be. It reads no further than that: a
 * person may paste 30 MB, and to look through all of it for white space takes seconds.
 */
export function queryOf(prompt: string): string {
  let query = '';
  for (const [word] of prompt.matchAll(WORD)) {
    query += query === '' ? word : ` ${word}`;
    if (query.length >= QUERY_MAX) break;
  }
  return query.slice(0, QUERY_MAX);
}

/** What finds secrets. Loaded only here: it takes a prompt 15 ms, and none where the sender has it (capture/hold.ts). */
export const loadMasks = () => import('@useonebrain/sdk/redaction');

/**
 * A question without its secrets, found as those of a session are, and nothing in their place: a search
 * for the word "redacted" would find what is about that. Names and mail addresses stay. '' when it was
 * nothing else.
 */
export async function withoutSecrets(question: string): Promise<string> {
  const { maskSecrets } = await loadMasks();
  const { text, masked } = maskSecrets(question);
  if (masked === 0) return question;
  return text.replaceAll('[redacted:secret]', ' ').replace(/\s+/g, ' ').trim();
}

/**
 * A scope as it may leave this machine, from --scope or a .onebrain.json, or why it may not. A path
 * names a folder, and many are named by an id (`notion/<32 hex>`), so only a key of a known shape is a
 * secret in one. With such a path the server is asked nothing, and one line says so: masked it names no
 * folder, and without it the answer would come from more than was meant.
 */
export async function sentScope(
  scope: string[],
  from: 'scope' | 'folder' = 'scope',
): Promise<string[] | BadScope> {
  const { redact } = await loadMasks();
  const masked = scope
    .map((path) => redact(path, { personal: false }).text)
    .find((path, i) => path !== scope[i]);
  if (masked === undefined) return scope;
  const named = JSON.stringify(masked.slice(0, 100));
  // The folder of `onebrain search --folder` is such a path too (DEV-32571).
  const where =
    from === 'folder'
      ? `the folder ${named} holds a key. Take the key out of --folder.`
      : `the scope path ${named} holds a key. Take the key out of the path, in --scope or in the "scope" of .onebrain.json.`;
  return { bad: oneLine(`One Brain: nothing was asked, ${where}`) };
}

/**
 * The search of a recall as it leaves this machine: its query masked and only then cut, so that no half
 * of a secret is left. Null when what is left has no subject of its own, and the one line of a scope
 * that may not leave (sentScope).
 */
export async function maskedSearch<T extends { query: string; scope?: string[] }>(
  search: T,
): Promise<T | null | BadScope> {
  const query = queryOf(await withoutSecrets(search.query));
  if (quietPrompt(query)) return null;
  const scope = await sentScope(search.scope ?? []);
  return Array.isArray(scope) ? { ...search, query } : scope;
}

/**
 * The start of a prompt as it was typed, which never leaves this machine (maskedSearch). A word that goes
 * on after the end is left out, as it may be a secret.
 */
function startOf(prompt: string): string {
  const text = prompt.trimStart();
  if (text.length <= LOOKED_MAX) return text;
  const start = text.slice(0, LOOKED_MAX);
  return start.slice(0, Math.max(0, start.lastIndexOf(' '), start.lastIndexOf('\n')));
}

/**
 * A hook's input with only what recallAsk reads of it, and no more of the prompt than startOf keeps: for
 * a process that asks for the same prompt again (recall-late.ts). Under 64 KB, whatever was pasted.
 */
export function hookAgain(raw: string | null): string {
  const { prompt, cwd } = hookInput(raw);
  // The typed words before the cut: a long notice in front of them would leave none.
  return JSON.stringify({ prompt: prompt && typedWords(prompt).slice(0, LOOKED_MAX + 1), cwd });
}

/** The search, its query as it was typed (startOf), or what to print with no question asked. */
export type RecallAsk =
  | { body: { query: string; limit: number; scope?: string[] }; print?: undefined }
  | { print: string };

export async function recallAsk(
  { values, words, limit }: RecallArgs,
  io: {
    readStdin: () => Promise<string | null>;
    stderr: (text: string) => void;
    cwd: string;
    home: string;
  },
): Promise<RecallAsk> {
  const input = values.hook ? hookInput(await io.readStdin()) : { prompt: null, cwd: null };
  const prompt = typedWords(words.join(' ') || input.prompt || '');
  // No subject of its own: no request at all, so no wait.
  if (quietPrompt(queryOf(prompt))) return { print: '' };
  const cwd = input.cwd ?? io.cwd;
  if (values.hook && (await isClosed([cwd, io.cwd], io.home))) return { print: '' };
  const scope = scopeFor(io, scopeFlags(values.scope), cwd);
  // A .onebrain.json that cannot be used: no recall, not the whole workspace; a hook says why.
  if (!Array.isArray(scope)) {
    return { print: values.hook ? hookOutput(values.hook, 'prompt', scope.bad) : '' };
  }
  return { body: { query: startOf(prompt), limit, ...(scope.length > 0 ? { scope } : {}) } };
}

/** What the recall mode adds to the body. A floor set on purpose still holds. */
export const recallMode = (env: Record<string, string | undefined>) => {
  const chosen = chosenFloor(env);
  return { mode: 'recall', ...(chosen === null ? {} : { minConfidence: chosen }) } as const;
};
