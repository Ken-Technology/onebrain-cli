import { existsSync } from 'node:fs';
import type { Socket } from 'node:net';
import { noteRefusal, refusalOf } from './capture/refusal.ts';
import type { Io } from './client.ts';
import { clock } from './hook.ts';
import {
  loadMasks,
  maskedSearch,
  parseRecall,
  RECALL_BUDGET_MS,
  type RecallArgs,
  recallAsk,
  recallMode,
} from './recall-ask.ts';
import {
  type Answer,
  linePath,
  NOTHING_ASKED,
  postSearch,
  type RecallTo,
  recallTo,
  SCOPE_KEPT,
} from './recall-line.ts';
import type { Found } from './recall-text.ts';

// The short way of `onebrain recall` (DEV-33138). A hook runs it at every prompt and the person waits
// for it: the long way, commands/recall.ts through the SDK and Node's fetch, had read 31 files and
// loaded fetch before its question was out. When the capture sender runs, this one asks over the
// connection that one has open (recall-line.ts), and opens none. Else it opens its own first, TLS too,
// and reads the prompt and takes the secrets out of it meanwhile. What prints the answer is read while
// the server looks for it.
//
// It goes only where the environment and the machine's own files say everything: the server, the
// bearer, the workspace. For a saved login (the keychain, a refresh), a workspace nobody has looked
// up yet, a proxy, or a server too old for the recall mode it answers null, and the long way runs
// from the start as if this had never been, inside the same 1.5 seconds.

type QuickIo = Omit<Io, 'client' | 'stdout'>;

/** How long the sender is waited for, in ms. Tests change it. */
export const patience = {
  /**
   * To say that it takes the question, before we open a connection, and then until that is open. On a busy
   * machine it says so late, and to begin on a connection would then only keep us from hearing it.
   */
  takes: 25,
  /** To answer it: after that its connection may be dead, and we ask as well. */
  answer: 600,
};

/**
 * How long each address of the server's name gets to open, in ms, before the next one is tried and this
 * one dropped. Node's 250 is too short here: the process is busy while the connection opens, with TLS
 * and the prompt, and on a machine at work that alone takes longer. A connection that was open was
 * dropped then for the name's other address, and where that one leads nowhere, as `::1` or an IPv6
 * address on a network without it, recall said nothing.
 */
const ADDRESS_MS = 600;

/** Holds no process open. What had arrived by then is read first. */
const wait = (ms: number) =>
  new Promise<null>((resolve) => {
    setTimeout(() => setImmediate(resolve, null), ms).unref();
  });

/** Node's fetch reads these, and what sends here would not. */
const usesProxy = (env: QuickIo['env']) =>
  Boolean(env.NODE_USE_ENV_PROXY) ||
  [env.NODE_OPTIONS ?? '', ...process.execArgv].some((option) => option.includes('env-proxy'));

/** What to print, '' for nothing; null: only the long way can tell. Never throws (D32). */
export async function quickRecall(args: string[], io: QuickIo): Promise<string | null> {
  const parsed = parseRecall(args);
  if (parsed === null || usesProxy(io.env)) return null;
  const to = recallTo(io);
  if (to === null) return null;
  // Whether the server takes the sign-in again is asked the long way, without the prompt.
  if (refusalOf(io)) return null;

  const path = linePath(io, to);
  // By name, not with import (recall-line.ts).
  const line = path && existsSync(path) ? process.getBuiltinModule('node:net').connect(path) : null;
  let own: Own | undefined;
  let ended = false;
  const connect = () => {
    if (ended) throw new Error('nobody waits any more');
    own ??= connectTo(to.at);
    return own;
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<string>((resolve) => {
    const spent = performance.now() - clock.startedAt;
    timer = setTimeout(resolve, Math.max(0, RECALL_BUDGET_MS - spent), '');
  });
  try {
    if (!line) connect(); // it throws on a TLS setting Node cannot use
    return await Promise.race([late, ask(parsed, io, { ...to, connect, line })]);
  } catch {
    return '';
  } finally {
    clearTimeout(timer);
    ended = true;
    own?.stream.destroy();
    line?.destroy();
  }
}

/** A connection of our own, when its TLS has begun, and when it is open: over https when that is done. */
type Own = { stream: Socket; begun: Promise<void>; open: Promise<void> };
type Ways = RecallTo & { connect: () => Own; line: Socket | null };

/** TLS begins as soon as the server answers, whatever this process does then with the prompt. */
function connectTo(at: URL): Own {
  const secure = at.protocol === 'https:';
  const host = at.hostname.replace(/^\[|\]$/g, '');
  const to = {
    host,
    port: Number(at.port) || (secure ? 443 : 80),
    autoSelectFamilyAttemptTimeout: ADDRESS_MS,
  };
  const stream: Socket = secure
    ? process.getBuiltinModule('node:tls').connect({
        ...to,
        // The certificate is checked against the host, as fetch does; an address has no name to ask for.
        servername: /^[\d.]+$|:/.test(host) ? '' : host,
        ALPNProtocols: ['http/1.1'],
      })
    : process.getBuiltinModule('node:net').connect(to);
  stream.setNoDelay();
  const when = (event: string) => {
    const it = new Promise<void>((resolve, reject) => {
      stream.once(event, resolve).on('error', reject);
    });
    it.catch(() => {}); // said where it is waited for
    return it;
  };
  return {
    stream,
    begun: secure ? when('connect') : Promise.resolve(),
    open: when(secure ? 'secureConnect' : 'connect'),
  };
}

/**
 * Whether the sender takes the question. Our own connection costs work and is opened only when it did
 * not say so at once: it may be busy with a session, and still say so until ours is open.
 */
async function isTaken(sender: Sender, connect: () => Own): Promise<boolean> {
  if (await Promise.race([sender.takes, wait(patience.takes)])) return true;
  const { open } = connect();
  return Promise.race([
    sender.takes,
    open.then(
      () => false,
      () => false,
    ),
  ]);
}

async function ask(parsed: RecallArgs, io: QuickIo, to: Ways): Promise<string | null> {
  const { connect, line, given } = to;
  const sender = line && listen(line);
  const taken = sender && isTaken(sender, connect).catch(() => false);
  const asked = await recallAsk(parsed, io);
  if (asked.print !== undefined) return asked.print;
  const search = { ...asked.body, ...recallMode(io.env) };
  // Once it is sent: what prints the answer loads while the server works.
  const sent = () => void import('./recall-text.ts');

  const ownWay = async (): Promise<Answer> => {
    const { stream, begun, open } = connect();
    await loadMasks();
    // The search for secrets lets this process do nothing else. So TLS begins before it, and the
    // server's part of that goes on beside it.
    await begun;
    const masked = await maskedSearch(search);
    if (masked === null) return NOTHING_ASKED;
    if ('bad' in masked) return SCOPE_KEPT;
    process.getBuiltinModule('node:http'); // read while the connection opens
    // Node 22.24.0 drops a TLS connection that http gets before its handshake is over: "socket hang
    // up", and recall said nothing. It costs no time, as http could not send any sooner.
    await open;
    return postSearch(to, JSON.stringify(masked), { createConnection: () => stream }, sent);
  };

  let answer: Answer | null = null;
  if (line && sender && (await taken)) {
    line.write(`${JSON.stringify(search)}\n`, sent); // which has the masking loaded
    const over = sender.answer;
    answer = await Promise.race([over, wait(patience.answer)]);
    answer ??= await Promise.any([ownWay(), over.then((one) => one ?? Promise.reject())]);
  }
  const { status, raw } = answer ?? (await ownWay());
  if (status === 200) {
    const { recallText } = await import('./recall-text.ts');
    const text = recallText(JSON.parse(raw) as Found, parsed, io.env, true);
    to.given.tie?.(); // it answered as One Brain does: a key of the environment is this server's now
    return text;
  }
  noteRefusal(io, status, jsonOf(raw));
  // A server older than the mode, one that moved, or a key whose workspace must be forgotten.
  const tellsMore = status === 400 || (status >= 300 && status < 400);
  const refused = given.agent && (status === 401 || status === 403);
  return tellsMore || refused ? null : '';
}

function jsonOf(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return null; // not One Brain's
  }
}

/** What the sender says on the line: whether it takes the question, and the answer when it is whole. */
type Sender = { takes: Promise<boolean>; answer: Promise<Answer | null> };

function listen(line: Socket): Sender {
  let said = '';
  line.setEncoding('utf8').on('error', () => {}); // as closed
  line.on('data', (chunk) => {
    said += chunk;
  });
  const closed = new Promise<void>((resolve) => line.once('close', () => resolve()));
  return {
    takes: Promise.race([
      new Promise<boolean>((resolve) => line.once('data', () => resolve(true))),
      closed.then(() => false),
    ]),
    answer: closed.then(() => {
      try {
        const answer = JSON.parse(said) as Partial<Answer>;
        return typeof answer.raw === 'string' ? (answer as Answer) : null;
      } catch {
        return null; // it ended in the middle
      }
    }),
  };
}
