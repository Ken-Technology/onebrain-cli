import { createHash } from 'node:crypto';
import { type Env, log, QUEUES, sendJob } from '@onebrain/core';
import { askAsWorkspaceWorker, type Caller, type Tx, withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { requireScope } from '../agents/scopes.ts';
import { recordAudit } from '../audit/record.ts';
import { encryptField, KEY_ROW, type KeyRow, withFieldDecrypter } from '../crypto/fields.ts';
import { DomainError } from '../errors.ts';
import { requireAdmin } from '../identity/roles.ts';
import { queryCache } from '../search/embed.ts';
import type { Ctx, Embedder, WorkerDeps } from '../types.ts';
import {
  allowedEndpoints,
  checkEndpoint,
  createRemoteEmbedder,
  ENDPOINT_NOT_ALLOWED,
  isAllowedEndpoint,
  normalizeEndpoint,
  PROBE_TEXT,
  remoteModelId,
} from './remote.ts';

export const LOCAL_MODEL_ID = 'qwen3-embedding-0.6b-int8';
export type EmbeddingSettings = {
  provider: 'local' | 'remote';
  endpoint: string | null;
  model: string | null;
  hasApiKey: boolean;
  modelId: string;
  reindexing: boolean;
  /** The endpoints the operator allows, to choose from. No secret: only URLs. */
  allowedEndpoints: string[];
};
type SettingsEnv = Pick<
  Env,
  | 'EMBEDDINGS'
  | 'EMBEDDINGS_ALLOWED_ENDPOINTS'
  | 'EMBEDDINGS_REMOTE_URL'
  | 'EMBEDDINGS_REMOTE_MODEL'
>;
export type EmbeddingSettingsInput =
  | { provider: 'local' }
  | { provider: 'remote'; endpoint?: string; model?: string; apiKey?: string | null };
type Row = {
  provider: 'local' | 'remote';
  endpoint: string | null;
  model: string | null;
  api_key_enc: Buffer | null;
  model_id: string;
  reindexing: boolean;
};
const COLUMNS = sql`provider, endpoint, model, api_key_enc, model_id, reindexing`;
// A leading @ for Cloudflare Workers AI's names (@cf/baai/bge-m3), and no @ after it: the model id
// joins the model and the endpoint with an @ (remoteModelId), so one further in would be ambiguous.
const MODEL_NAME = /^(?=.{1,200}$)@?[\w.:/-]+$/;
const KEY_COLUMN = 'embedding_settings.api_key_enc';

type ServerEnv = Pick<Env, 'EMBEDDINGS'> &
  Partial<Pick<Env, 'EMBEDDINGS_REMOTE_URL' | 'EMBEDDINGS_REMOTE_MODEL'>>;
/** The endpoint and model of a server that embeds with no model of its own (EMBEDDINGS=remote). */
function serverRemote(env: ServerEnv): { endpoint: string; model: string } | null {
  const { EMBEDDINGS_REMOTE_URL: url, EMBEDDINGS_REMOTE_MODEL: model } = env;
  if (env.EMBEDDINGS !== 'remote' || !url || !model) return null;
  return { endpoint: normalizeEndpoint(url), model };
}

/** The model id of the worker's own embedder, for every workspace that chose no other. */
export function localModelId(env: ServerEnv): string {
  const remote = serverRemote(env);
  if (remote) return remoteModelId(remote.model, remote.endpoint);
  return env.EMBEDDINGS === 'fake' ? 'fake' : LOCAL_MODEL_ID;
}

const rowOf = (workspaceId: string) =>
  sql`select ${COLUMNS} from embedding_settings where workspace_id = ${workspaceId}`;

async function readRow(tx: Tx, workspaceId: string, lock = false): Promise<Row | undefined> {
  const row = rowOf(workspaceId);
  const rows = await tx.execute<Row>(lock ? sql`${row} for update` : row);
  return rows[0];
}

function toSettings(row: Row | undefined, env: SettingsEnv): EmbeddingSettings {
  const allowed = allowedEndpoints(env);
  // Where the server's own embedder is an endpoint, an admin sees that texts go there.
  const remote = row?.provider === 'remote' ? null : serverRemote(env);
  if (!row || remote) {
    return {
      provider: remote ? 'remote' : 'local',
      endpoint: remote?.endpoint ?? null,
      model: remote?.model ?? null,
      hasApiKey: false,
      modelId: localModelId(env),
      reindexing: row?.reindexing ?? false,
      allowedEndpoints: allowed,
    };
  }
  return {
    provider: row.provider,
    endpoint: row.endpoint,
    model: row.model,
    hasApiKey: row.api_key_enc !== null,
    modelId: row.model_id,
    reindexing: row.reindexing,
    allowedEndpoints: allowed,
  };
}

/** The model the workspace's rows carry, or are being re-embedded to. No row: the local model. */
export async function workspaceModelId(
  tx: Tx,
  env: Pick<Env, 'EMBEDDINGS'>,
  workspaceId: string,
): Promise<string> {
  return (await readRow(tx, workspaceId))?.model_id ?? localModelId(env);
}

/** GET settings/embeddings: the workspace's embedding provider, never its key. Admins who are people. */
export async function getEmbeddingSettings(ctx: Ctx, caller: Caller): Promise<EmbeddingSettings> {
  requireAdmin(caller);
  requireScope(caller, 'read');
  return withPrincipal(ctx.db, caller, async (tx) => {
    const settings = toSettings(await readRow(tx, caller.workspaceId), ctx.env);
    await recordAudit(tx, caller, {
      action: 'embeddings.read',
      resourceKind: 'workspace',
      resourceId: caller.workspaceId,
      detail: { provider: settings.provider },
    });
    return settings;
  });
}

/**
 * PUT settings/embeddings. Remote takes only an endpoint the operator allows (allowedEndpoints): the
 * worker sends it every chunk's text, private ones included, and every search query. A string apiKey
 * sets the key, null clears it, and leaving it out keeps it only for the same endpoint, so a key never
 * goes to an endpoint it was not saved for. A changed model id starts a re-embed (rebuild-index).
 */
export async function putEmbeddingSettings(
  ctx: Ctx,
  caller: Caller,
  input: EmbeddingSettingsInput,
): Promise<EmbeddingSettings> {
  requireAdmin(caller);
  requireScope(caller, 'write');
  let remote: { endpoint: string; model: string; apiKey?: string | null } | null = null;
  if (input.provider === 'remote') {
    const model = (input.model ?? ctx.env.EMBEDDINGS_REMOTE_MODEL).trim();
    if (!MODEL_NAME.test(model)) {
      throw new DomainError(
        'invalid_request',
        'The model name is 1 to 200 letters, digits and . : / _ - characters, and may start with @',
      );
    }
    const raw = input.endpoint ?? ctx.env.EMBEDDINGS_REMOTE_URL;
    if (raw === undefined) throw new DomainError('invalid_request', ENDPOINT_NOT_ALLOWED);
    const endpoint = checkEndpoint(raw, ctx.env.EMBEDDINGS_ALLOW_PRIVATE);
    if (!isAllowedEndpoint(ctx.env, endpoint)) {
      throw new DomainError('invalid_request', ENDPOINT_NOT_ALLOWED);
    }
    remote = { endpoint, model, apiKey: input.apiKey };
  }
  const local = localModelId(ctx.env);
  const { settings, changed } = await withPrincipal(ctx.db, caller, async (tx) => {
    const before = await readRow(tx, caller.workspaceId, true);
    const modelId = remote ? remoteModelId(remote.model, remote.endpoint) : local;
    const key = remote?.apiKey?.trim();
    let keyEnc: Buffer | null = null;
    if (remote && key) {
      keyEnc = Buffer.from(
        await encryptField(tx, ctx, caller.workspaceId, KEY_COLUMN, caller.workspaceId, key),
      );
    } else if (remote && remote.apiKey === undefined && before?.endpoint === remote.endpoint) {
      keyEnc = before.api_key_enc;
    }
    const changed = modelId !== (before?.model_id ?? local);
    // An unfinished re-embed stays unfinished: its rows are still missing.
    const rows = await tx.execute<Row>(sql`
      insert into embedding_settings (workspace_id, provider, endpoint, model, api_key_enc, model_id, reindexing)
      values (${caller.workspaceId}, ${input.provider}, ${remote?.endpoint ?? null}, ${remote?.model ?? null},
              ${keyEnc}, ${modelId}, ${changed})
      on conflict (workspace_id) do update set provider = excluded.provider, endpoint = excluded.endpoint,
        model = excluded.model, api_key_enc = excluded.api_key_enc, model_id = excluded.model_id,
        reindexing = embedding_settings.reindexing or excluded.reindexing, updated_at = now()
      returning ${COLUMNS}`);
    await recordAudit(tx, caller, {
      action: 'embeddings.update',
      resourceKind: 'workspace',
      resourceId: caller.workspaceId,
      detail: { provider: input.provider, hasApiKey: keyEnc !== null, reembed: changed },
    });
    return { settings: toSettings(rows[0], ctx.env), changed };
  });
  // After the commit, so the job reads the new row. If this send is lost, the sweep starts it.
  if (changed) {
    await sendJob(ctx.queue, QUEUES.rebuildIndex, {
      workspaceId: caller.workspaceId,
      reembed: true,
    });
  }
  return settings;
}

const revoked = async (): Promise<never> => {
  throw new DomainError('key_revoked', 'The workspace key is revoked');
};
const notAllowed = async (): Promise<never> => {
  throw new DomainError('invalid_request', ENDPOINT_NOT_ALLOWED);
};

/** The document vectors keepDocuments holds, for every workspace this process embeds for. */
export const documentVectors = queryCache(5_000, 10 * 60_000);

/**
 * `remote`, answering a document sent alone from the vector it gave the same text of this workspace in
 * the last 10 minutes: the loop embeds a new memory's text up to three times within seconds, in one
 * worker process. Never kept: a failure, a query, or PROBE_TEXT, which must say how the endpoint is
 * now. The key is a digest, so no text is held.
 */
function keepDocuments(workspaceId: string, remote: Required<Embedder>): Embedder {
  const { modelId } = remote;
  const document = async (text: string): Promise<number[]> => {
    if (text === PROBE_TEXT) return remote.embed(text, 'document');
    const key = createHash('sha256')
      .update(`${workspaceId}\u0000${modelId}\u0000${text}`, 'utf8')
      .digest('base64');
    const kept = documentVectors.get(key);
    if (kept) return kept.embedding;
    const embedding = await remote.embed(text, 'document');
    documentVectors.set(key, { embedding, modelId });
    return embedding;
  };
  return {
    modelId,
    embed: (text, kind) => (kind === 'document' ? document(text) : remote.embed(text, kind)),
    embedMany: async (texts, kind) =>
      kind === 'document' && texts.length === 1
        ? [await document(texts[0] as string)]
        : remote.embedMany(texts, kind),
  };
}

/**
 * A workspace's embedder, read as the worker: the local one with no row or `local`; else the remote
 * one with the workspace's key, or the server's when it has none and its endpoint is
 * EMBEDDINGS_REMOTE_URL. With the workspace key revoked or an endpoint no longer allowed, it sends
 * nothing and answers no kept vector.
 */
export async function embedderFor(
  deps: WorkerDeps,
  workspaceId: string,
  local: Embedder,
): Promise<{ embedder: Embedder; reindexing: boolean }> {
  // One round trip for both: every search waits for this before its text goes out (DEV-35179).
  const [settings, keys] = (await askAsWorkspaceWorker(deps.db, workspaceId, [
    rowOf(workspaceId),
    sql`select ${KEY_ROW} from workspace_keys where workspace_id = ${workspaceId}`,
  ])) as [Row[], KeyRow[]];
  const [row] = settings;
  const reindexing = row?.reindexing ?? false;
  if (row?.provider !== 'remote' || !row.endpoint || !row.model) {
    return { embedder: local, reindexing };
  }
  const sendsNothing = (embed: () => Promise<never>) => ({
    embedder: { modelId: row.model_id, embed, embedMany: embed },
    reindexing,
  });
  if (!isAllowedEndpoint(deps.env, row.endpoint)) {
    log.warn('Embeddings endpoint not allowed; nothing is sent', { workspaceId });
    return sendsNothing(notAllowed);
  }
  const [keyRow] = keys;
  if (keyRow?.state !== 'active') return sendsNothing(revoked);
  const sealed = row.api_key_enc;
  const own =
    sealed &&
    (await withFieldDecrypter(null, { keys: deps.keys, keyRow }, workspaceId, (decrypt) =>
      decrypt(KEY_COLUMN, workspaceId, sealed),
    ));
  const serverUrl = deps.env.EMBEDDINGS_REMOTE_URL;
  const serverEndpoint = serverUrl !== undefined && row.endpoint === normalizeEndpoint(serverUrl);
  const embedder = createRemoteEmbedder({
    endpoint: row.endpoint,
    model: row.model,
    apiKey: own ?? (serverEndpoint ? (deps.env.EMBEDDINGS_REMOTE_KEY ?? null) : null),
    allowPrivate: deps.env.EMBEDDINGS_ALLOW_PRIVATE,
  });
  return { embedder: keepDocuments(workspaceId, embedder), reindexing };
}
