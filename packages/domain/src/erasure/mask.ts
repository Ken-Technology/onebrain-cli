import { type Tx, withWorkspaceWorker } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { withFieldDecrypter } from '../crypto/fields.ts';
import { encryptField } from '../crypto/index.ts';
import type { Erasure, WorkerDeps } from '../types.ts';
import { maskJson, maskTerm } from './match.ts';

export type Counts = NonNullable<Erasure['counts']>;

/** What every pass of one erasure works with. */
export type Pass = {
  deps: WorkerDeps;
  workspaceId: string;
  erasureId: string;
  pattern: RegExp;
  inName: RegExp; // the term also inside a word, for readable names (namePattern)
  signal: AbortSignal | undefined;
};

export const FIRST = '00000000-0000-0000-0000-000000000000';
export const uuids = (ids: string[]) => `{${ids.join(',')}}`;

/**
 * Runs `page` in one worker transaction after another, each from what the one before answered,
 * until one answers nothing. Throws before a page once the job's signal has aborted.
 */
export async function eachPage<At>(
  { deps, workspaceId, signal }: Pass,
  first: At,
  page: (tx: Tx, after: At) => Promise<At | undefined>,
): Promise<void> {
  let after: At | undefined = first;
  while (after !== undefined) {
    signal?.throwIfAborted();
    const from: At = after;
    after = await withWorkspaceWorker(deps.db, workspaceId, (tx) => page(tx, from));
  }
}

/**
 * Adds one page's counts to erasures.counts, in that page's transaction, so a run that stops or
 * fails after it keeps them, and a retry, which finds those rows masked, does not count them again.
 */
export async function addCounts(
  tx: Tx,
  { workspaceId, erasureId }: Pass,
  added: Partial<Counts>,
): Promise<void> {
  const json = JSON.stringify(Object.fromEntries(Object.entries(added).filter(([, n]) => n > 0)));
  if (json === '{}') return;
  await tx.execute(sql`
    update erasures e
       set counts = coalesce(e.counts, '{}'::jsonb) || (
         select jsonb_object_agg(d.key, coalesce((e.counts ->> d.key)::int, 0) + d.value::int)
           from jsonb_each_text(${json}::jsonb) as d)
     where e.workspace_id = ${workspaceId} and e.id = ${erasureId} and e.state = 'running'`);
}

/** The columns pages can follow: the type, and a value before every other. */
const LEADS = {
  created_at: { type: sql.raw('timestamptz'), first: '-infinity' },
  path_hash: { type: sql.raw('text'), first: '' },
};

/** A table whose columns are masked row by row. */
export type Masking = {
  table: string;
  key: string; // the row id the columns are encrypted with
  /**
   * The columns and what each holds; a row has the first one. `json`: its strings are masked.
   * `name`: readable text that is a name, such as a branch, masked inside a word too (namePattern).
   */
  columns: Readonly<Record<string, 'text' | 'json' | 'name'>>;
  /**
   * The function that writes a row: the erasure, the row id, then each column's value as it was read and
   * the new one, in this order. It answers whether it wrote, and a row that changed is read again.
   */
  writer: string;
  lock?: string; // a function called with the ids of a page's rows to write, before them
  count: keyof Counts;
  page: number; // rows one transaction reads
  lead?: keyof typeof LEADS; // its pages follow this column and then the row id, else the row id alone
};

/** A row's id, and its value of the column that the pages follow before it. */
type Place = { id: string; at: string | null };
type Held = Buffer | string | null;
type Holds = Masking['columns'][string];
/** A column as it was read, and the text to write there instead. */
type Cell = { column: string; held: Held; text: string | null };

function mask({ pattern, inName }: Pass, holds: Holds, text: string) {
  if (holds !== 'json') return maskTerm(text, holds === 'name' ? inName : pattern);
  // Read first: in the JSON itself a line break is a backslash and an n, which hides a name after it.
  const { value, count } = maskJson(JSON.parse(text), pattern);
  return { text: JSON.stringify(value), count };
}

/** Writes one row through the table's function, and answers whether it did. */
async function writeRow(
  tx: Tx,
  { deps, workspaceId, erasureId }: Pass,
  { table, writer }: Masking,
  id: string,
  cells: Cell[],
): Promise<boolean> {
  const args: SQL[] = [];
  for (const { column, held, text } of cells) {
    // A name is readable text, and is written as it is.
    const next =
      text === null || typeof held === 'string'
        ? text
        : Buffer.from(await encryptField(tx, deps, workspaceId, `${table}.${column}`, id, text));
    args.push(sql`${held}`, sql`${next}`);
  }
  const [done] = await tx.execute<{ written: boolean }>(sql`
    select ${sql.raw(writer)}(${erasureId}::uuid, ${id}::uuid, ${sql.join(args, sql`, `)}) as written`);
  return done?.written === true;
}

/**
 * Masks one table's columns and answers how many rows it wrote. The worker does not lock these rows,
 * so each write names what it read, the ciphertext where it is encrypted, and is skipped when the row
 * holds another by then (a person's PATCH nodes/meta in between): the page is read again in a new
 * transaction, and the row masked as it reads now. A page that is not full and held nothing to mask is
 * the last: after one that did, it looks again for what was written meanwhile.
 */
export async function maskRows(pass: Pass, spec: Masking): Promise<number> {
  const { deps, workspaceId, erasureId } = pass;
  const columns = Object.entries(spec.columns);
  const [table, key] = [sql.raw(spec.table), sql.raw(spec.key)];
  const names = sql.raw(columns.map(([column]) => column).join(', '));
  const present = sql.raw(String(columns[0]?.[0]));
  // What the pages go by, and the last row of one as the place the next starts.
  const lead = spec.lead && { ...LEADS[spec.lead], column: sql.raw(spec.lead) };
  const by = lead ? sql`${lead.column}, ${key}` : key;
  const place = ({ id, at }: Place) =>
    lead ? sql`(${at}::${lead.type}, ${id}::uuid)` : sql`${id}::uuid`;
  let count = 0;
  await eachPage<Place>(pass, { id: FIRST, at: lead?.first ?? null }, async (tx, from) => {
    const rows = await tx.execute<Place & Record<string, Held>>(sql`
      select ${key} as id, ${lead ? sql`${lead.column}::text` : sql`null`} as at, ${names}
        from ${table}
       where workspace_id = ${workspaceId} and (${by}) > ${place(from)} and ${present} is not null
       order by ${by} limit ${spec.page}`);
    if (rows.length === 0) return undefined;
    const changed = await withFieldDecrypter(tx, deps, workspaceId, (decrypt) =>
      rows.flatMap((row) => {
        let hits = 0;
        const values = columns.map(([column, holds]) => {
          const held = row[column] ?? null;
          if (held === null) return { column, held, text: null };
          const plain =
            typeof held === 'string' ? held : decrypt(`${spec.table}.${column}`, row.id, held);
          const masked = mask(pass, holds, plain);
          hits += masked.count;
          return { column, held, text: masked.text };
        });
        return hits > 0 ? [{ id: row.id, values }] : [];
      }),
    );
    if (spec.lock && changed.length > 0) {
      const ids = uuids(changed.map((row) => row.id));
      await tx.execute(sql`select ${sql.raw(spec.lock)}(${erasureId}::uuid, ${ids}::uuid[])`);
    }
    let written = 0;
    for (const { id, values } of changed) {
      if (await writeRow(tx, pass, spec, id, values)) written += 1;
    }
    await addCounts(tx, pass, { [spec.count]: written });
    count += written;
    if (written < changed.length) return from;
    if (rows.length < spec.page && written === 0) return undefined;
    return rows.at(-1);
  });
  return count;
}
