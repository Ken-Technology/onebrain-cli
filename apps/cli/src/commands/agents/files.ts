import { readFileSync, statSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { CliError, type Io } from '../../client.ts';
import type { Ask } from './call.ts';
import { keyed, mayGoOut } from './change.ts';
import type { AgentCommand } from './command.ts';
import { cell, type Obj, obj, str } from './print.ts';

/** More than any call to the server may have. What is under it and still too large, the server refuses in words. */
const MOST = 12_000_000;

/** A file of this machine as file_add takes it: whole, and never from a folder marked --never. */
function fileOf(io: Io, path: string, name = basename(path)): Obj {
  const from = resolve(io.cwd, path);
  mayGoOut({ ...io, cwd: from }); // of a file: the folder it is in, and the one a link leads to
  let bytes: Buffer;
  try {
    const { size } = statSync(from);
    if (size > MOST) {
      throw new CliError(
        `${path} is ${Math.round(size / 1e6)} MB, too large to send from here. A person can attach it on the page.`,
      );
    }
    bytes = readFileSync(from);
  } catch (error) {
    if (error instanceof CliError) throw error;
    throw new CliError(`Cannot read ${path}: ${(error as NodeJS.ErrnoException).code}`);
  }
  if (bytes.length === 0) throw new CliError(`${path} is empty`);
  return { name, content: bytes.toString('base64') };
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/**
 * Ids for --attachments: files are uploaded (all read first) with keys from the command's, so
 * running it again sends the same files; other words are upload ids.
 */
export async function uploaded(io: Io, ask: Ask, given: string[], key: string): Promise<string[]> {
  const files = given.map((one) => {
    if (isFile(resolve(io.cwd, one))) return fileOf(io, one);
    if (/[./\\\s]/.test(one)) throw new CliError(`There is no file ${one} here`); // no id has these
    return one;
  });
  const ids: string[] = [];
  for (const [at, file] of files.entries()) {
    if (typeof file === 'string') {
      ids.push(file);
      continue;
    }
    const add = keyed(io, ask, 'file_add', key, undefined, `/file/${at}`);
    ids.push(str(obj((await add('file_add', file)).file).id));
  }
  return ids;
}

export const ADD_FILE: AgentCommand = {
  name: 'files add',
  op: 'file_add',
  change: true,
  about: `Uploads a file for an agent, and prints its id. --attachments of start, subagent, send, fork and skills invoke takes it,
and takes a path too, which it uploads itself.`,
  args: '<path>',
  flags: { name: { value: '<name>', help: 'Its name there. Without it: as it is called here' } },
  body: ({ io, body }) => fileOf(io, str(body.path), body.name as string | undefined),
  show: ({ file }) => cell(obj(file).id),
};
