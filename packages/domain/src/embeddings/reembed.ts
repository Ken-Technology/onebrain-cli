import { log } from '@onebrain/core';
import { chunkEmbeddings, type Tx, withWorkspaceWorker } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { CONTEXT_VERSION, contextPrefix } from '../chunks/context.ts';
import { BLANK_CHUNK_BYTES, lockKeyActive, lockModelId } from '../chunks/index-owner.ts';
import { dataKey, withFieldDecrypter } from '../crypto/fields.ts';
import { decryptField } from '../crypto/index.ts';
import { retireRestatedSaves } from '../loop/forgotten.ts';
import type { Embedder, LoopDeps, WorkerDeps } from '../types.ts';
import { EndpointError, errorText, REMOTE_BATCH, RefusedInputError } from './remote.ts';
import { embedderFor } from './settings.ts';

/** How long one re-embed or fill pass works: pg-boss expires a job after 15 minutes. */
export const REEMBED_PASS_MS = 10 * 60_000;
/**
 * A fill leaves a chunk younger than this to the chunk job that wrote it. fill_pending() waits as
 * long.
 */
export const FILL_SETTLE_MS = 2 * 60_000;
type Missing = {
  id: string;
  owner_kind: 'file_version' | 'memory';
  owner_id: string;
  node_id: string | null;
  owner_principal_id: string | null;
  text_enc: Buffer;
  created_at: string;
  context_version: number | null;
  context_path: string | null;
};
/** The last chunk a pass took, newest first. created_at as text keeps its microseconds. */
type Cursor = { createdAt: string; id: string };
/** The worker's, and the loop's where this server runs it (fillEmbeddings). */
type FillDeps = WorkerDeps & { loop?: LoopDeps | null | undefined };

const keyActive = async (tx: Tx, workspaceId: string) =>
  (
    await tx.execute<{ state: string }>(
      sql`select state from workspace_keys where workspace_id = ${workspaceId}`,
    )
  )[0]?.state === 'active';

// A chunk of `c` older than `settleMs` with no row of this model. A blank owner's marker never gets
// one, and a refused chunk has a row with a null embedding. `offset 0` keeps the not exists one
// index lookup per chunk: as an anti join, Postgres may read every row of the workspace first.
const lacksRow = (workspaceId: string, modelId: string, settleMs: number) => sql`
  c.created_at < now() - ${`${settleMs} milliseconds`}::interval
  and octet_length(c.text_enc) > ${BLANK_CHUNK_BYTES}
  and not exists (
  select 1 from chunk_embeddings e
  where e.workspace_id = ${workspaceId} and e.chunk_id = c.id and e.model_id = ${modelId}
  offset 0)`;

/**
 * The next chunks of the workspace with no row of this model, newest first, older than `after` and
 * `settleMs` and created after `since`. Walks chunks_fill_idx backwards, so a pass reads each chunk
 * at most once and never sorts. `context_path` is set for a file chunk of the current context
 * version, which is embedded with its context line; `context_version` is what the write checks again.
 */
export const missingChunks = (
  workspaceId: string,
  modelId: string,
  after: Cursor | null,
  limit: number,
  settleMs = FILL_SETTLE_MS,
  since = '-infinity',
): SQL => sql`
  select c.id, c.owner_kind, c.owner_id, c.node_id, c.owner_principal_id, c.text_enc,
         c.created_at::text as created_at,
         c.context_version,
         case when c.owner_kind = 'file_version' and c.context_version = ${CONTEXT_VERSION}
              then (select n.path from nodes n where n.workspace_id = c.workspace_id and n.id = c.node_id)
         end as context_path
  from chunks c
  where c.workspace_id = ${workspaceId} and c.created_at > ${since}::timestamptz
    ${after ? sql`and (c.created_at, c.id) < (${after.createdAt}::timestamptz, ${after.id}::uuid)` : sql``}
    and ${lacksRow(workspaceId, modelId, settleMs)}
  order by c.created_at desc, c.id desc
  limit ${limit}`;

// Whether the workspace holds a vector of this model: its endpoint has embedded here before.
const storedVector = (deps: WorkerDeps, workspaceId: string, modelId: string) =>
  withWorkspaceWorker(deps.db, workspaceId, async (tx) =>
    Boolean(
      (
        await tx.execute<{ found: boolean }>(sql`
          select exists (select 1 from chunk_embeddings where workspace_id = ${workspaceId}
                         and model_id = ${modelId} and embedding is not null) as found`)
      )[0]?.found,
    ),
  );

/**
 * The vectors of `texts`, in order. A remote embedder sends them in one request. The local one, or a
 * remote one whose request failed, takes one at a time and stops between two at the deadline or
 * `signal`, so it may answer fewer. A text the endpoint refuses as an input gets null and its place
 * in `refused`; any other error ends it as `failure`, with the vectors before it.
 */
async function embedTexts(
  embedder: Embedder,
  texts: string[],
  deadline: number,
  signal: AbortSignal | undefined,
  now: () => number,
): Promise<{
  vectors: (number[] | null)[];
  refused: { index: number; status: number }[];
  failure?: unknown;
}> {
  const refused: { index: number; status: number }[] = [];
  if (embedder.embedMany) {
    try {
      const vectors = await embedder.embedMany(texts, 'document');
      if (vectors.length === texts.length) return { vectors, refused };
    } catch {
      // One at a time below: it finds the text the endpoint refuses, or stops at its trouble.
    }
  }
  const vectors: (number[] | null)[] = [];
  for (const [i, text] of texts.entries()) {
    // A remote embedder reaches this loop only after its batch request was sent.
    if ((i > 0 || embedder.embedMany) && (now() >= deadline || signal?.aborted)) break;
    try {
      // One at a time, so a chunk job's own pieces wait behind one of these, not a whole batch.
      vectors.push(await embedder.embed(text, 'document'));
    } catch (failure) {
      if (!(failure instanceof RefusedInputError)) return { vectors, refused, failure };
      refused.push({ index: i, status: failure.status });
      vectors.push(null);
    }
  }
  return { vectors, refused };
}

/**
 * embedTexts in requests of `size`, all sent at once, answered as one: the vectors in order up to
 * and with the first request that came back short or failed, so the rest wait for the next pass.
 */
async function embedAtOnce(
  embedder: Embedder,
  texts: string[],
  size: number,
  deadline: number,
  signal: AbortSignal | undefined,
  now: () => number,
): ReturnType<typeof embedTexts> {
  if (texts.length <= size) return embedTexts(embedder, texts, deadline, signal, now);
  const parts: string[][] = [];
  for (let at = 0; at < texts.length; at += size) parts.push(texts.slice(at, at + size));
  // embedTexts never throws: what goes wrong comes back as its `failure`.
  const answers = await Promise.all(
    parts.map((part) => embedTexts(embedder, part, deadline, signal, now)),
  );
  const vectors: (number[] | null)[] = [];
  const refused: { index: number; status: number }[] = [];
  for (const [i, answer] of answers.entries()) {
    const at = vectors.length;
    vectors.push(...answer.vectors);
    refused.push(...answer.refused.map(({ index, status }) => ({ index: at + index, status })));
    if (answer.failure !== undefined) return { vectors, refused, failure: answer.failure };
    if (answer.vectors.length < (parts[i]?.length ?? 0)) break;
  }
  return { vectors, refused };
}

/**
 * Embeds, with this embedder's model, every chunk of the workspace that has no row for it, newest
 * first, `batch` at a time: reads and decrypts in one transaction, embeds with none open, inserts in
 * a second that stops if the workspace's model is no longer this one. A refused chunk gets a row
 * with a null embedding, so no pass sends it again, but only once this endpoint has shown it can
 * embed for this workspace and model: before that a refusal is endpoint trouble, and the pass ends
 * with no row. Never re-chunks. Stops at the deadline, a revoked key or `signal`. Endpoint trouble
 * throws once what was embedded is written. `skipped`: chunks embedded but not written (locked,
 * changed or gone). With `deps.loop`, each memory that got its first vector is checked against what
 * was forgotten in its place. A remote embedder gets EMBED_FILL_CONCURRENCY requests at once.
 */
export async function fillEmbeddings(
  deps: FillDeps,
  embedder: Embedder,
  workspaceId: string,
  options: {
    deadline?: number;
    signal?: AbortSignal | undefined;
    batch?: number;
    settleMs?: number;
    now?: () => number;
    since?: string;
  } = {},
): Promise<{ embedded: number; complete: boolean; skipped?: number | undefined }> {
  const {
    deadline = Number.POSITIVE_INFINITY,
    signal,
    batch: size = REMOTE_BATCH,
    settleMs = FILL_SETTLE_MS,
    now = Date.now,
    since = '-infinity',
  } = options;
  // The local model takes one text at a time, so it gets one batch at a time.
  const requests = embedder.embedMany ? deps.env.EMBED_FILL_CONCURRENCY : 1;
  let embedded = 0;
  let skipped: number | undefined;
  let after: Cursor | null = null;
  let proven = false; // this endpoint has embedded for this workspace and model
  for (;;) {
    if (signal?.aborted) return { embedded, complete: false };
    const batch = await withWorkspaceWorker(deps.db, workspaceId, async (tx) => {
      if (!(await keyActive(tx, workspaceId))) return null;
      const rows = await tx.execute<Missing>(
        missingChunks(workspaceId, embedder.modelId, after, size * requests, settleMs, since),
      );
      if (rows.length === 0) return { rows: [], texts: [] };
      const texts = await withFieldDecrypter(tx, deps, workspaceId, (decrypt) =>
        rows.map((row) => {
          const text = decrypt('chunks.text_enc', row.id, row.text_enc);
          // A file chunk of this context version is embedded with its line, as the chunk job does.
          return row.context_path === null
            ? text
            : `${contextPrefix({ kind: 'file_version', path: row.context_path, title: null })}${text}`;
        }),
      );
      // The last look, right before the texts leave: nothing locks the key's row here, so without it
      // a revoke behind the one read above would still send the whole batch. dataKey, not
      // assertKeyActive: on a revoke it also drops the key this process holds. The copy goes unused.
      (await dataKey(tx, deps, workspaceId)).fill(0);
      return { rows: [...rows], texts };
    });
    if (batch === null) return { embedded, complete: false };
    const last = batch.rows.at(-1);
    if (!last) return { embedded, complete: true, skipped };
    after = { createdAt: last.created_at, id: last.id };
    const embedding = await embedAtOnce(embedder, batch.texts, size, deadline, signal, now);
    let { vectors, failure } = embedding;
    const { refused } = embedding;
    proven ||= vectors.some((vector) => vector !== null);
    if (refused.length > 0 && !proven) {
      proven = await storedVector(deps, workspaceId, embedder.modelId);
    }
    const first = refused[0];
    if (first && !proven) {
      // Nothing in this batch was embedded, so `vectors` holds only nulls: write none of them.
      log.warn(
        'The embeddings endpoint refuses texts and has embedded none for this model; the fill stops',
        {
          workspaceId,
          modelId: embedder.modelId,
          status: first.status,
        },
      );
      vectors = [];
      failure ??= new EndpointError(
        `The embeddings endpoint answered ${first.status} and has embedded nothing for this workspace and model`,
      );
    } else {
      for (const { index, status } of refused) {
        log.warn('The embeddings endpoint refused a chunk; no fill sends it again for this model', {
          workspaceId,
          chunkId: batch.rows[index]?.id,
          modelId: embedder.modelId,
          status,
        });
      }
    }
    const done = batch.rows.slice(0, vectors.length);
    const written = await withWorkspaceWorker(deps.db, workspaceId, async (tx) => {
      if (!(await lockKeyActive(tx))) return null;
      if ((await lockModelId(tx, deps.env, workspaceId)) !== embedder.modelId) return null;
      if (done.length === 0) return { count: 0, skipped: 0, memoryIds: [] };
      // A chunk a newer write replaced meanwhile is skipped; the ones still there stay until commit.
      // So is one whose context version changed since the read (backfillContext): its text went
      // to the endpoint without the line it now needs, and the next pass embeds it with that line.
      // `for share skip locked` closes both orders of that race: a chunk the backfill has updated
      // and not committed yet is skipped (its delete of the chunk's vectors already ran), and one
      // this locks first makes the backfill's update wait for this commit, so its delete then
      // removes the vector written here. This select never waits for a lock: it adds no deadlock.
      const ids = sql.join(
        done.map((row) => sql`${row.id}`),
        sql`, `,
      );
      // Where the chunk sits is read here too, under the same lock: a memory moved to another
      // folder since the batch was read (memories_moved, 346-memory-move.sql, which locks its
      // chunks) has its vector written for the folder it is in now, never the one it left.
      const live = await tx.execute<{
        id: string;
        context_version: number | null;
        node_id: string | null;
        owner_principal_id: string | null;
      }>(sql`
        select id, context_version, node_id, owner_principal_id from chunks
        where workspace_id = ${workspaceId} and id in (${ids}) for share skip locked`);
      const now = new Map(live.map((row) => [row.id, row]));
      const values = done.flatMap((row, i) =>
        now.has(row.id) && now.get(row.id)?.context_version === row.context_version
          ? [
              {
                workspaceId,
                chunkId: row.id,
                nodeId: now.get(row.id)?.node_id ?? null,
                ownerPrincipalId: now.get(row.id)?.owner_principal_id ?? null,
                modelId: embedder.modelId,
                embedding: vectors[i] ?? null,
              },
            ]
          : [],
      );
      if (values.length > 0) await tx.insert(chunkEmbeddings).values(values).onConflictDoNothing();
      const vectorIds = new Set(
        values.flatMap((value) => (value.embedding === null ? [] : [value.chunkId])),
      );
      // The memories whose chunk got a vector here and holds none of another model: their first,
      // where a re-embed's is not.
      const memoryChunks = deps.loop
        ? done.filter((row) => row.owner_kind === 'memory' && vectorIds.has(row.id))
        : [];
      const firsts =
        memoryChunks.length === 0
          ? []
          : await tx.execute<{ owner_id: string }>(sql`
              select distinct c.owner_id from chunks c
               where c.workspace_id = ${workspaceId}
                 and c.id in (${sql.join(
                   memoryChunks.map((row) => sql`${row.id}`),
                   sql`, `,
                 )})
                 and not exists (
                   select 1 from chunk_embeddings e
                    where e.workspace_id = c.workspace_id and e.chunk_id = c.id
                      and e.model_id <> ${embedder.modelId} and e.embedding is not null)`);
      return {
        count: vectorIds.size,
        skipped: done.length - values.length,
        memoryIds: firsts.map((row) => row.owner_id),
      };
    });
    if (written === null) return { embedded, complete: false };
    embedded += written.count;
    if (written.skipped > 0) skipped = (skipped ?? 0) + written.skipped;
    if (deps.loop && written.memoryIds.length > 0) {
      await retireRestatedSaves(deps.loop, workspaceId, written.memoryIds);
    }
    if (failure !== undefined) throw failure;
    if (done.length < batch.rows.length || now() >= deadline) {
      return { embedded, complete: false };
    }
  }
}

/**
 * Embeds with this model each forgotten memory that has no row of it, from the retired memory's text
 * or the text its forget kept, so the forgotten checks, which compare one model's vectors only,
 * match it under the new model. The same three steps as fillEmbeddings. A forget with no text left
 * keeps its old vector and dedupe key; those are logged and counted in `skipped`, with refused texts.
 * A refused text with no vector is marked done once this endpoint has embedded here. Stops after the
 * batch in which it sent `limit` texts.
 */
export async function reembedForgotten(
  deps: WorkerDeps,
  embedder: Embedder,
  workspaceId: string,
  options: {
    deadline?: number;
    signal?: AbortSignal | undefined;
    now?: () => number;
    limit?: number;
  } = {},
): Promise<{ embedded: number; skipped: number; complete: boolean }> {
  const {
    deadline = Number.POSITIVE_INFINITY,
    signal,
    now = Date.now,
    limit = Number.POSITIVE_INFINITY,
  } = options;
  let embedded = 0;
  let skipped = 0;
  let sent = 0;
  let after: string | null = null;
  for (;;) {
    if (signal?.aborted) return { embedded, skipped, complete: false };
    const batch = await withWorkspaceWorker(deps.db, workspaceId, async (tx) => {
      if (!(await keyActive(tx, workspaceId))) return null;
      const rows = await tx.execute<{
        memory_id: string;
        text_enc: Buffer | null;
        kept: boolean;
        text_id: string;
      }>(sql`
        select memory_id, text_enc, kept, text_id
          from forgotten_to_reembed(${embedder.modelId}, ${after}::uuid, ${REMOTE_BATCH}::int)`);
      const texts: { id: string; text: string }[] = [];
      for (const row of rows) {
        if (row.text_enc === null) continue;
        // The memory's row's text, or once that row is gone the text its forget kept, encrypted
        // for the kept row (keepForgottenText, memories/forget.ts).
        const text = await decryptField(
          tx,
          deps,
          workspaceId,
          row.kept ? 'forgotten_memories.text_enc' : 'memories.text_enc',
          row.text_id,
          row.text_enc,
        );
        texts.push({ id: row.memory_id, text });
      }
      const gone = rows.filter((row) => row.text_enc === null).map((row) => row.memory_id);
      return { last: rows.at(-1)?.memory_id ?? null, texts, gone };
    });
    if (batch === null) return { embedded, skipped, complete: false };
    if (batch.last === null) return { embedded, skipped, complete: true };
    after = batch.last;
    if (batch.gone.length > 0) {
      skipped += batch.gone.length;
      log.warn('Forgotten memories whose forget kept no text keep only their old vector', {
        workspaceId,
        modelId: embedder.modelId,
        count: batch.gone.length,
        memoryIds: batch.gone,
      });
    }
    const texts = batch.texts.map((item) => item.text);
    sent += texts.length;
    const { vectors, refused, failure }: Awaited<ReturnType<typeof embedTexts>> =
      texts.length === 0
        ? { vectors: [], refused: [] }
        : await embedTexts(embedder, texts, deadline, signal, now);
    const mark =
      refused.length > 0 &&
      (vectors.some((vector) => vector !== null) ||
        (await storedVector(deps, workspaceId, embedder.modelId)));
    for (const { index, status } of refused) {
      skipped += 1;
      log.warn(
        'The embeddings endpoint refused a forgotten memory; it keeps what its forget kept',
        {
          workspaceId,
          memoryId: batch.texts[index]?.id,
          modelId: embedder.modelId,
          status,
        },
      );
    }
    const done = batch.texts.slice(0, vectors.length);
    const written = await withWorkspaceWorker(deps.db, workspaceId, async (tx) => {
      if (!(await lockKeyActive(tx))) return null;
      if ((await lockModelId(tx, deps.env, workspaceId)) !== embedder.modelId) return null;
      let count = 0;
      for (const [i, item] of done.entries()) {
        const vector = vectors[i] ?? null;
        if (!vector && !mark) continue;
        const [row] = await tx.execute<{ kept: boolean }>(sql`
          select replace_forgotten_vector(${item.id}::uuid, ${embedder.modelId},
                                          ${vector && `[${vector.join(',')}]`}::text) as kept`);
        if (vector && row?.kept) count += 1;
      }
      return count;
    });
    if (written === null) return { embedded, skipped, complete: false };
    embedded += written;
    if (failure !== undefined) throw failure;
    if (done.length < batch.texts.length || now() >= deadline || sent >= limit) {
      return { embedded, skipped, complete: false };
    }
  }
}

/**
 * One pass of a re-embed. Once no settled chunk lacks a row, it embeds the forgotten memories, then
 * ends the re-embed in one transaction, only if the setting still names this model and nothing is
 * missing, and drops the rows of every other model. A younger chunk is left to its chunk job.
 */
export async function reembedWorkspace(
  deps: FillDeps,
  embedder: Embedder,
  workspaceId: string,
  deadline: number,
  signal?: AbortSignal,
  now: () => number = Date.now,
): Promise<{ embedded: number; done: boolean }> {
  const { embedded, complete } = await fillEmbeddings(deps, embedder, workspaceId, {
    deadline,
    signal,
    now,
  });
  const forgotten = complete
    ? await reembedForgotten(deps, embedder, workspaceId, { deadline, signal, now })
    : null;
  const done =
    forgotten?.complete === true &&
    (await withWorkspaceWorker(deps.db, workspaceId, async (tx) => {
      const ended = await tx.execute(sql`
        update embedding_settings set reindexing = false, updated_at = now()
        where workspace_id = ${workspaceId} and model_id = ${embedder.modelId} and reindexing
          and not exists (select 1 from chunks c where c.workspace_id = ${workspaceId}
                          and ${lacksRow(workspaceId, embedder.modelId, FILL_SETTLE_MS)})
        returning workspace_id`);
      if (ended.length === 0) return false;
      await tx.execute(sql`
        delete from chunk_embeddings where workspace_id = ${workspaceId} and model_id <> ${embedder.modelId}`);
      return true;
    }));
  log.info('Re-embed pass', {
    workspaceId,
    embedded,
    forgotten: forgotten?.embedded ?? 0,
    forgottenSkipped: forgotten?.skipped ?? 0,
    done,
  });
  return { embedded, done };
}

/**
 * The workspace the next pass starts after, so none starves. One worker runs the sweep, so this
 * process's memory is enough; after a restart it starts from the lowest id.
 */
let resumeAfter: string | null = null;

/**
 * The sweep's embedding part, over every workspace with work: an unfinished re-embed, or a fill where
 * chunks lack rows of the current model. Each gets an even share of the time left, and a failure is
 * logged and the next goes on. `more`: it ran out of time with work left. `clean`: every workspace
 * had its turn and ended, with no error and no chunk skipped. `since` bounds the fills, not a
 * re-embed.
 */
export async function continueEmbeddings(
  deps: FillDeps,
  local: Embedder,
  until?: number,
  signal?: AbortSignal,
  now: () => number = Date.now,
  since = '-infinity',
): Promise<{ embedded: number; more: boolean; clean: boolean }> {
  const deadline = until ?? now() + REEMBED_PASS_MS;
  const reembeds = await deps.db.execute<{ workspace_id: string }>(
    sql`select workspace_id from reembed_pending()`,
  );
  const fills = await deps.db.execute<{ workspace_id: string }>(
    sql`select workspace_id from fill_pending(${local.modelId}, ${since}::timestamptz)`,
  );
  const reembedding = new Set(reembeds.map((row) => row.workspace_id));
  // fill_pending() leaves out a workspace that re-embeds, so each is here once.
  const ids = [...new Set([...reembedding, ...fills.map((row) => row.workspace_id)])].sort();
  const after = resumeAfter;
  const from =
    after === null
      ? 0
      : Math.max(
          0,
          ids.findIndex((id) => id > after),
        );
  const order = [...ids.slice(from), ...ids.slice(0, from)];
  let embedded = 0;
  let more = false;
  let reached = 0;
  let ended = 0; // the workspaces with nothing left behind
  for (const [i, workspaceId] of order.entries()) {
    const at = now();
    if (signal?.aborted) break;
    if (at >= deadline) {
      more = true;
      break;
    }
    reached += 1;
    const share = at + (deadline - at) / (order.length - i);
    const reembed = reembedding.has(workspaceId);
    try {
      const { embedder } = await embedderFor(deps, workspaceId, local);
      // Stopped at its share, not at a revoke or a model change, which end it sooner.
      if (reembed) {
        const result = await reembedWorkspace(deps, embedder, workspaceId, share, signal, now);
        embedded += result.embedded;
        if (result.done) ended += 1;
        if (!result.done && now() >= share) more = true;
      } else {
        const filled = await fillEmbeddings(deps, embedder, workspaceId, {
          deadline: share,
          signal,
          now,
          since,
        });
        log.info('Fill pass', { workspaceId, ...filled });
        embedded += filled.embedded;
        if (filled.complete && !filled.skipped) ended += 1;
        if (!filled.complete && now() >= share) more = true;
      }
    } catch (error) {
      log.warn(reembed ? 'Re-embed pass failed' : 'Fill pass failed', {
        workspaceId,
        error: errorText(error),
      });
    }
  }
  if (reached > 0) resumeAfter = order[reached < order.length ? reached - 1 : 0] ?? null;
  return { embedded, more: more && !signal?.aborted, clean: ended === order.length };
}

/** A catch-up stops each sweep after the batch in which it has sent this many texts. */
export const CATCH_UP_BATCH = REMOTE_BATCH;

/**
 * The sweep's catch-up of forgets no re-embed saw: a workspace that switched models before they were
 * embedded again, or a forget made before its memory's chunk job. Each workspace gets an even share
 * of the time, and once only forgets with no text are left it is not visited again, so a run with
 * nothing to embed calls no endpoint.
 */
export async function catchUpForgotten(
  deps: WorkerDeps,
  local: Embedder,
  until?: number,
  signal?: AbortSignal,
  now: () => number = Date.now,
): Promise<{ embedded: number; skipped: number }> {
  const deadline = until ?? now() + REEMBED_PASS_MS;
  const ids = (
    await deps.db.execute<{ workspace_id: string }>(
      sql`select workspace_id from forgotten_catch_up_pending(${local.modelId})`,
    )
  ).map((row) => row.workspace_id);
  let embedded = 0;
  let skipped = 0;
  for (const [i, workspaceId] of ids.entries()) {
    const at = now();
    if (signal?.aborted || at >= deadline) break;
    try {
      const { embedder } = await embedderFor(deps, workspaceId, local);
      const result = await reembedForgotten(deps, embedder, workspaceId, {
        deadline: at + (deadline - at) / (ids.length - i),
        signal,
        now,
        limit: CATCH_UP_BATCH,
      });
      log.info('Forgotten catch-up', { workspaceId, ...result });
      embedded += result.embedded;
      skipped += result.skipped;
    } catch (error) {
      log.warn('Forgotten catch-up failed', { workspaceId, error: errorText(error) });
    }
  }
  return { embedded, skipped };
}
