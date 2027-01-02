import { parentPort, workerData } from 'node:worker_threads';

/** What localEmbedder (embed.ts) starts the thread with: the package to load the model from. */
export type ThreadData = { module: string; model: string; threads?: number; maxTokens?: number };
/** One text to embed, and the reply under the same id: its vector, or why not. */
export type Request = { id: number; input: string };
export type Reply = { id: number; vector: number[] } | { id: number; error: string } | 'loaded';

type Transformers = typeof import('@huggingface/transformers');

// The thread localEmbedder keeps for the life of the worker: it loads the model once, says
// 'loaded', then embeds one text per message. onnxruntime-node's run is a synchronous native
// call of about 170 ms a text, and here it holds this thread instead of the worker's event loop.
// `module` is the package, or a test's stand-in for it: vi.mock does not reach into a thread.
const { module, model, threads, maxTokens } = workerData as ThreadData;
const port = parentPort;
if (!port) throw new Error('embed-thread.ts runs as a worker thread only');

const extractor = import(module).then(({ pipeline }: Transformers) =>
  pipeline('feature-extraction', model, {
    dtype: 'q8',
    ...(threads ? { session_options: { intraOpNumThreads: threads } } : {}),
  }),
);
// A load that fails is left unhandled here, which ends the thread with its error: the worker
// rejects what waits and starts a new thread on the next call.
void extractor.then(() => port.postMessage('loaded' satisfies Reply));

type Tokenizer = Awaited<typeof extractor>['tokenizer'];
/** The start of the text that fits in `maxTokens`, with room for the end token the tokenizer adds. */
function startOf(input: string, tokenizer: Tokenizer): string {
  if (!maxTokens) return input;
  const ids = tokenizer.encode(input, { add_special_tokens: false });
  if (ids.length < maxTokens) return input;
  return tokenizer.decode(ids.slice(0, maxTokens - 1), { clean_up_tokenization_spaces: false });
}

port.on('message', async ({ id, input }: Request) => {
  let reply: Reply;
  try {
    const extract = await extractor;
    const text = startOf(input, extract.tokenizer);
    const output = await extract(text, { pooling: 'last_token', normalize: true });
    reply = { id, vector: Array.from(output.data as Float32Array) };
  } catch (error) {
    reply = { id, error: error instanceof Error ? error.message : String(error) };
  }
  port.postMessage(reply);
});
