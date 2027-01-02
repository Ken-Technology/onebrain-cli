import { existsSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { MAX_TEXT, marksFile, readText, TooLarge } from './config.ts';
import { oneLine } from './hook.ts';
import { findRepoRoot } from './repo-root.ts';

/** The file at a repository's root that names the One Brain folders its work belongs to (D19). */
export const SCOPE_FILE = '.onebrain.json';

/** The API takes at most 20 scope paths. */
const SCOPE_MAX = 20;
const SCOPE_RULE =
  'letters, digits, dots, underscores and hyphens between slashes, each part starting with a letter or digit, at most 1,024 characters';
// One path segment by the API's own rule for paths.
const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** True when the API would refuse `path` as a scope. Slashes and spaces at either end are trimmed first, as the API does. */
function badScopePath(path: string): boolean {
  const trimmed = path.replace(/^[\s/]+|[\s/]+$/g, '');
  return (
    trimmed === '' ||
    trimmed.length > 1024 ||
    !trimmed.split('/').every((part) => SEGMENT.test(part))
  );
}

/** A .onebrain.json whose scope cannot be used: `bad` is one line naming the file, what is wrong and the fix. */
export type BadScope = { bad: string };

/**
 * The .onebrain.json `scope` of cwd's repository: null when none or empty, BadScope when unusable
 * (too big, not an object, not a list of up to 20 API paths). Never throws. The line is cleaned, as
 * the repository chose the file name and path.
 */
export function readScope(cwd: string): string[] | null | BadScope {
  const file = join(findRepoRoot(cwd) ?? resolve(cwd), SCOPE_FILE);
  const bad = (what: string): BadScope => ({
    bad: oneLine(`One Brain: no brief or recall, ${file} is not used: ${what}. Fix its "scope".`),
  });
  let parsed: unknown;
  try {
    if (!existsSync(file)) return null;
    parsed = JSON.parse(readText(file));
  } catch (error) {
    // A hook must never fail on a bad file (D32).
    return bad(
      error instanceof TooLarge
        ? `it has more than ${MAX_TEXT / 1024 / 1024} MB`
        : 'it cannot be read as JSON',
    );
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return bad('it is not a JSON object');
  }
  const { scope } = parsed as { scope?: unknown };
  if (scope === undefined || (Array.isArray(scope) && scope.length === 0)) return null;
  if (!Array.isArray(scope) || !scope.every((path) => typeof path === 'string')) {
    return bad('"scope" is not a list of paths');
  }
  if (scope.length > SCOPE_MAX) {
    return bad(`"scope" has ${scope.length} paths, at most ${SCOPE_MAX}`);
  }
  const refused = scope.find(badScopePath);
  if (refused !== undefined) {
    // No more of it than tells which one: the file may hold a megabyte in one path.
    const named = refused.length > 100 ? `${refused.slice(0, 100)}...` : refused;
    return bad(`the path ${JSON.stringify(named)} is not one One Brain takes (${SCOPE_RULE})`);
  }
  return scope;
}

/**
 * --scope, else .onebrain.json, else the whole workspace. A bad file is BadScope after one line on
 * stderr, never the whole workspace (D20). A hook prints the line as context, as its stderr never reaches the agent.
 */
export function scopeFor(
  io: { stderr: (text: string) => void },
  given: string[],
  cwd: string,
): string[] | BadScope {
  if (given.length > 0) return given;
  const scope = readScope(cwd);
  if (scope === null) return [];
  if (!Array.isArray(scope)) io.stderr(`${scope.bad}\n`);
  return scope;
}

/**
 * Whether nothing may leave this machine from one of the folders, so that a hook there asks the server
 * nothing: capture's own check, for which a prompt loads nothing while no folder is marked. A hook
 * gives the folder its input names and the one it runs in: either may be the marked one.
 */
export async function isClosed(folders: string[], home: string): Promise<boolean> {
  if (statSync(marksFile(home), { throwIfNoEntry: false }) === undefined) return false;
  const { whyPrivate } = await import('./capture/private.ts');
  return folders.some((folder) => (whyPrivate(folder, home)?.mark ?? 'private') !== 'private');
}
