import { loadEnv } from '@onebrain/core';
import type { z } from 'zod';
import { requestOf } from '../../src/messages/summary-words.ts';
import { providerFor } from '../../src/models/provider.ts';
import { BOARD_MODEL } from './real-endpoints.ts';

/** The board's model, for the trials that ask it. `tokens`: what each kind of call took. */
export function realModel(key: string) {
  const env = loadEnv({ MODEL_ENDPOINTS: JSON.stringify([BOARD_MODEL]) });
  const endpoint = env.MODEL_ENDPOINTS[0] as (typeof env.MODEL_ENDPOINTS)[number];
  const provider = providerFor(endpoint, key);
  const tokens: string[] = [];
  /** Every content, 4 at once: a server's own calls may go through the same key. */
  async function answers<T>(
    asks: { name: string; system: string; schema: z.ZodType<T> },
    contents: string[],
  ): Promise<T[]> {
    const out: T[] = [];
    const spent = { in: 0, out: 0 };
    const next = contents.entries();
    const work = async () => {
      for (const [i, content] of next) {
        const { value, usage } = await provider.complete(requestOf(asks, content), asks.schema);
        out[i] = value;
        spent.in += usage.inputTokens;
        spent.out += usage.outputTokens;
      }
    };
    await Promise.all(Array.from({ length: 4 }, work));
    const each = (sum: number) => Math.round(sum / contents.length);
    tokens.push(`${asks.name}: ${each(spent.in)} tokens in, ${each(spent.out)} out`);
    return out;
  }
  return { answers, tokens };
}
