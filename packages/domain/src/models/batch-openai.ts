import {
  type BatchItemResult,
  type BatchJob,
  type BatchStatus,
  log,
  type ModelEndpoint,
  type ModelRequest,
  type ModelUsage,
} from '@onebrain/core';
import { assertPublic } from '../embeddings/remote.ts';
import { BadAnswer, EndpointTrouble } from './errors.ts';
import { readCapped, statusError, timeoutUsage } from './openai.ts';

/** What a provider hands its batch flow: its own headers and the two halves of its direct call. */
export type BatchWire = {
  headers: Record<string, string>; // lower-case names; batchCall sets the content-type itself
  body(request: ModelRequest): Record<string, unknown>;
  read(answer: unknown): { text: string; usage: ModelUsage };
  timeoutMs?: number;
  fetch?: typeof fetch;
  allowPrivate?: boolean; // MODEL_ALLOW_PRIVATE: http and private addresses
};

/** The most of a results file that is read. 500 answers of 2,000 tokens are a few megabytes. */
export const MAX_BATCH_FILE_BYTES = 64 * 1024 * 1024;

const trouble = (error: unknown) =>
  new EndpointTrouble(
    error instanceof Error && error.name === 'TimeoutError' ? 'timeout' : 'network',
  );

/**
 * One request to a batch route: the Response for 2xx, null for 404, else the direct call's error
 * for that status. The address is checked first and redirects are refused, as for a direct call.
 * No error carries the answer's body.
 */
export async function batchCall(
  endpoint: ModelEndpoint,
  wire: BatchWire,
  path: string,
  init: { json?: unknown; form?: FormData; method?: 'POST' | 'DELETE' } = {},
): Promise<Response | null> {
  const url = `${endpoint.url.replace(/(?<!\/)\/+$/, '')}${path}`;
  const { 'content-type': _ours, ...headers } = wire.headers; // fetch writes a form's own
  const body = init.form ?? (init.json === undefined ? null : JSON.stringify(init.json));
  if (typeof body === 'string') headers['content-type'] = 'application/json';
  let response: Response;
  try {
    await assertPublic(new URL(url), wire.allowPrivate ?? false);
    response = await (wire.fetch ?? fetch)(url, {
      method: init.method ?? (body === null ? 'GET' : 'POST'),
      headers,
      body,
      redirect: 'error',
      signal: AbortSignal.timeout(wire.timeoutMs ?? 60_000),
    });
  } catch (error) {
    throw trouble(error);
  }
  if (response.ok) return response;
  await response.body?.cancel();
  if (response.status === 404) return null;
  throw statusError(response.status);
}

/** A request whose answer is not read: a 2xx or a 404 passes, its body let go. */
export async function batchSend(
  endpoint: ModelEndpoint,
  wire: BatchWire,
  path: string,
  method: 'POST' | 'DELETE',
): Promise<void> {
  await (await batchCall(endpoint, wire, path, { method }))?.body?.cancel();
}

/**
 * A 2xx body as text, at most MAX_BATCH_FILE_BYTES. A longer one, or a read that breaks off, is
 * endpoint trouble: nothing of it is used, and the next run reads it again.
 */
export async function batchText(response: Response): Promise<string> {
  const text = await readCapped(response, MAX_BATCH_FILE_BYTES).catch((error: unknown) => {
    throw trouble(error);
  });
  if (text === null) throw new EndpointTrouble('server', response.status);
  return text;
}

/** The JSON object in a text, or null. */
function asObject(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** The JSON object in a 2xx answer. A missing route, or any other body, is endpoint trouble. */
export async function batchObject(response: Response | null): Promise<Record<string, unknown>> {
  const found = response && asObject(await batchText(response));
  if (!found) throw new EndpointTrouble('server', response?.status ?? 404);
  return found;
}

export function batchId(value: unknown): string {
  if (typeof value !== 'string' || value === '') throw new EndpointTrouble('server');
  return value;
}

/** Each line that is a JSON object. A line that is not is left out: its item gets no result. */
export function jsonLines(text: string): Record<string, unknown>[] {
  return text.split('\n').flatMap((line) => [asObject(line)].filter((found) => found !== null));
}

/**
 * A finished request's answer through the provider's own reader. Whatever it throws becomes an
 * error kind, never text. A BadAnswer's usage is kept: the endpoint answered, so the item counts.
 */
export function readResult(customId: string, wire: BatchWire, answer: unknown): BatchItemResult {
  try {
    return { customId, ok: true, ...wire.read(answer) };
  } catch (error) {
    const bad = error instanceof BadAnswer ? error : new BadAnswer('wrong_shape');
    return { customId, ok: false, errorKind: bad.kind, ...(bad.usage ? { usage: bad.usage } : {}) };
  }
}

/**
 * The id of the batch a create call made. A create that may have been taken with no id read (it
 * timed out, answered 504 or 408, or answered 2xx with a body that broke off or names no id) is
 * endpoint trouble that carries usage, as a direct call that ran out of time does (timeoutUsage
 * and statusError in openai.ts, summed over the jobs): the request left and may be billed, and
 * nothing is left to poll or delete the batch by, so the batch job counts its estimate as spent
 * (loop/batches.ts). Any other failure carries none: another status that refuses the request, or
 * a connection that failed, took nothing.
 */
export async function createdBatchId(
  jobs: BatchJob[],
  create: () => Promise<Response | null>,
): Promise<string> {
  let answered = false;
  try {
    const response = await create();
    answered = response !== null;
    return batchId((await batchObject(response)).id);
  } catch (error) {
    if (!(error instanceof EndpointTrouble)) throw error;
    const late = error.kind === 'timeout' || error.status === 504 || error.status === 408;
    if (!answered && !late) throw error;
    const usage: ModelUsage = { inputTokens: 0, cachedTokens: 0, outputTokens: 0 };
    for (const job of jobs) {
      const one = timeoutUsage(job.request);
      usage.inputTokens += one.inputTokens;
      usage.outputTokens += one.outputTokens;
    }
    throw new EndpointTrouble(error.kind, error.status, usage);
  }
}

/**
 * Uploads one JSONL file, a line per job with the direct call's body, and creates the batch. When
 * the create fails, the upload (it holds the windows' text, and no batch we know names it) is
 * deleted, best effort, through the same checked call; a delete that fails is logged by the
 * file's id and status only, and the create's error is the one thrown.
 */
export async function submitOpenAiBatch(
  endpoint: ModelEndpoint,
  wire: BatchWire,
  jobs: BatchJob[],
): Promise<string> {
  const url = '/v1/chat/completions';
  const lines = jobs.map((job) =>
    JSON.stringify({ custom_id: job.customId, method: 'POST', url, body: wire.body(job.request) }),
  );
  const jsonl = new Blob([`${lines.join('\n')}\n`], { type: 'application/jsonl' });
  const form = new FormData();
  form.append('purpose', 'batch');
  form.append('file', jsonl, 'batch.jsonl');
  const file = await batchObject(await batchCall(endpoint, wire, '/files', { form }));
  const fileId = batchId(file.id);
  const json = { input_file_id: fileId, endpoint: url, completion_window: '24h' };
  try {
    return await createdBatchId(jobs, () => batchCall(endpoint, wire, '/batches', { json }));
  } catch (error) {
    const path = `/files/${encodeURIComponent(fileId)}`;
    await batchSend(endpoint, wire, path, 'DELETE').catch((failed: unknown) => {
      const status = failed instanceof EndpointTrouble ? failed.status : null;
      log.warn('An uploaded batch file could not be deleted at the provider', {
        fileId: fileId.slice(0, 100),
        status,
      });
    });
    throw error;
  }
}

const RUNNING = new Set(['validating', 'in_progress', 'finalizing', 'cancelling']);

/**
 * completed is finished; failed, expired and cancelled are failed; a 404 is failed. Whatever the
 * status, the output and the error file are read when the batch names them: an expired batch
 * still holds the requests that finished.
 */
export async function openAiBatchResults(
  endpoint: ModelEndpoint,
  wire: BatchWire,
  id: string,
): Promise<BatchStatus> {
  const found = await batchCall(endpoint, wire, `/batches/${encodeURIComponent(id)}`);
  if (found === null) return { state: 'failed', results: [] };
  const batch = await batchObject(found);
  if (RUNNING.has(String(batch.status))) return { state: 'running', results: [] };
  const results: BatchItemResult[] = [];
  for (const fileId of [batch.output_file_id, batch.error_file_id]) {
    if (typeof fileId !== 'string' || fileId === '') continue;
    const file = await batchCall(endpoint, wire, `/files/${encodeURIComponent(fileId)}/content`);
    for (const line of jsonLines(file === null ? '' : await batchText(file))) {
      const customId = line.custom_id;
      const response = line.response as { status_code?: unknown; body?: unknown } | null;
      if (typeof customId !== 'string') continue;
      const status = Number(response?.status_code);
      if (status === 200) results.push(readResult(customId, wire, response?.body));
      else if (status === 400 || status === 413 || status === 422) {
        results.push({ customId, ok: false, errorKind: 'bad_request' });
      }
      // Any other line (expired, cancelled, 401, 429, 5xx) was not run: no result, it goes out again.
    }
  }
  return { state: batch.status === 'completed' ? 'finished' : 'failed', results };
}

/**
 * Asks the provider to stop a running batch: it is cancelling for up to 10 minutes, then cancelled,
 * with what finished in its output file. A batch it no longer knows (404), or one that can no longer
 * be cancelled (409: it ended), is left as it is.
 */
export async function cancelOpenAiBatch(
  endpoint: ModelEndpoint,
  wire: BatchWire,
  id: string,
): Promise<void> {
  try {
    await batchSend(endpoint, wire, `/batches/${encodeURIComponent(id)}/cancel`, 'POST');
  } catch (error) {
    if (!(error instanceof EndpointTrouble && error.status === 409)) throw error;
  }
}

/**
 * Deletes the input, output and error files of a batch that has ended, and answers true. False
 * while it still runs (cancelling too): nothing is deleted, and a later run asks again. A batch or
 * a file the provider no longer knows counts as deleted. The batch object itself has no delete
 * route; it holds ids and counts.
 */
export async function deleteOpenAiBatch(
  endpoint: ModelEndpoint,
  wire: BatchWire,
  id: string,
): Promise<boolean> {
  const found = await batchCall(endpoint, wire, `/batches/${encodeURIComponent(id)}`);
  if (found === null) return true;
  const batch = await batchObject(found);
  if (RUNNING.has(String(batch.status))) return false;
  for (const fileId of [batch.input_file_id, batch.output_file_id, batch.error_file_id]) {
    if (typeof fileId !== 'string' || fileId === '') continue;
    await batchSend(endpoint, wire, `/files/${encodeURIComponent(fileId)}`, 'DELETE');
  }
  return true;
}
