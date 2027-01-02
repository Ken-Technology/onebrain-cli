// The model of 100-memory-only.test.ts: one server that answers each question by rules, never by the
// order of the calls, as the CLI's senders and the jobs ask in any order. It also embeds, so that a
// question lies near its answer as with a real embedder.
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { RECALL_BARS } from '@onebrain/domain';

/** Something a session may teach: the person's own words, and the memory the model makes of them. */
export type Fact = { said: string; memory: string };
/** What the model takes a rule to be about: the rule is known by a word of its sentence. */
export type Matter = { rule: RegExp; covers: RegExp };
/** What a call costs is the test's to say: a session that holds these words is a dear one. */
export type Dear = { words: string; tokens: number };

export const MODEL_PRICES = { input: 1, cachedInput: 1, output: 1 };
const DIMENSIONS = 1024;
const EMBEDDER = 'by-rule';
/** The model a new server embeds with. */
const DEFAULT_EMBEDDER = 'qwen3-embedding-0.6b-int8';

/** Words that say nothing about the subject, and those that mean the same to an embedder. */
const EMPTY = new Set(
  'a an and are at by do does each for from go in is it of on only out the to we when which'.split(
    ' ',
  ),
);
const SAME: Record<string, string> = { eur: 'currency', usd: 'currency' };
/** When something holds says little about its subject. */
const WHEN = /^(?:\d.*|january|march|may|month|tuesday|year)$/;

/** A direction of its own for each word, and a text is the sum of its words. */
function vectorOf(text: string): number[] {
  const words = (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])
    .filter((word) => !EMPTY.has(word))
    .map((word) => SAME[word] ?? word.replace(/(?:ed|es|ing|e|s)$/, ''));
  const sum = new Array<number>(DIMENSIONS).fill(0);
  for (const word of new Set(words)) {
    const weight = WHEN.test(word) ? 0.2 : 1;
    let block = createHash('sha256').update(word).digest();
    for (let i = 0; i < DIMENSIONS; i += 1) {
      if (i > 0 && i % 32 === 0) block = createHash('sha256').update(block).digest();
      sum[i] = (sum[i] as number) + (weight * ((block[i % 32] as number) - 127.5)) / 127.5;
    }
  }
  const length = Math.hypot(...sum) || 1;
  return sum.map((value) => value / length);
}

const CURRENCY = /\b(?:EUR|USD)\b/;
/** Two memories about what Acme pays in cannot both hold; anything else is another matter. */
const invoices = (text: string) => /invoice/i.test(text) && CURRENCY.exec(text)?.[0];

/** `unsure`: the texts of which the model cannot tell what they are about. */
export async function startRuleModel(facts: Fact[], matters: Matter[], dear: Dear, unsure: RegExp) {
  const asked: Record<string, number> = {};
  const answers: Record<string, (system: string, user: string) => unknown> = {
    extract_answer: (_system, user) => ({
      items: facts
        .filter(({ said }) => user.includes(said))
        .map(({ said, memory }) => ({ text: memory, quote: said, kind: 'fact' })),
    }),
    merge_answer: (_system, user) => {
      const [statement = '', stored = ''] = user.split('<stored_memories>');
      const memories = [...stored.matchAll(/<memory id="([^"]+)">\n([\s\S]*?)\n<\/memory>/g)];
      const [, text = ''] =
        /<new_statement[^>]*>\n([\s\S]*?)\n<\/new_statement>/.exec(statement) ?? [];
      const same = memories.find(([, , memory]) => memory === text);
      if (same) return { decision: 'same', memoryId: same[1] };
      const other = memories.find(
        ([, , memory = '']) =>
          invoices(text) && invoices(memory) && invoices(text) !== invoices(memory),
      );
      return other
        ? { decision: 'corrects', memoryId: other[1] }
        : { decision: 'different', memoryId: null };
    },
    access_answer: (system, user) => {
      const rules = [
        ...system.slice(system.lastIndexOf('The rules:')).matchAll(/^(\d+)\. (.+)$/gm),
      ];
      return {
        answers: [...user.matchAll(/<text n="(\d+)">\n([\s\S]*?)\n<\/text>/g)].map(
          ([, n, text = '']) => ({
            n: Number(n),
            why: '',
            rules: rules
              .filter(([, , sentence = '']) =>
                matters.some(({ rule, covers }) => rule.test(sentence) && covers.test(text)),
              )
              .map(([, number]) => Number(number)),
            unsure: unsure.test(text),
          }),
        ),
      };
    },
  };

  const server = createServer(async (request, response) => {
    let raw = '';
    for await (const chunk of request.setEncoding('utf8')) raw += chunk;
    const say = (status: number, body: unknown) => {
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(body));
    };
    const body = JSON.parse(raw || '{}');
    if (request.url?.endsWith('/embeddings')) {
      const input = [body.input].flat() as string[];
      say(200, { data: input.map((text, index) => ({ index, embedding: vectorOf(text) })) });
      return;
    }
    const name: string = body.response_format?.json_schema?.name ?? 'none';
    asked[name] = (asked[name] ?? 0) + 1;
    const answer = answers[name];
    // Nothing else is asked for in the promise. A 400 costs nothing, and `asked` says what it was.
    if (!answer) return say(400, { error: { message: `no rule for ${name}` } });
    const of = (role: string): string =>
      body.messages.find((message: { role: string }) => message.role === role)?.content ?? '';
    const user = of('user');
    say(200, {
      choices: [
        {
          finish_reason: 'stop',
          message: { role: 'assistant', content: JSON.stringify(answer(of('system'), user)) },
        },
      ],
      usage: { prompt_tokens: user.includes(dear.words) ? dear.tokens : 10, completion_tokens: 1 },
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const embeddings = `${url}/v1`;
  const modelId = `${EMBEDDER}@${embeddings.replace('http://', '')}`;
  // Recall holds this embedder to what it holds the default one to. For a model it has no numbers of
  // it wants two words shared, and "When do we deploy?" has one.
  Object.assign(RECALL_BARS, { [modelId]: RECALL_BARS[DEFAULT_EMBEDDER] });
  return {
    /** How often each kind of answer was asked for. */
    asked,
    /** What a server that uses this model has in its environment: two judges. */
    env: {
      MODEL_ENDPOINTS: JSON.stringify(
        ['reads', 'judge-a', 'judge-b'].map((name) => ({
          name,
          url: `${url}/${name}/v1`,
          shape: 'openai',
          model: name,
          keyEnv: 'FAKE_MODEL_KEY', // startStack() makes one up
          batch: 'none',
          prices: MODEL_PRICES,
        })),
      ),
      MODEL_DEFAULT: 'reads',
      MODEL_ACCESS_RULES: 'judge-a,judge-b',
      MODEL_ALLOW_PRIVATE: 'true',
      EMBEDDINGS: 'remote',
      EMBEDDINGS_REMOTE_URL: embeddings,
      EMBEDDINGS_REMOTE_MODEL: EMBEDDER,
      EMBEDDINGS_ALLOW_PRIVATE: 'true',
    },
    /** The API's side of the same embedder, which it reaches through the worker on a server. */
    embed: async (text: string) => ({
      embedding: vectorOf(text),
      modelId,
    }),
    stop: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
export type RuleModel = Awaited<ReturnType<typeof startRuleModel>>;
