import { addAbortSignal } from 'node:stream';
import { ApiError, CliError, noAnswer } from '../../client.ts';
import { linesOf } from '../mcp.ts';
import type { Ask } from './call.ts';
import { keyed, mayGoOut } from './change.ts';
import { CHANGES } from './changes.ts';
import { type AgentCommand, type Given, misuse, read } from './command.ts';
import { happening } from './follow.ts';
import { cell, clean, command, type Obj, obj, objs, str } from './print.ts';
import { descendants, printThread } from './reads.ts';

const HOW =
  'Each line you type goes to the agent. /answer, /interrupt and /stop do what they say, and /<name> runs a command or a skill.\n/detach or Ctrl-C leaves, and the agent goes on.\n';
const ANSWER = '/answer <option or your own words>, or with several open: /answer <request> <...>';

/** What waits for an answer in a thread, as its snapshot and its events say it. */
export function openRequests(id: string) {
  const open = new Map<string, Obj>();
  const chatOf = (one: Obj) => str(one.chat_id) || str(one.chat) || id;
  const keyOf = (one: Obj) => `${chatOf(one)} ${str(one.request)}`;
  const add = (one: Obj) => open.set(keyOf(one), one);
  return {
    all: () => [...open.values()],
    chatOf,
    /** Goes by an answer of `read` or `events`. The requests that are new in it and still open. */
    note: (answer: Obj): Obj[] => {
      const asked = objs(answer.requests).filter((one) => one.request !== undefined);
      if (Array.isArray(answer.requests)) open.clear(); // a snapshot has all there are
      for (const one of asked) add(one);
      for (const event of objs(answer.events)) {
        const type = str(event.type);
        if (type.endsWith('.request')) {
          asked.push(event);
          add(event);
        } else if (type.endsWith('.resolved')) open.delete(keyOf(event));
        else if (type === 'turn.end') {
          for (const [key, one] of open) if (chatOf(one) === chatOf(event)) open.delete(key);
        }
      }
      return asked.filter((one) => open.get(keyOf(one)) === one);
    },
    /** The server took this answer. The event that says so may be of a chat that is not shown. */
    taken: ({ id: chat, request }: Obj) => open.delete(`${str(chat)} ${str(request)}`),
  };
}
type Open = ReturnType<typeof openRequests>;

const commandOf = (name: string) => CHANGES.find((one) => one.name === name) as AgentCommand;

/** Words as a shell reads them, for the flags of the command `answer`. */
const wordsOf = (said: string): string[] =>
  (said.match(/(?:[^\s"']|"[^"]*"|'[^']*')+/g) ?? []).map((word) =>
    word.replace(/"([^"]*)"|'([^']*)'/g, (_, double, single) => double ?? single),
  );

/** What `/answer ...` sends. The flags of `onebrain agents answer` work here too. */
async function answerOf({ io, body }: Given, said: string, open: Open): Promise<Obj> {
  const wrong = (why: string) => new CliError(`${why}\n${ANSWER}`);
  if (/(^|\s)--(option|answers?)\b/.test(said)) {
    const used = commandOf('answer');
    const words = wordsOf(said);
    const about = open.all().find((one) => str(one.request) === words[0]);
    const given = read(used, [about ? open.chatOf(about) : str(body.id), ...words], io);
    return (await used.body?.(given)) ?? given.body;
  }
  const all = open.all();
  if (all.length === 0) throw wrong('Nothing waits for an answer.');
  const [first = ''] = said.split(/\s/, 1);
  const rest = said.slice(first.length).trim();
  const named = rest ? all.find((one) => str(one.request) === first) : undefined;
  const request = named ?? (all.length === 1 ? all[0] : undefined);
  if (!request) {
    throw wrong(`Say which: ${all.map((one) => cell(one.request)).join(', ')} wait for an answer.`);
  }
  const words = named ? rest : said;
  if (!words) throw wrong('The answer is missing.');
  const about = { id: open.chatOf(request), request: str(request.request) };
  const pick = (options: unknown) =>
    str(objs(options).find(({ label }) => str(label).toLowerCase() === words.toLowerCase())?.id) ||
    words;
  const questions = objs(request.questions);
  const [only] = questions;
  if (!only) return { ...about, option: pick(request.options) };
  if (questions.length === 1)
    return { ...about, answers: { [str(only.id)]: [pick(only.options)] } };
  const each = questions.map(({ id }) => `--answer '${cell(id)}=...'`).join(' ');
  throw new CliError(`It asks several things: /answer ${cell(request.request)} ${each}`);
}

/**
 * The call that `/word said` stands for: a command of the chat's harness, or a skill. Null when it has
 * none of that name, as for a message that only begins like one, or for coding agents without the list.
 */
async function picked(ask: Ask, id: string, word: string, said: string) {
  const name = /^\/(\w[\w:.-]*)$/.exec(word)?.[1]?.toLowerCase();
  if (!name) return null;
  let menu: Obj;
  try {
    menu = await ask('commands', { id });
  } catch (error) {
    if (error instanceof ApiError && [400, 404].includes(error.status)) return null;
    throw error;
  }
  const isIt = ({ name: own, id: long, aliases }: Obj) =>
    [own, long, ...(Array.isArray(aliases) ? aliases : [])].some(
      (one) => str(one).toLowerCase() === name,
    );
  const more = said ? { args: said } : {};
  const command = objs(menu.commands).find(isIt);
  const skills = command ? [] : objs(menu.skills).filter(isIt);
  const only = command ?? (skills.length === 1 ? skills[0] : undefined);
  if (only?.can === false) throw new CliError(str(only.why) || `${word} cannot run here.`);
  if (command) return ['command_run', { id, name: str(command.name), ...more }] as const;
  if (skills.length === 0) return null;
  // With several the server says which there are.
  return ['skill_invoke', { id, skill: str(only?.id) || word.slice(1), ...more }] as const;
}

/**
 * Shows a chat as it goes on and sends it what is typed, until the chat has ended or somebody leaves:
 * with `/detach`, or with `leaving`, which Ctrl-C aborts. Leaving ends nothing but this.
 */
export async function attached(
  given: Given,
  input: AsyncIterable<Uint8Array>,
  leaving: AbortController,
  isTerminal = false,
): Promise<number> {
  const { io, body } = given;
  const id = str(body.id);
  const { signal } = leaving;
  const ask: Ask = (op, sent) => given.ask(op, sent, signal);
  const open = openRequests(id);
  const show = (answer: Obj) => {
    printThread(given, answer);
    for (const one of open.note(answer)) {
      const how = `/answer ${cell(one.request)} <option or your own words>`;
      io.stderr(clean(`Answer it here with: ${how}\n`));
    }
  };

  let stopped = false; // by a /stop in here
  const bye = () =>
    io.stderr(
      stopped
        ? `Detached. You stopped ${id}. To bring it back: ${command(io, 'resume', id)}\n`
        : `Detached. ${id} was not stopped, it goes on. To come back: ${command(io, 'attach', id)}\n`,
    );

  let snapshot: Obj;
  try {
    snapshot = await ask('read', { id });
  } catch (error) {
    if (!signal.aborted) throw error;
    bye();
    return 0;
  }
  const { title, state } = obj(snapshot.chat);
  io.stderr(clean(`${id} is ${cell(state)}: ${cell(title)}\n${HOW}`));
  show(snapshot);
  const following = (async () => {
    const from = { ...body, cursor: snapshot.cursor };
    for await (const answer of happening(io, ask, from, true, signal)) show(answer);
    return signal.aborted ? 'left' : 'ended';
  })();

  const act = async (line: string): Promise<void> => {
    const [, word, said = ''] = /^\s*(\/\S+)?\s*(.*?)\s*$/s.exec(line) ?? [];
    // One of ours with more behind it goes to the agent: it may be a message that only begins like that.
    let [op, sent, says] = ['send', { id, text: line.trim() } as Obj, ''];
    if (word === '/interrupt' && !said) [op, sent, says] = ['interrupt', { id }, 'Interrupted'];
    if (word === '/stop' && !said) [op, sent, says] = ['stop', { id }, 'Stopped'];
    if (word === '/answer') {
      [op, sent, says] = ['answer', await answerOf(given, said, open), 'Answered'];
    }
    mayGoOut(io);
    if (word && !['/answer', '/interrupt', '/stop'].includes(word)) {
      [op, sent] = (await picked(ask, id, word, said)) ?? [op, sent];
    }
    const took = await keyed(io, ask, op, undefined, signal)(op, sent); // a key for each line
    if (op === 'answer') open.taken(sent);
    if (says) io.stderr(`${says}\n`);
    if (op === 'command_run') {
      if (took.done === false) {
        throw new CliError(str(obj(took.result).text) || `${word} was not done.`);
      }
      // What it said comes as the event command.result, and is shown as one.
      if (took.waits) io.stderr('Its result comes here when it is there.\n');
    }
    if (op !== 'stop') return;
    stopped = true;
    commandOf(op).ends?.(took, given); // names what may still run
  };
  const typing = (async () => {
    for await (const line of linesOf(input)) {
      if (/^\s*\/detach\s*$/.test(line)) return 'left';
      if (!line.trim()) continue;
      try {
        await act(line);
      } catch (error) {
        if (signal.aborted) return 'left';
        const why = error instanceof CliError ? error.message : noAnswer(error);
        if (why === null) throw error;
        io.stderr(`${clean(`error: ${why}`)}\n`); // and the next line may do better
      }
    }
    // Ctrl-D leaves too. Without a terminal there is nothing more to send, and all there is to see.
    return isTerminal ? 'left' : following;
  })();
  const left = new Promise<'left'>((resolve) => {
    signal.addEventListener('abort', () => resolve('left'), { once: true });
  });

  try {
    const how = await Promise.race([following, typing, left]);
    if (how === 'ended') {
      io.stderr(`${id} has ended. To bring it back: ${command(io, 'resume', id)}\n`);
    } else bye();
    return 0;
  } finally {
    leaving.abort();
    for (const one of [following, typing]) one.catch(() => {}); // cut off in the middle
  }
}

export const ATTACH: AgentCommand = {
  name: 'attach',
  op: null, // it calls several
  about: `Shows a chat as it goes on, and sends it each line you type.
/answer, /interrupt and /stop do what they say, and /<name> runs a command or a skill of
onebrain agents commands. /detach, Ctrl-C or Ctrl-D leaves: the agent goes on.
What comes from a file or a pipe is sent too, and then it shows the chat until it has ended.`,
  args: '<id>',
  flags: descendants,
  show: () => '',
  run: async (given) => {
    if (!str(given.body.id).trim()) throw misuse(ATTACH, '<id> is missing.');
    const leaving = new AbortController();
    process.once('SIGINT', () => leaving.abort());
    const input = addAbortSignal(leaving.signal, process.stdin);
    return attached(given, input, leaving, process.stdin.isTTY);
  },
};
