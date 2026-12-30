import { join, resolve } from 'node:path';

/** How a person without the onebrain command installed runs this one. */
export const SELF = 'npx @useonebrain/cli';

/** The folder a self-hosted server runs from, with its settings and its secrets. */
export const serverDir = (home: string, flag?: string): string =>
  flag ? resolve(flag) : join(home, '.onebrain-server');

/** A word of a command that a person may copy. */
export const quoted = (word: string) =>
  /^[\w./:@=+-]+$/.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`;
