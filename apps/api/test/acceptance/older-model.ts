// The model of the tests of the older messages (99-access-rule-older*.test.ts): no paid call, it answers from the
// words of a text.
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Json } from './helpers.ts';

/** In every message that the rule about pay covers, in those of the second rule, and in every other one. */
export const PAY = 'kestrel';
export const MOVE = 'ocelot';
export const PLAIN = 'invoice';
/** In a message that nobody can tell about. */
export const UNSURE = 'heron';

/**
 * A model that knows two matters by a word in the text itself: what its reader knew before stands in the known
 * block, and is judged as a message of its own. Of a text with the fourth word it cannot tell. A summary it
 * writes names the matters it read about.
 */
export async function startModel() {
  const state = {
    /** The texts of every call about access rules, in order. */
    calls: [] as string[][],
    /** Runs before a call is answered. */
    before: async (_call: number): Promise<void> => {},
  };
  const matters = [
    { rule: /paid/, covers: PAY },
    { rule: /move/, covers: MOVE },
  ];
  const about = (user: string) =>
    [PAY, MOVE, UNSURE, PLAIN].filter((word) => user.includes(word)).join(' and ') || 'nothing';
  const answers: Record<string, (system: string, user: string) => unknown> = {
    access_answer: (system, user) => {
      const rules = [
        ...system.slice(system.lastIndexOf('The rules:')).matchAll(/^(\d+)\. (.+)$/gm),
      ];
      const texts = [
        ...user.matchAll(
          /<text n="(\d+)">\n(?:<known>\n[\s\S]*?\n<\/known>\n)?([\s\S]*?)\n<\/text>/g,
        ),
      ];
      state.calls.push(texts.map(([, , text = '']) => text));
      return {
        answers: texts.map(([, n, text = '']) => ({
          n: Number(n),
          why: '',
          rules: rules
            .filter(([, , sentence = '']) =>
              matters.some(({ rule, covers }) => rule.test(sentence) && text.includes(covers)),
            )
            .map(([, number]) => Number(number)),
          unsure: text.includes(UNSURE),
        })),
      };
    },
    talk_summary: (_system, user) => ({
      title: `They agreed on the ${about(user)}`,
      detail: null,
      state: 'settled',
      messages: [],
      unanswered: [],
      question: null,
      options: [],
    }),
    board_brief: (_system, user) => ({ text: `The agents wrote about the ${about(user)}.` }),
    job_summary: (_system, user) => ({
      label: 'Office',
      title: `Works on the ${about(user)}`,
      now: 'Reading along',
      summary: `It wrote about the ${about(user)}.`,
    }),
  };
  const server = createServer(async (request, response) => {
    let raw = '';
    for await (const chunk of request.setEncoding('utf8')) raw += chunk;
    const body = JSON.parse(raw || '{}');
    const name: string = body.response_format?.json_schema?.name ?? 'none';
    const of = (role: string): string =>
      body.messages.find((message: Json) => message.role === role)?.content ?? '';
    const said = answers[name]?.(of('system'), of('user'));
    if (name === 'access_answer') await state.before(state.calls.length);
    response.writeHead(said ? 200 : 400, { 'content-type': 'application/json' });
    response.end(
      JSON.stringify(
        said
          ? {
              choices: [
                {
                  finish_reason: 'stop',
                  message: { role: 'assistant', content: JSON.stringify(said) },
                },
              ],
              usage: { prompt_tokens: 10, completion_tokens: 1 },
            }
          : { error: { message: `no answer for ${name}` } },
      ),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  const prices = { input: 1, cachedInput: 1, output: 1 };
  const endpoint = { name: 'office', url, shape: 'openai', model: 'office', batch: 'none', prices };
  return {
    state,
    env: {
      MODEL_ENDPOINTS: JSON.stringify([{ ...endpoint, keyEnv: 'FAKE_MODEL_KEY' }]),
      MODEL_DEFAULT: 'office',
      MODEL_ALLOW_PRIVATE: 'true',
    },
    stop: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}
