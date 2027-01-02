import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createOneBrainClient } from '@useonebrain/sdk';
import { setMark } from '../src/capture/private.ts';
import type { Io } from '../src/client.ts';
import agents from '../src/commands/agents.ts';
import { main } from '../src/main.ts';
import { type FakeReply, fakeFetch, testIo } from './helpers.ts';

export const CHAT = '261230-k3f9qa';
export const CHILD = '261230-m7pq2w';
export const CLEAR = '\x1b[2J'; // what empties a terminal

type Body = Record<string, unknown>;
/** What the server answers: an object is its answer, a list one for each call and the last one again. */
export type Answers = Record<
  string,
  Body | FakeReply[] | ((body: Body) => FakeReply | Promise<FakeReply>)
>;

export const ok = (body: Body): FakeReply => ({ body: { v: 1, ...body } });
export const refused = (status: number, code: string, message = 'No.', more: Body = {}) => ({
  status,
  body: { error: { code, message, ...more } },
});
/** The connection ends before an answer. */
export const cut = (): never => {
  throw new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } });
};

/** The connection stays open and nothing comes. */
export const hang = (): Promise<never> => new Promise(() => {});

/** Runs `onebrain agents ...` against a server that has only these operations. */
export async function run(
  args: string[],
  answers: Answers = {},
  options: {
    stdin?: string;
    workspace?: string;
    never?: boolean;
    /** Files in the folder it runs in, by their names. */
    files?: Record<string, string | Buffer>;
    /** What else the test puts there, before the command runs. */
    before?: (io: Io) => void;
  } = {},
) {
  const asked: [op: string, body: Body][] = [];
  const routes = Object.fromEntries(
    Object.entries(answers).map(([op, answer]) => {
      let turn = 0;
      return [
        `POST /v1/workspaces/kenso/coding-agents/${op}`,
        ({ body }: { body: unknown }): FakeReply | Promise<FakeReply> => {
          asked.push([op, body as Body]);
          if (typeof answer === 'function') return answer(body as Body);
          if (!Array.isArray(answer)) return ok(answer);
          return answer[Math.min(turn++, answer.length - 1)] as FakeReply;
        },
      ];
    }),
  );
  const answer = fakeFetch(routes);
  // Ends with its signal, as a real one does.
  const cuttable = ((input: Request) =>
    new Promise((done, cut) => {
      input.signal.addEventListener('abort', () => cut(input.signal.reason));
      answer(input).then(done, cut);
    })) as typeof fetch;
  const api = createOneBrainClient({ baseUrl: 'http://brain.test', token: 't', fetch: cuttable });
  const t = testIo({ api, stdin: options.stdin ?? null });
  for (const [name, content] of Object.entries(options.files ?? {})) {
    writeFileSync(join(t.io.cwd, name), content);
  }
  options.before?.(t.io);
  if (options.never) setMark(t.home, t.io.cwd, 'never');
  const io = { ...t.io, workspace: options.workspace ?? null };
  const code = await main(['agents', ...args], io, [agents]);
  return { code, out: t.stdout(), err: t.stderr(), asked };
}
