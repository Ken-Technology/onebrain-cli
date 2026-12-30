import { randomUUID } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  type FSWatcher,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  watch,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { components } from '@useonebrain/sdk';
import { claudeFolder } from '../agents/claude-code.ts';
import type { ClientName } from '../agents/index.ts';
import { whyPrivate } from '../capture/private.ts';
import { ApiError, getBearer, getClient, SignedOut, UnsendableToken, unwrap } from '../client.ts';
import { ADDRESS_MS, chunksOf, linesOf } from '../commands/mcp.ts';
import { sessionBranch, sessionRepo } from '../repo.ts';
import { type AtWork, atWorkOf } from './at-work.ts';
import { goesAs } from './carried.ts';
import { addressWords, startWords, TOLD } from './hooks.ts';
import {
  bringBack,
  byNotes,
  dropMail,
  dropOldMail,
  FLAG,
  forgetMail,
  heldBeside,
  heldBy,
  heldSince,
  KEEP_DAYS,
  letHoldGo,
  type Mail,
  mailDir,
  mendMail,
  namesIn,
  noteAgain,
  putAside,
  putMail,
  readCard,
  sweepDue,
  takeHold,
  UNCONFIRMED,
  unnote,
  wakes,
  writeCard,
  writeWhole,
} from './mail.ts';
import { carry, introduction, keyOf, pointed, pointerOf, SESSION, writePointer } from './moved.ts';
import { ranCommands } from './ran.ts';
import { INTRO } from './show.ts';
import { bringSubAgents, callerOf, endSubAgents, keepSubAgents } from './sub-agents.ts';
import { changedFiles, GIT_MS } from './touched.ts';
import {
  ANSWER_MS,
  ASKED,
  answerTo,
  fromOrchestrator,
  keepWake,
  knock,
  letGo,
  moveWake,
  noAnswer,
  noteAnswered,
  noteAsked,
  openWake,
  questionsOf,
  STATE,
  stateOf,
  TASK,
  waitOf,
  wordsIn,
} from './wake.ts';

/** The waits of a line, in milliseconds. Tests make them shorter. */
export const WAITS = {
  /**
   * After a drop: the first wait, which doubles up to the longest. Each is up to half longer at
   * random, and the first one up to `spread`: a deploy drops about 1,000 lines at once.
   */
  first: 1_000,
  spread: 10_000,
  longest: 60_000,
  /** After an answer that no wait of ours mends: the sign-in is refused, say. */
  refused: 15 * 60_000,
  /** The server says something every 25 seconds. Silent for this long, the line is gone. */
  silent: 60_000,
  /** What one request may take, its sign-in included. */
  request: 10_000,
  /** What the question who else is at work may take: as long as any request. */
  atWork: 10_000,
  /** Between two looks at the folder: a watcher can miss a change, and another window can close. */
  look: 10_000,
  /**
   * From a start until it takes away what is old: a look at 50,000 folders holds up this process for a
   * second, and the first prompt of a run without a terminal waits for the tool list. That is out by
   * now, and hardly a session ends before.
   */
  sweep: 1_000,
  /** Between two knocks for a message that waits for an idle agent. */
  knock: 1_000,
  /** After this long a hook that took a message and did not show it was killed: it takes a moment. */
  stale: 30_000,
  /** Between two writes of the pointer (moved.ts): sweepMail takes away what is 7 days old. */
  point: 60 * 60_000,
  /** What saying goodbye may take: Claude Code kills the process half a second after it asked. */
  goodbye: 800,
  /** How long an agent waits for an answer before it is told that none came (wake.ts). */
  answer: ANSWER_MS,
  /** What git may take to say which changed files it ignores (touched.ts). */
  git: GIT_MS,
};
/**
 * The server counts a session as gone that it did not see for 11 minutes, and it sees one with an
 * open line every 5 (routes/agent-messages-line.ts of the API). So it may have done so once its line
 * was silent for the 6 between them.
 */
const GONE_MS = 6 * 60_000;
/** What the server answers while messages are off. It ends the line until they are on again (off.ts). */
export const OFF = 'Agent messages are off';
/** An address as the server gives it. Another ONEBRAIN_PARENT would have the whole session refused. */
const ADDRESS = /^[a-hjkmnp-z2-9]{4,6}(\.[1-9][0-9]{0,3})?$/;

export type Line = {
  /** The session's address, from the moment it has one. */
  address: () => string | null;
  /**
   * The address of the agent that makes a call of the tool `message`, by the call's id. A
   * sub-agent's is waited for; null when it has none, and never the session's then.
   */
  sender: (toolUse: string) => Promise<string | null>;
  /** The agent asked `to` the question of this name: its answer is waited for. `from` is who asked, else the session. */
  asked: (ref: string, to: string, from?: string) => void;
  /** The folder of the session, by the name it has now. Null without a session. */
  folder: () => string | null;
  /** Settles when the line is over: within a second of the signal, or at once without a session. */
  done: Promise<void>;
};

type SessionInput = components['schemas']['PutAgentSessionBody'];
type Card = components['schemas']['AgentSessionCard'];

const same = (one: unknown, other: unknown) => JSON.stringify(one) === JSON.stringify(other);

/** Nothing leaves this folder: it is marked --never, or nobody can tell whether it is. */
class Closed extends Error {}

/** Whether to leave the server alone for a while. 409: the agent belongs to somebody else by now. */
const isRefusal = (error: unknown): boolean =>
  error instanceof Closed ||
  error instanceof SignedOut ||
  error instanceof UnsendableToken ||
  (error instanceof ApiError &&
    error.status >= 400 &&
    error.status < 500 &&
    ![408, 429].includes(error.status));

/** Never an error's own message: it can quote what was sent or received. */
function codeOf(error: unknown): string {
  if (error instanceof ApiError) return `http_${error.status}`;
  const { name, code, cause } = error as {
    name?: string;
    code?: unknown;
    cause?: { code?: unknown };
  };
  if (name === 'AbortError' || name === 'TimeoutError') return 'timeout';
  return [cause?.code, code].find((one) => typeof one === 'string') ?? 'error';
}

type Options = {
  env: Record<string, string | undefined>;
  home: string;
  cwd: string;
  signal: AbortSignal;
  warn: (code: string) => void;
  fetch?: typeof fetch;
  waits?: Partial<typeof WAITS>;
  as?: {
    client: ClientName;
    session: string;
    parent?: string | undefined;
    /** It ends for good when it stops, so it waits for an answer and is told when none comes. */
    headless?: boolean | undefined;
  };
};

/**
 * The folder of the session this Claude Code is in now, or null when nothing says so. The pointer
 * does (moved.ts). Before there is one, as when messages were never on here, it is the list Claude
 * Code keeps of its own processes, which nobody has to pay for. That is no documented file: without
 * it, a session that was cleared before gets its messages after its next /clear or start. Only what
 * was written since we started counts, as our environment had the id of then: an older file can be
 * of another Claude Code with the same process id.
 */
function folderNow({ env, home }: Options): string | null {
  const pointer = pointerOf(home, process.ppid);
  const { dir, by } = pointer ? pointed(home, pointer) : { dir: null, by: null };
  if (by !== null) return dir;
  try {
    const list = join(claudeFolder(home, env), 'sessions', `${process.ppid}.json`);
    if (statSync(list).mtimeMs < performance.timeOrigin) return null;
    return mailDir(home, 'claude-code', JSON.parse(readFileSync(list, 'utf8')).sessionId ?? '');
  } catch {
    return null;
  }
}

/**
 * Registers the session and keeps its line until `signal` aborts. Never throws, and never holds a
 * tool call up. What comes down the line goes into the session's mail folder (mail.ts), where the
 * hooks find it, and what the hooks write there goes to the server.
 *
 * One process keeps the line of a session: in a second window it has the same id. The other one
 * waits until that one is gone (`held`, mail.ts).
 *
 * `as` names a session of another client. Without it, it is the one of Claude Code around us, which
 * can go on in another session. Mostly the agent goes along (moved.ts). Where it cannot, it has
 * ended, and the session of now is an agent of its own.
 */
export function keepLine(options: Options): Line {
  let agent = keepAgent(options, true);
  const all = async () => {
    while (await agent.over) agent = keepAgent(options);
  };
  return {
    address: () => agent.address(),
    folder: () => agent.folder(),
    sender: async (toolUse) => {
      const sub = agent.callerOf(toolUse);
      if (sub === '') return agent.address();
      // Each time of the agent of now: this Claude Code can go on as another one while it waits.
      for (let waited = 0; ; waited += 50) {
        const own = agent.addressOf(sub);
        if (own || waited >= ADDRESS_MS) return own;
        await sleep(50);
      }
    },
    asked: (...question) => agent.asked(...question),
    done: all(),
  };
}

type Agent = Pick<Line, 'address' | 'asked' | 'folder'> & {
  /** Which sub-agent makes a call of the tool `message`, by Claude Code's id of it; '' for none. */
  callerOf: (toolUse: string) => string;
  /** The address of a sub-agent of this agent, from the moment it has one. */
  addressOf: (sub: string) => string | null;
  /** Whether this Claude Code goes on as another agent, once this one is over. */
  over: Promise<boolean>;
};

/** The line of one agent. `isFirst`: this Claude Code was no other agent since we started. */
function keepAgent(options: Options, isFirst = false): Agent {
  const { env, home, cwd, warn } = options;
  /** Aborted when this Claude Code is in a session that is another agent. */
  const left = new AbortController();
  const signal = AbortSignal.any([options.signal, left.signal]);
  const waits = { ...WAITS, ...options.waits };
  const {
    client,
    session: named,
    parent: above = '',
  } = options.as ?? {
    client: 'claude-code',
    session: env.CLAUDE_CODE_SESSION_ID ?? '',
    parent: env.ONEBRAIN_PARENT,
  };
  const folder = (options.as ? null : folderNow(options)) ?? mailDir(home, client, named);
  if (folder === null) {
    const nobody = { address: () => null, callerOf: () => '', addressOf: () => null };
    return { ...nobody, asked: () => {}, folder: () => null, over: Promise.resolve(false) };
  }
  // What it got before messages were off for a while.
  try {
    bringBack(folder);
  } catch {} // it stays there, and the next `onebrain mcp` tries again
  /** The folder of the session. Its name can change while the line is open: `follow`. */
  let dir = folder;
  /** What the server knows the agent by, whatever its folder is called by now. */
  let session = keyOf(folder);
  const pointer = options.as ? null : pointerOf(home, process.ppid);
  const parent = ADDRESS.test(above) ? above : undefined;
  /** A run that ends for good when it stops: it waits for an answer, and hears when none came. */
  const headless = options.as
    ? options.as.headless === true
    : (env.CLAUDE_CODE_ENTRYPOINT ?? '').startsWith('sdk');

  let address: string | null = null;
  /** What the server knows of the session. */
  let told: SessionInput | undefined;
  /** While `prepare` asks who else is at work: the card that the introduction is then made of. */
  let asking: { card: Card } | undefined;
  let wait = waits.first;
  /** When the server last said something on a line. By the clock, which goes on while a machine sleeps. */
  let heard = 0;
  /** The folder went away under an open line: no deploy, so it is made again soon. */
  let lost = false;
  /** The server said that messages are off: this session asks it no more. */
  let off = false;
  let warned = '';
  /** Aborted when the line that is open now is over. */
  let line = new AbortController();
  /** The ids that are in the folder, or were: the server sends one again until it is confirmed. */
  const seen = new Set<string>();
  const unconfirmed = new Set<string>();
  const answered = new Set<string>();
  const watchers: FSWatcher[] = [];
  let looking: NodeJS.Timeout | undefined;
  let soon: NodeJS.Timeout | undefined;
  let sweeping: NodeJS.Timeout | undefined;
  /** When the first change was that the look to come is for. */
  let changedAt = 0;
  let knocking: NodeJS.Timeout | undefined;
  /** Ends the wait for the other window, while there is one. */
  let again: AbortController | undefined;
  /** The other window's `onebrain mcp`, when that one keeps the folder. */
  let keeper: number | null = null;
  /** When the pointer was written. */
  let pointedAt = 0;
  /** The folder was taken hold of just now, and nothing in it is looked at yet. */
  let isFresh = false;
  /** What the session did at the last look. */
  let lookedAt: ReturnType<typeof stateOf> = null;
  /** We did not take hold of a folder yet, and found none that another window has. */
  let isNew = isFirst;
  /** How many more looks ask whether we took hold too early to see who has our id. */
  let doubts = 0;

  const say = (error: unknown) => {
    const code = codeOf(error);
    if (code !== warned && !signal.aborted) warn(`message_line: ${code}`);
    warned = code;
  };
  const within = (ms: number) => AbortSignal.any([signal, AbortSignal.timeout(ms)]);

  /** A client for the requests until `limit`. Signed in each time: a line outlives a token. */
  const signIn = (limit: AbortSignal) =>
    getClient({
      env,
      home,
      signal: limit,
      retryBusy: false,
      retryLookup: false,
      fetch: fetchUntil(limit),
    });
  // One with a limit of its own goes to the sign-in's issuer: cut off, it could end the sign-in.
  const fetchUntil = (limit: AbortSignal) =>
    ((input: string | URL | Request, init?: RequestInit) =>
      (options.fetch ?? fetch)(
        input,
        init?.signal ? init : { ...init, signal: limit },
      )) as typeof fetch;

  /**
   * Who else is at work: the tool `message`, asked with `at_work`, which answers them under that
   * name. A server from before refuses it, and its `agents`, the answer to find, are no such line:
   * they name the orchestrator, agents that wait and the reader's own brief (DEV-37310). Without an
   * answer the agent is told its address alone.
   */
  async function othersAtWork(own: string): Promise<AtWork[]> {
    try {
      const send = fetchUntil(within(waits.atWork));
      const { url, bearer } = await getBearer({ env, home, signal, fetch: send });
      const call = { name: 'message', arguments: { at_work: true, from: own } };
      const answer = await send(`${url}/mcp`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${bearer}`,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: call }),
      });
      const { result } = (await answer.json()) as { result?: { content?: { text: string }[] } };
      const said = JSON.parse(result?.content?.[0]?.text ?? '{}') as { at_work?: unknown };
      return atWorkOf(said?.at_work);
    } catch {
      return [];
    }
  }

  /**
   * Goes on in the folder's new name after /clear, a resume or a fork, and answers whether it has
   * one. Asked before anything here reads or writes the folder, and again after each wait: else what
   * is written would make the old one again. `left` is aborted where the agent does not go along.
   */
  function follow(): boolean {
    if (pointer === null || left.signal.aborted) return false;
    const next = folderNow(options);
    if (next === null || next === dir) return false;
    const before = dir;
    if (heldBy(next) !== process.pid) {
      // The hook did not move it: it was killed, there was no pointer yet, or the folder is not ours.
      try {
        const words = wordsIn(before, INTRO);
        const intro = words && address ? introduction(address, words) : undefined;
        if (
          !carry(before, next, process.pid, undefined, intro) &&
          heldBy(next) !== process.pid && // else the hook moved it just now
          (existsSync(before) || !told || heldBy(next) !== null)
        ) {
          left.abort();
          return false;
        } // else the folder went when messages were off, and is made again there
      } catch {
        if (heldBy(next) !== process.pid) return false; // stays here: the next look tries again
      }
    }
    dir = next;
    noteAgain(dir);
    unnote(before);
    moveWake(before, dir);
    // What was written there between the hook's move and now comes again (`take`).
    if ([null, process.pid].includes(heldBy(before))) dropMail(before);
    letGo(before);
    watchFolder(); // on macOS the old one watches the old name
    return true;
  }

  /** For what waits in between: null once this Claude Code is another agent. */
  function folderOfNow(): string | null {
    safely(follow)();
    return left.signal.aborted ? null : dir;
  }

  /**
   * Says which folder this Claude Code uses, for the hook that gives it another name. What that hook
   * wrote stands. Where it cannot be written, Claude Code's own list says it (`folderNow`).
   */
  function point(): void {
    if (pointer === null) return;
    const { dir: now, by } = pointed(home, pointer);
    if (by !== null && now !== dir) return;
    pointedAt = Date.now();
    try {
      writePointer(pointer, dir, process.pid);
    } catch {}
    watchFolder(); // it is another file now
  }

  /**
   * Takes hold of the folder. False: another process has it. No two that run may be known by one id
   * (moved.ts), so where another one has ours, this agent gets a new one, and with it an address of
   * its own. First it holds and then it looks: of two that start at once, one at least sees the
   * other. It looks twice, as a folder can get another name in the middle of it. The others are found
   * by their notes (KEPT in mail.ts).
   */
  function claim(): boolean {
    if (heldBy(dir) === process.pid) return true;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    // The hooks of this Claude Code wrote into this folder alone then. Its sub-agents are in another
    // one only when the window that keeps that took them along.
    const isStart = isNew && dir === mailDir(home, client, named);
    isNew = false;
    if (!takeHold(dir)) return false;
    isFresh = true;
    address = null; // until the server says it, and the folder has it
    if (!told) session = keyOf(dir);
    let beside: string[] | undefined;
    const isTaken = () => {
      beside = heldBeside(dir);
      return beside.some((other) => keyOf(other) === session && heldBy(other) !== null);
    };
    // Not for another client: no folder of theirs gets another name, and every start would read all.
    if (pointer !== null && (isTaken() || isTaken())) {
      session = randomUUID();
      told = undefined;
    }
    if (keyOf(dir) !== session) writeWhole(dir, SESSION, `${session}\n`);
    doubts = pointer === null ? 0 : 2; // one of them comes a whole wait after this
    point();
    bringSubs(isStart && byNotes() ? beside : undefined);
    commands.settle();
    return true;
  }

  /**
   * Gives up an id that another process had when we took hold: an older `onebrain mcp`, which wrote no
   * note and had not removed the mark yet (KEPT in mail.ts). It does not look again, so we do, and go
   * on as an agent of our own. Who took hold after us saw us, and gets another id itself.
   */
  function giveUpId(): void {
    follow();
    if (signal.aborted || !told || address === null || !isOurs()) return;
    doubts -= 1;
    const since = heldSince(dir);
    const others = heldBeside(dir).filter((other) => keyOf(other) === session);
    if (!others.some((other) => heldSince(other) <= since && heldBy(other) !== null)) return;
    const id = randomUUID();
    writeWhole(dir, SESSION, `${id}\n`);
    session = id;
    told = undefined;
    lost = true; // no deploy: it is registered again soon
    line.abort();
  }

  /** The sub-agents that run in this Claude Code, where another window has them (sub-agents.ts). */
  const bringSubs = (from?: string[]) => {
    if (pointer !== null) bringSubAgents(dir, process.ppid, from);
  };

  const now = () => {
    follow();
    // Without a task it is as after /clear: until the next prompt the server keeps the one it has.
    const task = wordsIn(dir, TASK) ?? told?.task;
    const state = stateOf(dir) ?? 'working';
    // It goes on in another Claude Code (carried.ts): nobody hears that it ended.
    return { state: state === 'ended' && goesAs(dir) !== null ? 'idle' : state, task } as const;
  };

  /** Who this session is and how it is doing. */
  function about(is: Pick<SessionInput, 'state' | 'task'> = now()): SessionInput {
    const why = whyPrivate(cwd, home);
    if (why && why.mark !== 'private') throw new Closed();
    const branch = sessionBranch(cwd);
    return {
      harness: client,
      session,
      parent,
      repo: sessionRepo(cwd) ?? undefined,
      branch: branch !== null && branch.length <= 300 ? branch : undefined,
      private: why !== null,
      ...is,
    };
  }

  async function put(limit: AbortSignal, body: SessionInput) {
    const { api, workspace } = await signIn(limit);
    const answer = await api.PUT('/v1/workspaces/{workspace}/agent-sessions', {
      params: { path: { workspace } },
      body,
    });
    if (answer.error?.error?.message === OFF) forget(); // an older server's error has no such part
    return { api, workspace, card: unwrap(answer) };
  }

  /** Tells the server, which answers what the session is called. */
  async function register(limit: AbortSignal, body = about()) {
    // The server ends its sub-agents with it. Those that still run then are registered again.
    const card = body.state === 'ended' && readCard(dir);
    if (card) safely(() => writeCard(dir, { ...card, agents: {} }))();
    const answer = await put(limit, body);
    told = body;
    return answer;
  }

  /** Not through `register`: what the server knows of a sub-agent is not what it knows of the session. */
  const keepSubs = keepSubAgents(folderOfNow, async ({ agent, task, state }) => {
    const body = { ...about({ state, task }), parent: undefined, agent };
    return (await put(within(waits.request), body)).card;
  });

  /** Messages are off: puts the folder aside, so that nothing is shown any more, and ends the line. */
  function forget(): void {
    follow();
    if (isElsewhere()) return;
    off = true;
    letGo(dir);
    putAside(dir);
    forgetMail(options);
    [address, told] = [null, undefined]; // nobody is to be told that the session ended
    lost = true;
    line.abort();
  }

  /** Whether another process keeps the line of this session: it is open in a second window. */
  const isElsewhere = () => ![null, process.pid].includes(heldBy(dir));
  /** Whether the folder is as `prepare` left it, and ours. */
  const isOurs = () => heldBy(dir) === process.pid && readCard(dir) !== null;

  /**
   * Keeps the introduction in the folder, and puts it in front of the agent when it was not there.
   * It comes with every registration, so what goes wrong once is mended by the next one. An agent of
   * Claude Code that had its start words from a hook (hooks.ts) lacks its address alone.
   */
  function introduce({ address: to, orchestrator, intro }: Card, others: AtWork[] = []): void {
    follow();
    const kept = join(dir, INTRO);
    const own = addressWords(to);
    const whole = pointer === null ? intro : `${startWords(orchestrator)} ${own}`;
    if (existsSync(kept) && readFileSync(kept, 'utf8') === whole) return;
    if (!existsSync(kept)) {
      const hadWords = existsSync(join(dir, TOLD)) && wordsIn(dir, TOLD) === orchestrator;
      // Not kept with the rest: after a /clear, who is at work can be others.
      putMail(dir, introduction(to, hadWords ? own : whole, others));
    }
    writeWhole(dir, INTRO, whole);
  }

  /**
   * Holds the FIFO of a folder that is ours since now, and looks at what the hooks do there. Before
   * the session is registered: a server that is slow or down leaves nobody waiting for us.
   */
  async function settle(): Promise<void> {
    if (!isFresh) return;
    isFresh = false;
    await openWake(dir);
    follow();
    watchFolder();
    if (looking) return;
    const lookAgain = () => {
      if (doubts > 0) safely(giveUpId)();
      look();
      if (isOurs()) void openWake(dir); // where it could not be made the first time
    };
    looking = setInterval(safely(lookAgain), waits.look);
    sweeping = setTimeout(
      safely(() => sweepDue(home)),
      waits.sweep,
    );
  }

  /** The folder as the hooks expect it, once the session is registered. False: it is not ours. */
  async function prepare(card: Card): Promise<boolean> {
    const { orchestrator } = card;
    follow();
    const isNew = pointer !== null && !existsSync(join(dir, INTRO));
    // `told`: what was registered is somebody else's by now, and it starts over with a new id.
    if (left.signal.aborted || !claim() || !told) return false;
    const before = readCard(dir);
    // The agent was last told another address: that one runs somewhere else. Its sub-agents, or
    // those of another workspace, are registered again.
    const other = before !== null && before.address !== card.address;
    if (other) rmSync(join(dir, INTRO), { force: true });
    const agents = (!other && before?.agents) || {};
    writeCard(dir, { address: card.address, orchestrator, agents });
    address = card.address;
    // What came to the `onebrain mcp` before this one, and the server gives again.
    for (const id of wordsIn(dir, UNCONFIRMED)?.split('\n') ?? []) {
      seen.add(id);
      unconfirmed.add(id);
    }
    // Asked with the address set: the agent's own first message waits for that 2 seconds
    // (senderOf in commands/mcp.ts), and went out without a sender while this took longer. The
    // server refused it then, or took it for one from the fixed address of its key (DEV-37310).
    // The introduction waits for the answer, and looks for the folder's name once more. Whatever
    // registers the session again meanwhile leaves the introduction to this (`tell`).
    const asked = isNew ? { card } : undefined;
    asking = asked;
    const others = asked
      ? await othersAtWork(card.address).finally(() => {
          asking = undefined;
        })
      : [];
    if (isNew && (left.signal.aborted || (!isOurs() && !follow()))) return false;
    introduce(asked?.card ?? card, others);
    await settle();
    return true;
  }

  /** Looks when a file of the folder changes, and when the hook wrote the pointer. */
  function watchFolder(): void {
    for (const watcher of watchers.splice(0)) watcher.close();
    for (const path of pointer === null ? [dir] : [dir, pointer]) {
      try {
        const watcher = watch(path, { persistent: false }, lookSoon);
        watchers.push(watcher.on('error', () => {}));
      } catch {} // the look every 10 seconds finds it too
    }
  }

  /** For a timer: what it throws would end `onebrain mcp`, and the tools with it. */
  const safely = (work: () => unknown) => () => {
    try {
      work();
    } catch (error) {
      say(error);
    }
  };

  /**
   * Once for all that changes in a moment: 20 ms after the last of it, so that a hook that gives the
   * folder a new name is done with that, and 200 ms after the first, as messages can come without a
   * pause.
   */
  function lookSoon(): void {
    if (soon === undefined) changedAt = Date.now();
    clearTimeout(soon);
    const run = () => {
      soon = undefined;
      safely(look)();
    };
    soon = setTimeout(run, Math.max(0, Math.min(20, changedAt + 200 - Date.now())));
  }

  /** Tells the server what changed in the folder, and wakes or lets go of who waits there. */
  function look(): void {
    follow();
    keepWake(dir);
    if (signal.aborted) return;
    if (address === null && heldBy(dir) === process.pid) return; // it is being registered
    // Asked once more: it can get its new name between the two.
    if (!isOurs() && !follow()) {
      // Somebody removed the folder, or another window took it over: `run` finds out which.
      lost ||= !line.signal.aborted;
      line.abort();
      again?.abort();
      return;
    }
    noteAgain(dir);
    const state = stateOf(dir);
    // For a shell that could not note that it waits (hooks.ts): it goes by the state. Asked again
    // once a reader is there, which may be one of a turn that ended just now.
    if (state !== lookedAt && state !== 'idle' && state !== null) {
      knock(dir, () => (stateOf(dir) === 'idle' ? 'm' : 'q'));
    }
    lookedAt = state;
    mendMail(dir, waits.stale);
    tellLate();
    if (Date.now() - pointedAt > waits.point) point();
    commands.look();
    rouse();
    void tell();
    // Not while the line is down, as the others: it looks again once it stands.
    if (!line.signal.aborted && stateOf(dir) !== 'ended') void keepSubs();
    void confirm();
    // Whoever changed a file meanwhile was not told of this session.
    if (Date.now() - heard > GONE_MS) files.forget();
    void report();
  }

  /**
   * Tells whoever stayed in its turn past the wait for an answer that none came (noAnswer in
   * wake.ts): a sub-agent, and the session itself where it is a run that ends when it stops. A
   * window waits for nothing: its answer wakes it whenever it comes.
   */
  function tellLate(): void {
    for (const name of namesIn(dir)) {
      if (name === ASKED ? headless : name.startsWith(`${ASKED}-`)) {
        noAnswer(dir, name.slice(ASKED.length + 1), waits.answer);
      }
    }
  }

  /** Knocks for a message that wakes, for as long as it waits and the agent is idle. */
  function rouse(): void {
    clearTimeout(knocking);
    // None at all is as good as idle: a full disk left it empty, say. Then a reader is one who waits.
    if (signal.aborted || ['working', 'ended'].includes(stateOf(dir) ?? '')) return;
    if (!wakes(dir)) return;
    knock(dir, () => 'm');
    knocking = setTimeout(safely(rouse), waits.knock);
  }

  /** One at a time, and again when it was needed meanwhile. What fails waits for the next look. */
  const alone = (needed: () => boolean, work: () => Promise<unknown>) => {
    let busy = false;
    return async () => {
      if (busy) return;
      busy = true;
      try {
        while (address !== null && !line.signal.aborted && needed()) await work();
      } catch (error) {
        if (error instanceof Closed) line.abort(error);
        else if (!isRefusal(error)) say(error);
      } finally {
        busy = false;
      }
    };
  };
  const tell = alone(
    () => !same(told, about()), // the folder can be marked private in the middle of a turn
    async () => {
      const { card } = await register(within(waits.request));
      // A headless session notes its task right after it is registered, while `prepare` still asks
      // who else is at work. Introduced here, it was told its address alone, and the answer found
      // an introduction in the folder and was dropped (DEV-37310).
      if (asking) asking.card = card;
      else introduce(card);
    },
  );
  const confirm = alone(
    () => unconfirmed.size > 0,
    async () => {
      const ids = [...unconfirmed].slice(0, 100);
      const { api, workspace } = await signIn(within(waits.request));
      const path = '/v1/workspaces/{workspace}/agent-messages/received';
      unwrap(
        await api.POST(path, {
          params: { path: { workspace } },
          body: { session: address as string, ids },
        }),
      );
      follow();
      for (const id of ids) unconfirmed.delete(id);
      if (unconfirmed.size > 0) writeWhole(dir, UNCONFIRMED, `${[...unconfirmed].join('\n')}\n`);
      else rmSync(join(dir, UNCONFIRMED), { force: true });
    },
  );

  const isPrivate = () => told?.private === true;
  const files = changedFiles({ dir: () => dir, home, cwd, isPrivate, gitMs: waits.git });
  const commands = ranCommands({ dir: () => dir, cwd, warn });
  const report = alone(
    () => files.waiting(),
    () => files.send(() => signIn(within(waits.request)), address as string),
  );

  function take({ id, to, agent, kind, wake, show, sentAt }: Mail): void {
    follow();
    if (left.signal.aborted) return; // not confirmed: it comes again when that session is resumed
    const mail = { id, to, agent, kind, wake, show, sentAt };
    const refs = answerTo(mail);
    if (!seen.has(id)) {
      // An orchestrator may answer in a plain message. A headless run would wait on for 10 minutes.
      const above = kind === 'note' && fromOrchestrator(dir, mail);
      if (above) {
        const asked = questionsOf(dir, agent).filter((question) => question.to === above);
        refs.push(...asked.map(({ ref }) => ref));
      }
      if (kind === 'note' && refs.length > 0) {
        mail.show += `\nYou do not wait for its answer to ${refs.join(', ')} any more. If this is not it, ask again.`;
      }
      do putMail(dir, mail);
      while (follow()); // it got its new name in between: once more, into that one
      dropOldMail(dir, KEEP_DAYS);
    }
    seen.add(id);
    // After it is in the folder: what ends us in between has it shown twice, and never lost.
    if (!unconfirmed.has(id)) appendFileSync(join(dir, UNCONFIRMED), `${id}\n`, { mode: 0o600 });
    for (const ref of refs) {
      answered.add(ref);
      noteAnswered(dir, ref, agent);
    }
    unconfirmed.add(id);
    lookSoon();
  }

  /** One line, from the sign-in to its end. */
  async function hold(): Promise<void> {
    const current = new AbortController();
    line = current;
    const limit = AbortSignal.any([signal, current.signal]);
    let timer: NodeJS.Timeout | undefined;
    const giveUpIn = (ms: number) => {
      clearTimeout(timer);
      timer = setTimeout(() => current.abort(), ms);
    };
    giveUpIn(waits.request);
    const connect = ({ api, workspace }: Awaited<ReturnType<typeof signIn>>) =>
      api.GET('/v1/workspaces/{workspace}/agent-messages/line', {
        params: { path: { workspace }, query: { session: address as string } },
        parseAs: 'stream',
      });
    try {
      // What the server knows already it is not told again: after a deploy every line comes back.
      const known = isOurs() && existsSync(join(dir, INTRO)) && same(told, about());
      let opened = known ? await connect(await signIn(limit)) : undefined;
      if (!opened || opened.response.status === 404) {
        const { card, ...client } = await register(limit);
        // It asks who else is at work, with a limit of its own: a slow answer to that ends no line.
        clearTimeout(timer);
        if (!(await prepare(card))) return;
        giveUpIn(waits.request);
        opened = await connect(client);
      }
      const { error, response } = opened;
      unwrap({ error, response });
      giveUpIn(waits.silent);
      warned = '';
      look();
      if (!response.body) return;
      for await (const text of linesOf(chunksOf(response.body, limit))) {
        giveUpIn(waits.silent);
        heard = Date.now();
        // It stood for a while: the next drop is a new one.
        if (text === ': beat') wait = waits.first;
        if (text.startsWith('data:')) take(JSON.parse(text.slice(5)) as Mail);
      }
    } catch (error) {
      throw current.signal.reason instanceof Closed ? current.signal.reason : error;
    } finally {
      clearTimeout(timer);
      current.abort();
    }
  }

  /**
   * Takes the folder of a session without an address away again (makeFolder in commands/mcp.ts). Not
   * while an idle Claude Code waits there: the next `onebrain mcp` may get one.
   */
  function dropUnused(): void {
    if (address !== null || isElsewhere() || existsSync(join(dir, FLAG))) return;
    if (pointer !== null && wordsIn(dir, waitOf(process.ppid)) !== null) return;
    letGo(dir);
    dropMail(dir);
  }

  async function goodbye(): Promise<void> {
    follow();
    commands.end();
    for (const watcher of watchers) watcher.close();
    for (const timer of [looking, soon, sweeping, knocking]) clearTimeout(timer);
    if (pointer !== null && !left.signal.aborted && pointed(home, pointer).by === process.pid) {
      rmSync(pointer, { force: true });
    }
    if (isElsewhere()) return;
    if (address === null && !told) {
      letGo(dir);
      letHoldGo(dir);
      return dropUnused();
    }
    // A second window that never kept the line, and the other one went on with the folder.
    if (!told && !existsSync(dir)) return;
    letGo(dir);
    letHoldGo(dir); // first: Claude Code may not leave us the time for more
    if (goesAs(dir) !== null) return; // it goes on elsewhere, under this address
    const { task } = now();
    const ended = { state: 'ended', task } as const;
    if (same(ended, { state: told?.state, task: told?.task })) return;
    // A renewal of the sign-in may take longer. It goes on, as it is never cut off.
    const enough = new AbortController();
    const late = sleep(waits.goodbye, undefined, { signal: enough.signal });
    const saying = async () => register(AbortSignal.timeout(waits.goodbye), about(ended));
    await Promise.race([saying(), late]).catch(() => {});
    enough.abort();
  }

  /** Holds one line, and answers how long to wait before the next. */
  async function attempt(): Promise<number> {
    // The folder of all sessions went too: onebrain disconnect did that, and it stays gone.
    if (address !== null && !existsSync(dirname(dir))) return waits.refused;
    lost = false;
    let refused = false;
    try {
      // A session that is resumed starts again, and so does one whose other window was closed.
      if (heldBy(dir) === null && stateOf(dir) === 'ended') {
        rmSync(join(dir, STATE), { force: true });
      }
      // Before it is registered, so that a /clear takes the folder along. Where messages were never
      // on there is none for all sessions, and nothing is written until they are.
      if (existsSync(dirname(dir))) {
        if (!claim()) return waits.first;
        await settle();
      }
      await hold();
    } catch (error) {
      refused = isRefusal(error);
      if (refused) dropUnused();
      else if (!lost) say(error);
    }
    if (refused) {
      wait = waits.first;
      return waits.refused;
    }
    const more = wait === waits.first && !lost ? waits.spread : wait / 2;
    const pause = wait + Math.random() * more;
    wait = Math.min(wait * 2, waits.longest);
    return pause;
  }

  async function run(): Promise<boolean> {
    // What a run asked that is over: its answers are not waited for, and its sub-agents are gone.
    safely(() => {
      if (isElsewhere()) return;
      rmSync(join(dir, ASKED), { force: true });
      if (stateOf(dir) === 'ended') endSubAgents(dir);
    })();
    while (!signal.aborted && !off) {
      let pause = waits.look;
      let enough = signal;
      again = undefined;
      follow();
      if (left.signal.aborted) break;
      if (isElsewhere()) {
        isNew = false;
        unnote(dir);
        again = new AbortController();
        enough = AbortSignal.any([signal, again.signal]);
        address = readCard(dir)?.address ?? address; // the same session
        told = undefined;
        if (pointer !== null && pointed(home, pointer).by === null) point();
        if (keeper !== heldBy(dir)) bringSubs(); // the other window took the folder just now, or this one came
        keeper = heldBy(dir);
        watchFolder(); // it goes away when the other window goes on under another id
      } else pause = await attempt();
      if (off) break;
      await sleep(pause, undefined, { signal: enough }).catch(() => {});
    }
    await goodbye();
    return left.signal.aborted && !options.signal.aborted && !off;
  }

  return {
    folder: () => dir,
    address: () => {
      safely(follow)(); // a call can come right after a /clear, before any look
      if (left.signal.aborted) return null;
      if (told || isElsewhere()) return address;
      again?.abort(); // the other window took the address along: one of our own now
      return null;
    },
    callerOf: (toolUse) => callerOf(dir, toolUse),
    addressOf: (sub) => {
      const now = folderOfNow();
      return (now && readCard(now)?.agents[sub]) || null;
    },
    asked: (ref, to, from) => {
      try {
        if (answered.has(ref)) return;
        follow();
        const { agents = {} } = readCard(dir) ?? {};
        const own = from === undefined || from === address;
        const agent = own ? '' : Object.keys(agents).find((id) => agents[id] === from);
        // A sub-agent that has ended waits for nothing.
        if (agent !== undefined) noteAsked(dir, ref, to, agent);
      } catch {} // the folder is gone: nobody waits for this answer
    },
    over: run().catch((error) => {
      say(error);
      return false;
    }),
  };
}
