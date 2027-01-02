import { randomUUID } from 'node:crypto';
import { type ChunkJob, type Env, log } from '@onebrain/core';
import { chunkEmbeddings, chunks, type Tx, withWorkspaceWorker, workspaceKeys } from '@onebrain/db';
import { eq, type SQL, sql } from 'drizzle-orm';
import { V1_OVERHEAD } from '../crypto/aes.ts';
import {
  IntegrityError,
  withFieldDecrypter,
  withFieldEncrypter,
  withKeyRow,
} from '../crypto/fields.ts';
import { decryptField, encryptField } from '../crypto/index.ts';
import { errorText } from '../embeddings/remote.ts';
import { localModelId } from '../embeddings/settings.ts';
import { retireRestatedSaves } from '../loop/forgotten.ts';
import { uuids } from '../loop/uuids.ts';
import type { LoopDeps, WorkerDeps } from '../types.ts';
import { CONTEXT_VERSION, type ContextOwner, contextPrefix, searchDocument } from './context.ts';
import { splitMarkdown } from './split.ts';

export type IndexDeps = WorkerDeps & {
  embed: (text: string, kind: 'query' | 'document') => Promise<number[]>;
  /** A remote embedder's: every new piece of an owner in few requests (64 texts each). */
  embedMany?: ((texts: string[], kind: 'query' | 'document') => Promise<number[][]>) | undefined;
  modelId: string;
  /**
   * The loop's, where this server runs it: a memory's first vector is then checked against what was
   * forgotten in its place (retireRestatedSaves).
   */
  loop?: LoopDeps | null | undefined;
};

/**
 * The length of chunks.text_enc for the empty string in format v1 (`> 31` in fill_pending() is the
 * same number). A live owner with a blank body gets one such marker chunk, so "has chunks" means
 * "was indexed" and the sweep leaves it alone. Search never matches it.
 */
export const BLANK_CHUNK_BYTES = V1_OVERHEAD;

/**
 * Rows one statement inserts at most: Postgres takes 65,535 parameters a statement, and a 16 MB file
 * is about 14,000 pieces.
 */
const WRITE_BATCH = 1_000;

/**
 * Locks the workspace's key row for share until the transaction ends, and answers whether it is
 * active: a revoke waits for this transaction, or this one sees the revoke, so its delete runs after
 * anything written here. A definer function, as the worker may not update workspace_keys.
 */
export async function lockKeyActive(tx: Tx): Promise<boolean> {
  const [row] = await tx.execute<{ state: string | null }>(
    sql`select lock_workspace_key() as state`,
  );
  return row?.state === 'active';
}

/**
 * The workspace's embedding model, its settings row locked for share: no row of the old model is
 * written after a change of model commits. No row: the local model.
 */
export async function lockModelId(
  tx: Tx,
  env: Pick<Env, 'EMBEDDINGS'>,
  workspaceId: string,
): Promise<string> {
  const [row] = await tx.execute<{ model_id: string }>(
    sql`select model_id from embedding_settings where workspace_id = ${workspaceId} for share`,
  );
  return row?.model_id ?? localModelId(env);
}

/**
 * What the database says about one owner. `live`: a current version of a file that is not deleted,
 * or a memory that is unreviewed, accepted or archived (D10), not past valid_to, in no deleted
 * folder. `clear`: which chunks the new ones replace, the file node's or the owner's. `lock`: the
 * file's id, so jobs of all its versions write one at a time. `bodyHash`: tells a text an erasure
 * masked since it was read.
 */
type State = {
  live: boolean;
  lock: string | null;
  nodeId: string | null;
  ownerPrincipalId: string | null;
  clear: 'node' | 'owner';
  enc: Buffer | null;
  bodyHash: string | null;
  context: ContextOwner | null;
};
type Plan = State & { pieces: string[]; current: boolean };

const NONE: State = {
  live: false,
  lock: null,
  nodeId: null,
  ownerPrincipalId: null,
  clear: 'owner',
  enc: null,
  bodyHash: null,
  context: null,
};

/**
 * Chunks one file version or memory, then embeds it, as the system. Reads and decrypts in one
 * transaction and writes the chunks in a second that writes nothing if the owner changed meanwhile:
 * from that commit full text finds the owner. An ordinary job then embeds with no transaction open
 * and writes the vectors in a third. A `bulk` job stops at the chunks, as does one whose embedder
 * fails: the sweep's fill pass embeds them. What is not live loses its chunks. An owner already
 * indexed as it is now (isCurrent) is skipped without decrypting, unless `force`. A revoked key or
 * unknown ids end it quietly. Safe to run twice.
 */
export async function indexOwner(deps: IndexDeps, job: ChunkJob): Promise<{ chunks: number }> {
  const plan = await withWorkspaceWorker(deps.db, job.workspaceId, async (tx) =>
    (await keyActive(tx, job.workspaceId)) ? readOwner(tx, deps, job) : null,
  );
  if (plan === null || plan.current) return { chunks: 0 };
  const made = await writeChunks(deps, job, plan);
  if (made === null) return { chunks: 0 };
  // A file chunk is embedded with its context line; a memory bare (planner's note 19).
  const prefix =
    job.ownerKind === 'file_version' && plan.context ? contextPrefix(plan.context) : '';
  const texts = made.map(({ ordinal }) => `${prefix}${plan.pieces[ordinal]}`);
  if (!job.bulk && made.length > 0) {
    const ids = made.map(({ id }) => id);
    const written = await writeVectors(deps, job, texts, ids);
    // A memory's chunks were all cleared first, so this is its first vector: a save that had
    // none was checked by its dedupe key alone (D16).
    if (written && job.ownerKind === 'memory' && deps.loop) {
      await retireRestatedSaves(deps.loop, job.workspaceId, [job.ownerId]);
    }
  }
  return { chunks: plan.pieces.length };
}

/** A chunk and the piece of the plan it holds. */
type Placed = { id: string; ordinal: number };

/**
 * Replaces the owner's chunks with the plan's and answers the ones it made, which have no vector
 * yet, or null when it wrote nothing: the key is not active, or the owner changed since it was read
 * and the newer write's own job indexes it.
 */
async function writeChunks(deps: IndexDeps, job: ChunkJob, plan: Plan): Promise<Placed[] | null> {
  return withWorkspaceWorker(deps.db, job.workspaceId, async (tx) => {
    if (!(await lockKeyActive(tx))) return null;
    // One writer per file (or memory) at a time, so two jobs for it never interleave. A late job
    // of an old version waits here too: it deletes the vectors of that version's chunks, which
    // the new version's job may be keeping. The rebuild's orphan delete takes the same lock.
    const lockKey = plan.lock ?? job.ownerId;
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`);
    const now = await ownerState(tx, job, false);
    if (
      now.live !== plan.live ||
      now.bodyHash !== plan.bodyHash ||
      now.nodeId !== plan.nodeId ||
      now.ownerPrincipalId !== plan.ownerPrincipalId
    ) {
      return null;
    }
    const stay = await clearChunks(tx, deps, job, plan);
    if (!plan.live) return [];
    const rest = plan.pieces
      .map((piece, ordinal) => ({ piece, ordinal }))
      .filter(({ ordinal }) => !stay.has(ordinal));
    if (rest.length === 0 && plan.pieces.length > 0) return [];
    // The key's row, read once for every new piece: lockKeyActive holds it until this commits, so a
    // revoke waits. For encryptField alone, and gone with this transaction: never put it on deps.
    const keyed = await withKeyRow(tx, deps, job.workspaceId);
    const row = async (ordinal: number, text: string, search: SQL) => {
      const id = randomUUID();
      return {
        id,
        workspaceId: job.workspaceId,
        ownerKind: job.ownerKind,
        ownerId: job.ownerId,
        nodeId: plan.nodeId,
        ownerPrincipalId: plan.ownerPrincipalId,
        ordinal,
        contextVersion: CONTEXT_VERSION,
        textEnc: await encryptField(tx, keyed, job.workspaceId, 'chunks.text_enc', id, text),
        search,
      };
    };
    if (plan.pieces.length === 0) {
      await tx.insert(chunks).values(await row(0, '', sql`''::tsvector`));
      return [];
    }
    const made: Placed[] = [];
    for (let at = 0; at < rest.length; at += WRITE_BATCH) {
      const values = [];
      for (const { piece, ordinal } of rest.slice(at, at + WRITE_BATCH)) {
        const document = plan.context ? searchDocument(plan.context, piece) : piece;
        values.push(await row(ordinal, piece, sql`to_tsvector('english', ${document})`));
      }
      const inserted = await tx
        .insert(chunks)
        .values(values)
        .returning({ id: chunks.id, ordinal: chunks.ordinal });
      made.push(...inserted);
    }
    return made;
  });
}

/**
 * Embeds the pieces just written and inserts their rows in a short transaction that checks again:
 * key active, model still this embedder's, owner still live, chunk still there (locked for key
 * share). A chunk removed meanwhile gets no row. A failed embedding logs one line without content
 * and writes nothing: the chunks stay for full text. True when it wrote a row.
 */
async function writeVectors(
  deps: IndexDeps,
  job: ChunkJob,
  pieces: string[],
  ids: string[],
): Promise<boolean> {
  let vectors: number[][];
  try {
    vectors = await embedPieces(deps, pieces);
  } catch (error) {
    log.warn('Chunks written without vectors; the fill pass embeds them', {
      workspaceId: job.workspaceId,
      ownerKind: job.ownerKind,
      ownerId: job.ownerId,
      error: errorText(error),
    });
    return false;
  }
  return withWorkspaceWorker(deps.db, job.workspaceId, async (tx) => {
    if (!(await lockKeyActive(tx))) return false;
    if ((await lockModelId(tx, deps.env, job.workspaceId)) !== deps.modelId) return false;
    // A version replaced or deleted meanwhile: its chunks go with the newer write's own job.
    if (!(await ownerState(tx, job, false)).live) return false;
    let written = false;
    for (let at = 0; at < ids.length; at += WRITE_BATCH) {
      const batch = ids.slice(at, at + WRITE_BATCH);
      const listed = sql.join(
        batch.map((id) => sql`${id}`),
        sql`, `,
      );
      const live = await tx.execute<{
        id: string;
        node_id: string | null;
        owner_principal_id: string | null;
      }>(sql`
        select id, node_id, owner_principal_id from chunks
        where workspace_id = ${job.workspaceId} and id in (${listed}) for key share`);
      const byId = new Map(live.map((row) => [row.id, row]));
      const values = batch.flatMap((id, i) => {
        const chunk = byId.get(id);
        if (!chunk) return [];
        return [
          {
            workspaceId: job.workspaceId,
            chunkId: id,
            nodeId: chunk.node_id,
            ownerPrincipalId: chunk.owner_principal_id,
            modelId: deps.modelId,
            embedding: vectors[at + i] as number[],
          },
        ];
      });
      // The fill pass may have written some of them first.
      if (values.length > 0) {
        await tx.insert(chunkEmbeddings).values(values).onConflictDoNothing();
        written = true;
      }
    }
    return written;
  });
}

/**
 * One vector per piece. A remote embedder takes them all at once; the local one takes one at a time,
 * so a search's query never waits behind a whole file.
 */
async function embedPieces(deps: IndexDeps, pieces: string[]): Promise<number[][]> {
  if (pieces.length === 0) return [];
  if (deps.embedMany) {
    const vectors = await deps.embedMany(pieces, 'document');
    if (vectors.length !== pieces.length) {
      throw new Error('The embedder returned a different number of vectors than pieces');
    }
    return vectors;
  }
  const vectors: number[][] = [];
  for (const piece of pieces) vectors.push(await deps.embed(piece, 'document'));
  return vectors;
}

async function keyActive(tx: Tx, workspaceId: string): Promise<boolean> {
  const rows = await tx
    .select({ state: workspaceKeys.state })
    .from(workspaceKeys)
    .where(eq(workspaceKeys.workspaceId, workspaceId));
  return rows[0]?.state === 'active';
}

/**
 * The owner's state, and with `withText` its ciphertext. Every match on owner_id also matches
 * workspace_id.
 */
async function ownerState(tx: Tx, job: ChunkJob, withText: boolean): Promise<State> {
  if (job.ownerKind === 'file_version') {
    const [row] = await tx.execute<{
      node_id: string;
      path: string;
      live: boolean;
      deleted: boolean;
      body_hash: string;
      enc: Buffer | null;
    }>(sql`
      select fv.node_id, n.path, n.deleted_at is not null as deleted, fv.body_hash,
             coalesce(fv.version = n.current_version, false) and n.deleted_at is null as live,
             ${withText ? sql`fv.body_enc` : sql`null::bytea`} as enc
      from file_versions fv
      join nodes n on n.workspace_id = fv.workspace_id and n.id = fv.node_id
      where fv.workspace_id = ${job.workspaceId} and fv.id = ${job.ownerId} and n.kind = 'file'`);
    if (!row) return NONE;
    if (row.live) {
      return {
        live: true,
        lock: row.node_id,
        nodeId: row.node_id,
        ownerPrincipalId: null,
        clear: 'node',
        enc: row.enc,
        bodyHash: row.body_hash,
        context: { kind: 'file_version', path: row.path, title: null },
      };
    }
    // A deleted file loses every chunk of its node; an old version only its own.
    const old = { ...NONE, lock: row.node_id };
    return row.deleted ? { ...old, nodeId: row.node_id, clear: 'node' } : old;
  }
  const [row] = await tx.execute<MemoryRow>(sql`
    select ${MEMORY_STATE}, ${withText ? sql`m.text_enc` : sql`null::bytea`} as enc
    from memories m where m.workspace_id = ${job.workspaceId} and m.id = ${job.ownerId}`);
  return memoryState(row);
}

type MemoryRow = {
  folder_node_id: string | null;
  owner_principal_id: string | null;
  kind: string | null;
  folder_path: string | null;
  live: boolean;
  enc: Buffer | null;
};

/** What ownerState reads of a memory `m`, but its text. */
const MEMORY_STATE = sql`
  m.folder_node_id, m.owner_principal_id, m.kind,
  (select f.path from nodes f where f.workspace_id = m.workspace_id and f.id = m.folder_node_id) as folder_path,
  m.status in ('unreviewed', 'accepted', 'archived') and (m.valid_to is null or m.valid_to > now())
  and (m.folder_node_id is null or exists (
        select 1 from nodes f where f.workspace_id = m.workspace_id
          and f.id = m.folder_node_id and f.deleted_at is null)) as live`;

function memoryState(row: MemoryRow | undefined): State {
  if (!row?.live) return NONE;
  // In a folder, access goes through the folder (a private one under me/ included); without one, its owner.
  return {
    live: true,
    lock: null,
    nodeId: row.folder_node_id,
    ownerPrincipalId: row.folder_node_id ? null : row.owner_principal_id,
    clear: 'owner',
    enc: row.enc,
    bodyHash: null,
    context: { kind: 'memory', path: row.folder_path, title: null, memoryKind: row.kind },
  };
}

async function readOwner(tx: Tx, deps: IndexDeps, job: ChunkJob): Promise<Plan> {
  const state = await ownerState(tx, job, true);
  if (!state.live || state.enc === null) return { ...state, pieces: [], current: false };
  if (!job.force && (await isCurrent(tx, job, state))) {
    return { ...state, enc: null, pieces: [], current: true };
  }
  if (job.ownerKind === 'file_version') {
    const body = await decryptField(
      tx,
      deps,
      job.workspaceId,
      'file_versions.body_enc',
      job.ownerId,
      state.enc,
    );
    return { ...state, enc: null, pieces: splitMarkdown(body), current: false };
  }
  const text = await decryptField(
    tx,
    deps,
    job.workspaceId,
    'memories.text_enc',
    job.ownerId,
    state.enc,
  );
  // A memory is one chunk.
  return { ...state, enc: null, pieces: text.trim() === '' ? [] : [text], current: false };
}

/**
 * Whether a live owner is indexed as it is now: it has chunks, where access puts the owner now and of
 * the current context version (D29). A file version's id names its body and a memory's text never
 * changes, so the text is right. Embedding rows are not asked for: the fill pass makes them.
 */
async function isCurrent(tx: Tx, job: ChunkJob, state: State): Promise<boolean> {
  const [row] = await tx.execute<{ total: number; stale: number }>(sql`
    select count(*)::int as total,
           count(*) filter (
             where c.node_id is distinct from ${state.nodeId}::uuid
                or c.owner_principal_id is distinct from ${state.ownerPrincipalId}::uuid
                or c.context_version is distinct from ${CONTEXT_VERSION}
           )::int as stale
    from chunks c
    where c.workspace_id = ${job.workspaceId} and c.owner_kind = ${job.ownerKind}
      and c.owner_id = ${job.ownerId}`);
  return (row?.total ?? 0) > 0 && row?.stale === 0;
}

/** The workspace's embedding model inside a statement: lockModelId's, without its lock. */
const currentModel = (deps: IndexDeps, { workspaceId }: ChunkJob) => sql`coalesce(
  (select s.model_id from embedding_settings s where s.workspace_id = ${workspaceId}),
  ${localModelId(deps.env)})`;

/**
 * Drops the chunks the plan replaces, embeddings first, but keeps each a new version's piece can go
 * on with, its vector included (sameText), and answers those pieces' ordinals. A chunk stays only if
 * its search document is the new one too, since it and the vector hold the file's name and folder
 * and a move queues no chunk job. The comparison is of what to_tsvector keeps, so a rename that
 * changes only stop words or word endings passes; nothing stored holds the exact words.
 * First it locks the nodes the chunks sit on and the owner's own (lock_chunk_nodes):
 * purge_deleted() locks a deleted node before it deletes the chunks under it, so both take the node
 * first and neither deadlocks. Kept chunks are updated last; one gone by then is made anew. They
 * keep their created_at, so the sweep, which looks for new chunks without a vector, passes over them.
 */
async function clearChunks(
  tx: Tx,
  deps: IndexDeps,
  job: ChunkJob,
  plan: Plan,
): Promise<Set<number>> {
  const scope =
    plan.clear === 'node'
      ? sql`workspace_id = ${job.workspaceId} and owner_kind = 'file_version' and node_id = ${plan.nodeId}`
      : sql`workspace_id = ${job.workspaceId} and owner_kind = ${job.ownerKind} and owner_id = ${job.ownerId}`;
  const own =
    job.ownerKind === 'memory'
      ? sql`select folder_node_id from memories where workspace_id = ${job.workspaceId} and id = ${job.ownerId}`
      : sql`select node_id from file_versions where workspace_id = ${job.workspaceId} and id = ${job.ownerId}`;
  await tx.execute(
    sql`select lock_chunk_nodes(array(select node_id from chunks where ${scope} union ${own}))`,
  );
  const same = await sameText(tx, deps, job, plan);
  const kept = await tx.execute<Placed>(sql`
    with kept as materialized (
      select c.id, s.ordinal
      from jsonb_to_recordset(${JSON.stringify(same)}::jsonb) as s(id uuid, ordinal int, document text)
      join chunks c on c.workspace_id = ${job.workspaceId} and c.id = s.id
        and c.search = to_tsvector('english', s.document)
    ), dropped as (
      delete from chunk_embeddings where workspace_id = ${job.workspaceId}
        and chunk_id in (select id from chunks where ${scope})
        and (chunk_id not in (select id from kept) or model_id <> ${currentModel(deps, job)})
    )
    select id, ordinal from kept`);
  const ids = uuids(kept.map((row) => row.id));
  await tx.execute(sql`delete from chunks where ${scope} and id <> all (${ids})`);
  if (kept.length === 0) return new Set();
  const moved = await tx.execute<{ ordinal: number }>(sql`
    update chunks c set owner_id = ${job.ownerId}, ordinal = k.ordinal
    from unnest(${ids}, ${`{${kept.map((row) => row.ordinal).join(',')}}`}::int[]) as k(id, ordinal)
    where c.workspace_id = ${job.workspaceId} and c.id = k.id
    returning c.ordinal`);
  return new Set(moved.map((row) => row.ordinal));
}

/**
 * For each piece of a file's new version whose exact text a chunk of another version holds, that
 * chunk, once, with the piece's search document. Only chunks of the current context version with a
 * vector of the workspace's model. Nothing for a memory or with `force`. The texts come from the
 * chunks, not the version before, whose body may have been masked or cut elsewhere. A chunk that
 * does not open is passed over, so the job replaces it.
 */
async function sameText(
  tx: Tx,
  deps: IndexDeps,
  job: ChunkJob,
  plan: Plan,
): Promise<(Placed & { document: string })[]> {
  const { context } = plan;
  if (job.force || job.ownerKind !== 'file_version' || !context || plan.pieces.length === 0) {
    return [];
  }
  const rows = await tx.execute<{ id: string; text_enc: Buffer }>(sql`
    select c.id, c.text_enc from chunks c
    join chunk_embeddings e on e.workspace_id = c.workspace_id and e.chunk_id = c.id
    where c.workspace_id = ${job.workspaceId} and c.owner_kind = 'file_version'
      and c.node_id = ${plan.nodeId} and c.owner_id <> ${job.ownerId}
      and c.context_version = ${CONTEXT_VERSION} and e.embedding is not null
      and e.model_id = ${currentModel(deps, job)}
    order by c.ordinal`);
  if (rows.length === 0) return [];
  const byText = new Map<string, string[]>();
  await withFieldDecrypter(tx, deps, job.workspaceId, (decrypt) => {
    for (const row of rows) {
      try {
        const text = decrypt('chunks.text_enc', row.id, row.text_enc);
        const ids = byText.get(text);
        if (ids) ids.push(row.id);
        else byText.set(text, [row.id]);
      } catch (error) {
        if (!(error instanceof IntegrityError)) throw error;
      }
    }
  });
  return plan.pieces.flatMap((piece, ordinal) => {
    const id = byText.get(piece)?.shift();
    return id ? [{ id, ordinal, document: searchDocument(context, piece) }] : [];
  });
}

type MemoryNow = MemoryRow & { id: string; total: number; stale: number };

/** Ids as Postgres orders uuids (their hex, lower case), those without one first. */
const order = (a: string | null, b: string | null) => {
  const [x, y] = [a ?? '', b ?? ''];
  return x < y ? -1 : x > y ? 1 : 0;
};

/** ownerState of many memories at once, each with isCurrent's two counts of its chunks. */
const memoryStates = (tx: Tx, workspaceId: string, ids: string[], withText: boolean) =>
  tx.execute<MemoryNow>(sql`
    select m.id, ${MEMORY_STATE}, ${withText ? sql`m.text_enc` : sql`null::bytea`} as enc,
           c.total, c.stale
    from memories m
    cross join lateral (
      select count(*)::int as total,
             count(*) filter (
               where c.node_id is distinct from m.folder_node_id
                  or c.owner_principal_id is distinct from
                     (case when m.folder_node_id is null then m.owner_principal_id end)
                  or c.context_version is distinct from ${CONTEXT_VERSION}
             )::int as stale
      from chunks c
      where c.workspace_id = m.workspace_id and c.owner_kind = 'memory' and c.owner_id = m.id) c
    where m.workspace_id = ${workspaceId} and m.id = any (${uuids(ids)})`);

/**
 * indexOwner for the bulk memory jobs of one workspace that one fetch brought: one read and one
 * write for all of them, about one statement a job and not 18. It only adds: a live memory without
 * chunks gets its chunk, a current one is skipped. Every other job is answered back for indexOwner:
 * an ordinary one, a memory with chunks to replace or drop, one that does not open, a second job for
 * a memory, one whose lock another writer holds. That lock is asked for without waiting, so holding
 * many never deadlocks; the other locks come in writeChunks's order, folders and owners lowest id
 * first. An aborted `signal` writes nothing and answers the jobs left. A throw wrote nothing: the
 * caller then runs every job alone.
 */
export async function indexMemories(
  deps: WorkerDeps,
  workspaceId: string,
  jobs: ChunkJob[],
  signal?: AbortSignal,
): Promise<ChunkJob[]> {
  const left: ChunkJob[] = [];
  const byId = new Map<string, ChunkJob>();
  for (const job of jobs) {
    if (
      !job.bulk ||
      job.ownerKind !== 'memory' ||
      job.workspaceId !== workspaceId ||
      byId.has(job.ownerId)
    ) {
      left.push(job);
    } else {
      byId.set(job.ownerId, job);
    }
  }
  if (byId.size === 0) return left;
  const read = await withWorkspaceWorker(deps.db, workspaceId, async (tx) => {
    if (!(await keyActive(tx, workspaceId))) return null;
    const rows = await memoryStates(tx, workspaceId, [...byId.keys()], true);
    const alone: ChunkJob[] = [];
    const fresh: { job: ChunkJob; row: MemoryNow }[] = [];
    const rowOf = new Map(rows.map((row) => [row.id, row]));
    for (const [id, job] of byId) {
      const row = rowOf.get(id);
      if (!row?.live || (row.total > 0 && (job.force || row.stale > 0))) alone.push(job);
      else if (row.total === 0) fresh.push({ job, row });
    }
    if (fresh.length === 0) return { alone, plans: [] };
    const plans = await withFieldDecrypter(tx, deps, workspaceId, (decrypt) =>
      fresh.flatMap(({ job, row }) => {
        try {
          const text = row.enc === null ? '' : decrypt('memories.text_enc', job.ownerId, row.enc);
          return [{ job, state: memoryState(row), text: text.trim() === '' ? '' : text }];
        } catch (error) {
          if (!(error instanceof IntegrityError)) throw error;
          alone.push(job);
          return [];
        }
      }),
    );
    return { alone, plans };
  });
  if (read === null) return left;
  left.push(...read.alone);
  if (read.plans.length === 0) return left;
  if (signal?.aborted) return [...left, ...read.plans.map(({ job }) => job)];
  const alone = await withWorkspaceWorker(deps.db, workspaceId, async (tx) => {
    if (!(await lockKeyActive(tx))) return [];
    const locks = await tx.execute<{ id: string; held: boolean }>(sql`
      select i as id, pg_try_advisory_xact_lock(hashtextextended(i::text, 0)) as held
      from unnest(${uuids(read.plans.map(({ job }) => job.ownerId))}) as i`);
    const held = new Set(locks.filter((lock) => lock.held).map((lock) => lock.id));
    const now = new Map(
      (await memoryStates(tx, workspaceId, [...held], false)).map((row) => [row.id, row]),
    );
    const busy: ChunkJob[] = [];
    const made = read.plans.flatMap((plan) => {
      if (!held.has(plan.job.ownerId)) {
        busy.push(plan.job);
        return [];
      }
      const row = now.get(plan.job.ownerId);
      const state = memoryState(row);
      // As writeChunks: an owner that changed since it was read is left to the newer write's job.
      if (
        !state.live ||
        state.nodeId !== plan.state.nodeId ||
        state.ownerPrincipalId !== plan.state.ownerPrincipalId
      ) {
        return [];
      }
      if (row && row.total > 0) {
        busy.push(plan.job);
        return [];
      }
      return [plan];
    });
    if (made.length === 0) return busy;
    // Every folder before the first row, in id order, as the purge takes them (lock_chunk_nodes):
    // the insert's own foreign key would take them in the rows' order.
    const folders = [...new Set(made.flatMap(({ state }) => (state.nodeId ? [state.nodeId] : [])))];
    if (folders.length > 0) await tx.execute(sql`select lock_chunk_nodes(${uuids(folders)})`);
    // The waits are over (the key row, the folders). Told to stop meanwhile, it writes nothing.
    if (signal?.aborted) return [...busy, ...made.map(({ job }) => job)];
    // The insert's foreign key takes each private memory's owner row (key share) as its row comes:
    // lowest id first, so every row lock of a set is asked for in one order.
    made.sort((a, b) => order(a.state.ownerPrincipalId, b.state.ownerPrincipalId));
    const values = await withFieldEncrypter(tx, deps, workspaceId, (encrypt) =>
      made.map(({ job, state, text }) => {
        const id = randomUUID();
        return {
          id,
          workspaceId,
          ownerKind: job.ownerKind,
          ownerId: job.ownerId,
          nodeId: state.nodeId,
          ownerPrincipalId: state.ownerPrincipalId,
          ordinal: 0,
          contextVersion: CONTEXT_VERSION,
          textEnc: encrypt('chunks.text_enc', id, text),
          // A blank memory's marker, or the one piece a memory is (readOwner).
          search:
            text === ''
              ? sql`''::tsvector`
              : sql`to_tsvector('english', ${state.context ? searchDocument(state.context, text) : text})`,
        };
      }),
    );
    for (let at = 0; at < values.length; at += WRITE_BATCH) {
      await tx.insert(chunks).values(values.slice(at, at + WRITE_BATCH));
    }
    return busy;
  });
  return [...left, ...alone];
}
