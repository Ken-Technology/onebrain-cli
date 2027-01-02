// The agents that load.ts makes up. To the server each is what a session of Claude Code with
// `onebrain mcp` beside it is (apps/cli/src/commands/mcp.ts and messages/line.ts): it sends with the
// tool `message` through /mcp, gets its messages down its open line, reads their `data:` and nothing
// else, confirms them, and says when it is idle. One in five was started by another one, and one in
// five has a sub-agent inside it. What comes is compared with what was sent, word for word.
import {
  type ClientRequest,
  type Agent as Connections,
  type IncomingMessage,
  request,
} from 'node:http';
import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';

/** The requests the API takes at once (API_MAX_IN_FLIGHT). */
const AT_ONCE = 16;
/** In milliseconds. Tests make them shorter. */
const WAITS = {
  /** How long after the last one was sent a message counts as lost. */
  lost: 10_000,
  /** How often `onebrain mcp` looks for what it still has to tell the server (WAITS in line.ts). */
  look: 10_000,
  /** How long after that a confirmation counts as never taken: the next look, and its request. */
  confirmed: 12_000,
};

export type Json = Record<string, unknown>;
export type Reply = { status: number; body: Json };
export type Call = (method: string, path: string, key: string, body?: Json) => Promise<Reply>;

/** Requests on connections that stay open. Status 0: no answer came. */
export function caller(url: string, connections: Connections): Call {
  const call: Call = (method, path, key, body) =>
    new Promise((resolve) => {
      const headers = {
        authorization: `Bearer ${key}`,
        'content-type': 'application/json',
        // What /mcp wants to see, as `onebrain mcp` sends it.
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': '2025-06-18',
      };
      const at = new URL(path.startsWith('/') ? path : `/v1/workspaces/kenso/${path}`, url);
      const sent = request(at, { method, agent: connections, headers }, (response) => {
        let text = '';
        response.setEncoding('utf8').on('data', (more: string) => {
          text += more;
        });
        response
          .on('error', () => resolve({ status: 0, body: {} }))
          .on('end', () => {
            const status = response.statusCode as number;
            resolve({ status, body: text.startsWith('{') ? JSON.parse(text) : {} });
          });
      });
      sent.setTimeout(30_000, () => sent.destroy());
      sent.on('error', (error: NodeJS.ErrnoException) => {
        // The server had just closed the connection it was given: not sent, so it is sent again.
        if (sent.reusedSocket && error.code === 'ECONNRESET')
          resolve(call(method, path, key, body));
        else resolve({ status: 0, body: {} });
      });
      sent.end(body && JSON.stringify(body));
    });
  return call;
}

/** The same, for what has to work: anything but a 2xx ends the run. */
export async function need(reply: Promise<Reply>, what: string): Promise<Json> {
  const { status, body } = await reply;
  if (status < 200 || status > 299) throw new Error(`${what} was refused (HTTP ${status})`);
  return body;
}

/** `work` for each, 16 at a time. */
export async function each<T>(
  items: T[],
  work: (item: T, i: number) => Promise<unknown>,
): Promise<void> {
  const left = items.entries();
  const one = async () => {
    for (const [i, item] of left) await work(item, i);
  };
  await Promise.all(Array.from({ length: AT_ONCE }, one));
}

const waitFor = async (ms: number, isSo: () => boolean): Promise<void> => {
  for (const end = performance.now() + ms; !isSo() && performance.now() < end; ) await sleep(2);
};

export type MadeUp = {
  key: string;
  /** The client's own id of its session. */
  session: string;
  /** And of the sub-agent inside it, '' for the session itself. */
  agent: string;
  address: string;
  /** The address of the session whose line brings its messages. */
  line: string;
};
type Kind = 'note' | 'question' | 'answer';
type Sent = {
  /** When it should have gone out. */
  due: number;
  from: MadeUp;
  to: MadeUp;
  kind: Kind;
  /** The name of the question it answers. */
  ref: string | null;
  text: string;
  /** The server said that it does not take it, so its sender knows. */
  refused: boolean;
  /** When it came, whole and to the right agent, and the id it had. */
  at: number | null;
  id: string | null;
};
/** The `data:` of one message, as far as the client reads it (Mail in mail.ts). */
type Mail = { id: string; to: string; agent: string; kind: string; show: string };

/** The name of a question or an answer, as the client reads it (answerTo in wake.ts). */
const refIn = (show: string, kind: Kind): string | null =>
  new RegExp(`^<onebrain-message from="[^"]*" ${kind}="([^"]+)"[^>]*>`).exec(show)?.[1] ?? null;

/** Whether what came down the line of `line` is what was sent, and for whom it was sent. */
function isAsSent(mail: Mail, sent: Sent, line: string): boolean {
  const { from, to, kind, ref, text } = sent;
  const isForIt = line === to.line && mail.to === to.address && mail.agent === to.agent;
  const isWhole = mail.show.includes(text) && mail.show.includes(from.address);
  const named = kind === 'note' || refIn(mail.show, kind);
  return (
    isForIt && isWhole && mail.kind === kind && (ref === null ? Boolean(named) : named === ref)
  );
}

const WORDS = `This is about as long as what one agent tells another. ${'I changed how a line is read, and your tests use it. '.repeat(3)}`;

/** `keys`: the keys of the machines the sessions are on. */
export function madeUpAgents(url: string, call: Call, keys: string[], waits = WAITS) {
  const all: MadeUp[] = [];
  const sent: Sent[] = [];
  /** The questions that came and have no answer yet. */
  const asked: { question: Sent; ref: string }[] = [];
  const count = {
    /** What came to another agent than it was for, in other words, or as a second message. */
    wrong: 0,
    /** The same message once more: the client drops it by its id. */
    twice: 0,
    /** Lines that ended in the middle. */
    ended: 0,
    questions: 0,
    answers: 0,
  };
  /** What the server did not take, by what it was and what it said: 0 is no answer at all. */
  const refused: Record<string, number> = {};
  const refuse = (what: string, why: number | string): void => {
    const said = why === 0 ? 'no answer' : typeof why === 'number' ? `HTTP ${why}` : why;
    refused[`${what} (${said})`] = (refused[`${what} (${said})`] ?? 0) + 1;
  };
  const lines: { request: ClientRequest; look: NodeJS.Timeout; waiting: Set<string> }[] = [];
  let sessions = 0;
  let turns = 0;
  let closing = false;

  const about = (session: string, state: string) => ({
    harness: 'claude-code',
    session,
    repo: 'acme-app',
    branch: 'main',
    task: 'Prices in EUR on the invoice page',
    private: false,
    state,
  });

  /** A session, or the sub-agent `agent` inside the session `of`. */
  async function register(parent?: string, of?: MadeUp): Promise<MadeUp> {
    const n = sessions;
    if (!of) sessions += 1;
    const { key, session } = of ?? { key: keys[n % keys.length] as string, session: `load-${n}` };
    const agent = of ? 'sub-1' : '';
    const input = {
      ...about(session, 'working'),
      ...(agent ? { agent } : {}),
      ...(parent ? { parent } : {}),
    };
    const card = await need(call('PUT', 'agent-sessions', key, input), 'A session');
    const address = card.address as string;
    return { key, session, agent, address, line: of?.address ?? address };
  }

  /** What the agent at the end of a line does with one `data:`. Answers the id to confirm. */
  function take(data: string, line: string): string | null {
    let mail: Mail;
    try {
      mail = JSON.parse(data) as Mail;
    } catch {
      count.wrong += 1;
      return null;
    }
    const message = sent[Number(/Message (\d+)\. /.exec(mail.show)?.[1])];
    if (!message || !isAsSent(mail, message, line)) count.wrong += 1;
    else if (message.at === null) {
      message.at = performance.now();
      message.id = mail.id;
      const ref = refIn(mail.show, 'question');
      if (message.kind === 'question' && ref) asked.push({ question: message, ref });
    } else if (message.id === mail.id) count.twice += 1;
    else count.wrong += 1; // the client knows it only by its id: the agent reads it twice
    return mail.id;
  }

  /** Opens the line of a session, and resolves once the server says that it is open. */
  const open = ({ key, address }: MadeUp): Promise<void> =>
    new Promise((resolve, reject) => {
      const waiting = new Set<string>();
      let busy = false;
      // One request at a time for what came meanwhile. A refused one waits for the next message or
      // the next look.
      const confirm = async () => {
        if (busy) return;
        busy = true;
        while (waiting.size > 0) {
          const ids = [...waiting].slice(0, 100);
          const body = { session: address, ids };
          const { status } = await call('POST', 'agent-messages/received', key, body);
          if (status !== 204) {
            refuse('confirmation', status);
            break;
          }
          for (const id of ids) waiting.delete(id);
        }
        busy = false;
      };
      const read = (response: IncomingMessage) => {
        if (response.statusCode !== 200) {
          reject(new Error(`A line was refused (HTTP ${response.statusCode})`));
        }
        let rest = '';
        response.setEncoding('utf8').on('data', (more: string) => {
          const parts = (rest + more).split('\n');
          rest = parts.pop() as string;
          for (const part of parts) {
            if (part.startsWith(': open')) resolve();
            if (!part.startsWith('data:')) continue;
            const id = take(part.slice(5), address);
            if (id === null) continue;
            waiting.add(id);
            void confirm();
          }
        });
        response
          .on('error', () => {})
          .on('close', () => {
            if (!closing) count.ended += 1;
          });
      };
      const path = `/v1/workspaces/kenso/agent-messages/line?session=${address}`;
      const headers = { authorization: `Bearer ${key}` };
      const line = request(new URL(path, url), { agent: false, headers }, read);
      line.on('error', reject).end();
      lines.push({ request: line, look: setInterval(confirm, waits.look), waiting });
    });

  async function send(
    due: number,
    [from, to]: readonly [MadeUp, MadeUp],
    kind: Kind = 'note',
    ref: string | null = null,
  ): Promise<Sent> {
    const text = `Message ${sent.length}. ${WORDS}`;
    const message: Sent = { due, from, to, kind, ref, text, refused: false, at: null, id: null };
    sent.push(message);
    const { status, body } = await call('POST', '/mcp', from.key, {
      jsonrpc: '2.0',
      id: sent.length,
      method: 'tools/call',
      params: {
        name: 'message',
        arguments: {
          text,
          from: from.address,
          ...(ref === null ? { to: to.address } : { reply_to: ref }),
          ...(kind === 'question' ? { needs_reply: true } : {}),
        },
      },
    });
    const result = body.result as { isError?: boolean; content: { text: string }[] } | undefined;
    if (status === 200 && result && !result.isError) return message;
    const said = /"code":"(\w+)"/.exec(result?.content[0]?.text ?? '')?.[1];
    refuse('message', said ?? (status === 200 ? 'no result' : status));
    // Without an answer nobody knows whether the server has it, so it counts as lost.
    message.refused = status !== 0;
    return message;
  }

  const some = () => all[Math.floor(Math.random() * all.length)] as MadeUp;
  const unconfirmed = () => lines.reduce((sum, { waiting }) => sum + waiting.size, 0);
  return {
    count,
    refused,
    refuse,
    /** All that were sent, in their order. */
    sent,
    send,
    unconfirmed,
    /** A session with its line, that no other message goes to than those `send` is given. */
    alone: async (): Promise<MadeUp> => {
      const one = await register();
      await open(one);
      return one;
    },
    /** `many` sessions with their lines, and the sub-agents of some, for `message` and `turn`. */
    start: async (many: number): Promise<void> => {
      const add = async (i: number) => {
        const one = await register(i % 5 === 1 ? all.at(-1)?.line : undefined);
        await open(one);
        all.push(one);
        if (i % 5 === 2) all.push(await register(undefined, one));
      };
      await add(0); // so that there is an orchestrator for the next ones
      await each(Array.from({ length: many - 1 }), (_, i) => add(i + 1));
    },
    /**
     * A message from one of them to another. One in ten is a question, and the next one after five
     * more answers it: with a server so slow that it is not there yet, a later one does.
     */
    message: async (due: number): Promise<void> => {
      const turn = turns % 10;
      turns += 1;
      const answered = turn >= 5 ? asked.shift() : undefined;
      if (answered) {
        const { question, ref } = answered;
        count.answers += 1;
        await send(due, [question.to, question.from], 'answer', ref);
        return;
      }
      const from = some();
      let to = some();
      while (to === from) to = some();
      if (turn === 0) count.questions += 1;
      await send(due, [from, to], turn === 0 ? 'question' : 'note');
    },
    /** One of them says that it is idle, or works again. Answers whether the server took it. */
    turn: async (): Promise<boolean> => {
      const { key, session } = some();
      const input = about(session, Math.random() < 0.5 ? 'idle' : 'working');
      const { status } = await call('PUT', 'agent-sessions', key, input);
      if (status !== 200) refuse('state', status);
      return status === 200;
    },
    /** Until each message came and is confirmed. One that takes longer is lost, or never will be. */
    settle: async (): Promise<void> => {
      await waitFor(waits.lost, () => sent.every(({ refused, at }) => refused || at !== null));
      await waitFor(waits.confirmed, () => unconfirmed() === 0);
    },
    close: (): void => {
      closing = true;
      for (const { request, look } of lines) {
        clearInterval(look);
        request.destroy();
      }
    },
  };
}
export type Agents = ReturnType<typeof madeUpAgents>;

/** From when each was due to its arrival, Infinity for one that never came. Without the refused. */
export const timesOf = (sent: Sent[]): number[] =>
  sent
    .filter(({ refused }) => !refused)
    .map(({ due, at }) => (at === null ? Number.POSITIVE_INFINITY : at - due));
