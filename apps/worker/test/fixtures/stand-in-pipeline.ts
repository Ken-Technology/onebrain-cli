import { fakeEmbedding } from '../../src/embed.ts';

// A stand-in for @huggingface/transformers, which a test names as the module the embedding
// thread loads (vi.mock does not reach into a thread). No model and no download: the vector is
// fakeEmbedding of the input the thread got. What the thread asked of it goes out on a
// BroadcastChannel, which a test in the same process listens to.
export const CHANNEL = 'onebrain-embed-stand-in';
const channel = new BroadcastChannel(CHANNEL);

export async function pipeline(task: string, model: string, options: unknown) {
  channel.postMessage({ task, model, options });
  const extract = async (input: string, run: unknown) => {
    channel.postMessage({ input, run });
    // A text ending in [exit] ends the thread, one ending in [throw] fails only itself.
    if (input.endsWith('[exit]')) process.exit(7);
    if (input.endsWith('[throw]')) throw new Error('the stand-in refused');
    // Long enough that a test can queue texts behind one in flight.
    await new Promise((resolve) => setTimeout(resolve, 20));
    return { data: Float32Array.from(fakeEmbedding(input)) };
  };
  // A token is a character here.
  const tokenizer = {
    encode: (text: string) => {
      channel.postMessage({ counted: text });
      return Array.from(text, (char) => char.charCodeAt(0));
    },
    decode: (ids: number[]) => String.fromCharCode(...ids),
  };
  return Object.assign(extract, { tokenizer });
}
