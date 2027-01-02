import type { BatchItemResult, BatchJob, BatchStatus, ModelEndpoint } from '@onebrain/core';
import {
  type BatchWire,
  batchCall,
  batchObject,
  batchSend,
  batchText,
  createdBatchId,
  jsonLines,
  readResult,
} from './batch-openai.ts';

// A request Anthropic refused as it stands: the same request fails the same way again.
const REFUSED = new Set(['invalid_request_error', 'request_too_large']);

/**
 * One call: every job as { custom_id, params }, params being the direct call's body. A create that
 * may have been taken with no id read carries usage (createdBatchId).
 */
export async function submitAnthropicBatch(
  endpoint: ModelEndpoint,
  wire: BatchWire,
  jobs: BatchJob[],
): Promise<string> {
  const requests = jobs.map((job) => ({ custom_id: job.customId, params: wire.body(job.request) }));
  const json = { requests };
  return createdBatchId(jobs, () => batchCall(endpoint, wire, '/messages/batches', { json }));
}

/**
 * Running until processing_status is ended. Then a succeeded line is an answer, an errored line
 * of a refused request is a bad request, and any other line (another error, canceled, expired)
 * was not run: no result. A batch that ended with no result at all, or a 404, is failed.
 */
export async function anthropicBatchResults(
  endpoint: ModelEndpoint,
  wire: BatchWire,
  id: string,
): Promise<BatchStatus> {
  const path = `/messages/batches/${encodeURIComponent(id)}`;
  const found = await batchCall(endpoint, wire, path);
  if (found === null) return { state: 'failed', results: [] };
  const batch = await batchObject(found);
  if (batch.processing_status !== 'ended') return { state: 'running', results: [] };
  const file = await batchCall(endpoint, wire, `${path}/results`);
  const results: BatchItemResult[] = [];
  for (const line of jsonLines(file === null ? '' : await batchText(file))) {
    const customId = line.custom_id;
    const result = line.result as
      | { type?: unknown; message?: unknown; error?: { error?: { type?: unknown } } }
      | undefined;
    if (typeof customId !== 'string') continue;
    if (result?.type === 'succeeded') results.push(readResult(customId, wire, result.message));
    else if (result?.type === 'errored' && REFUSED.has(String(result.error?.error?.type))) {
      results.push({ customId, ok: false, errorKind: 'bad_request' });
    }
  }
  return { state: results.length > 0 ? 'finished' : 'failed', results };
}

/**
 * Asks Anthropic to stop a running batch: it is canceling until the requests in progress end, then
 * ended, with what finished in its results. A batch it no longer knows (404) is left as it is.
 */
export async function cancelAnthropicBatch(
  endpoint: ModelEndpoint,
  wire: BatchWire,
  id: string,
): Promise<void> {
  await batchSend(endpoint, wire, `/messages/batches/${encodeURIComponent(id)}/cancel`, 'POST');
}

/**
 * Deletes a batch whose processing ended, with its results, and answers true. False while it still
 * runs (canceling too): Anthropic deletes only an ended batch, so a later run asks again. A batch
 * it no longer knows counts as deleted.
 */
export async function deleteAnthropicBatch(
  endpoint: ModelEndpoint,
  wire: BatchWire,
  id: string,
): Promise<boolean> {
  const path = `/messages/batches/${encodeURIComponent(id)}`;
  const found = await batchCall(endpoint, wire, path);
  if (found === null) return true;
  if ((await batchObject(found)).processing_status !== 'ended') return false;
  await batchSend(endpoint, wire, path, 'DELETE');
  return true;
}
