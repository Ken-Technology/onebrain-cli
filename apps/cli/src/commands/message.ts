import { parseArgs } from 'node:util';
import { ANY_ADDRESS, RANDOM_ADDRESS } from '@useonebrain/sdk';
import { refusal, whyPrivate } from '../capture/private.ts';
import { type Command, type Io, unwrap } from '../client.ts';
import { oneLine } from '../hook.ts';
import { carryOver, unanswered } from '../messages/carried.ts';
import { cleaned, named, printed, typed } from '../messages/clean.ts';
import { withFiles } from '../messages/find-files.ts';
import { mailDir, readCard } from '../messages/mail.ts';
import { maskedLine } from '../messages/masked.ts';
import { printSearch } from '../messages/search.ts';
import { noteAsked } from '../messages/wake.ts';

const USAGE = `Usage: onebrain message <to> <text...|-> [--needs-reply] [--from <address>]
       onebrain message --reply-to <id> <text...|-> [--from <address>]
       onebrain message --find [words...] [--json]
       onebrain message log [--with <address>] [--kind <kinds>] [--limit <n>] [--before <id>] [--json]
       onebrain message log --search "<words>" [--json]
       onebrain message --unanswered [--from <address>] [--json]
       onebrain message --carry <session> --as <session>`;

/**
 * The seven forms, and the flags each takes. An answer may name who asked in front of --reply-to, as
 * agents write it: the server refuses it when that is anybody else (DEV-33777). It cannot ask.
 */
const FLAGS = {
  send: ['needs-reply', 'from', 'reply-to'],
  reply: ['reply-to', 'from'],
  find: ['find', 'from', 'json'],
  log: ['with', 'kind', 'limit', 'before', 'json'],
  search: ['search', 'json'],
  unanswered: ['unanswered', 'from', 'json'],
  carry: ['carry', 'as'],
};
/**
 * What <to> can be. An address is k7f2, k7f2.1 for a sub-agent, or the fixed address of an agent,
 * such as grok-bot, which has a dash or more than 6 characters: so none is the word log.
 */
const isTo = (word: string, address = ANY_ADDRESS) =>
  word === 'orchestrator' || word === 'sub-agents' || address.test(word);
/** The messages of one page of the log when nobody says how many. */
const PAGE = 50;
/** The kinds of a message, as --kind names them. */
const KINDS = ['note', 'question', 'answer', 'notice'];
const WHO = {
  self: 'this agent',
  orchestrator: 'your orchestrator',
  sub_agent: 'your sub-agent',
  sibling: 'another agent of yours',
  yours: 'another agent of yours',
};

const parse = (args: string[]) =>
  parseArgs({
    args,
    allowPositionals: true,
    tokens: true,
    options: {
      'needs-reply': { type: 'boolean' },
      from: { type: 'string' },
      'reply-to': { type: 'string' },
      find: { type: 'boolean' },
      json: { type: 'boolean' },
      with: { type: 'string' },
      kind: { type: 'string' },
      limit: { type: 'string' },
      before: { type: 'string' },
      search: { type: 'string' },
      unanswered: { type: 'boolean' },
      carry: { type: 'string' },
      as: { type: 'string' },
    },
  });
type Given = ReturnType<typeof parse>;

/**
 * Which form it is. A receiver or `log` counts only in front of --reply-to and --find: after them
 * every word is text, or looked for. In front of an answer only an address such as k7f2 is a
 * receiver: a fixed address is shaped like a word, and `confirmed --reply-to 4hzk` is an answer.
 */
function formOf({ values, tokens }: Given): keyof typeof FLAGS {
  if (values.unanswered) return 'unanswered';
  if (values.carry !== undefined) return 'carry';
  const first = tokens.find(
    (token) =>
      token.kind === 'positional' ||
      (token.kind === 'option' && (token.name === 'reply-to' || token.name === 'find')),
  );
  const word = first?.kind === 'positional' ? first.value : '';
  if (word === 'log') return values.search === undefined ? 'log' : 'search';
  if (isTo(word, values['reply-to'] === undefined ? ANY_ADDRESS : RANDOM_ADDRESS)) return 'send';
  if (values['reply-to'] !== undefined) return 'reply';
  return values.find ? 'find' : 'send';
}

/** What others wrote, without the characters a terminal would act on. */
const plain = (text: string) => text.replace(/(?![\t\n])\p{Cc}/gu, '');
/** The same as a part of one line. */
const part = (text: string | null) => oneLine(plain(text ?? '')) || '-';

/** The session of Claude Code this runs in, once it has an address. A sub-agent's commands get the one of its session. */
function sessionHere(io: Io): { dir: string; address: string } | null {
  const dir = mailDir(io.home, 'claude-code', io.env.CLAUDE_CODE_SESSION_ID ?? '');
  const address = dir && readCard(dir)?.address;
  return dir && address ? { dir, address } : null;
}

async function send(io: Io, { values, positionals }: Given, to: string | undefined) {
  const given = positionals.join(' ');
  const words = given && given !== '-' ? given : await io.readStdin();
  if (!words?.trim()) {
    io.stderr(`${USAGE}\n`);
    return 2;
  }
  // From a folder marked only as private it may: the server keeps it to agents of the same person.
  // It is told so, and then takes no sender but a session of such a folder, whatever --from names.
  const why = whyPrivate(io.cwd, io.home);
  if (why && why.mark !== 'private') {
    io.stderr(`${refusal(why)}\n`);
    return 1;
  }
  const here = sessionHere(io);
  const from = values.from ?? here?.address;
  if (!from) {
    io.stderr(
      'There is no agent session here to write from. Pass --from with the address of one of yours.\n',
    );
    return 1;
  }
  // Imported only here: it takes about 90 ms to load, which the log would pay too.
  const { maskSecrets } = await import('@useonebrain/sdk/redaction');
  const { text, masked } = maskSecrets(words);
  const { api, workspace } = await io.client();
  const replyTo = values['reply-to'];
  const inPrivate = why ? { private: true } : {};
  const { data } = unwrap(
    await api.POST('/v1/workspaces/{workspace}/agent-messages', {
      params: { path: { workspace } },
      body:
        replyTo !== undefined
          ? { from, text, ...inPrivate, replyTo, ...(to === undefined ? {} : { to }) }
          : {
              from,
              text,
              ...inPrivate,
              to: to as string,
              ...(values['needs-reply'] ? { needsReply: true } : {}),
            },
    }),
  );
  for (const one of data) {
    if (one.ref && here && from === here.address) {
      try {
        noteAsked(here.dir, one.ref, one.to);
      } catch {} // a headless run then does not wait for this answer
    }
    if (one.note) io.stdout(`${one.note}.\n`);
    else if (one.state === 'checking') {
      io.stdout(`To ${one.to}, once the access rules were asked.\n`);
    } else if (one.ref) io.stdout(`Asked ${one.to}. Its answer names ${one.ref}.\n`);
    else io.stdout(`Sent to ${one.to}.\n`);
  }
  // The server cannot tell the session from a sub-agent in it, which runs the same command.
  if (to === 'sub-agents' || data.some((one) => one.to.startsWith(`${from}.`))) {
    io.stdout('It is not shown as from their orchestrator: only the tool message does that.\n');
  }
  if (masked > 0) io.stdout(`${maskedLine(masked)}\n`);
  return 0;
}

/** When an agent with a fixed address last called, to the minute. */
const lastCall = (calledAt: string | null | undefined): string =>
  calledAt ? `last call ${calledAt.slice(0, 16).replace('T', ' ')} UTC` : 'never called';

async function find(io: Io, { values, positionals }: Given) {
  const from = values.from ?? sessionHere(io)?.address;
  const { api, workspace } = await io.client();
  const response = unwrap(
    await api.GET('/v1/workspaces/{workspace}/agent-sessions', {
      params: {
        path: { workspace },
        // A word that names a file here says its repository too: who changed it is found by both.
        query: {
          find: withFiles(positionals.join(' '), io.cwd, io.home),
          ...(from ? { from } : {}),
        },
      },
    }),
  );
  if (values.json) {
    io.stdout(`${JSON.stringify(cleaned(response), null, 2)}\n`);
    return 0;
  }
  for (const one of response.data) {
    const { address, state, relation, who, repo, branch, task } = one;
    const is = relation === 'teammate' ? `${named(who ?? 'a teammate')}'s agent` : WHO[relation];
    // It is there whether it runs or not: a message waits until its next call.
    const stays = one.fixed ? [`fixed address, ${lastCall(one.calledAt)}`] : [];
    const ours = [address, state, is, ...stays].map(part).join('  ');
    const theirs = [repo, branch, task].map(part).join('  ');
    io.stdout(`${printed(`${ours}  ${typed(theirs + foundBy(response.data, address))}`)}\n`);
  }
  if (response.data.length === 0) io.stderr('No agents.\n');
  return 0;
}

/** Behind the line of an agent that find answers: the files it was found by (DEV-35730). */
function foundBy(agents: { address: string; files?: string[] }[], address: string): string {
  const files = agents.find((one) => one.address === address)?.files ?? [];
  return files.length > 0 ? `  changed ${files.map(part).join(', ')}` : '';
}

async function log(io: Io, { values, positionals }: Given) {
  const limit = values.limit === undefined ? PAGE : Number(values.limit);
  const kinds = values.kind?.split(',').map((one) => one.trim());
  if (
    positionals.length > 1 ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    kinds?.some((one) => !KINDS.includes(one))
  ) {
    io.stderr(`${USAGE}\n`);
    return 2;
  }
  const { with: agent, before } = values;
  const kind = kinds?.join(',');
  const { api, workspace } = await io.client();
  const response = unwrap(
    await api.GET('/v1/workspaces/{workspace}/agent-messages', {
      params: {
        path: { workspace },
        query: {
          limit,
          ...(agent === undefined ? {} : { with: agent }),
          ...(before === undefined ? {} : { before }),
          ...(kind === undefined ? {} : { kind }),
        },
      },
    }),
  );
  // A server from before --kind answers every kind: the same page then, less what was not asked for.
  const full = response.data.length >= limit;
  // Where the page goes on, also when nothing of it is left: older ones may be of these kinds.
  const end = response.data.at(-1)?.id;
  if (kinds) response.data = response.data.filter((one) => kinds.includes(one.kind));
  if (values.json) {
    io.stdout(`${JSON.stringify(cleaned(response), null, 2)}\n`);
    return 0;
  }
  for (const one of response.data) {
    // No address and no notice: a person wrote it, or a session that turned private since.
    const name = named(part(one.fromWho));
    const from =
      one.kind === 'notice' ? 'One Brain' : one.from === null ? name : `${one.from} (${name})`;
    const whose = named(part(one.toWho));
    const to = one.to === null ? whose : `${one.to} (${whose})`;
    const text = one.text === null ? '(deleted)' : plain(one.text).trimEnd();
    const head = `${one.sentAt}  ${one.kind}  ${from} -> ${to}  ${one.state}`;
    const below = `\n${text.replace(/^/gm, '  ')}`;
    io.stdout(
      `${one.kind === 'notice' ? printed(typed(head) + below) : printed(typed(head + below))}\n`,
    );
  }
  if (response.data.length === 0 && !(full && kinds)) io.stderr('No messages.\n');
  else if (full) {
    const flags = {
      before: end,
      with: agent,
      kind,
      limit: values.limit,
      workspace: io.workspace,
    };
    const again = Object.entries(flags).flatMap(([flag, value]) =>
      value ? [`--${flag} ${value}`] : [],
    );
    io.stderr(`Older ones: onebrain message log ${again.join(' ')}\n`);
  }
  return 0;
}

async function search(io: Io, { values, positionals }: Given) {
  if (positionals.length > 1 || !values.search?.trim()) {
    io.stderr(`${USAGE}\n`);
    return 2;
  }
  io.stdout(await printSearch(await io.client(), values.search, values.json === true));
  return 0;
}

/** The questions this agent got and has not answered, in the words they came in. */
async function open(io: Io, { values, positionals }: Given) {
  const from = values.from ?? sessionHere(io)?.address;
  if (positionals.length > 0 || !from) {
    io.stderr(
      positionals.length > 0
        ? `${USAGE}\n`
        : 'There is no agent session here. Pass --from with the address of one of yours.\n',
    );
    return positionals.length > 0 ? 2 : 1;
  }
  const data = await unanswered(await io.client(), from);
  if (values.json) {
    // `cleaned` takes the tags out of a text, and the ref to answer under stands in the one of `show`.
    const refs = data.map(
      ({ show }) => /^<onebrain-message [^>]*? question="(\w+)"/.exec(show)?.[1],
    );
    const open = data.map((one, at) => ({ ref: refs[at] ?? null, ...cleaned(one) }));
    io.stdout(`${JSON.stringify({ data: open }, null, 2)}\n`);
  } else for (const { show } of data) io.stdout(`${plain(show)}\n`);
  if (data.length === 0) io.stderr('No question waits for an answer of yours.\n');
  return 0;
}

const CARRIED = {
  nobody: 'That session has no address: nothing to carry.',
  noted: 'Noted: when that session ends, nobody hears that it did. Run this again once it has.',
  held: 'That session still runs, so it keeps its address.',
  taken: 'The other session has an address of its own already, so this one has ended.',
};
/** For whoever ends a Claude Code and starts its conversation again as another session (carried.ts). */
async function carried(io: Io, { values, positionals }: Given) {
  if (positionals.length > 0 || !values.as) {
    io.stderr(`${USAGE}\n`);
    return 2;
  }
  const went = await carryOver(io.home, values.carry as string, values.as, () => io.client());
  if (typeof went === 'string') {
    io.stdout(`${CARRIED[went]}\n`);
    return went === 'held' || went === 'taken' ? 1 : 0;
  }
  const { address, questions } = went;
  if (questions === null) {
    io.stdout(`${address} goes on there.\n`);
    io.stderr(
      `Its unanswered questions could not be read. There: onebrain message --unanswered --from ${address}\n`,
    );
    return 0;
  }
  io.stdout(
    `${address} goes on there, with ${questions} unanswered question${questions === 1 ? '' : 's'}.\n`,
  );
  return 0;
}

export default {
  name: 'message',
  describe: [
    'Message another AI agent, answer one, find one, or read what was said',
    '',
    USAGE,
    '',
    '<to> is an address such as k7f2 or grok-bot, orchestrator or sub-agents. The sender is the session the',
    'command runs in; a sub-agent passes its own address with --from. An agent never reads what comes',
    'from here as the words of its orchestrator: the tool message is for that.',
    '',
    '<kinds> is one or more of note, question, answer and notice, with commas between. A notice is',
    "One Brain's own, as that two agents changed one file, and most of a log is notices. To see only",
    'what agents and people wrote: onebrain message log --kind note,question,answer',
    'The log prints times in UTC, and so does log --search.',
    '',
    '--unanswered prints the questions this agent got and has not answered, oldest first. --carry is for',
    'whoever starts the conversation of a Claude Code session again as another session: it goes on under its',
    'address, with its mail and those questions. Run it before the first one ends, and again after.',
  ].join('\n'),
  run: async (args, io) => {
    let given: Given;
    try {
      given = parse(args);
    } catch (error) {
      io.stderr(`error: ${(error as Error).message}\n${USAGE}\n`);
      return 2;
    }
    const form = formOf(given);
    const { values } = given;
    const strange =
      Object.keys(values).some((flag) => !FLAGS[form].includes(flag)) ||
      (values['needs-reply'] === true && values['reply-to'] !== undefined);
    const to = form === 'send' && !strange ? given.positionals.shift() : undefined;
    if (strange || (form === 'send' && !to)) {
      io.stderr(`${USAGE}\n`);
      return 2;
    }
    if (form === 'log') return log(io, given);
    if (form === 'search') return search(io, given);
    if (form === 'unanswered') return open(io, given);
    if (form === 'carry') return carried(io, given);
    return form === 'find' ? find(io, given) : send(io, given, to);
  },
} satisfies Command;
