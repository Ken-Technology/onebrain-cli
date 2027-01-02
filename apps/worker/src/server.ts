import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { embedToken, log } from '@onebrain/core';
import { embedderFor, errorText, type WorkerDeps } from '@onebrain/domain';
import { type Embedder, getEmbedder, type LocalEmbedder } from './embed.ts';

const MAX_BODY = 64 * 1024;
const MAX_TEXT = 8_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
type Input = { text: string; kind: 'query' | 'document'; workspaceId?: string };
/** The embedder of one workspace, or null while it re-embeds. */
type PickEmbedder = (workspaceId: string) => Promise<Embedder | null>;

const fail = (code: string, message: string) => ({ error: { code, message } });

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

/** The body as text, or null when it is over MAX_BODY bytes (the rest is read and dropped). */
function readBody(req: IncomingMessage): Promise<string | null> {
  return new Promise((resolve, reject) => {
    const parts: Buffer[] = [];
    let size = 0;
    req.on('data', (part: Buffer) => {
      size += part.length;
      if (size <= MAX_BODY) parts.push(part);
    });
    req.on('end', () => resolve(size > MAX_BODY ? null : Buffer.concat(parts).toString('utf8')));
    req.on('error', reject);
  });
}

const digest = (value: string) => createHash('sha256').update(value, 'utf8').digest();

/** True when the request carries `Bearer <token>`. Compares digests in constant time, so neither the token nor its length leaks. */
function authorized(req: IncomingMessage, token: string | undefined): boolean {
  if (token === undefined) return true;
  const given = req.headers.authorization ?? '';
  return timingSafeEqual(digest(given), digest(`Bearer ${token}`));
}

function parse(raw: string): Input | null {
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof body !== 'object' || body === null) return null;
  const { text, kind, workspaceId } = body as Record<string, unknown>;
  if (typeof text !== 'string' || text.length < 1 || text.length > MAX_TEXT) return null;
  if (kind !== 'query' && kind !== 'document') return null;
  if (workspaceId === undefined) return { text, kind };
  if (typeof workspaceId !== 'string' || !UUID.test(workspaceId)) return null;
  return { text, kind, workspaceId };
}

async function answer(
  local: Embedder | LocalEmbedder,
  pick: PickEmbedder | undefined,
  token: string | undefined,
  req: IncomingMessage,
  res: ServerResponse,
) {
  if (req.method !== 'POST' || req.url !== '/embed') {
    req.resume();
    send(res, 404, fail('not_found', 'No such route'));
    return;
  }
  if (!authorized(req, token)) {
    req.resume();
    res.writeHead(401).end();
    return;
  }
  const raw = await readBody(req);
  const input = raw === null ? null : parse(raw);
  if (!input) {
    send(
      res,
      400,
      fail(
        'invalid_request',
        'Send JSON { text: 1 to 8,000 characters, kind: query or document, workspaceId?: uuid }',
      ),
    );
    return;
  }
  try {
    const embedder = input.workspaceId && pick ? await pick(input.workspaceId) : local;
    if (embedder === local && 'ready' in local && !local.ready()) {
      // The API treats any status but 200 as "no vector": full text answers until the model is in.
      local.warm().catch(() => undefined); // starts it again if the load at start failed
      send(res, 503, fail('warming_up', 'The embedding model is loading'));
      return;
    }
    if (!embedder) {
      send(
        res,
        409,
        fail('conflict', 'The workspace is re-embedding; search runs on full text until it ends'),
      );
      return;
    }
    const embedding = await embedder.embed(input.text, input.kind);
    send(res, 200, { embedding, modelId: embedder.modelId });
  } catch (error) {
    // An endpoint's message or the error's name only: never the text, which is content.
    log.error('Embedding failed', { error: errorText(error) });
    send(res, 500, fail('internal_error', 'Embedding failed'));
  }
}

/**
 * POST /embed { text, kind, workspaceId? } -> { embedding, modelId }: with a workspaceId and a
 * pick, that workspace's embedder (409 while it re-embeds); else the local one, or 503 warming_up
 * while the local model loads. With a token, only a request with `Authorization: Bearer <token>`
 * (the API's) gets past 401: a workspace's embedder spends its key. Not listening yet; startServer (or a test) calls listen.
 */
export function createEmbedServer(
  embedder: Embedder | LocalEmbedder,
  pick?: PickEmbedder,
  token?: string,
): Server {
  return createServer((req, res) => {
    answer(embedder, pick, token, req, res).catch(() => res.destroy());
  });
}

/** POST /embed with a workspaceId: that workspace's embedder, or null while it re-embeds. */
export function pickEmbedder(deps: WorkerDeps): PickEmbedder {
  const local = getEmbedder(deps.env);
  return async (workspaceId) => {
    const { embedder, reindexing } = await embedderFor(deps, workspaceId, local);
    return reindexing ? null : embedder;
  };
}

/**
 * POST /embed on WORKER_PORT, with the same embedders the jobs use. The port opens at once and the
 * local model loads in the background, so no search after a deploy waits for the load: until it is
 * in, /embed answers 503 and search runs on full text. Throws in production without
 * WORKER_EMBED_TOKEN, so the worker does not start there.
 */
export function startServer(deps: WorkerDeps): { close(): Promise<void> } {
  const token = embedToken(deps.env);
  const local = getEmbedder(deps.env);
  const server = createEmbedServer(local, pickEmbedder(deps), token);
  server.listen(deps.env.WORKER_PORT, deps.env.LISTEN_HOST);
  local.warm().then(
    () => log.info('Embedding model loaded', { modelId: local.modelId }),
    (error: unknown) => log.error('Embedding model did not load', { error: errorText(error) }),
  );
  return {
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      ),
  };
}
