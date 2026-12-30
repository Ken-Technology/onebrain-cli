import {
  ANSWER_MS,
  ApiError,
  CliError,
  type Io,
  NoAnswer,
  noAnswer,
  unwrap,
} from '../../client.ts';
import { agentsClient } from './key.ts';
import { clean, type Obj } from './print.ts';

/** One call of an operation, by its name. The refusals are the server's own words. */
export type Ask = (op: string, body: Obj, signal?: AbortSignal) => Promise<Obj>;

const ANY = '/v1/workspaces/{workspace}/coding-agents/options';
/** The id of a chat of the coding agents. One of them that runs this has its own in OB_CHAT. */
const CHAT = /^\d{6}-[a-km-np-z2-9]{6}$/;

/** What an agent does here is written down as that chat's. */
export function chatHeader({ env }: Io): Record<string, string> {
  const chat = env.OB_CHAT ?? '';
  return CHAT.test(chat) ? { 'X-OneBrain-Agent-Chat': chat } : {};
}

export async function asking(io: Io): Promise<Ask> {
  const { api, workspace } = await agentsClient(io);
  const headers = chatHeader(io);
  return async (op, body, signal) => {
    // Every operation has the same form of route, and the server says what is wrong with a body.
    const path = ANY.replace(/options$/, op) as typeof ANY;
    const params = { path: { workspace } };
    try {
      const sent = { params, headers, body: body as Record<string, never> };
      return unwrap(await api.POST(path, signal ? { ...sent, signal } : sent));
    } catch (error) {
      if (error instanceof ApiError && error.code === 'insufficient_scope') hint(io, error);
      throw error;
    }
  };
}

/** How to get the scope that a refusal names. */
function hint(io: Io, { message, extra }: ApiError): void {
  const { need } = (extra.access ?? {}) as { need?: { scope?: unknown } };
  const scope = /agents:\w+/.exec(`${need?.scope ?? ''} ${message}`)?.[0];
  if (!scope) return;
  // `agents login` looks with the key before it saves it.
  const scopes = [...new Set(['agents:read', scope])].map((one) => `--scope ${one}`).join(' ');
  io.stderr(
    `This needs the scope ${scope}, and no other scope includes it.
A key: make one for an agent of your own, with every scope it needs, and save it for this command:
  onebrain admin keys create <agent> ${scopes} | onebrain agents login --key -
A sign-in: onebrain login${scope === 'agents:read' ? '' : ', as a workspace admin'}.
Only a workspace admin's keys and sign-in have agents:control and agents:admin.\n`,
  );
}

/**
 * Why nobody can say whether a call was carried out, or null when the server said so: no answer came,
 * or one that says that the coding agents, or a server on the way to them, gave none.
 */
export function unanswered(error: unknown): string | null {
  if (!(error instanceof ApiError)) return noAnswer(error);
  return error.code === 'unavailable' || [502, 503, 504].includes(error.status)
    ? error.message
    : null;
}

/** Waits `ms`, or until `left` aborts: a timer that is still there would keep the command from ending. */
export const pause = (ms: number, left?: AbortSignal): Promise<void> =>
  new Promise((done) => {
    const over = () => {
      clearTimeout(timer);
      left?.removeEventListener('abort', over);
      done();
    };
    const timer = setTimeout(over, ms);
    left?.addEventListener('abort', over, { once: true });
    if (left?.aborted) over();
  });

/** Runs `work` with a signal that cuts its request off after `ms`, or after what any request has. */
export async function within<T>(ms: number, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const late = new AbortController();
  const limit = Math.min(ms, ANSWER_MS);
  const timer = setTimeout(() => late.abort(new NoAnswer(limit)), limit);
  try {
    return await work(late.signal);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Runs what only reads again until the server is back, once it was there (`reached`): somebody who
 * follows a chat for an hour is not thrown out by a deploy. It says so once for each time it is gone.
 * With an `end`, as performance.now() counts, it stops there and throws `late` with the reason. It
 * stops too when `leaving` aborts.
 */
export function patience(
  io: Io,
  reached = false,
  end = Number.POSITIVE_INFINITY,
  late = '',
  leaving?: AbortSignal,
) {
  let was = reached;
  return async <T>(work: () => Promise<T>): Promise<T> => {
    for (let tries = 0; ; tries++) {
      try {
        const got = await work();
        was = true;
        return got;
      } catch (error) {
        const why = unanswered(error);
        if (why === null || !was || leaving?.aborted) throw error;
        const left = end - performance.now();
        if (left <= 0) throw new CliError(`${late}, and the server does not answer: ${why}`);
        if (tries === 0) {
          io.stderr(clean(`Lost the connection (${why}). Trying until it is back.\n`));
        }
        await pause(Math.min(1000 * 2 ** tries, 30_000, left), leaving);
        if (leaving?.aborted) throw error;
      }
    }
  };
}
