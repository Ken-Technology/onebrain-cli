import { randomUUID } from 'node:crypto';
import { type JobSender, log, QUEUES, queueFullSweep, sendJob } from '@onebrain/core';
import { type Tx, withWorkspaceWorker } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { lockKeyActive } from '../chunks/index-owner.ts';
import { withFieldDecrypter } from '../crypto/fields.ts';
import { decryptField, encryptField } from '../crypto/index.ts';
import { DomainError, pgErrorCode } from '../errors.ts';
import { queueFolderProfiles } from '../folder-map/put.ts';
import { openTransactionsEnded } from '../lifecycle/open-transactions.ts';
import {
  bodyRow,
  type FetchedBody,
  fetchSourceBodies,
  NOT_IN_STORE,
  openSourceBody,
  readSourceSummary,
  SourceBodyMissingError,
} from '../sources/body.ts';
import { type SourceSummary, transcriptKey } from '../transcripts/shared.ts';
import type { WorkerDeps } from '../types.ts';
import { eraseFromFiles } from './files.ts';
import {
  addCounts,
  type Counts,
  eachPage,
  FIRST,
  type Masking,
  maskRows,
  type Pass,
  uuids,
} from './mask.ts';
import { holdsTerm, maskJson, maskTerm, namePattern, termPattern } from './match.ts';

/** Rows of a small table (memories, quotes, chunks) one transaction reads and writes. */
export const ERASE_PAGE = 200;
/** Rows of a table of long texts (sources, pending candidates) one transaction reads and writes. */
export const TEXT_PAGE = 20;

type Job = { workspaceId: string; erasureId: string };

/**
 * The pending lists of candidates: JSON.stringify(candidates), encrypted with the extraction's id
 * (loop/extract.ts).
 */
const CANDIDATES: Masking = {
  table: 'extractions',
  key: 'id',
  columns: { candidates_enc: 'json' },
  writer: 'erase_set_candidates',
  count: 'extractions',
  page: TEXT_PAGE,
};

const QUOTES: Masking = {
  table: 'memory_evidence',
  key: 'id',
  columns: { quote_enc: 'text' },
  writer: 'erase_set_quote',
  lock: 'erase_lock_quoted',
  count: 'evidence',
  page: ERASE_PAGE,
};

/**
 * The erasure job (D28). Reads the term and waits for the transactions then open, as a save begun before the
 * request may still commit the term and no pass looks twice. Then, a page of rows per worker transaction:
 * masks it in every source (skipping the extractions still waiting on one, so a late model answer is dropped)
 * and pending candidate list, deletes every memory and forget that holds it (a forget outlives its memory),
 * masks it in quotes and, by eraseFromFiles, in file versions, and deletes any chunk that still holds it. Candidates
 * go before memories: erase_set_candidates waits for a merge that holds the row, so the memory pass sees what
 * it wrote. The full sweep queued at the end indexes again the live owners left without chunks.
 *
 * Each page adds its counts in its own transaction, so a retry adds to them. finish_erasure ends the row with
 * counts only, clears the term and records erasure.run. A revoked key ends it failed. Any other error, an
 * abort too, is logged without content and thrown for a retry; on the last attempt it ends failed with the
 * counts so far, and a new request erases what is left.
 */
export async function runErasure(
  deps: WorkerDeps & { queue?: JobSender | undefined },
  job: Job,
  options: { signal?: AbortSignal; last?: boolean } = {},
): Promise<void> {
  const { signal } = options;
  try {
    const term = await start(deps, job);
    if (term === null) return; // ended already, or another run cleared the term
    const pattern = termPattern(term);
    const pass: Pass = { ...job, deps, pattern, inName: namePattern(term), signal };
    await openTransactionsEnded(deps.db, { signal });
    await maskSources(pass);
    await maskRows(pass, CANDIDATES);
    const mapped = await eraseMemories(pass);
    await eraseForgotten(pass);
    await maskQuotes(pass);
    const files = await eraseFromFiles(deps, job.workspaceId, job.erasureId, term, { signal });
    await deleteChunks(pass);
    const counts = await finish(deps, job, 'done');
    if (counts.chunks > 0) await sweepAll(deps);
    // Centroids cleared, or a map line masked and its profile dropped: built and tuned again. Without the queue
    // the 6-hourly run does it, and similarity routes nothing meanwhile.
    if ((mapped || files.descriptions > 0) && deps.queue) {
      await queueFolderProfiles({ queue: deps.queue }, job.workspaceId);
    }
  } catch (error) {
    if (error instanceof DomainError && error.code === 'key_revoked') {
      await finish(deps, job, 'failed');
      return;
    }
    // The error's name and SQLSTATE only: a database error's message holds the query's parameters.
    log.error('Could not erase', {
      workspaceId: job.workspaceId,
      erasureId: job.erasureId,
      name: error instanceof Error ? error.name : 'Error',
      code: pgErrorCode(error),
    });
    if (!options.last) throw error;
    await finish(deps, job, 'failed');
  }
}

/**
 * Queues a full sweep: the owners whose chunks went and that stay may be older than the day the 15-minute
 * sweep looks at. Without the queue, or when the send is lost, the nightly one indexes them.
 */
async function sweepAll(deps: { queue?: JobSender | undefined }): Promise<void> {
  if (!deps.queue) return;
  try {
    await queueFullSweep(deps.queue);
  } catch (error) {
    log.warn('Could not queue a full sweep', {
      name: error instanceof Error ? error.name : 'Error',
    });
  }
}

/** The eleven count keys (interfaces 2.1). */
const zero = (): Counts => ({
  memories: 0,
  sources: 0,
  forgotten: 0,
  chunks: 0,
  evidence: 0,
  extractions: 0,
  fileVersions: 0,
  improvements: 0,
  descriptions: 0,
  skillVersions: 0,
  messages: 0,
});

/**
 * Marks the erasure running and reads its term, or null. Counts start at eleven zeros, so the pages' additions
 * never leave a partial object where an end keeps the row's counts (a key revoke, delete_loop_data).
 */
async function start(deps: WorkerDeps, job: Job): Promise<string | null> {
  return withWorkspaceWorker(deps.db, job.workspaceId, async (tx) => {
    const [row] = await tx.execute<{ term_enc: Buffer }>(sql`
      update erasures
         set state = 'running', counts = coalesce(counts, ${JSON.stringify(zero())}::jsonb)
       where workspace_id = ${job.workspaceId} and id = ${job.erasureId}
         and state in ('queued', 'running') and term_enc is not null
      returning term_enc`);
    if (!row) return null;
    return decryptField(
      tx,
      deps,
      job.workspaceId,
      'erasures.term_enc',
      job.erasureId,
      row.term_enc,
    );
  });
}

/**
 * Before memories that hold the term go: clears every centroid of the folder map and its tuned floor and
 * margin. A centroid is the mean of a folder's memory vectors as last read, so an erased memory may sit in
 * that of a folder it has since left. Similarity routing stays off until the job builds and tunes them again
 * (`folder_map_put`'s rule, 361-folder-map.sql): a similarity-off folder with no centroid would block by its
 * line alone, and a memory that looks like its own could go to a team folder. The reason turns `erased` only
 * where the floor was set. The map's row is locked first, as the job and a save do, so a running build
 * finishes before this clears. Answers whether there is a map.
 */
async function clearCentroids(tx: Tx, workspaceId: string): Promise<boolean> {
  const [map] = await tx.execute(sql`
    select 1 from folder_maps where workspace_id = ${workspaceId} for update`);
  if (!map) return false;
  await tx.execute(sql`
    update folder_profiles set centroid = null, memory_count = 0, refreshed_at = now()
     where workspace_id = ${workspaceId} and centroid is not null`);
  await tx.execute(sql`
    update folder_maps set floor = null, margin = null, tune_reason = 'erased'
     where workspace_id = ${workspaceId} and (floor is not null or margin is not null)`);
  return true;
}

/**
 * Deletes every memory that holds the term, in passes from the first id until one erases nothing. The dream
 * time step's rewrite inserts a random-id copy of its source's words, which can commit below the page a pass
 * is on. It writes only while it holds its source, still live, under a row lock that erase_memories' delete
 * waits for, so it commits before that pass ends and the next sees it. The dream merge writes no new memory
 * text, only quotes, which maskQuotes finds afterwards. Answers whether a folder map's centroids were cleared.
 */
async function eraseMemories(pass: Pass): Promise<boolean> {
  const { deps, workspaceId, erasureId, pattern } = pass;
  let mapped = false;
  let erased: number;
  do {
    erased = 0;
    await eachPage(pass, FIRST, async (tx, after) => {
      const rows = await tx.execute<{ id: string; text_enc: Buffer }>(sql`
        select id, text_enc from memories
         where workspace_id = ${workspaceId} and id > ${after}::uuid
         order by id limit ${ERASE_PAGE}`);
      if (rows.length === 0) return undefined;
      const hits = await withFieldDecrypter(tx, deps, workspaceId, (decrypt) =>
        rows
          .filter((row) => holdsTerm(decrypt('memories.text_enc', row.id, row.text_enc), pattern))
          .map((row) => row.id),
      );
      if (hits.length > 0) {
        if (await clearCentroids(tx, workspaceId)) mapped = true;
        const [gone] = await tx.execute<{
          memory_count: number;
          chunk_count: number;
          forgotten_count: number;
        }>(sql`select * from erase_memories(${erasureId}::uuid, ${uuids(hits)}::uuid[])`);
        erased += gone?.memory_count ?? 0;
        await addCounts(tx, pass, {
          memories: gone?.memory_count ?? 0,
          chunks: gone?.chunk_count ?? 0,
          forgotten: gone?.forgotten_count ?? 0,
        });
      }
      return rows.at(-1)?.id;
    });
  } while (erased > 0);
  return mapped;
}

/** A source as the erasure reads it: where its body is, its external ref and its summary. */
type SourceToMask = {
  id: string;
  content_enc: Buffer | null;
  content_blob: string | null;
  content_removed_at: string | Date | null;
  external_ref: string | null;
  summary_enc: Buffer | null;
};

/**
 * One page's transcript objects written and replaced, how many of its sessions name a missing object, and
 * whether its work returned (the COMMIT comes after).
 */
type PageObjects = { written: string[]; replaced: string[]; missing: number; done: boolean };

async function maskSources(pass: Pass) {
  const { deps, workspaceId, erasureId, signal } = pass;
  // eachPage's loop with a step after each page. Once it commits, the old objects of the bodies it masked go.
  // When it fails before its commit, the new ones go instead: nothing names them, and one may hold another
  // erasure's term (two that read the same body). A failed COMMIT deletes neither, as it may have taken effect:
  // the nightly sweep's. Bodies are fetched 16 at once, and rows still written in id order, the order every
  // writer of source_items locks in. Missing objects are counted in one line at the end.
  let missing = 0;
  try {
    let after: string | undefined = FIRST;
    while (after) {
      signal?.throwIfAborted();
      const from: string = after;
      const objects: PageObjects = { written: [], replaced: [], missing: 0, done: false };
      try {
        after = await withWorkspaceWorker(deps.db, workspaceId, (tx) =>
          maskSourcePage(tx, pass, from, objects),
        );
      } catch (error) {
        if (!objects.done) await dropObjects(deps, objects.written);
        throw error;
      }
      missing += objects.missing;
      await dropObjects(deps, objects.replaced);
    }
  } finally {
    if (missing > 0) {
      log.warn('An erasure found sessions whose transcript object is missing; it masked the rest', {
        workspaceId,
        erasureId,
        sessions: missing,
      });
    }
  }
}

/** One page of sources: where the next one starts, which is `from` again where a source changed meanwhile. */
async function maskSourcePage(
  tx: Tx,
  pass: Pass,
  from: string,
  objects: PageObjects,
): Promise<string | undefined> {
  const { deps, workspaceId } = pass;
  const rows = await tx.execute<SourceToMask>(sql`
    select id, content_enc, content_blob, content_removed_at, external_ref, summary_enc
      from source_items
     where workspace_id = ${workspaceId} and id > ${from}::uuid
     order by id limit ${TEXT_PAGE}`);
  if (rows.length === 0) return undefined;
  let changed = 0;
  let again = false;
  const bodies = fetchSourceBodies(deps, rows, (row) => bodyRow(row.id, workspaceId, row));
  for await (const { item: row, fetched } of bodies) {
    // One count per source, whatever held the term: its body, its ref or its summary.
    const body = await maskSource(tx, pass, row, fetched, objects);
    // A refused body leaves the summary too: the next read masks and counts them together.
    const summary = body === 'refused' ? 'none' : await maskSummary(tx, pass, row);
    const writes = [body, summary];
    if (writes.includes('refused')) again = true;
    else if (writes.includes('written')) changed += 1;
  }
  await addCounts(tx, pass, { sources: changed });
  objects.done = true;
  return again ? from : rows.at(-1)?.id;
}

/** Best effort and silent: an object no row names is the nightly transcripts sweep's. */
async function dropObjects(deps: WorkerDeps, keys: string[]): Promise<void> {
  for (const key of keys) await deps.transcripts?.delete(key).catch(() => {});
}

/** A source that holds the term: written, or left because it holds something else than was read. */
type Write = 'none' | 'written' | 'refused';
const answered = (done: { written: boolean } | undefined): Write =>
  done?.written ? 'written' : 'refused';

/**
 * Masks one source, or 'none' where it holds none. openSourceBody reads the row again when the store lacks the
 * object. A removed body leaves only the ref to mask, and so does one still missing (rows restored to before
 * an erasure or the expiry deleted it), counted in `objects.missing`. A column body is written back masked; a
 * store-held one as a new object (maskObject), its old key added to `objects.replaced`.
 */
async function maskSource(
  tx: Tx,
  pass: Pass,
  row: SourceToMask,
  fetched: FetchedBody,
  objects: PageObjects,
): Promise<Write> {
  const { deps, workspaceId, erasureId, pattern } = pass;
  const opened = await openSourceBody(tx, deps, bodyRow(row.id, workspaceId, row), fetched);
  if (opened === NOT_IN_STORE) objects.missing += 1;
  const body = opened === NOT_IN_STORE ? null : opened;
  const content = body === null ? null : maskTerm(body, pattern);
  const ref = row.external_ref === null ? null : maskTerm(row.external_ref, pattern);
  if ((content?.count ?? 0) + (ref?.count ?? 0) === 0) return 'none';
  const refText = ref?.text ?? null;
  if (content !== null && content.count > 0 && row.content_blob !== null) {
    await maskObject(tx, pass, row.id, row.content_blob, content.text, refText, objects);
    objects.replaced.push(transcriptKey(workspaceId, row.content_blob));
    return 'written';
  }
  const bytes =
    content !== null && row.content_blob === null
      ? Buffer.from(
          await encryptField(
            tx,
            deps,
            workspaceId,
            'source_items.content_enc',
            row.id,
            content.text,
          ),
        )
      : null;
  const [done] = await tx.execute<{ written: boolean }>(sql`
    select erase_set_source(${erasureId}::uuid, ${row.id}::uuid, ${row.content_enc}::bytea,
                            ${bytes}::bytea, ${row.external_ref}::text, ${refText}::text) as written`);
  return answered(done);
}

/**
 * Writes a masked store-held body, sealed as content_enc would be, under a new blob id added to
 * `objects.written` (dropped if the page fails before its commit), and moves the row to it.
 */
async function maskObject(
  tx: Tx,
  { deps, workspaceId, erasureId }: Pass,
  id: string,
  oldBlob: string,
  text: string,
  ref: string | null,
  objects: PageObjects,
): Promise<void> {
  // openSourceBody has just read the old object, so this process has a store.
  if (!deps.transcripts) throw new SourceBodyMissingError();
  const blob = randomUUID();
  const sealed = await encryptField(tx, deps, workspaceId, 'source_items.content_enc', id, text);
  const key = transcriptKey(workspaceId, blob);
  await deps.transcripts.put(key, sealed);
  objects.written.push(key);
  await tx.execute(sql`
    select erase_set_source_object(${erasureId}::uuid, ${id}::uuid, ${oldBlob}::uuid,
                                   ${blob}::uuid, ${sealed.length}::integer, ${ref})`);
}

/**
 * Masks a summary's title, text and refs. '[erased]' can be longer than the term, so each is cut to the
 * summary's limits; a cut can leave the term whole at the end ('... Kimberly' cut to '... Kim'), so it masks
 * and cuts until none is left.
 */
async function maskSummary(tx: Tx, pass: Pass, row: SourceToMask): Promise<Write> {
  const { deps, workspaceId, erasureId, pattern } = pass;
  const summary = await readSourceSummary(tx, deps, {
    id: row.id,
    workspaceId,
    summaryEnc: row.summary_enc,
  });
  if (summary === null) return 'none';
  const masked = maskJson(summary, pattern);
  if (masked.count === 0) return 'none';
  const value = masked.value as SourceSummary;
  const fit = (s: string, max: number) => {
    let out = s.slice(0, max);
    while (holdsTerm(out, pattern)) out = maskTerm(out, pattern).text.slice(0, max);
    return out;
  };
  const fitted: SourceSummary = {
    title: fit(value.title, 200),
    text: fit(value.text, 1500),
    refs: value.refs.map((ref) => fit(ref, 300)),
  };
  const sealed = await encryptField(
    tx,
    deps,
    workspaceId,
    'source_items.summary_enc',
    row.id,
    JSON.stringify(fitted),
  );
  const [done] = await tx.execute<{ written: boolean }>(sql`
    select erase_set_source_summary(${erasureId}::uuid, ${row.id}::uuid, ${row.summary_enc}::bytea,
                                    ${Buffer.from(sealed)}::bytea) as written`);
  return answered(done);
}

/**
 * After the memory pass: deletes each forget whose kept text holds the term (a deleted source deletes the
 * memory's row; the forget and its text stay). One whose memory is still there was tested by that pass. One
 * from before forgets kept text, its memory gone, cannot be tested: its vector goes and its dedupe key stays
 * (erase_forgotten), so no erasure ends done on a row it could not check, and the forget still refuses the
 * same words.
 */
async function eraseForgotten(pass: Pass) {
  const { deps, workspaceId, erasureId, pattern } = pass;
  await eachPage(pass, FIRST, async (tx, after) => {
    const rows = await tx.execute<{
      id: string;
      text_enc: Buffer | null;
      memory_kept: boolean;
      has_vector: boolean;
    }>(sql`
      select id, text_enc, memory_kept, has_vector
        from erasure_forgotten_page(${erasureId}::uuid, ${after}::uuid, ${ERASE_PAGE}::int)`);
    if (rows.length === 0) return undefined;
    const held = await withFieldDecrypter(tx, deps, workspaceId, (decrypt) =>
      rows
        .filter(
          (row) =>
            row.text_enc !== null &&
            holdsTerm(decrypt('forgotten_memories.text_enc', row.id, row.text_enc), pattern),
        )
        .map((row) => row.id),
    );
    const blind = rows
      .filter((row) => row.text_enc === null && !row.memory_kept && row.has_vector)
      .map((row) => row.id);
    if (held.length + blind.length > 0) {
      const [gone] = await tx.execute<{ count: number }>(sql`
        select erase_forgotten(${erasureId}::uuid, ${uuids(held)}::uuid[],
                               ${uuids(blind)}::uuid[]) as count`);
      await addCounts(tx, pass, { forgotten: gone?.count ?? 0 });
    }
    return rows.at(-1)?.id;
  });
}

/**
 * Masks quotes in passes until one masks nothing. The dream merge copies a retired memory's quotes to the one
 * it keeps under random ids, which can commit below the page a pass is on. It holds both memories while it
 * copies, and each page locks the memories of the quotes it masks (erase_lock_quoted), so a copy of a masked
 * quote commits before that pass ends.
 */
async function maskQuotes(pass: Pass) {
  while ((await maskRows(pass, QUOTES)) > 0);
}

/**
 * Deletes every chunk that still holds the term, after the key row and the chunk job's lock on its owner, in
 * one order. Runs after eraseFromFiles, so the sweep indexes the masked text.
 */
async function deleteChunks(pass: Pass) {
  const { deps, workspaceId, pattern } = pass;
  await eachPage(pass, FIRST, async (tx, after) => {
    const rows = await tx.execute<{
      id: string;
      owner_kind: string;
      owner_id: string;
      node_id: string | null;
      text_enc: Buffer;
    }>(sql`
      select id, owner_kind, owner_id, node_id, text_enc from chunks
       where workspace_id = ${workspaceId} and id > ${after}::uuid
       order by id limit ${ERASE_PAGE}`);
    if (rows.length === 0) return undefined;
    const hits = await withFieldDecrypter(tx, deps, workspaceId, (decrypt) =>
      rows.filter((row) => holdsTerm(decrypt('chunks.text_enc', row.id, row.text_enc), pattern)),
    );
    if (hits.length > 0) {
      if (!(await lockKeyActive(tx))) {
        throw new DomainError('key_revoked', 'The workspace key is revoked');
      }
      const owners = [
        ...new Set(
          hits.map((row) =>
            row.owner_kind === 'file_version' && row.node_id ? row.node_id : row.owner_id,
          ),
        ),
      ].sort();
      for (const owner of owners) {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${owner}, 0))`);
      }
      const gone = await tx.execute(sql`
        delete from chunks
         where workspace_id = ${workspaceId}
           and id = any (${uuids(hits.map((row) => row.id))}::uuid[])
        returning id`);
      await addCounts(tx, pass, { chunks: gone.length });
    }
    return rows.at(-1)?.id;
  });
}

/**
 * For the 15-minute sweep: an erasure whose job is gone is sent again, or after three resends ends failed with
 * its counts. The term stays until the end, so a resent job resumes with it. One that cannot be requeued waits
 * for the next sweep.
 */
export async function requeueErasures(
  deps: WorkerDeps & { queue: JobSender },
): Promise<{ resent: number; failed: number }> {
  const rows = await deps.db.execute<{
    workspace_id: string;
    erasure_id: string;
    overdue: boolean;
  }>(sql`select workspace_id, erasure_id, overdue from requeue_erasures()`);
  const done = { resent: 0, failed: 0 };
  for (const row of rows) {
    const job = { workspaceId: row.workspace_id, erasureId: row.erasure_id };
    try {
      if (row.overdue) {
        await finish(deps, job, 'failed');
        done.failed += 1;
        log.warn('Ended an erasure whose job was lost', job);
      } else {
        await sendJob(deps.queue, QUEUES.erasure, job);
        done.resent += 1;
        log.warn('Sent the job of an erasure again', job);
      }
    } catch (error) {
      log.error('Could not requeue an erasure', {
        ...job,
        name: error instanceof Error ? error.name : 'Error',
        code: pgErrorCode(error),
      });
    }
  }
  return done;
}

/** Ends it through finish_erasure with the counts its committed pages saved, and answers them. */
async function finish(deps: WorkerDeps, job: Job, state: 'done' | 'failed'): Promise<Counts> {
  return withWorkspaceWorker(deps.db, job.workspaceId, async (tx) => {
    // Held until the end: a page that commits its counts meanwhile is read, not overwritten. It also
    // waits for a dream rewrite that holds the row for share (loop_erasure_terms, dream/steps/time.ts),
    // so a rewrite checked against the term commits before the erasure ends.
    const [row] = await tx.execute<{ counts: Partial<Counts> | null }>(sql`
      select counts from erasures
       where workspace_id = ${job.workspaceId} and id = ${job.erasureId} for update`);
    const counts = { ...zero(), ...row?.counts };
    await tx.execute(sql`select set_config('app.request_id', ${randomUUID()}, true)`);
    await tx.execute(
      sql`select finish_erasure(${job.erasureId}::uuid, ${state}, ${JSON.stringify(counts)}::jsonb)`,
    );
    return counts;
  });
}
