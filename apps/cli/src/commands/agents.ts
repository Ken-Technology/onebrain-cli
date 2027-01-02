import { randomUUID } from 'node:crypto';
import { ApiError, CliError, type Command, type Io } from '../client.ts';
import { ADMINS } from './agents/admin.ts';
import { ANSWER_CHANGES, ANSWERS } from './agents/answers.ts';
import { ATTACH } from './agents/attach.ts';
import { type Ask, asking } from './agents/call.ts';
import { keyed, mayGoOut } from './agents/change.ts';
import { CHANGES } from './agents/changes.ts';
import { type AgentCommand, helpOf, misuse, read, text } from './agents/command.ts';
import { ADD_FILE, uploaded } from './agents/files.ts';
import { login, logout } from './agents/key.ts';
import { clean, exact, lines, str } from './agents/print.ts';
import { READS } from './agents/reads.ts';

const LOGIN: AgentCommand = {
  name: 'login',
  op: null,
  about: `Saves a key for onebrain agents alone, read from stdin. Every other command keeps the normal sign-in.
A server's normal sign-in is often the key of a team agent, and the coding agents act only for a person.
Make one with: onebrain admin keys create <agent of your own> --scope agents:read --scope agents:control
The key goes to this machine's own server. For a key of another server, name it with --url: ONEBRAIN_URL alone sends no key there.
ONEBRAIN_AGENTS_KEY in the environment goes before it.`,
  flags: {
    key: text('-', 'The key, from stdin'),
    url: text('<address>', "The server the key was made on, when it is not this machine's own"),
  },
  show: () => '',
  run: async ({ io, values }) => {
    if (values.key !== '-') throw misuse(LOGIN, 'The key comes from stdin: --key -');
    return login(io, values.url as string | undefined);
  },
};

const LOGOUT: AgentCommand = {
  name: 'logout',
  op: null,
  about: `Deletes the key that onebrain agents login saved on this machine. The normal sign-in is used again.
The key itself still works for whoever has it: onebrain admin keys revoke ends it.`,
  flags: {},
  show: () => '',
  run: async ({ io }) => logout(io),
};

/** Every command, by the names the server's list of operations has for them. */
export const AGENT_COMMANDS: AgentCommand[] = [
  ...CHANGES,
  ADD_FILE,
  ...ANSWER_CHANGES,
  ATTACH,
  ...READS,
  ANSWERS,
  ...ADMINS,
  LOGIN,
  LOGOUT,
];

/** What only looks, of the operations that also change something. */
const LOOKS = ['get', 'list', 'login_read'];

const isFlag = (word: string) => word.startsWith('--');

/** The command that `args` name, the one with the most words, and what is left of them. */
function find(args: string[]): { command: AgentCommand; rest: string[] } | null {
  const named = (name: string) =>
    name.split(' ').every((word, at) => (isFlag(word) ? args.includes(word) : args[at] === word));
  const [command] = AGENT_COMMANDS.filter(({ name }) => named(name)).sort(
    (a, b) => b.name.split(' ').length - a.name.split(' ').length,
  );
  if (!command) return null;
  const rest = [...args];
  for (const word of command.name.split(' ')) rest.splice(rest.indexOf(word), 1);
  return { command, rest };
}

const width = Math.max(...AGENT_COMMANDS.map(({ name }) => name.length));
const listed = (commands: AgentCommand[]) =>
  commands
    .map(
      ({ name, about }) => `\n  ${name.padEnd(width)}  ${about.split('\n')[0]?.replace(/\.$/, '')}`,
    )
    .join('');

const usage = `Start, see and steer the coding agents on the team's servers

Usage: onebrain agents <command> [words] [flags]
${listed(AGENT_COMMANDS)}

onebrain agents <command> --help shows a command's flags. Every command takes --json, which prints the
server's answer as it is, and exits 1 when it is refused and 2 when it is used wrongly.`;

function help(args: string[]): string {
  const found = find(args);
  if (found) return helpOf(found.command, AGENT_COMMANDS);
  const near = AGENT_COMMANDS.filter(({ name }) => name.startsWith(`${args[0]} `));
  return near.length ? near.map((one) => helpOf(one, [])).join('\n\n\n') : usage;
}

async function run(command: AgentCommand, args: string[], io: Io): Promise<number> {
  const given = read(command, args, io);
  // One that has no operation of its own, but calls others or none: it is signed in once it asks.
  if (command.op === null) {
    let signedIn: Promise<Ask> | undefined;
    const ask: Ask = async (...call) => {
      signedIn ??= asking(io);
      return (await signedIn)(...call);
    };
    return (await command.run?.({ ...given, ask })) ?? 0;
  }
  let body = (await command.body?.(given)) ?? given.body;
  try {
    const plain = await asking(io);
    const key = (given.values['idempotency-key'] as string | undefined) ?? randomUUID();
    const changes = command.change === true && !LOOKS.includes(str(body.action));
    if (changes) mayGoOut(io);
    if (command.flags?.attachments && body.files) {
      body = { ...body, files: await uploaded(io, plain, body.files as string[], key) };
    }
    const ask = changes ? keyed(io, plain, command.op, key) : plain;
    const all = { ...given, body, ask };
    if (command.run && (command.runs?.(all) ?? true)) return await command.run(all);
    const answer = await all.ask(command.op, body);
    const { v: _, ...said } = answer;
    io.stdout(given.json ? `${exact(answer)}\n` : lines(clean(command.show(said, all))));
    return command.ends?.(answer, all) ?? 0;
  } catch (error) {
    // Who asked for JSON gets the refusal as JSON too, and main says it in words.
    if (given.json && error instanceof ApiError) {
      const { code, message, extra } = error;
      io.stdout(`${exact({ error: { code, message, ...extra } })}\n`);
    }
    throw error;
  }
}

export default {
  name: 'agents',
  describe: usage,
  help,
  run: async (args, io) => {
    const found = find(args);
    if (!found) {
      io.stderr(
        `${args.length ? `error: no such command: ${args.slice(0, 2).join(' ')}\n` : ''}${help(args)}\n`,
      );
      return 2;
    }
    try {
      return await run(found.command, found.rest, io);
    } catch (error) {
      // What the server or an agent wrote is part of a refusal: it goes to the terminal too.
      if (error instanceof ApiError) error.message = clean(error.message);
      else if (error instanceof CliError) error.message = clean(error.message);
      throw error;
    }
  },
} satisfies Command;
