import { type Db, type Tx, withWorkspaceWorker } from '@onebrain/db';
import { partHead } from '@useonebrain/sdk';
import { type SQL, sql } from 'drizzle-orm';
import { DomainError } from '../errors.ts';
import { redact } from '../redaction/index.ts';
import type { WorkerDeps } from '../types.ts';
import {
  bodyRow,
  fetchSourceBody,
  NOT_IN_STORE,
  openSourceBody,
  type RawBodyColumns,
} from './body.ts';

/** How much of a part is read on each side of a cut: whole lines of at most this many characters. */
const EDGE = 20_000;

/** The last whole lines of a text, at most EDGE characters of it. */
function lastLines(text: string): string {
  if (text.length <= EDGE) return text;
  const from = text.indexOf('\n', text.length - EDGE);
  return from === -1 ? text.slice(text.length - EDGE) : text.slice(from + 1);
}

/** The first whole lines of a text, at most EDGE characters of it. */
function firstLines(text: string): string {
  if (text.length <= EDGE) return text;
  const end = text.lastIndexOf('\n', EDGE);
  return end === -1 ? text.slice(0, EDGE) : text.slice(0, end + 1);
}

/**
 * A part without the session's head, which the client puts in front of every part after the first
 * (partHead: a Codex session's session_meta line, a Gemini CLI session's ids). The head stands
 * between the two sides of a cut and can be longer than EDGE, so it is not read.
 */
function withoutHead(part: string): string {
  const end = part.indexOf('\n') + 1;
  if (end === 0) return part;
  const line = part.slice(0, end);
  const head = partHead(new TextEncoder().encode(line), Number.POSITIVE_INFINITY);
  return head.length > 0 && new TextDecoder().decode(head) === line ? part.slice(end) : part;
}

/**
 * A text in a string of its own. What `slice` gives of a long string is a view into it that keeps
 * all of it in memory, and a part is up to 8 MB.
 */
const copyOf = (text: string) => Buffer.from(text, 'utf16le').toString('utf16le');

/**
 * The two sides of a part that a cut can stand at: its first lines under its head, and its last.
 * They hold nothing of the part itself, so the count can keep them when the part is let go.
 */
export type Edges = { first: string; last: string };
export const edgesOf = (part: string): Edges => ({
  first: copyOf(firstLines(withoutHead(part))),
  last: copyOf(lastLines(part)),
});
const RULES = { toolOutput: true };
/** Whether the lines before a cut and those after it, read together, are masked differently. */
const keepsSecret = (tail: string, head: string) =>
  redact(tail + head, RULES).text !== redact(tail, RULES).text + redact(head, RULES).text;

/**
 * Whether two parts of one session, as stored, look cut through a secret (DEV-37367): the last
 * lines of the part before the cut and the first lines of the part after it, without its head
 * (withoutHead), read together, are masked differently than each read alone. Each part was masked
 * by itself when it was stored, so what shows only together is what the cut hid: the value on the
 * line after a command, a table's rows under its header, a here-document. It reads EDGE characters
 * on each side, so it misses a table whose header stands further up, and a rule that a word far
 * away switches on.
 */
export function seamKeepsSecret(before: string, after: string): boolean {
  return keepsSecret(edgesOf(before).last, edgesOf(after).first);
}

/** How many refs one batch of the count reads when the caller names no other number. */
export const CUT_BATCH_REFS = 2_000;
/** How long one statement of the count may run when the caller names no other time. */
export const CUT_STATEMENT_MS = 5_000;

/**
 * One short transaction of the count in a workspace: read only, so nothing in it can change a row,
 * and each statement in it is ended after `timeoutMs`. It may run on the admin connection, which
 * has no timeout of its own, so it sets its own, and a transaction left idle is ended after twice
 * that. Nothing is held between two of them: no snapshot, no lock.
 */
export function readBriefly<T>(
  db: Db,
  workspaceId: string,
  timeoutMs: number,
  fn: (tx: Tx) => Promise<T>,
): Promise<T> {
  return withWorkspaceWorker(db, workspaceId, async (tx) => {
    await tx.execute(sql`
      select set_config('transaction_read_only', 'on', true),
             set_config('statement_timeout', ${String(timeoutMs)}, true),
             set_config('idle_in_transaction_session_timeout', ${String(2 * timeoutMs)}, true)`);
    return fn(tx);
  });
}

export type CutCandidates = {
  /** Sessions stored in parts with a ref, at least two parts in a row. */
  sessions: number;
  /** Cuts between two parts in a row whose bodies are both still stored. */
  seams: number;
  /** The cuts that look cut through a secret: the ids of the part before and the part after. */
  candidates: { before: string; after: string }[];
  /** Refs read, parts or not. */
  refs: number;
  /**
   * The id of a source with the last ref read: `after` for a count that goes on from there. Null
   * when no ref was read.
   */
  last: string | null;
};

export type CutCountOptions = {
  /** The id of a source: the count goes on after its ref, as a count that stopped there says. */
  after?: string;
  /** Refs read in one batch; CUT_BATCH_REFS by default. */
  batch?: number;
  /** How long one statement may run, in milliseconds; CUT_STATEMENT_MS by default. */
  timeoutMs?: number;
  /** Hears the count so far after each batch, with the candidates that batch found. */
  onBatch?: (soFar: CutCandidates, found: CutCandidates['candidates']) => void;
};

/** `place` of a row `p`: its folder, or the person whose private source it is. */
const place = (p: string) =>
  sql.raw(`coalesce(${p}.folder_node_id::text, 'private:' || ${p}.owner_principal_id::text)`);

type Seam = { before: string; after: string; session: string; bare: boolean };

/**
 * The cuts among the refs after `after`, up to `upTo` when there is one: each part (`#part-<n>`)
 * with the parts before it in its session, which are the rows of its place with `#part-<n - 1>`,
 * and for a second part the rows with the bare ref (`bare`).
 *
 * The parts are read first, with the refs to look up worked out (`materialized`), and the lookup
 * compares the ref with that column. The count runs as the worker, under row-level security, and
 * there an index serves only a comparison that can leak nothing: the ref against a ref worked out
 * in the same step (regexp_replace) is not one, so each lookup read every session of the workspace
 * through another index. On 525,000 sessions that was a statement of minutes for a batch with 53
 * parts (the plan's cost 242,361, and 4,228 this way).
 */
export function seamsOf(workspaceId: string, after: string, upTo: string | undefined): SQL {
  const end = upTo === undefined ? sql`` : sql`and one.external_ref ~<=~ ${upTo}`;
  return sql`
    with parts as materialized (
      select found.*, found.base || '#part-' || (found.part - 1) as previous
        from (
          select one.id, one.external_ref, ${place('one')} as place,
                 regexp_replace(one.external_ref, '#part-[0-9]{1,6}$', '') as base,
                 substring(one.external_ref from '#part-([0-9]{1,6})$')::int as part
            from source_items one
           where one.workspace_id = ${workspaceId} and one.kind = 'session'
             and one.external_ref is not null and one.external_ref ~>~ ${after} ${end}
             and one.external_ref ~ '#part-[0-9]{1,6}$'
        ) found
    )
    select before.id as before, before.bare, parts.id as after,
           parts.place || ' ' || parts.base as session
      from parts
     cross join lateral (
       select p.id, false as bare from source_items p
        where p.workspace_id = ${workspaceId} and p.kind = 'session'
          and p.external_ref = parts.previous and ${place('p')} = parts.place
       union all
       select p.id, true as bare from source_items p
        where parts.part = 2 and p.workspace_id = ${workspaceId} and p.kind = 'session'
          and p.external_ref = parts.base and ${place('p')} = parts.place
     ) before
     order by parts.external_ref using ~<~, parts.id, before.id`;
}

/**
 * Counts, in one workspace, the sessions stored in parts whose cut looks to have gone through a
 * secret (seamKeepsSecret). It reads and changes nothing, and gives ids and counts, never content.
 * Parts are known by their ref in one place: the same folder, or the same person's private
 * sources. `onebrain capture --ref` and the SDK's capture write `<ref>#part-<n>` from the first
 * part on. The hook's sender writes `<ref>` for its first part and `<ref>#part-<n>` from the second
 * on (`apps/cli/src/capture/sync.ts`, refOf), so a source with the bare ref is the first part of a
 * session that has no `#part-1`. A session captured by hand with no ref has none, and is not
 * counted.
 *
 * It is made to run beside live traffic (DEV-37367, the security review of #1137). It walks the
 * workspace's refs in the order of source_items_ref_idx, `batch` refs at a time, and each batch is
 * a transaction of its own (readBriefly) with two statements: the ref the batch ends at, read from
 * the index, and the parts between the last batch's end and that ref, each with the parts before
 * it in its session, which are looked up by their ref in the same index. So a statement reads what
 * one batch holds, whatever the table's size, and nothing is held from one batch to the next. A
 * part's body is read in two more such transactions, with the transcripts store asked between them
 * and not inside one. It stops at the first statement that runs out of time, and `last` of what
 * `onBatch` last heard is where the next count goes on (`after`).
 */
export async function countCutCandidates(
  deps: Pick<WorkerDeps, 'db' | 'keys' | 'transcripts'>,
  workspaceId: string,
  options: CutCountOptions = {},
): Promise<CutCandidates> {
  const batch = Math.max(1, options.batch ?? CUT_BATCH_REFS);
  const timeoutMs = Math.max(1, options.timeoutMs ?? CUT_STATEMENT_MS);
  const brief = <T>(fn: (tx: Tx) => Promise<T>) => readBriefly(deps.db, workspaceId, timeoutMs, fn);
  /** The ref a count goes on after: that of the source `after` names, or the start. */
  let from = '';
  if (options.after !== undefined) {
    const [at] = await brief((tx) =>
      tx.execute<{ external_ref: string | null }>(sql`
        select external_ref from source_items
         where workspace_id = ${workspaceId} and id = ${options.after}`),
    );
    if (typeof at?.external_ref !== 'string') {
      throw new DomainError('not_found', 'No source with a ref has that id');
    }
    from = at.external_ref;
  }

  /**
   * The next batch: the refs after `from` up to the `batch`-th, in the order of their bytes, as
   * source_items_ref_idx holds them (the operators of text_pattern_ops), every row of the last ref
   * with it. Of those, each part (`#part-<n>`) with the parts before it in its session: the rows
   * of its place with `#part-<n - 1>`, and for a second part the rows with the bare ref (`bare`),
   * which count when the session has no `#part-1`.
   */
  const next = (after: string) =>
    brief(async (tx) => {
      const [end] = await tx.execute<{ id: string; external_ref: string }>(sql`
        select id, external_ref from source_items
         where workspace_id = ${workspaceId} and external_ref is not null
           and external_ref ~>~ ${after}
         order by external_ref using ~<~
        offset ${batch - 1} limit 1`);
      const found = await tx.execute<Seam>(seamsOf(workspaceId, after, end?.external_ref));
      // The hook's first part, where no part says it is the first.
      const numbered = new Set(found.filter((one) => !one.bare).map((one) => one.after));
      const seams = found.filter((one) => !one.bare || !numbered.has(one.after));
      const [{ refs } = { refs: 0 }] = end
        ? [{ refs: batch }]
        : await tx.execute<{ refs: number }>(sql`
            select count(*)::int as refs from source_items
             where workspace_id = ${workspaceId} and external_ref is not null
               and external_ref ~>~ ${after}`);
      return { end, seams, refs };
    });

  // A part's two sides, kept for the next cut it stands at: it is the part after one cut and the
  // part before the next. Null: its body was removed, or is not where its row says.
  const kept = new Map<string, Edges | null>();
  const edges = async (id: string): Promise<Edges | null> => {
    const known = kept.get(id);
    if (known !== undefined) return known;
    const [raw] = await brief((tx) =>
      tx.execute<RawBodyColumns>(sql`
        select content_enc, content_blob, content_removed_at
          from source_items where workspace_id = ${workspaceId} and id = ${id}`),
    );
    let read: Edges | null = null;
    if (raw) {
      const row = bodyRow(id, workspaceId, raw);
      // The store is asked outside a transaction: a part is up to 8 MB.
      const fetched = await fetchSourceBody(deps, row);
      const body =
        fetched === null ? null : await brief((tx) => openSourceBody(tx, deps, row, fetched));
      if (body !== null && body !== NOT_IN_STORE) read = edgesOf(body);
    }
    if (kept.size >= 64) kept.delete(kept.keys().next().value as string);
    kept.set(id, read);
    return read;
  };

  const found: CutCandidates = { sessions: 0, seams: 0, candidates: [], refs: 0, last: null };
  const sessions = new Set<string>();
  for (;;) {
    const { end, seams, refs } = await next(from);
    const fresh: CutCandidates['candidates'] = [];
    for (const { before, after, session } of seams) {
      sessions.add(session);
      // One pair at a time.
      const [first, second] = [await edges(before), await edges(after)];
      if (first === null || second === null) continue;
      found.seams += 1;
      if (keepsSecret(first.last, second.first)) fresh.push({ before, after });
    }
    found.sessions = sessions.size;
    found.candidates.push(...fresh);
    found.refs += refs;
    if (end) found.last = end.id;
    options.onBatch?.(found, fresh);
    if (!end) return found;
    from = end.external_ref;
  }
}
