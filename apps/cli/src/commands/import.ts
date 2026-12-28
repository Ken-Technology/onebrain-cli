import { dirname } from 'node:path';
import { parseArgs } from 'node:util';
import { isOwnPath, realOf, refusal, whyPrivate } from '../capture/private.ts';
import { apiUrl, CliError, type Command } from '../client.ts';
import { oneLine } from '../hook.ts';
import { collectKenBrain, collectLocal, readMemories } from '../import/collect.ts';
import { ensureImportFolder } from '../import/folder.ts';
import { toOneBrainPath } from '../import/paths.ts';
import { pool, send, uploadFiles, uploadMemories } from '../import/upload.ts';

const USAGE = `Usage: onebrain import <path> --into <folder> [--allow-open] [--concurrency <1-16>]
       onebrain import ken-brain <repo> <memories.jsonl> --into <folder> [--allow-open] [--concurrency <1-16>] [--restart]`;

const describe = `Bring files, folders or ken-brain into One Brain

${USAGE}

A new shared <folder> is created restricted, with manage for you (a person only). An existing
folder that is open to the whole workspace is refused unless you pass --allow-open.
Files keep their names; running an import again creates nothing new.
8 requests run at once (--concurrency changes that). Failed requests are retried, and progress
goes to stderr every 1,000 items. A memories run writes <memories.jsonl>.onebrain-progress, so a
rerun posts only what is missing; --restart ignores that file. Every memory of a run carries the
run's batch, printed at the end and kept on a rerun: DELETE sources?batch=<batch> removes the run,
2,000 sources a call; call it again until the remaining it answers is 0.`;

/** Trim slashes and whitespace at the ends, as the API does; null when a segment breaks the rule. */
function parseInto(value: string | undefined): string | null {
  if (value === undefined) return null;
  const trimmed = value.replace(/^[\s/]+|[\s/]+$/g, '');
  return toOneBrainPath(trimmed) === trimmed ? trimmed : null;
}

function readable<T>(build: () => T): T {
  try {
    return build();
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      throw new CliError(`Cannot read ${(error as { path?: string }).path ?? 'the path'}.`, 2);
    }
    throw error;
  }
}

export default {
  name: 'import',
  describe,
  run: async (args, io) => {
    const { values, positionals } = parseArgs({
      args,
      options: {
        into: { type: 'string' },
        'allow-open': { type: 'boolean' },
        concurrency: { type: 'string' },
        restart: { type: 'boolean' },
      },
      allowPositionals: true,
    });
    const kenBrain = positionals[0] === 'ken-brain' && positionals.length === 3;
    if (!kenBrain && positionals.length !== 1) {
      io.stderr(`${USAGE}\n`);
      return 2;
    }
    const into = parseInto(values.into);
    if (into === null) {
      io.stderr(
        `--into <folder> is required and each name in it must match [A-Za-z0-9][A-Za-z0-9._-]*.\n${USAGE}\n`,
      );
      return 2;
    }

    const concurrency = values.concurrency === undefined ? 8 : Number(values.concurrency);
    if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 16) {
      io.stderr(`--concurrency must be a whole number from 1 to 16.\n${USAGE}\n`);
      return 2;
    }

    const [first = '', repo = '', jsonl = ''] = positionals;
    const found = readable(() =>
      kenBrain ? collectKenBrain(repo, into) : collectLocal(first, into),
    );
    const lines = kenBrain ? readable(() => readMemories(jsonl)) : null;
    for (const skip of found.skipped) io.stderr(`skipped ${skip.path}: ${skip.reason}\n`);
    for (const line of lines?.invalid ?? []) {
      io.stderr(`failed memories line ${line}: needs a string id and a non-empty string text\n`);
    }

    const from = [...found.files.map(({ source }) => source), ...(lines ? [jsonl] : [])];
    // Of a link too: the folder it is in, and the one its file is in.
    const placesOf = (file: string) => [dirname(file), dirname(realOf(file) ?? file)];
    const marked = new Map<string, string>();
    for (const folder of new Set(from.flatMap(placesOf))) {
      const why = whyPrivate(folder, io.home);
      if (why && why.mark !== 'private') throw new CliError(refusal(why));
      if (why && !isOwnPath(into)) marked.set(folder, why.by);
    }
    // What is from a private folder stays its person's own, whatever folder is named, as with remember.
    const own = `me/${into}`;
    const intoOf = (file: string) =>
      placesOf(file).some((folder) => marked.has(folder)) ? own : into;
    if (marked.size > 0) {
      const by = [...new Set(marked.values())].join(', ');
      io.stderr(
        `${oneLine(`Saved as private, in ${own} and not in ${into}: what is from a private folder (${by}).`)}\n`,
      );
    }

    // Its requests send a 429 and a 5xx again themselves (import/upload.ts), and one that got no
    // answer too, unless the API answers nothing at all. The files go out on a client of their
    // own: a try waits for its answer's first word as long as Node's fetch does, because a slow
    // line is still sending the files in flight. The folder setup, the looks and the memories
    // upload no file, and wait a minute (DEV-35560).
    const client = await io.client({ retryBusy: false });
    const sender = await io.client({ retryBusy: false, uploads: true });
    for (const folder of new Set(from.length > 0 ? from.map(intoOf) : [into])) {
      await ensureImportFolder(client, folder, io, { allowOpen: values['allow-open'] === true });
    }
    // A file of the same name in the shared folder stays there: one an earlier import put there before
    // the mark, or somebody else's. Which of the two, nobody here knows.
    const there: string[] = [];
    let refused = 0;
    const kept = found.files.filter(({ source }) => intoOf(source) !== into);
    const seen = async ({ target }: { target: string }) => {
      const at = await send(() =>
        client.api.GET('/v1/workspaces/{workspace}/tree', {
          params: { path: { workspace: client.workspace }, query: { path: target } },
        }),
      );
      if (at.data?.node) there.push(target);
      else if (at.response.status !== 404) refused ||= at.response.status;
    };
    await pool(kept, concurrency, seen, () => {});
    if (there.length > 0) {
      const more = there.length > 1 ? ` and ${there.length - 1} more` : '';
      io.stderr(
        `${oneLine(`Shared in ${into} under the same name: ${there.sort()[0]}${more}.`)}\n`,
      );
    }
    if (refused) {
      io.stderr(
        `${oneLine(`Not known whether ${into} shares the same names: the look was refused (${refused}).`)}\n`,
      );
    }
    const placed = found.files.map(({ source, target }) => ({
      source,
      target: `${intoOf(source)}${target.slice(into.length)}`,
    }));
    const files = await uploadFiles(sender, io, placed, { concurrency });
    // Only an older server keeps a file as a proposal.
    const proposed = files.proposed > 0 ? `${files.proposed} proposed, ` : '';
    io.stdout(
      `files: ${files.created} created, ${proposed}${files.existing} already there, ${found.skipped.length} skipped, ${files.failed} failed\n`,
    );
    let failed = files.failed;
    if (lines) {
      const memories = await uploadMemories(client, io, lines.memories, intoOf(jsonl), {
        concurrency,
        progressFile: `${jsonl}.onebrain-progress`,
        server: apiUrl(io.env, io.home),
        restart: values.restart === true,
      });
      const bad = memories.failed + lines.invalid.length;
      const resumed = memories.resumed > 0 ? `, ${memories.resumed} done in an earlier run` : '';
      io.stdout(
        `memories: ${memories.created} created, ${memories.existing} already there, ${memories.skipped} skipped, ${bad} failed${resumed}\n`,
      );
      if (memories.created + memories.resumed > 0) {
        io.stdout(`batch: ${memories.batch}\n`);
      }
      failed += bad;
    }
    return failed > 0 ? 1 : 0;
  },
} satisfies Command;
