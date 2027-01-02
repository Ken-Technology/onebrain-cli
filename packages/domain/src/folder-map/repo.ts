import { redact } from '../redaction/index.ts';

/** A repository name as the map and a source hold it. */
const NAME = /^[a-z0-9][a-z0-9._-]{0,99}$/;

/**
 * A capture's repository as the map knows it: the last part of a remote URL or path, without `.git`,
 * lowercase. Null when not a name (100 chars at most) or it reads as a secret: the capture stores none and is
 * not refused.
 */
export function normalizeRepo(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const last = value
    .trim()
    .replace(/(?<![/\\])[/\\]+$/, '')
    .split(/[/\\:]/)
    .pop();
  const name = (last ?? '').replace(/\.git$/i, '').toLowerCase();
  if (!NAME.test(name)) return null;
  // Free text from a client: a pasted token must not sit in the database in the clear.
  return redact(name).text === name ? name : null;
}
