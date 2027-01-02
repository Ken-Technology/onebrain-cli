import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { loadEnv, requireSetting } from '@onebrain/core';
import { type Caller, chunkEmbeddings, closeDb, createDb, withWorkspaceWorker } from '@onebrain/db';
import {
  BLANK_CHUNK_BYTES,
  type Ctx,
  checkEndpoint,
  createRemoteEmbedder,
  decryptField,
  type Embedder,
  ENDPOINT_NOT_ALLOWED,
  embedderFor,
  isAllowedEndpoint,
  isPrivatePath,
  normalizeEndpoint,
  openKeyStore,
  REMOTE_BATCH,
  remoteModelId,
  type SearchResult,
  search,
  type WorkerDeps,
  workspaceModelId,
} from '@onebrain/domain';
import { sql } from 'drizzle-orm';
import { getEmbedder } from './embed.ts';

export type Question = { question: string; expected: string[] };
export type Provider = { name: string; embedder: Embedder };
export type Row = {
  provider: string;
  recall5: number;
  recall10: number;
  /** The share of questions where the vector half returned nothing. */
  emptyVector: number;
};

/** search/query.ts keeps a chunk in the vector half at cosine similarity 0.3 or more. */
export const SIMILARITY_FLOOR = 0.3;

/** One JSON object per line: { "question": string, "expected": [path or memory id, ...] }. */
export async function readQuestions(file: string): Promise<Question[]> {
  const lines = (await readFile(file, 'utf8')).split('\n').filter((line) => line.trim() !== '');
  return lines.map((line, i) => {
    const row = JSON.parse(line) as Partial<Question>;
    const { question, expected } = row;
    if (
      typeof question !== 'string' ||
      !Array.isArray(expected) ||
      expected.length === 0 ||
      !expected.every((item) => typeof item === 'string')
    ) {
      throw new Error(`${file} line ${i + 1}: needs a "question" and a non-empty "expected" list`);
    }
    return { question, expected };
  });
}

const share = (hits: number, of: number) => (of === 0 ? 0 : hits / of);

// Private content: a chunk with no node (a memory with no folder) or one under me/. Its text never
// goes to a model that is not the workspace's own, and its results do not count for that model.
const SHARED_CHUNK = sql`c.node_id is not null and exists (
  select 1 from nodes n where n.id = c.node_id and n.visibility = 'workspace')`;
const isPrivateResult = (result: SearchResult) =>
  result.path === null || isPrivatePath(result.path);

/**
 * Embeds, with this model, every shared chunk of the workspace that has no row for it, 64 at a
 * time, and never a private one. Returns how many private chunks it left out.
 */
async function fillShared(deps: WorkerDeps, embedder: Embedder, workspaceId: string) {
  const text = sql`c.workspace_id = ${workspaceId} and octet_length(c.text_enc) > ${BLANK_CHUNK_BYTES}`;
  for (;;) {
    const batch = await withWorkspaceWorker(deps.db, workspaceId, async (tx) => {
      const rows = await tx.execute<{
        id: string;
        node_id: string;
        owner_principal_id: string | null;
        text_enc: Buffer;
      }>(sql`
        select c.id, c.node_id, c.owner_principal_id, c.text_enc from chunks c
        where ${text} and ${SHARED_CHUNK} and not exists (select 1 from chunk_embeddings e
          where e.chunk_id = c.id and e.model_id = ${embedder.modelId})
        order by c.id limit ${REMOTE_BATCH}`);
      const texts: string[] = [];
      for (const row of rows) {
        texts.push(
          await decryptField(tx, deps, workspaceId, 'chunks.text_enc', row.id, row.text_enc),
        );
      }
      return { rows: [...rows], texts };
    });
    if (batch.rows.length === 0) break;
    const vectors = embedder.embedMany
      ? await embedder.embedMany(batch.texts, 'document')
      : await Promise.all(batch.texts.map((text) => embedder.embed(text, 'document')));
    await withWorkspaceWorker(deps.db, workspaceId, (tx) =>
      tx
        .insert(chunkEmbeddings)
        .values(
          batch.rows.map((row, i) => ({
            workspaceId,
            chunkId: row.id,
            nodeId: row.node_id,
            ownerPrincipalId: row.owner_principal_id,
            modelId: embedder.modelId,
            embedding: vectors[i] as number[],
          })),
        )
        .onConflictDoNothing(),
    );
  }
  const [left] = await withWorkspaceWorker(deps.db, workspaceId, (tx) =>
    tx.execute<{ n: number }>(
      sql`select count(*)::int as n from chunks c where ${text} and not (${SHARED_CHUNK})`,
    ),
  );
  return left?.n ?? 0;
}

function recallAt(results: SearchResult[], expected: string[], k: number): number {
  const top = new Set(results.slice(0, k).flatMap((result) => [result.id, result.path]));
  return share(expected.filter((item) => top.has(item)).length, expected.length);
}

async function firstAdmin(deps: WorkerDeps, workspaceId: string): Promise<Caller> {
  const [admin] = await deps.db.execute<{
    id: string;
    display_name: string;
    email: string | null;
    slug: string;
  }>(sql`
    select p.id, p.display_name, p.email, w.slug
    from workspace_members m
    join principals p on p.id = m.principal_id
    join workspaces w on w.id = m.workspace_id
    where m.workspace_id = ${workspaceId} and m.role = 'admin' and p.kind = 'user' and p.deleted_at is null
    order by m.created_at, m.id limit 1`);
  if (!admin) throw new Error('The workspace has no admin to search as');
  return {
    principalId: admin.id,
    kind: 'user',
    displayName: admin.display_name,
    email: admin.email,
    workspaceId,
    workspaceSlug: admin.slug,
    role: 'admin',
    ownerPrincipalId: null,
    actsAs: admin.id,
    scopes: ['read', 'write', 'remember'],
    pathPrefix: null,
    via: 'script',
    requestId: randomUUID(),
  };
}

/**
 * The model's recall over the questions. For a model that is not the
 * workspace's own it first adds the missing rows of shared chunks only (fillShared), counts no
 * private result, and in a `finally` deletes exactly those it added
 * (rows made since the clock reading), so a failure halfway leaves nothing behind. The workspace's
 * own model is never written to: its missing rows are reported in `notes`.
 */
async function runProvider(
  deps: WorkerDeps,
  caller: Caller,
  questions: Question[],
  { name, embedder }: Provider,
  notes: string[],
): Promise<Row> {
  const workspaceId = caller.workspaceId;
  const model = embedder.modelId;
  const own =
    (await withWorkspaceWorker(deps.db, workspaceId, (tx) =>
      workspaceModelId(tx, deps.env, workspaceId),
    )) === model;
  let vector: number[] = [];
  const ctx: Ctx = {
    db: deps.db,
    queue: { send: async () => null } as unknown as Ctx['queue'],
    keys: deps.keys,
    identity: {} as Ctx['identity'],
    embed: async () => ({ embedding: vector, modelId: model }),
    env: deps.env,
  };
  const clock = await deps.db.execute<{ since: string }>(
    sql`select clock_timestamp()::text as since`,
  );
  const since = clock[0]?.since as string; // the clock's own text keeps its microseconds
  const sums = { recall5: 0, recall10: 0 };
  let empty = 0;
  try {
    if (own) {
      // A row with a null embedding (the endpoint refused the chunk) is no vector either.
      const counted = await withWorkspaceWorker(deps.db, workspaceId, (tx) =>
        tx.execute<{ missing: number }>(sql`
          select count(*)::int as missing from chunks c where c.workspace_id = ${workspaceId}
            and not exists (select 1 from chunk_embeddings e where e.chunk_id = c.id
                            and e.model_id = ${model} and e.embedding is not null)`),
      );
      const missing = counted[0]?.missing ?? 0;
      if (missing > 0)
        notes.push(`${name}: ${missing} chunks of the workspace's own model have no vector`);
    } else {
      const left = await fillShared(deps, embedder, workspaceId);
      if (left > 0)
        notes.push(
          `${name}: ${left} private chunks (files under me/, memories with no folder) were left out; private results do not count for it`,
        );
    }
    for (const { question, expected } of questions) {
      vector = await embedder.embed(question, 'query');
      const found = (await search(ctx, caller, { query: question, limit: 50 })).data;
      const data = own ? found : found.filter((result) => !isPrivateResult(result));
      // The vector half is empty when no row of the model is within the floor of the question.
      const near = await withWorkspaceWorker(deps.db, workspaceId, (tx) =>
        tx.execute<{ hit: boolean }>(sql`
          select exists (select 1 from chunk_embeddings e where e.workspace_id = ${workspaceId}
            and e.model_id = ${model}
            and e.embedding <=> ${`[${vector.join(',')}]`}::halfvec(1024) <= ${1 - SIMILARITY_FLOOR}) as hit`),
      );
      if (!near[0]?.hit) empty += 1;
      for (const k of [5, 10] as const) sums[`recall${k}`] += recallAt(data, expected, k);
    }
  } finally {
    if (!own) {
      await withWorkspaceWorker(deps.db, workspaceId, (tx) =>
        tx.execute(sql`
          delete from chunk_embeddings where workspace_id = ${workspaceId} and model_id = ${model}
            and created_at >= ${since}::timestamptz`),
      );
    }
  }
  return {
    provider: name,
    recall5: share(sums.recall5, questions.length),
    recall10: share(sums.recall10, questions.length),
    emptyVector: share(empty, questions.length),
  };
}

/**
 * For each provider: the real `search` (limit 50) as the
 * workspace's first admin, and recall@5 and @10 per question averaged. Changes nothing a user sees.
 */
export async function compare(
  deps: WorkerDeps,
  input: { workspaceId: string; questions: Question[]; providers: Provider[] },
): Promise<{ rows: Row[]; notes: string[] }> {
  const caller = await firstAdmin(deps, input.workspaceId);
  const rows: Row[] = [];
  const notes: string[] = [];
  for (const provider of input.providers) {
    rows.push(await runProvider(deps, caller, input.questions, provider, notes));
  }
  return { rows, notes };
}

const percent = (value: number) => `${(value * 100).toFixed(1)}%`;

/** A Markdown table, then the floor and how often each provider's vector half returned nothing. */
export function formatTable(result: { rows: Row[]; notes: string[] }): string {
  const lines = ['| provider | recall@5 | recall@10 |', '|---|---|---|'];
  for (const row of result.rows) {
    lines.push(`| ${row.provider} | ${percent(row.recall5)} | ${percent(row.recall10)} |`);
  }
  const empty = result.rows.map((row) => `${row.provider} ${percent(row.emptyVector)}`);
  lines.push(
    '',
    `Similarity floor: ${SIMILARITY_FLOOR}. Questions where the vector half returned nothing: ${empty.join(', ')}.`,
    ...result.notes,
  );
  return lines.join('\n');
}

const USAGE =
  'Usage: node --env-file=.env scripts/compare-embeddings.ts --workspace <slug> --questions <file.jsonl> [--endpoint <url>] [--model <name>]';

/**
 * The remote provider: --endpoint, which must be on the server's allowlist, and the model. The
 * workspace's own endpoint and model use its own embedder (its key, as the worker would); any other
 * gets EMBEDDINGS_REMOTE_KEY only when it is EMBEDDINGS_REMOTE_URL, and no key otherwise.
 */
export async function remoteProvider(
  deps: WorkerDeps,
  workspaceId: string,
  local: Embedder,
  endpointArg: string,
  modelArg: string | undefined,
): Promise<Provider> {
  const allowPrivate = deps.env.EMBEDDINGS_ALLOW_PRIVATE;
  const endpoint = checkEndpoint(endpointArg, allowPrivate);
  if (!isAllowedEndpoint(deps.env, endpoint)) throw new Error(ENDPOINT_NOT_ALLOWED);
  const model = modelArg ?? deps.env.EMBEDDINGS_REMOTE_MODEL;
  const { embedder: own } = await embedderFor(deps, workspaceId, local);
  if (own.modelId === remoteModelId(model, endpoint)) return { name: 'remote', embedder: own };
  const server = deps.env.EMBEDDINGS_REMOTE_URL;
  const apiKey =
    server !== undefined && endpoint === normalizeEndpoint(server)
      ? (deps.env.EMBEDDINGS_REMOTE_KEY ?? null)
      : null;
  return {
    name: 'remote',
    embedder: createRemoteEmbedder({ endpoint, model, apiKey, allowPrivate }),
  };
}

/** The command. Returns the exit code. It never prints a key. */
export async function main(argv: string[], source: NodeJS.ProcessEnv): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: {
      workspace: { type: 'string' },
      questions: { type: 'string' },
      endpoint: { type: 'string' },
      model: { type: 'string' },
    },
  });
  if (!values.workspace || !values.questions) {
    console.error(USAGE);
    return 2;
  }
  const env = loadEnv(source);
  const db = createDb(requireSetting(env, 'DATABASE_URL'), { max: 3 });
  const deps: WorkerDeps = {
    db,
    keys: await openKeyStore(env),
    env,
  };
  try {
    const [workspace] = await db.execute<{ id: string }>(
      // The live one: a workspace being deleted no longer holds its slug (DEV-19510).
      sql`select id from workspaces where slug = ${values.workspace} and delete_requested_at is null`,
    );
    if (!workspace) throw new Error(`No workspace with the slug ${values.workspace}`);
    const questions = await readQuestions(values.questions);
    const local = getEmbedder(env);
    const providers: Provider[] = [{ name: 'local', embedder: local }];
    if (values.endpoint) {
      providers.push(
        await remoteProvider(deps, workspace.id, local, values.endpoint, values.model),
      );
    } else {
      console.error('Remote skipped: pass --endpoint to compare a remote provider.');
    }
    console.log(
      formatTable(await compare(deps, { workspaceId: workspace.id, questions, providers })),
    );
    return 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'The comparison failed');
    return 1;
  } finally {
    await closeDb(db);
  }
}
