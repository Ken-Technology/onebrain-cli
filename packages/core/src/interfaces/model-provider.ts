import type { z } from 'zod';

/** One entry of the operator's MODEL_ENDPOINTS. It never holds a key: keyEnv names where the server's key is. */
export type ModelEndpoint = {
  name: string;
  url: string; // base URL, e.g. https://models.example.com/v1
  shape: 'openai' | 'anthropic';
  model: string;
  keyEnv?: string; // name of the environment variable holding the server's key
  headers?: Record<string, string>; // sent on every request
  body?: Record<string, unknown>; // merged into every request body (service tier, reasoning off)
  strict?: boolean; // default true: ask for strict structured output
  timeoutMs?: number; // how long a call to it may take; default the loop's callTimeoutMs (60 seconds)
  batch: 'openai' | 'anthropic' | 'none';
  // USD per 1M tokens; batchFactor default 1
  prices: { input: number; cachedInput: number; output: number; batchFactor?: number };
  // The recorded calibration of this endpoint as a verifier; left out when none was measured.
  verifier?: { precision: number; items: number; measuredAt: string };
};

export type ModelRequest = {
  system?: string;
  messages: { role: 'user' | 'assistant'; content: string }[];
  maxTokens?: number; // default 2_000
  temperature?: number; // left out: the endpoint's own default
  schemaName: string; // [a-z_]{1,40}
  jsonSchema: Record<string, unknown>; // what the provider is asked for; made with z.toJSONSchema
};
export type ModelUsage = { inputTokens: number; cachedTokens: number; outputTokens: number };
export type ModelAnswer<T> = { value: T; usage: ModelUsage; model: string };
export type BatchJob = { customId: string; request: ModelRequest };
export type BatchItemResult =
  | { customId: string; ok: true; text: string; usage: ModelUsage }
  | { customId: string; ok: false; errorKind: string; usage?: ModelUsage };
export type BatchStatus = { state: 'running' | 'finished' | 'failed'; results: BatchItemResult[] };

/**
 * A language model behind one endpoint. `complete` returns the answer parsed and checked against
 * `schema`, or throws: EndpointTrouble when the endpoint could not be used, BadAnswer when what it
 * said cannot be used (packages/domain/src/models/errors.ts). Embeddings have their own Embedder.
 */
export interface ModelProvider {
  readonly capabilities: { strictSchema: boolean; batch: boolean };
  complete<T>(request: ModelRequest, schema: z.ZodType<T>): Promise<ModelAnswer<T>>;
  /** Returns the provider's batch id. */
  submitBatch(jobs: BatchJob[]): Promise<string>;
  batchResults(id: string): Promise<BatchStatus>;
  /** Asks the provider to stop a running batch. Left out: the provider cannot cancel one. */
  cancelBatch?(id: string): Promise<void>;
  /**
   * Deletes what the provider holds for a batch that has ended (its files, or the batch with its
   * results): true when nothing is left, false while the batch still runs. Left out: it holds nothing.
   */
  deleteBatch?(id: string): Promise<boolean>;
}
