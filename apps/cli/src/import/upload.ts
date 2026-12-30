import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { ApiError, type CliClient, CliError, type Io, NoAnswer, unwrap } from '../client.ts';
import type { Collected, Memory } from './collect.ts';

export type FileCounts = { created: number; proposed: number; existing: number; failed: number };
export type MemoryCounts = {
  created: number;
  /** Already saved, or already said by a file in the folder (409 already_known). */
  existing: number;
  /** Refused as the state of a task or a guess (400 task_state or tentative): not retried. */
  skipped: number;
  failed: number;
  /** Skipped because an earlier run finished them (the progress file). */
  resumed: number;
  /** This run's import batch: sent as source.batch with every memory, kept in the progress file. */
  batch: string;
};
export type UploadOptions = {
  concurrency?: number;
  /** How many items between progress lines (1,000; tests use less). */
  progressEvery?: number;
};
export type MemoryOptions = UploadOptions & {
  /** The API's URL: a progress file made for another server is ignored. */
  server?: string;
  /** Where finished line numbers are kept; null for none. */
  progressFile?: string | null;
  /** Ignore and replace an existing progress file. */
  restart?: boolean;
};

export const DEFAULT_CONCURRENCY = 8;
const WAITS = [1, 2, 4, 8, 16]; // seconds before retry 1 to 5, so up to six requests per item
const MAX_RETRY_AFTER = 120;
const PROGRESS_EVERY = 1000;

const sleep = (seconds: number) => new Promise<void>((done) => setTimeout(done, seconds * 1000));

function retryAfter(response: Response): number | null {
  const value = response.headers.get('retry-after');
  if (!value) return null;
  const seconds = /^\d+$/.test(value.trim())
    ? Number(value)
    : (Date.parse(value) - Date.now()) / 1000;
  return Number.isFinite(seconds) ? Math.min(Math.max(seconds, 0), MAX_RETRY_AFTER) : null;
}

/** The wait before the next try would end after the time a caller of send gave it. */
export class OutOfTime extends Error {}

/**
 * A request got no answer in its time twice in a row, and neither did any other request of the run
 * meanwhile: the API is silent, and every later request would wait as long. It stops the run, as a
 * 401 does.
 */
export class SilentApi extends ApiError {
  constructor(why: string) {
    super(
      0,
      'network_error',
      `cannot reach the One Brain API (${why}), so the import stopped. Run it again: what is already imported is skipped.`,
    );
    this.name = 'SilentApi';
  }
}

/** When a request through send() last got an answer of any status (performance.now()). */
let lastAnswer = Number.NEGATIVE_INFINITY;
/** When a request through send() last found the API silent and stopped the run (performance.now()). */
let stopped = Number.NEGATIVE_INFINITY;

/**
 * Sends one request. A network error, no answer in time (NoAnswer), a 429 and a 5xx are retried
 * after 1, 2, 4, 8 and 16 seconds (or the server's Retry-After). A 401 is what the client could
 * not fix by refreshing, so every later request would fail too: it stops the run. So does a
 * request whose try got no answer in its time, twice in a row, while no other request of the run
 * got one either (SilentApi): six tries of each request against an API that says nothing took an
 * import 22 minutes to give up on its first one (DEV-35560). The second try is what tells an API
 * that is back from one that is still silent: when answers were lost for a while, every request
 * in flight waits out its time and none is left to get an answer, so the first try alone stopped
 * a run two minutes after the API answered again. Once one request has stopped the run so, the
 * others in flight start no other try after one of their own without an answer. A request that
 * got no answer while others did is tried again as before. Other answers are returned for the
 * caller.
 *
 * Only the command's own limit counts as no answer here (NoAnswer). A file waits for its answer as
 * long as Node's fetch does (answering, `uploads`), and a try of it that ends at Node's limit says
 * nothing of the API: the file may be too large for the line. It is a network error as before, so
 * the file is tried six times, counted as failed, and the run goes on to the next. Stopping the
 * run there stopped every rerun at the same file.
 * Every request of an import goes through it, its folder setup included (import/folder.ts), on a
 * client that sends nothing again itself (retryBusy: false). With `until` (milliseconds since the
 * epoch) it never waits past that time, but throws OutOfTime at once.
 */
export async function send<T extends { response: Response }>(
  call: () => Promise<T>,
  until = Number.POSITIVE_INFINITY,
): Promise<T> {
  /** Tries in a row that got no answer in their time while nothing else of the run got one. */
  let silent = 0;
  const silentApi = (why: string) => {
    stopped = performance.now();
    return new SilentApi(why);
  };
  for (let retry = 0; ; retry++) {
    let result: T | null = null;
    let network = '';
    const started = performance.now();
    try {
      result = await call();
      lastAnswer = performance.now();
      silent = 0;
    } catch (error) {
      if (!(error instanceof TypeError) && !(error instanceof NoAnswer)) throw error;
      const cause = (error as { cause?: { code?: string } }).cause;
      network = cause?.code ?? error.message;
      if (error instanceof NoAnswer && lastAnswer < started) {
        silent += 1;
        if (silent > 1) throw silentApi(network);
      } else {
        silent = 0;
      }
    }
    const status = result?.response.status ?? 0;
    if (status === 401) {
      throw new CliError(
        'The server refused the sign-in (401), so the import stopped. Run onebrain login or check ONEBRAIN_TOKEN / ONEBRAIN_API_KEY, then run it again: what is already imported is skipped.',
      );
    }
    const again = result === null || status === 429 || status >= 500;
    if (!again || retry >= WAITS.length) {
      if (result) return result;
      throw new ApiError(0, 'network_error', `cannot reach the One Brain API (${network})`);
    }
    const wait = (result ? retryAfter(result.response) : null) ?? (WAITS[retry] as number);
    if (Date.now() + wait * 1000 >= until) throw new OutOfTime();
    await sleep(wait);
    // Another request stopped the run, and nothing was answered since: no other try.
    if (silent > 0 && lastAnswer < stopped) throw silentApi(network);
  }
}

/** Runs `work` on every item with `size` in flight. After a thrown error nothing new starts. */
export async function pool<T>(
  items: T[],
  size: number,
  work: (item: T) => Promise<void>,
  onSettled: (done: number) => void,
): Promise<void> {
  let next = 0;
  let done = 0;
  let failure: unknown;
  const lane = async () => {
    while (failure === undefined && next < items.length) {
      try {
        await work(items[next++] as T);
      } catch (error) {
        failure ??= error;
        return;
      }
      onSettled(++done);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, size) }, lane));
  if (failure !== undefined) throw failure;
}

function reportFailure(io: Io, label: string, error: ApiError): void {
  io.stderr(`failed ${label}: ${error.code}: ${error.message}\n`);
}

/**
 * PUT files on base version 0. A conflict that names the file's current version means it is
 * already there; any other conflict (its folder moved during the write) failed.
 */
export async function uploadFiles(
  client: CliClient,
  io: Io,
  files: Collected['files'],
  options: UploadOptions = {},
): Promise<FileCounts> {
  const counts: FileCounts = { created: 0, proposed: 0, existing: 0, failed: 0 };
  await pool(
    files,
    options.concurrency ?? DEFAULT_CONCURRENCY,
    async (file) => {
      try {
        const result = await send(() =>
          client.api.PUT('/v1/workspaces/{workspace}/files', {
            params: { path: { workspace: client.workspace } },
            body: {
              path: file.target,
              body: readFileSync(file.source, 'utf8'),
              baseVersion: 0,
              changeKind: 'import',
            },
          }),
        );
        unwrap(result);
        if (result.response.status === 202) counts.proposed++;
        else counts.created++;
      } catch (error) {
        if (!(error instanceof ApiError) || error instanceof SilentApi) throw error;
        if (error.code === 'conflict' && typeof error.extra.currentVersion === 'number') {
          counts.existing++;
        } else {
          counts.failed++;
          reportFailure(io, file.target, error);
        }
      }
    },
    (done) => {
      if (done % (options.progressEvery ?? PROGRESS_EVERY) === 0) {
        io.stderr(
          `files: ${counts.created + counts.proposed + counts.existing + counts.failed} done, ${counts.created + counts.proposed} created, ${counts.existing} already there, ${counts.failed} failed\n`,
        );
      }
    },
  );
  return counts;
}

/**
 * What a progress file holds for this server, workspace and folder: the finished line numbers and
 * the run's batch (the line "# batch <uuid>"); nothing for another header.
 */
function readProgress(file: string, header: string): { done: Set<number>; batch: string | null } {
  const found: { done: Set<number>; batch: string | null } = {
    done: new Set<number>(),
    batch: null,
  };
  if (!existsSync(file)) return found;
  const [first, ...rest] = readFileSync(file, 'utf8').split('\n');
  if (first !== header) return found;
  for (const line of rest) {
    if (/^\d+$/.test(line)) found.done.add(Number(line));
    const batch = /^# batch ([0-9a-f-]{36})$/.exec(line)?.[1];
    if (batch && found.batch === null) found.batch = batch;
  }
  return found;
}

/**
 * POST memories with the ken-brain id as the source ref and the run's batch as `source.batch`.
 * The API returns the existing memory with 200 but still writes an audit row for it, so a rerun
 * skips the lines the progress file lists.
 * A line counts as done when its memory was created or was already there, and when the API
 * refused it for good: a file in the folder already says it (409 already_known, counted as already
 * there) or it reads as the state of a task or a guess (400 task_state or tentative, skipped).
 */
export async function uploadMemories(
  client: CliClient,
  io: Io,
  memories: Memory[],
  into: string,
  options: MemoryOptions = {},
): Promise<MemoryCounts> {
  const file = options.progressFile ?? null;
  const header = `# ${options.server ?? ''} ${client.workspace} ${into}`;
  const found =
    file && !options.restart
      ? readProgress(file, header)
      : { done: new Set<number>(), batch: null };
  const before = found.done;
  // One batch per run, kept in the progress file: a resumed run sends the same one, so
  // DELETE sources?batch= removes the whole run (2,000 sources a call, until remaining is 0).
  const counts: MemoryCounts = {
    created: 0,
    existing: 0,
    skipped: 0,
    failed: 0,
    resumed: 0,
    batch: found.batch ?? randomUUID(),
  };
  const todo = memories.filter((memory) => !before.has(memory.line));
  counts.resumed = memories.length - todo.length;
  if (file && counts.resumed > 0) {
    io.stderr(
      `Skipping ${counts.resumed} memories done in an earlier run (${file}). Pass --restart to import them again.\n`,
    );
  }

  let writable = file !== null;
  const finished: number[] = [];
  const giveUp = () => {
    writable = false;
    io.stderr(`cannot write ${file}: a rerun will post these memories again\n`);
  };
  const flush = () => {
    if (!file || !writable || finished.length === 0) return;
    try {
      appendFileSync(file, `${finished.join('\n')}\n`);
      finished.length = 0;
    } catch {
      giveUp();
    }
  };
  if (file && before.size === 0) {
    try {
      writeFileSync(file, `${header}\n# batch ${counts.batch}\n`);
    } catch {
      giveUp();
    }
  } else if (file && found.batch === null) {
    // A progress file from before batches: the lines it lists were saved with none.
    try {
      appendFileSync(file, `# batch ${counts.batch}\n`);
    } catch {
      giveUp();
    }
  }

  try {
    await pool(
      todo,
      options.concurrency ?? DEFAULT_CONCURRENCY,
      async (memory) => {
        try {
          const result = await send(() =>
            client.api.POST('/v1/workspaces/{workspace}/memories', {
              params: { path: { workspace: client.workspace } },
              body: {
                text: memory.text,
                folder: into,
                source: { kind: 'import', ref: memory.id, batch: counts.batch },
                ...(memory.createdAt ? { validFrom: memory.createdAt } : {}),
              },
            }),
          );
          unwrap(result);
          if (result.response.status === 200) counts.existing++;
          else counts.created++;
          finished.push(memory.line);
        } catch (error) {
          if (!(error instanceof ApiError) || error instanceof SilentApi) throw error;
          const reason = error.extra.reason;
          if (error.code === 'already_known') {
            counts.existing++;
            finished.push(memory.line);
          } else if (reason === 'task_state' || reason === 'tentative') {
            counts.skipped++;
            finished.push(memory.line);
            io.stderr(`skipped memory ${memory.id}: ${reason}\n`);
          } else {
            counts.failed++;
            reportFailure(io, `memory ${memory.id}`, error);
          }
        }
      },
      (done) => {
        if (done % (options.progressEvery ?? PROGRESS_EVERY) === 0) {
          flush();
          io.stderr(
            `memories: ${counts.created + counts.existing + counts.skipped + counts.failed} done, ${counts.created} created, ${counts.existing} already there, ${counts.skipped} skipped, ${counts.failed} failed\n`,
          );
        }
      },
    );
  } finally {
    flush();
  }
  return counts;
}
