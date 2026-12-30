import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { refusal, whyPrivate } from '../../capture/private.ts';
import { ApiError, CliError, type Io } from '../../client.ts';
import { type Ask, pause, unanswered } from './call.ts';
import { type AgentCommand, type Flags, type Given, misuse } from './command.ts';
import { endOf, happening, waiting } from './follow.ts';
import { clean, exact, lines, type Obj, obj, str } from './print.ts';
import { printThread } from './reads.ts';

/** As with `onebrain message`: what is said in a folder marked --never stays on this machine. */
export function mayGoOut({ cwd, home }: Io): void {
  const why = whyPrivate(cwd, home);
  if (why && why.mark !== 'private') throw new CliError(refusal(why, 'Nothing was sent'));
}

/** Seconds before each new try while the server is gone: together a minute, and a deploy takes less. */
const PAUSES = [2, 4, 8, 16, 30];
/**
 * When the server itself says after this long that it does not know yet, the change is at work. A line
 * that is dead and a server that is full take their time too, and there nothing is.
 */
const HELD_MS = 10_000;
/** How long a change at work is asked about: a start can fetch a whole repository first. */
const LONGEST_MS = 15 * 60_000;

/** Whether nothing was changed for sure: the call was turned away as the server is full, or never arrived. */
const cameToNothing = (error: unknown, why: string): boolean =>
  error instanceof ApiError
    ? error.code === 'busy'
    : ['UND_ERR_CONNECT_TIMEOUT', 'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN'].includes(why);

/**
 * `ask`, where every call of `op` has a key: the given one, or one of its own. While nobody can say
 * whether the change was made it is asked again, and always with that key, so it is made once. Not
 * after `left` aborted.
 */
export function keyed(
  io: Io,
  ask: Ask,
  op: string,
  key: string = randomUUID(),
  left?: AbortSignal,
): Ask {
  return async (called, body) => {
    if (called !== op) return ask(called, body);
    const end = performance.now() + LONGEST_MS;
    const unsure = (error: unknown) => {
      io.stderr(
        `Nobody can say whether it was done. The same command with --idempotency-key ${key} asks again, and it is done once.\n`,
      );
      return error;
    };
    for (let gone = 0, tries = 0, open = false; ; tries++) {
      const began = performance.now();
      try {
        return await ask(op, { ...body, idempotency_key: key });
      } catch (error) {
        const why = unanswered(error);
        if (why === null) {
          throw error instanceof ApiError && error.status >= 500 ? unsure(error) : error;
        }
        const now = performance.now();
        const nothing = cameToNothing(error, why);
        open ||= !nothing;
        const wait = PAUSES[gone];
        gone = error instanceof ApiError && !nothing && now - began >= HELD_MS ? 0 : gone + 1;
        if (wait === undefined || now > end) throw open ? unsure(error) : error;
        if (tries === 0) {
          io.stderr(clean(`No answer yet (${why}). Asking again with the same key: ${key}\n`));
        }
        await pause(wait * 1000, left);
        if (left?.aborted) throw error;
      }
    }
  };
}

export const FILE: Flags = {
  file: { value: '<path|->', help: 'Read the text from this file, or from stdin', field: null },
};

/**
 * The body with its text: the words of the command, a file, or stdin for `-` and for nothing. Where it
 * can go `without` one, nothing is no text, and stdin is read only when it is named.
 */
export async function withText(
  used: AgentCommand,
  { io, body, values }: Omit<Given, 'ask'>,
  name: 'prompt' | 'text',
  without = false,
): Promise<Obj> {
  const { [name]: words, ...rest } = body;
  const said = (words as string[] | undefined)?.join(' ');
  if (without && said === undefined && values.file === undefined) return rest;
  if (said !== undefined && values.file !== undefined) {
    throw misuse(used, `The ${name} comes from the words or from --file, not from both.`);
  }
  const from = values.file === undefined ? (said ?? '-') : str(values.file);
  let text: string | null = from;
  if (from === '-') text = await io.readStdin();
  else if (values.file !== undefined) {
    try {
      text = readFileSync(resolve(io.cwd, from), 'utf8');
    } catch (error) {
      throw new CliError(`Cannot read ${from}: ${(error as NodeJS.ErrnoException).code}`);
    }
  }
  if (text?.trim()) return { ...rest, [name]: text.trimEnd() };
  if (without) return rest;
  throw misuse(used, `The ${name} is missing.`);
}

const AFTER: Flags = {
  wait: {
    help: 'Wait for the answer and print it. Exit codes: 0 done, 1 failed, 2 it waits for an answer',
    field: null,
  },
  follow: { help: 'Show what happens from here on, until the chat has ended', field: null },
};

/** A changing command after which --wait and --follow go on with its chat. */
export function going(command: AgentCommand): AgentCommand {
  const used: AgentCommand = {
    ...command,
    flags: { ...command.flags, ...AFTER },
    runs: ({ values }) => values.wait === true || values.follow === true,
    run: async (given) => {
      const { io, ask, body, values, json } = given;
      if (values.wait && values.follow) throw misuse(used, 'Take --wait or --follow, not both.');
      const op = str(used.op);
      // Its turn may begin before the answer is here: a chat that is there is followed from before it.
      const old = values.follow === true && op !== 'fork' && body.id !== undefined;
      const { cursor } = old ? await ask('read', { id: body.id, messages: 1 }) : {};
      const answer = await ask(op, body);
      if (json) io.stdout(`${exact(answer, 0)}\n`);
      else io.stderr(lines(clean(used.show(answer, given))));
      const id = str(obj(answer.chat).id) || str(body.id);
      if (values.follow) {
        const thread = { ...given, body: { id } };
        const from = cursor ? { id, cursor } : { id };
        for await (const one of happening(io, ask, from, true)) printThread(thread, one);
        return 0;
      }
      const end = await waiting(io, ask, { id }, undefined, true);
      if (json) io.stdout(`${exact(end, 0)}\n`);
      return endOf(io, end, undefined, json);
    },
  };
  return used;
}
