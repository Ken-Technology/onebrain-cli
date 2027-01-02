import { realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { whyPrivate } from '../capture/private.ts';
import { repositoryOf } from '../repo.ts';
import { findRepoRoot } from '../repo-root.ts';

/** The longest find and the longest path the server takes (FindAgentSessionsQuery, TouchAgentFileBody). */
const FIND_MOST = 200;
const PATH_MOST = 1_024;

/**
 * Writes each word of a find that names a file of this machine as the server finds who changed it:
 * `acme/acme-app:src/billing.ts`, by remote and path from the root, as touched.ts tells it
 * (DEV-35730). A word is a file when it is a whole path, or leads to one from `cwd` or the
 * repository root and has a folder or an ending. Anything else stays as typed; in and of a marked
 * folder nothing is added. A server older than this finds nobody by the new word.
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
