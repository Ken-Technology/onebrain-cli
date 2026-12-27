import { existsSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { MAX_TEXT, marksFile, readText, TooLarge } from './config.ts';
import { oneLine } from './hook.ts';
import { findRepoRoot } from './repo-root.ts';

/** The file at a repository's root that names the One Brain folders its work belongs to (D19). */
export const SCOPE_FILE = '.onebrain.json';

/** The API takes at most 20 scope paths. */
export const SCOPE_MAX = 20;
export const SCOPE_RULE =
  'letters, digits, dots, underscores and hyphens between slashes, each part starting with a letter or digit, at most 1,024 characters';
// One path segment by the API's own rule for paths.
const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** True when the API would refuse `path` as a scope. Slashes and spaces at either end are trimmed first, as the API does. */
export function badScopePath(path: string): boolean {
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
 * The scope of the repository holding cwd: its .onebrain.json `scope`. Null when there is no file
 * or it sets no scope (no `scope`, or an empty one). BadScope when it is there but cannot be used:
 * over a megabyte (MAX_TEXT, and then not read), not a JSON object, a `scope` that is not a list of
 * paths, more than 20, or a path the API would refuse. Never throws.
 *
 * The line names the file and may quote a path out of it, and a hook prints it into the agent's
 * context: the repository chose both, so it is cleaned as a memory is (oneLine).
 */
export function readScope(cwd: string): string[] | null | BadScope {
  const file = join(findRepoRoot(cwd) ?? resolve(cwd), SCOPE_FILE);
  const bad = (what: string): BadScope => ({
    bad: oneLine(
      `One Brain: no brief or recall, ${file} is not used: ${what}. Fix its "scope", or set it again with onebrain init --scope <path>.`,
    ),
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
 * The scope the brief or recall covers: the --scope flags (`given`), else the repository's
 * .onebrain.json, else [] (the whole workspace). BadScope for a .onebrain.json that cannot be used,
 * after its one line on stderr: the caller then prints no workspace data, never the whole
 * workspace, since the file means to narrow it (D20, task 212). A hook prints the line as its
 * context instead (task 217): a hook's stderr never reaches the agent, which could fix the file.
 * The line is local, never what the server said.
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

/** Writes the scope into repoRoot's .onebrain.json, keeping the file's other keys. */
export function writeScope(repoRoot: string, scope: string[]): void {
  const file = join(repoRoot, SCOPE_FILE);
  let kept: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(readText(file)) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      kept = parsed as Record<string, unknown>;
    }
  } catch {
    // No file yet, or one that is not JSON: start a new one.
  }
  writeFileSync(file, `${JSON.stringify({ ...kept, scope }, null, 2)}\n`);
}
