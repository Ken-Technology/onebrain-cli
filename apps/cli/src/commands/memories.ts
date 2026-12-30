import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { moveRefusal, whyPrivate } from '../capture/private.ts';
import { ApiError, apiUrl, CliError, type Command, type Io, unwrap } from '../client.ts';

const USAGE = `Usage: onebrain memories move <ids.jsonl> --to <folder> [--from <folder>] [--restart]
       onebrain memories archive <ids.jsonl> [--from <folder>] [--restart]

<ids.jsonl> holds one memory id a line: {"id":"..."}, "..." or the bare id.
They go 200 a call. A call that answers 409 conflict (nothing was changed) or
429 is sent again, up to 5 times. The run keeps its place in
<ids.jsonl>.onebrain-progress and goes on after its last finished call;
--restart starts over. Another server, workspace, folder or --from is another run.
In a folder marked with onebrain private, a move goes only into me/.
--from <folder> takes only memories still in use and directly in that folder;
each other one is skipped as elsewhere and left where it is.
Each skipped id is printed as a JSON line: {"id":"...","reason":"..."}. The reasons:
  not_found    no memory you can read has the id; on move, also one retired or
               rejected
  forbidden    you may not: write where it is, add readers, put a memory someone
               else saved into your private folder, or copy a quote you cannot read
  refused      the server never does it, whoever asks: a merge with untrusted
               text or a memory an applied change cites; sending it again changes nothing
  forgotten    (move) its text was forgotten in that folder
  same_folder  (move) it is already there
  not_live     (archive) it is archived, retired or rejected already
  elsewhere    (--from) it is not in use and directly in that folder: someone
               moved or archived it since, so it was left as it is`;

/** Ids in one call: the most POST memories/move and POST memories/archive take. */
const BATCH = 200;
/** Times one call is sent again after a 409 conflict or a 429. */
const RETRIES = 5;
/** The longest wait before one, whatever Retry-After says. */
const MAX_WAIT_SECONDS = 120;

/** The wait between tries. A test replaces `sleep`. */
export const timing = {
  sleep: (seconds: number) => new Promise<void>((done) => setTimeout(done, seconds * 1000)),
};

/**
 * The memory ids of a JSONL file, in its order, each once. A line is `{"id":"..."}`, a JSON string
 * or the bare id; empty lines are skipped. Any other line is a usage error that names its number.
 */
export function readIds(file: string): string[] {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    throw new CliError(`Cannot read ${file}.`, 2);
  }
  const ids = new Set<string>();
  for (const [index, raw] of text.split('\n').entries()) {
    const line = raw.trim();
    if (line === '') continue;
    let id: unknown = line;
    if (line.startsWith('{') || line.startsWith('"')) {
      try {
        const parsed = JSON.parse(line) as unknown;
        id = typeof parsed === 'string' ? parsed : (parsed as { id?: unknown } | null)?.id;
      } catch {
        id = null;
      }
    }
    if (typeof id !== 'string' || id === '' || /\s/.test(id)) {
      throw new CliError(`${file} line ${index + 1}: needs a memory id.`, 2);
    }
    ids.add(id);
  }
  return [...ids];
}

/** How many ids of the file an earlier run with the same header finished. */
function readProgress(file: string, header: string): number {
  if (!existsSync(file)) return 0;
  const [first, ...rest] = readFileSync(file, 'utf8').split('\n');
  if (first !== header) return 0;
  return rest.reduce((done, line) => (/^\d+$/.test(line) ? Math.max(done, Number(line)) : done), 0);
}

type Skipped = { id: string; reason: string };
type Answer = { moved?: number; merged?: number; archived?: number; skipped: Skipped[] };

/**
 * One call, sent again after a 409 conflict (a memory changed while the server held the batch:
 * nothing was written) and after a 429, up to RETRIES times. A 503 busy is the client's to send
 * again. Any other refusal ends the run: the progress file keeps what is done.
 */
async function sendBatch(call: () => Promise<{ data?: Answer; response: Response }>) {
  for (let retry = 0; ; retry++) {
    const result = await call();
    try {
      return unwrap(result);
    } catch (error) {
      const again =
        error instanceof ApiError &&
        (error.status === 429 || (error.status === 409 && error.code === 'conflict'));
      if (!again || retry >= RETRIES) throw error;
      const seconds = Number(result.response.headers.get('retry-after') ?? Number.NaN);
      await timing.sleep(
        Number.isFinite(seconds) && seconds >= 0 ? Math.min(seconds, MAX_WAIT_SECONDS) : 1,
      );
    }
  }
}

async function organize(
  io: Io,
  action: 'move' | 'archive',
  file: string,
  to: string | null,
  from: string | null,
  restart: boolean,
): Promise<number> {
  const ids = readIds(file);
  const client = await io.client();
  const params = { path: { workspace: client.workspace } };
  // Another server, workspace or folder is another job: its progress starts at 0.
  const progressFile = `${file}.onebrain-progress`;
  const header = `# ${apiUrl(io.env, io.home)} ${client.workspace} ${action}${to === null ? '' : ` ${to}`}${from === null ? '' : ` from ${from}`}`;
  const resumed = restart ? 0 : Math.min(readProgress(progressFile, header), ids.length);
  if (resumed === 0) writeFileSync(progressFile, `${header}\n`);
  if (ids.length > 0 && resumed === ids.length) {
    io.stderr(
      `All ${ids.length} were done in an earlier run. Pass --restart to send them again.\n`,
    );
    return 0;
  }

  const counts = { moved: 0, merged: 0, archived: 0, skipped: 0 };
  const reasons = new Map<string, number>();
  const planned = from === null ? {} : { from };
  for (let start = resumed; start < ids.length; start += BATCH) {
    const batch = ids.slice(start, start + BATCH);
    const answer: Answer = await sendBatch(() =>
      to === null
        ? client.api.POST('/v1/workspaces/{workspace}/memories/archive', {
            params,
            body: { ids: batch, ...planned },
          })
        : client.api.POST('/v1/workspaces/{workspace}/memories/move', {
            params,
            body: { ids: batch, to, ...planned },
          }),
    );
    counts.moved += answer.moved ?? 0;
    counts.merged += answer.merged ?? 0;
    counts.archived += answer.archived ?? 0;
    counts.skipped += answer.skipped.length;
    for (const skip of answer.skipped) {
      reasons.set(skip.reason, (reasons.get(skip.reason) ?? 0) + 1);
      io.stdout(`${JSON.stringify(skip)}\n`);
    }
    appendFileSync(progressFile, `${start + batch.length}\n`);
    if (start + BATCH < ids.length) io.stderr(`${start + batch.length} of ${ids.length} done\n`);
  }
  const done =
    action === 'move'
      ? `${counts.moved} moved, ${counts.merged} merged`
      : `${counts.archived} archived`;
  const earlier = resumed > 0 ? `, ${resumed} done in an earlier run` : '';
  const byReason =
    reasons.size === 0
      ? ''
      : ` (${[...reasons].map(([reason, n]) => `${n} ${reason}`).join(', ')})`;
  io.stderr(`${done}, ${counts.skipped} skipped${byReason}${earlier}\n`);
  const refused = reasons.get('refused') ?? 0;
  if (refused > 0) {
    io.stderr(
      `${refused} refused: the server never does these, whoever asks; sending them again changes nothing.\n`,
    );
  }
  return 0;
}

export default {
  name: 'memories',
  describe: `Move memories to another folder or archive them, from a file of ids\n\n${USAGE}`,
  run: async (args, io) => {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: { to: { type: 'string' }, from: { type: 'string' }, restart: { type: 'boolean' } },
    });
    const [action, file, ...extra] = positionals;
    const to = values.to?.trim().replace(/^\/+|\/+$/g, '') ?? null;
    const from = values.from?.trim().replace(/^\/+|\/+$/g, '') ?? null;
    const usable =
      file !== undefined &&
      extra.length === 0 &&
      from !== '' &&
      ((action === 'move' && to !== null && to !== '') || (action === 'archive' && to === null));
    if (!usable) {
      io.stderr(`${USAGE}\n`);
      return 2;
    }
    const why = to === null ? null : whyPrivate(io.cwd, io.home);
    const refused = why && moveRefusal(why, to);
    if (refused) {
      io.stderr(`${refused}\n`);
      return 1;
    }
    try {
      return await organize(
        io,
        action as 'move' | 'archive',
        file,
        to,
        from,
        values.restart === true,
      );
    } catch (error) {
      // A file that cannot be read or a line with no id: a usage mistake.
      if (error instanceof CliError && error.exitCode === 2) {
        io.stderr(`error: ${error.message}\n`);
        return 2;
      }
      throw error;
    }
  },
} satisfies Command;
