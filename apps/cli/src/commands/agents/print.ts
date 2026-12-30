import { asTyped, withoutTags } from '@useonebrain/sdk';
import type { Io } from '../../client.ts';
import { oneLine, plain, printedJson } from '../../hook.ts';
import { table } from '../admin/shared.ts';

// What `onebrain agents` prints. An answer's form is the coding agents' own and may grow, and most of
// its texts an agent wrote: a field that is missing or of another kind reads as empty here, and no
// text acts on a terminal or looks like a block of One Brain's to the agent that reads it.

export type Obj = Record<string, unknown>;

export const obj = (value: unknown): Obj =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Obj) : {};
export const objs = (value: unknown): Obj[] => (Array.isArray(value) ? value.map(obj) : []);
export const str = (value: unknown): string =>
  typeof value === 'string' || typeof value === 'number' ? String(value) : '';

/** A value as a part of one line. */
export function cell(value: unknown): string {
  if (Array.isArray(value)) return value.map(cell).join(', ') || '-';
  if (typeof value === 'boolean') return value ? 'yes' : 'no';
  if (value !== null && typeof value === 'object') return oneLine(JSON.stringify(value));
  return oneLine(str(value)) || '-';
}

/** Rows under their names. */
export const columns = (names: string, rows: unknown[][]): string =>
  table([names.split(' '), ...rows.map((row) => row.map(cell))]);
/** One line for each thing that is known. */
export const facts = (known: Obj): string =>
  table(
    Object.entries(known).flatMap(([name, value]) =>
      cell(value) === '-' ? [] : [[name, cell(value)]],
    ),
  );

/** Any answer as lines a person can read: a name and its value, and what is in it further in. */
export function outline(value: unknown, before = ''): string {
  return Object.entries(obj(value))
    .map(([name, one]) => {
      const deep = Array.isArray(one) ? one.some((part) => typeof part === 'object') : one !== null;
      if (typeof one !== 'object' || !deep) {
        const text = plain(str(one));
        if (!text.includes('\n')) return `${before}${oneLine(name)}: ${cell(one)}\n`;
        return `${before}${oneLine(name)}:\n${text.trimEnd().replace(/^/gm, `${before}  `)}\n`;
      }
      const parts = Array.isArray(one)
        ? one.map((part) => outline(part, `${before}    `).replace(/^( *) {2}/, '$1- '))
        : [outline(one, `${before}  `)];
      return `${before}${oneLine(name)}:\n${parts.join('')}`;
    })
    .join('');
}

const iso = (at: unknown): string =>
  typeof at === 'number' && Math.abs(at) < 1e11 ? new Date(at * 1000).toISOString() : '';
/** Epoch seconds as a time, UTC. */
export const day = (at: unknown): string => iso(at).slice(0, 16).replace('T', ' ');
export const clock = (at: unknown): string => iso(at).slice(11, 19) || '-';

/** What goes to a terminal, or to the agent that ran the command. */
export const clean = (text: string): string => asTyped(plain(text));
/** The same with one line end behind it, and nothing for nothing. */
export const lines = (text: string): string => (text.trim() ? `${text.replace(/\n+$/, '')}\n` : '');

/**
 * The server's object as it is. Where a text in it looks like a block of One Brain's, every sign that
 * can make one is written as \uXXXX: that reads as the same object, and as no block.
 */
export function exact(answer: unknown, indent = 2): string {
  const json = printedJson(answer, indent);
  if (withoutTags(json) === json) return json;
  return json.replace(
    /[<>\u0080-\uffff]/g,
    (sign) => `\\u${sign.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
}

/** A word as a shell takes it. */
const quoted = (word: string): string =>
  /^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`;
/** A command to run next, in the workspace of this one. */
export const command = (io: Io, ...words: string[]): string =>
  ['onebrain', 'agents', ...words, ...(io.workspace ? ['--workspace', io.workspace] : [])]
    .map((word) => quoted(oneLine(word)))
    .join(' ');
