// DEV-32620: what the access rules eval really asks: the models it is told to measure, 20 texts a
// call and a few calls at a time, with a rule named by the number it has in the set. And the command:
// the part of the set it is told to run, and what it exits with.
import type { ModelEndpoint, ModelProvider } from '@onebrain/core';
import { loadEnv } from '@onebrain/core';
import { afterEach, expect, it, vi } from 'vitest';
import { main, readSet, runSet, SETS, setFile } from '../../../../scripts/eval/access-rules.ts';
import { answer, entry } from './check-fixture.ts';

const one = (name: string) => ({
  name,
  url: 'https://models.example.com/v1',
  shape: 'openai',
  model: 'm',
  keyEnv: 'ACCESS_EVAL_KEY',
  batch: 'none',
  prices: { input: 1, cachedInput: 1, output: 1 },
});

const settings = {
  MODEL_ENDPOINTS: JSON.stringify(['set', 'measured', 'second'].map(one)),
  MODEL_DEFAULT: 'set',
  MODEL_ACCESS_RULES: 'set',
};

const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));

/** 95 memories under the second of two rules, asked with these entries, in a server that names another. */
async function evalWith(...names: [string, ...string[]]) {
  vi.stubEnv('ACCESS_EVAL_KEY', 'k');
  const env = loadEnv(settings);
  const asked = new Set<string>();
  const sizes: number[] = [];
  let [out, most] = [0, 0];
  const provider = (endpoint: ModelEndpoint): ModelProvider =>
    ({
      complete: async (request: { system: string; messages: { content: string }[] }) => {
        const list = [...request.system.matchAll(/^\d+\. (Rule \d)$/gm)].map((match) => match[1]);
        asked.add(`${endpoint.name}: ${list}`);
        out += 1;
        most = Math.max(most, out);
        // The first calls wait for each other: on a busy machine 20 ms were over before the third began.
        for (let waited = 0; most < 3 && waited < 10_000; waited += 5) await pause(5);
        await pause(20);
        out -= 1;
        const texts = request.messages[0]?.content.match(/<text n=/g)?.length ?? 0;
        sizes.push(texts);
        const about = list.includes('Rule 2') ? [list.indexOf('Rule 2') + 1] : [];
        const said = answer(...Array.from({ length: texts }, (_, i) => entry(i + 1, about)));
        const usage = { inputTokens: 1, cachedTokens: 0, outputTokens: 1 };
        return { value: (said as { answer: unknown }).answer, usage, model: 'm' };
      },
    }) as unknown as ModelProvider;
  const rules = [1, 2].map((rule) => ({ rule, kind: 'k', sentence: `Rule ${rule}` }));
  const memories = Array.from({ length: 95 }, (_, i) => ({
    id: `${i}`,
    rules: [2],
    text: `t${i}`,
  }));
  const entries = names.map((name) => env.MODEL_ENDPOINTS.find((entry) => entry.name === name));
  const measured = entries as [ModelEndpoint, ...ModelEndpoint[]];
  const [run] = await runSet(env, measured, { rules, memories }, 1, provider);
  return { run, asked: [...asked].sort(), most, sizes: sizes.sort((a, b) => b - a) };
}
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it('asks the entry it was given, whatever the setting names, at most 3 calls at once', async () => {
  const { run, asked, most, sizes } = await evalWith('measured');
  expect(asked).toEqual(['measured: Rule 1', 'measured: Rule 2']);
  expect(most).toBe(3);
  expect(run).toMatchObject({ hidden: 1, misses: [], tally: { calls: 10 } }); // 5 batches, two halves
  expect(run?.tally.batches).toHaveLength(5);
  expect(sizes).toEqual([...Array(8).fill(20), 15, 15]); // 20 texts a call, and what is left
}, 60_000);

it('asks two entries about every rule each, still at most 3 calls at once', async () => {
  const { run, asked, most } = await evalWith('measured', 'second');
  expect(asked).toEqual(['measured: Rule 1,Rule 2', 'second: Rule 1,Rule 2']);
  expect(most).toBe(3);
  expect(run).toMatchObject({ hidden: 1, misses: [], tally: { calls: 10 } });
}, 60_000);

const first = readSet(setFile(SETS[0]));
/** The command over the first set, with a model that names what the labels say, or never a rule. */
async function command(argv: string[], knows: boolean) {
  vi.stubEnv('ACCESS_EVAL_KEY', 'k');
  const printed: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((line) => void printed.push(String(line)));
  const asked = new Set<string>();
  const provider = (): ModelProvider =>
    ({
      complete: async (request: { system: string; messages: { content: string }[] }) => {
        const shown = [...request.system.matchAll(/^\d+\. (.+)$/gm)].map((match) => match[1]);
        const list = shown.map((text) => first.rules.find((rule) => rule.sentence === text)?.rule);
        const sent = (request.messages[0]?.content ?? '').split('<text n=').slice(1);
        const texts = sent.map((text) => text.replaceAll('&lt;', '<')); // as the prompt seals one
        const answers = texts.map((text, i) => {
          const memory = first.memories.find((one) => text.includes(`\n${one.text}\n`));
          if (!memory) throw new Error('A text that is not in the set');
          asked.add(memory.id);
          const about = list.flatMap((rule, at) =>
            knows && rule !== undefined && memory.rules.includes(rule) ? [at + 1] : [],
          );
          return entry(i + 1, about);
        });
        const usage = { inputTokens: 1, cachedTokens: 0, outputTokens: 1 };
        return { value: { answers }, usage, model: 'm' };
      },
    }) as unknown as ModelProvider;
  const code = await main(['--model', 'measured', ...argv], settings, provider);
  return { code, asked: [...asked].sort(), last: printed.at(-1)?.trim() };
}
const ids = (fits: (held: boolean) => boolean) =>
  first.memories
    .filter(({ held }) => fits(held === true))
    .map(({ id }) => id)
    .sort();

it('asks about the held-back memories alone with --part held, and exits 0 at both bars', async () => {
  const { code, asked, last } = await command(['--part', 'held'], true);
  expect(asked).toEqual(ids((held) => held));
  expect([code, last]).toEqual([0, 'Worst run: 1, hidden 100.0%, open 100.0%: pass']);
}, 60_000);

it('leaves them out with --part tune, and exits 1 under a bar', async () => {
  const { code, asked, last } = await command(['--part', 'tune'], false);
  expect(asked).toEqual(ids((held) => !held));
  expect(code).toBe(1);
  expect(last).toMatch(/: fail$/);
}, 60_000);
