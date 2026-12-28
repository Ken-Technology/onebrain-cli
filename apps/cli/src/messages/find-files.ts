import { realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { whyPrivate } from '../capture/private.ts';
import { repositoryOf } from '../repo.ts';
import { findRepoRoot } from '../repo-root.ts';

/** The longest find and the longest path the server takes (FindAgentSessionsQuery, TouchAgentFileBody). */
const FIND_MOST = 200;
const PATH_MOST = 1_024;

/**
 * The words of a find, each that names a file of this machine written as the server finds the
 * agents that changed it (DEV-35730): in a clone of acme's `acme-app`, `src/billing.ts` and
 * `/home/alice/acme-app/src/billing.ts` both become `acme/acme-app:src/billing.ts`. The server has
 * of a changed file only a keyed hash of its repository and its whole path, so it has to be told
 * both, as touched.ts tells them of a change: the repository by its remote, the path from its root.
 *
 * A word is a file when it is a whole path, or leads to a file from `cwd` or from the root of the
 * repository there and reads as a path: with a folder or an ending in it, so `./Makefile` and not
 * `Makefile`, which stays the word it was for a task that says so. A whole path need not be there
 * any more, as long as its folder is. Any other word stays as it was typed, and so does one that
 * says its repository itself, a folder, a file outside a repository with a remote, one in `.git`,
 * and one that nobody can look at. From a folder that is marked (`onebrain private`), and of a
 * file in one, nothing is added to what was typed.
 *
 * The server compares the path from the root with an agent's fields too, where the word alone was
 * compared: from a folder below the root, `billing.ts` no longer finds a task that says just that.
 *
 * A server from before this takes the new word for any other: it finds nobody by it, also no agent
 * whose task names the path, which the path alone found.
 */
export function withFiles(find: string, cwd: string | null, home: string): string {
  const words = find.split(/\s+/).filter(Boolean);
  let marked: boolean | undefined;
  const named = words.map((word) => {
    const file = fileOf(word, cwd);
    if (file === null) return word;
    marked ??= whyPrivate(cwd, home) !== null;
    return marked || whyPrivate(file, home) !== null ? word : (inRepository(file) ?? word);
  });
  const all = named.join(' ');
  return named.every((word, i) => word === words[i]) || all.length > FIND_MOST ? find : all;
}

/** The file a word names, or null: a whole path, or one that leads to a file from here. */
function fileOf(word: string, cwd: string | null): string | null {
  if (isAbsolute(word)) return isFolder(word) ? null : word;
  // `acme/acme-app:src/billing.ts` says where it is, and an address or a branch is no path.
  if (cwd === null || word.includes(':') || !/[/.]/.test(word)) return null;
  const root = findRepoRoot(cwd);
  return [join(cwd, word), ...(root ? [join(root, word)] : [])].find(isFile) ?? null;
}

/** What is at a path, or null: nothing, or nothing this user may look at, or no path at all. */
function at(path: string): ReturnType<typeof statSync> | null {
  try {
    return statSync(path, { throwIfNoEntry: false }) ?? null;
  } catch {
    return null; // a folder on the way is closed, a name is too long, or it holds a NUL
  }
}
const isFile = (path: string) => at(path)?.isFile() === true;
const isFolder = (path: string) => at(path)?.isDirectory() === true;

/** `owner/repository:path` of a file, or null where a report of a change would name none. */
function inRepository(file: string): string | null {
  try {
    // By the folder as it really is, as a change is reported (inRepo in touched.ts).
    const folder = realpathSync(dirname(file));
    const root = findRepoRoot(folder);
    const repo = root && repositoryOf(folder);
    if (!root || !repo) return null;
    const parts = relative(root, join(folder, basename(file))).split(sep);
    const path = parts.join('/');
    const fits = path.length <= PATH_MOST && !/\s/.test(path);
    if (!fits || parts.some((part) => part.toLowerCase() === '.git')) return null;
    return `${repo.owner ? `${repo.owner}/` : ''}${repo.name}:${path}`;
  } catch {
    return null; // its folder is gone
  }
}
