import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  type AgentCommand,
  type Flags,
  type Given,
  list,
  misuse,
  number,
  text,
} from './command.ts';
import { cell, clean, columns, command, type Obj, objs, outline, str } from './print.ts';

const onServer = (help: string): Flags => ({ server: text('<name>', help) });
/** Any answer as lines, or one word for one that has nothing in it. */
const told = (answer: Obj): string => outline(answer) || 'Done';

/** One action of an operation that has several. */
const acts = (
  name: string,
  op: string,
  about: string,
  args: string,
  flags: Flags = {},
): AgentCommand => {
  const action = name.split(' ')[1];
  const body: AgentCommand['body'] = (given) => ({ action, ...given.body });
  return { name, op, change: true, about, args, flags, body, show: told };
};

const state: Flags = {
  enabled: {
    ...text('<on|off>', 'off: it takes no new agent, and those on it go on'),
    as: 'switch',
  },
  draining: { ...text('<on|off>', 'on: the same, for one on its way out or back'), as: 'switch' },
  'max-agents': {
    ...number('<n|none>', 'How many agents it takes at once. none: no limit'),
    none: true,
  },
};

const login: AgentCommand = {
  ...acts(
    'accounts login',
    'account_manage',
    `Signs an account in on a server: it prints the link to open, or what the server asks for.
With --id it goes on with a sign-in that has begun: it shows it, types into it or ends it.`,
    '[harness] [account]',
    {
      ...onServer('The server, by its name'),
      again: { help: 'Also when it is signed in there' },
      id: text('<id>', 'The sign-in that has begun'),
      input: text('<file|->', 'With --id: type what is in this file into it. - is stdin', null),
      cancel: { help: 'With --id: end it', field: null },
    },
  ),
  body: async ({ io, body, values }) => {
    const { input, cancel } = values;
    if (body.id === undefined) {
      if (body.account && input === undefined && !cancel) return { action: 'login', ...body };
      throw misuse(login, 'Name the harness and the account, or a sign-in with --id.');
    }
    if (body.harness || body.again || (cancel && input !== undefined)) {
      throw misuse(login, 'With --id: nothing more, --input or --cancel.');
    }
    if (cancel) return { action: 'login_cancel', ...body };
    if (input === undefined) return { action: 'login_read', ...body };
    const typed = input === '-' ? await io.readStdin() : fromFile(io, String(input));
    if (!typed?.trim()) throw misuse(login, 'There is nothing to type.');
    return { action: 'login_input', ...body, text: typed.trim() };
  },
  show: (answer, { io }) => {
    const { id, server, state } = answer;
    if (id && !['connected', 'failed', 'expired', 'cancelled'].includes(str(state))) {
      const go = nextOf(io, str(id), str(server));
      io.stderr(clean(`See how it goes: ${go}\nType into it: ${go} --input -\n`));
    }
    return told(answer);
  },
};
/**
 * What a file holds. A code or a password is never a word of the command: every program on this
 * machine can read a command line. So what stands there is a path, and it is not said back either.
 */
function fromFile(io: Given['io'], path: string): string {
  try {
    return readFileSync(resolve(io.cwd, path), 'utf8');
  } catch {
    throw misuse(
      login,
      'There is no file to read there. --input takes a file or - for stdin, and never the text itself: other programs on this machine can read a command line.',
    );
  }
}
const nextOf = (io: Given['io'], id: string, server: string): string =>
  command(io, 'accounts', 'login', '--id', id, ...(server ? ['--server', server] : []));

/** The commands that manage the servers and the accounts. They need agents:admin. */
export const ADMINS: AgentCommand[] = [
  acts('servers add', 'server_manage', 'Adds a server for coding agents', '<name>', {
    ssh: text('<name>', 'How ssh reaches it'),
    ...state,
  }),
  acts(
    'servers set',
    'server_manage',
    'Turns a server on or off, drains it, or says how many agents it takes',
    '<name>',
    state,
  ),
  acts('servers remove', 'server_manage', 'Takes a server off the list', '<name>'),
  login,
  acts(
    'accounts check',
    'account_manage',
    'Looks whether an account is signed in',
    '<harness> <account>',
    onServer('On this server'),
  ),
  acts(
    'accounts remove',
    'account_manage',
    'Removes an account',
    '<harness> <account>',
    onServer('On this server'),
  ),
  {
    name: 'limits',
    op: 'limits',
    change: true,
    about: 'Whether a chat whose account is used up goes on under another by itself',
    flags: { auto: { ...text('<on|off>', 'Set it, in place of reading it'), as: 'switch' } },
    body: ({ body }) => ({ action: body.auto === undefined ? 'get' : 'set', ...body }),
    show: told,
  },
  {
    name: 'webhooks',
    op: 'webhooks',
    change: true,
    about: `The addresses that are called when something happens in a chat: list (as without a word), set, remove or test.
set with an id changes that one, and without one makes one, whose secret is shown this once.`,
    args: '[action] [id]',
    flags: {
      url: text('<address>', 'With set: a public https address'),
      events: list(
        '<a,b>',
        'With set: turn.completed, approval.requested, question.requested, agent.error, pr.updated',
      ),
      root: { ...text('<id|none>', 'With set: only this chat and those under it'), none: true },
      repo: {
        ...text('<name|none>', 'With set, not with --root: only the chats of this repository'),
        none: true,
      },
      on: { ...text('<on|off>', 'With set. off: it is not called, nor told later'), as: 'switch' },
    },
    body: ({ body }) => ({ action: 'list', ...body }),
    show: ({ webhooks, secret, delivery, ...rest }) => {
      const rows = objs(webhooks).map((one) => [
        one.id,
        one.on === false ? 'off' : 'on',
        one.root ?? one.repo ?? 'every chat',
        one.events,
        one.url,
      ]);
      return [
        ...(Array.isArray(webhooks) ? [columns('WEBHOOK STATE FOR EVENTS ADDRESS', rows)] : []),
        ...(secret ? [`Its secret, shown this once: ${cell(secret)}\n`] : []),
        ...(delivery ? [outline({ delivery })] : []),
        ...(webhooks || secret || delivery ? [] : [told(rest)]),
      ].join('');
    },
  },
];
