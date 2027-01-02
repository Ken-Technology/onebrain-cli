import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { buffer } from 'node:stream/consumers';
import { fileURLToPath } from 'node:url';
import type { FakeStep } from '../../src/models/fake.ts';

/** The in-process fake's steps, plus three that only an HTTP server can show. */
export type FakeModelStep =
  | FakeStep
  | { status: number } // answer this status, with an error body
  | { refusal: string } // 200 with a refusal and no content
  | { hang: true }; // never answer; { fail: 'timeout' } does the same

/** One request the server received, or one item of a batch it received. It never holds a key. */
export type FakeCall = {
  route: string; // '<METHOD> <path>'; a batch item has the route its request would have alone
  model: string | null;
  messages: { role: string; content: string }[]; // a system text first, as role 'system'
  customId: string | null; // set on a batch item only
  bearer: boolean; // an `authorization: Bearer ...` header was sent
  apiKey: boolean; // an `x-api-key` header was sent
  headers: Record<string, string>; // every other header, names in lower case
  body: unknown; // the JSON body, or the batch item's; null for a GET and a file upload
};

export type FakeModel = {
  url: string; // http://127.0.0.1:<port>; the model endpoints are <url>/v1 and <url>/down/v1
  script(steps: FakeModelStep[]): Promise<void>; // replaces the steps not yet taken
  calls(): Promise<FakeCall[]>;
  finishBatches(): Promise<void>;
  /** The next `count` DELETE requests answer 503. */
  failDeletes(count: number): Promise<void>;
  /** The ids of the files and the batches it still holds. */
  held(): Promise<{ files: string[]; batches: string[] }>;
  reset(): Promise<void>; // forgets the steps, the calls, the files and the batches
  stop(): Promise<void>;
};

type Json = Record<string, unknown>;
type Outcome =
  | { kind: 'text'; text: string }
  | { kind: 'refusal'; refusal: string }
  | { kind: 'status'; status: number };
type Result = { status: number; json: Json };
type OpenAiBatch = {
  kind: 'openai';
  id: string;
  inputFileId: string;
  createdAt: number;
  items: { customId: string; body: Json }[];
  done: boolean;
  cancelled: boolean; // cancelled before it finished: done, with no file of results
  outputFileId: string | null;
  errorFileId: string | null;
  completed: number;
  failed: number;
};
type AnthropicBatch = {
  kind: 'anthropic';
  id: string;
  createdAt: string;
  endedAt: string | null;
  items: { customId: string; params: Json }[];
  done: boolean;
  cancelled: boolean; // cancelled before it finished: ended, each request canceled
  results: string;
  succeeded: number;
  errored: number;
};

const FAIL_STATUS: Record<string, number> = { unauthorized: 401, rate_limited: 429, server: 503 };

const isJson = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const str = (value: unknown) => (typeof value === 'string' ? value : null);

function parseJson(text: string): Json | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return isJson(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

// Anthropic's error types by status. OpenAI clients read only error.message.
const ERROR_TYPES: Record<number, string> = {
  400: 'invalid_request_error',
  401: 'authentication_error',
  403: 'permission_error',
  404: 'not_found_error',
  413: 'request_too_large',
  422: 'invalid_request_error',
  429: 'rate_limit_error',
  529: 'overloaded_error',
};

/** Both APIs' error shapes in one: OpenAI clients read error.message, Anthropic's error.type. */
const errorBody = (status: number, message: string): Json => ({
  type: 'error',
  error: { type: ERROR_TYPES[status] ?? 'api_error', message },
});

/** A message's text: a string, or the text parts of a list of content blocks. */
function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part: unknown) => (isJson(part) && typeof part.text === 'string' ? part.text : ''))
    .join('');
}

/** Chat Completions keeps the system text in `messages`, Messages in `system`: both come out alike. */
function messagesOf(body: Json): FakeCall['messages'] {
  const out: FakeCall['messages'] = [];
  if (body.system !== undefined) out.push({ role: 'system', content: textOf(body.system) });
  for (const message of Array.isArray(body.messages) ? body.messages : []) {
    if (isJson(message)) out.push({ role: String(message.role), content: textOf(message.content) });
  }
  return out;
}

// The in-process fake's rule: a token is four characters, rounded up, and nothing is cached.
const tokens = (chars: number) => Math.ceil(chars / 4);
const promptTokens = (body: Json) =>
  tokens(messagesOf(body).reduce((sum, message) => sum + message.content.length, 0));

/** What a step makes the server answer; null is a hang. With no step left: { items: [] }. */
function outcomeOf(step: FakeModelStep | undefined): Outcome | null {
  if (step === undefined) return { kind: 'text', text: JSON.stringify({ items: [] }) };
  if ('answer' in step) return { kind: 'text', text: JSON.stringify(step.answer) };
  if ('text' in step) return { kind: 'text', text: step.text };
  if ('refusal' in step) return { kind: 'refusal', refusal: step.refusal };
  if ('status' in step) return { kind: 'status', status: step.status };
  if ('hang' in step || step.fail === 'timeout') return null;
  return { kind: 'status', status: FAIL_STATUS[step.fail] ?? 503 };
}

function chatResult(body: Json, outcome: Outcome): Result {
  if (outcome.kind === 'status') {
    return {
      status: outcome.status,
      json: errorBody(outcome.status, `scripted ${outcome.status}`),
    };
  }
  const content = outcome.kind === 'text' ? outcome.text : null;
  const prompt = promptTokens(body);
  const completion = tokens(content?.length ?? 0);
  return {
    status: 200,
    json: {
      id: `chatcmpl-${randomUUID()}`,
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: body.model,
      choices: [
        {
          index: 0,
          message: {
            role: 'assistant',
            content,
            refusal: outcome.kind === 'refusal' ? outcome.refusal : null,
          },
          finish_reason: 'stop',
        },
      ],
      usage: {
        prompt_tokens: prompt,
        completion_tokens: completion,
        total_tokens: prompt + completion,
        prompt_tokens_details: { cached_tokens: 0 },
      },
    },
  };
}

function messageResult(body: Json, outcome: Outcome): Result {
  if (outcome.kind === 'status') {
    return {
      status: outcome.status,
      json: errorBody(outcome.status, `scripted ${outcome.status}`),
    };
  }
  const text = outcome.kind === 'text' ? outcome.text : '';
  return {
    status: 200,
    json: {
      id: `msg_${randomUUID()}`,
      type: 'message',
      role: 'assistant',
      model: body.model,
      content: outcome.kind === 'text' ? [{ type: 'text', text }] : [],
      stop_reason: outcome.kind === 'refusal' ? 'refusal' : 'end_turn',
      stop_sequence: null,
      usage: {
        input_tokens: promptTokens(body),
        output_tokens: tokens(text.length),
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
      },
    },
  };
}

function send(res: ServerResponse, status: number, body?: unknown, type = 'application/json') {
  if (body === undefined) {
    res.writeHead(status).end();
    return;
  }
  res
    .writeHead(status, { 'content-type': type })
    .end(typeof body === 'string' ? body : JSON.stringify(body));
}

const openAiBatchJson = (batch: OpenAiBatch) => ({
  id: batch.id,
  object: 'batch',
  endpoint: '/v1/chat/completions',
  input_file_id: batch.inputFileId,
  completion_window: '24h',
  status: batch.cancelled ? 'cancelled' : batch.done ? 'completed' : 'in_progress',
  output_file_id: batch.outputFileId,
  error_file_id: batch.errorFileId,
  created_at: batch.createdAt,
  request_counts: { total: batch.items.length, completed: batch.completed, failed: batch.failed },
});

const anthropicBatchJson = (batch: AnthropicBatch, base: string) => ({
  id: batch.id,
  type: 'message_batch',
  processing_status: batch.done ? 'ended' : 'in_progress',
  request_counts: {
    processing: batch.done ? 0 : batch.items.length,
    succeeded: batch.succeeded,
    errored: batch.errored,
    canceled: batch.cancelled ? batch.items.length : 0,
    expired: 0,
  },
  created_at: batch.createdAt,
  ended_at: batch.endedAt,
  results_url: batch.done ? `${base}/v1/messages/batches/${batch.id}/results` : null,
});

/**
 * A model server for tests on 127.0.0.1. It speaks OpenAI Chat Completions, Anthropic Messages,
 * OpenAI batch files and Anthropic message batches, answering from the script a test sets.
 * Standalone: `node packages/domain/test/models/fake-model.ts --port <n> [--host <address>]` prints
 * { "url": ... }. It listens on 127.0.0.1 unless --host names another address: 0.0.0.0 in a container
 * whose port Docker publishes (boot-image.sh). The url names 127.0.0.1 either way.
 */
export async function startFakeModel(port = 0, host = '127.0.0.1'): Promise<FakeModel> {
  let steps: FakeModelStep[] = [];
  const calls: FakeCall[] = [];
  const files = new Map<string, string>();
  const batches = new Map<string, OpenAiBatch | AnthropicBatch>();
  // Requests a hang step holds open: reset closes them, so a test never inherits one.
  const hanging = new Set<ServerResponse>();
  let failingDeletes = 0; // set by POST /__fail-deletes
  const take = () => outcomeOf(steps.shift());
  // A hang cannot hold up a batch: the item fails with 408.
  const takeForBatch = (): Outcome => take() ?? { kind: 'status', status: 408 };
  const storeFile = (fileLines: string[]) => {
    const id = `file-${randomUUID()}`;
    files.set(id, `${fileLines.join('\n')}\n`);
    return id;
  };

  function record(req: IncomingMessage, route: string, body: Json | null): FakeCall {
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(req.headers)) {
      if (name !== 'authorization' && name !== 'x-api-key' && typeof value === 'string') {
        headers[name] = value;
      }
    }
    const apiKey = req.headers['x-api-key'];
    const call: FakeCall = {
      route,
      model: str(body?.model),
      messages: body ? messagesOf(body) : [],
      customId: null,
      bearer: /^bearer\s+\S/i.test(req.headers.authorization ?? ''),
      apiKey: typeof apiKey === 'string' && apiKey !== '',
      headers,
      body,
    };
    calls.push(call);
    return call;
  }

  function recordItem(parent: FakeCall, route: string, customId: string, body: Json) {
    calls.push({
      ...parent,
      route,
      customId,
      model: str(body.model),
      messages: messagesOf(body),
      body,
    });
  }

  function finishBatches(): number {
    let finished = 0;
    for (const batch of batches.values()) {
      if (batch.done) continue;
      finished += 1;
      batch.done = true;
      if (batch.kind === 'openai') {
        const ok: string[] = [];
        const failed: string[] = [];
        for (const item of batch.items) {
          const { status, json } = chatResult(item.body, takeForBatch());
          const line = JSON.stringify({
            id: `batch_req_${randomUUID()}`,
            custom_id: item.customId,
            response: { status_code: status, request_id: randomUUID(), body: json },
            error: null,
          });
          (status === 200 ? ok : failed).push(line);
        }
        batch.outputFileId = ok.length > 0 ? storeFile(ok) : null;
        batch.errorFileId = failed.length > 0 ? storeFile(failed) : null;
        batch.completed = ok.length;
        batch.failed = failed.length;
      } else {
        const resultLines = batch.items.map((item) => {
          const { status, json } = messageResult(item.params, takeForBatch());
          if (status === 200) batch.succeeded += 1;
          else batch.errored += 1;
          const result =
            status === 200
              ? { type: 'succeeded', message: json }
              : { type: 'errored', error: json };
          return JSON.stringify({ custom_id: item.customId, result });
        });
        batch.results = `${resultLines.join('\n')}\n`;
        batch.endedAt = new Date().toISOString();
      }
    }
    return finished;
  }

  async function uploadFile(req: IncomingMessage, res: ServerResponse, raw: Buffer) {
    let form: FormData;
    try {
      form = await new Request('http://fake/v1/files', {
        method: 'POST',
        headers: { 'content-type': req.headers['content-type'] ?? '' },
        body: new Uint8Array(raw),
      }).formData();
    } catch {
      return send(res, 400, errorBody(400, 'The upload is not multipart form data'));
    }
    const file = form.get('file');
    if (file === null || typeof file === 'string') {
      return send(res, 400, errorBody(400, 'The upload has no file'));
    }
    const text = await file.text();
    const id = `file-${randomUUID()}`;
    files.set(id, text);
    return send(res, 200, {
      id,
      object: 'file',
      bytes: Buffer.byteLength(text),
      created_at: Math.floor(Date.now() / 1000),
      filename: file.name,
      purpose: String(form.get('purpose') ?? ''),
    });
  }

  function createOpenAiBatch(res: ServerResponse, body: Json, call: FakeCall) {
    const inputFileId = String(body.input_file_id ?? '');
    const text = files.get(inputFileId);
    if (text === undefined) return send(res, 404, errorBody(404, 'No such file'));
    const items: OpenAiBatch['items'] = [];
    for (const line of text.split('\n')) {
      if (line.trim() === '') continue;
      const item = parseJson(line);
      const customId = item?.custom_id;
      const itemBody = item?.body;
      if (typeof customId !== 'string' || !isJson(itemBody)) {
        return send(res, 400, errorBody(400, 'Each line needs a custom_id and a body'));
      }
      items.push({ customId, body: itemBody });
    }
    if (items.length === 0) return send(res, 400, errorBody(400, 'The batch file is empty'));
    for (const item of items) {
      recordItem(call, 'POST /v1/chat/completions', item.customId, item.body);
    }
    const batch: OpenAiBatch = {
      kind: 'openai',
      id: `batch_${randomUUID()}`,
      inputFileId,
      createdAt: Math.floor(Date.now() / 1000),
      items,
      done: false,
      cancelled: false,
      outputFileId: null,
      errorFileId: null,
      completed: 0,
      failed: 0,
    };
    batches.set(batch.id, batch);
    return send(res, 200, openAiBatchJson(batch));
  }

  function createAnthropicBatch(res: ServerResponse, body: Json, call: FakeCall, base: string) {
    const items: AnthropicBatch['items'] = [];
    for (const request of Array.isArray(body.requests) ? body.requests : []) {
      const customId: unknown = isJson(request) ? request.custom_id : undefined;
      const params: unknown = isJson(request) ? request.params : undefined;
      if (typeof customId !== 'string' || !isJson(params)) {
        return send(res, 400, errorBody(400, 'Each request needs a custom_id and params'));
      }
      items.push({ customId, params });
    }
    if (items.length === 0) return send(res, 400, errorBody(400, 'The batch has no requests'));
    for (const item of items) recordItem(call, 'POST /v1/messages', item.customId, item.params);
    const batch: AnthropicBatch = {
      kind: 'anthropic',
      id: `msgbatch_${randomUUID()}`,
      createdAt: new Date().toISOString(),
      endedAt: null,
      items,
      done: false,
      cancelled: false,
      results: '',
      succeeded: 0,
      errored: 0,
    };
    batches.set(batch.id, batch);
    return send(res, 200, anthropicBatchJson(batch, base));
  }

  /** Cancels a batch that has not finished: it ends at once, and none of its items ran. */
  function cancelBatch(res: ServerResponse, batch: OpenAiBatch | AnthropicBatch, base: string) {
    if (batch.kind === 'openai') {
      if (batch.done) return send(res, 409, errorBody(409, 'The batch can no longer be cancelled'));
      Object.assign(batch, { done: true, cancelled: true });
      return send(res, 200, openAiBatchJson(batch));
    }
    if (!batch.done) {
      const lines = batch.items.map((item) =>
        JSON.stringify({ custom_id: item.customId, result: { type: 'canceled' } }),
      );
      const endedAt = new Date().toISOString();
      Object.assign(batch, {
        done: true,
        cancelled: true,
        results: `${lines.join('\n')}\n`,
        endedAt,
      });
    }
    return send(res, 200, anthropicBatchJson(batch, base));
  }

  /** DELETE of a file (OpenAI), or of a batch that has ended (Anthropic). */
  function remove(res: ServerResponse, path: string) {
    const fileId = /^\/v1\/files\/([^/]+)$/.exec(path)?.[1] ?? '';
    if (files.delete(fileId)) return send(res, 200, { id: fileId, object: 'file', deleted: true });
    const batch = batches.get(/^\/v1\/messages\/batches\/([^/]+)$/.exec(path)?.[1] ?? '');
    if (batch?.kind !== 'anthropic') return send(res, 404, errorBody(404, 'Not found'));
    if (!batch.done) return send(res, 400, errorBody(400, 'Cancel the batch before deleting it'));
    batches.delete(batch.id);
    return send(res, 200, { id: batch.id, type: 'message_batch_deleted' });
  }

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const method = req.method ?? 'GET';
    const path = new URL(req.url ?? '/', 'http://fake').pathname;
    const base = `http://${req.headers.host ?? '127.0.0.1'}`;
    const raw = await buffer(req);

    // Control routes: never recorded, and they take no step.
    if (method === 'POST' && path === '/__script') {
      const list = parseJson(raw.toString('utf8'))?.steps;
      if (!Array.isArray(list)) return send(res, 400, errorBody(400, 'Send { "steps": [...] }'));
      steps = [...list];
      return send(res, 204);
    }
    if (method === 'GET' && path === '/__calls') return send(res, 200, { calls });
    if (method === 'POST' && path === '/__finish-batches') {
      return send(res, 200, { finished: finishBatches() });
    }
    if (method === 'POST' && path === '/__fail-deletes') {
      failingDeletes = Number(parseJson(raw.toString('utf8'))?.count ?? 0);
      return send(res, 204);
    }
    if (method === 'GET' && path === '/__held') {
      return send(res, 200, { files: [...files.keys()], batches: [...batches.keys()] });
    }
    if (method === 'POST' && path === '/__reset') {
      steps = [];
      failingDeletes = 0;
      calls.length = 0;
      files.clear();
      batches.clear();
      for (const held of hanging) held.destroy();
      hanging.clear();
      return send(res, 204);
    }
    if (path.startsWith('/__')) return send(res, 404, errorBody(404, 'Not found'));

    const upload = method === 'POST' && path === '/v1/files';
    const noBody = upload || (path.endsWith('/cancel') && raw.length === 0); // a cancel sends none
    const body = method === 'POST' && !noBody ? parseJson(raw.toString('utf8')) : null;
    const call = record(req, `${method} ${path}`, body ?? null);
    if (path.startsWith('/down/')) return send(res, 503, errorBody(503, 'This endpoint is down'));
    if (body === undefined) return send(res, 400, errorBody(400, 'The body is not a JSON object'));
    if (upload) return uploadFile(req, res, raw);

    if (method === 'POST' && (path === '/v1/chat/completions' || path === '/v1/messages')) {
      const outcome = take();
      if (outcome === null) {
        // A hang: no answer until the client gives up, or reset or stop closes the socket.
        hanging.add(res);
        res.on('close', () => hanging.delete(res));
        return;
      }
      const answer = path === '/v1/messages' ? messageResult : chatResult;
      const { status, json } = answer(body ?? {}, outcome);
      return send(res, status, json);
    }
    if (method === 'POST' && path === '/v1/batches') {
      return createOpenAiBatch(res, body ?? {}, call);
    }
    if (method === 'POST' && path === '/v1/messages/batches') {
      return createAnthropicBatch(res, body ?? {}, call, base);
    }
    const cancelled = /^\/v1\/(?:messages\/)?batches\/([^/]+)\/cancel$/.exec(path)?.[1];
    const toCancel = method === 'POST' && cancelled ? batches.get(cancelled) : undefined;
    if (toCancel && (toCancel.kind === 'anthropic') === path.startsWith('/v1/messages/')) {
      return cancelBatch(res, toCancel, base);
    }
    if (method === 'DELETE') {
      if (failingDeletes > 0) {
        failingDeletes -= 1;
        return send(res, 503, errorBody(503, 'scripted 503'));
      }
      return remove(res, path);
    }
    if (method === 'GET') {
      const found = (pattern: RegExp) => batches.get(pattern.exec(path)?.[1] ?? '');
      const openAi = found(/^\/v1\/batches\/([^/]+)$/);
      if (openAi?.kind === 'openai') return send(res, 200, openAiBatchJson(openAi));
      const anthropic = found(/^\/v1\/messages\/batches\/([^/]+)$/);
      if (anthropic?.kind === 'anthropic') {
        return send(res, 200, anthropicBatchJson(anthropic, base));
      }
      const ended = found(/^\/v1\/messages\/batches\/([^/]+)\/results$/);
      if (ended?.kind === 'anthropic' && ended.done) {
        return send(res, 200, ended.results, 'application/x-jsonl');
      }
      const file = files.get(/^\/v1\/files\/([^/]+)\/content$/.exec(path)?.[1] ?? '');
      if (file !== undefined) return send(res, 200, file, 'application/jsonl');
    }
    return send(res, 404, errorBody(404, 'Not found'));
  }

  const server = createServer((req, res) => {
    handle(req, res).catch(() => {
      if (!res.headersSent) send(res, 500, errorBody(500, 'The fake model failed'));
    });
  });
  await new Promise<void>((resolve) => server.listen(port, host, resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    ...fakeModelClient(url),
    stop: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

/** The handle of a server started elsewhere (boot-image.sh starts the image's). Its stop() does nothing. */
export function fakeModelClient(url: string): FakeModel {
  const control = async (method: 'GET' | 'POST', path: string, body?: unknown) => {
    const response = await fetch(`${url}${path}`, {
      method,
      headers: body === undefined ? {} : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!response.ok) throw new Error(`The fake model answered ${response.status} to ${path}`);
    return response.status === 204 ? null : ((await response.json()) as unknown);
  };
  return {
    url,
    script: async (steps) => {
      await control('POST', '/__script', { steps });
    },
    calls: async () => ((await control('GET', '/__calls')) as { calls: FakeCall[] }).calls,
    finishBatches: async () => {
      await control('POST', '/__finish-batches');
    },
    failDeletes: async (count) => {
      await control('POST', '/__fail-deletes', { count });
    },
    held: async () => (await control('GET', '/__held')) as { files: string[]; batches: string[] },
    reset: async () => {
      await control('POST', '/__reset');
    },
    stop: () => Promise.resolve(),
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const at = process.argv.indexOf('--port');
  const hostAt = process.argv.indexOf('--host');
  const model = await startFakeModel(
    at === -1 ? 0 : Number(process.argv[at + 1]),
    hostAt === -1 ? undefined : process.argv[hostAt + 1],
  );
  console.log(JSON.stringify({ url: model.url }));
}
