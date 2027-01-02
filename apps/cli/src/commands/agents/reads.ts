import {
  type AgentCommand,
  type Flag,
  type Flags,
  type Given,
  list,
  misuse,
  number,
  text,
} from './command.ts';
import { missingText, threadText } from './events.ts';
import { endOf, happening, waiting } from './follow.ts';
import {
  cell,
  clean,
  columns,
  command,
  day,
  exact,
  facts,
  lines,
  type Obj,
  obj,
  objs,
  outline,
  str,
} from './print.ts';

const repo: Flags = { repo: text('<name>', 'A repository, as options names it') };
const there: Flags = {
  ...repo,
  server: text('<name>', 'On this server, by its name in servers', 'box'),
};
const limit: Flags = { limit: number('<n>', 'How many at most') };
/** What leaves some rows of a long answer, or makes it short. */
const narrowed = (brief: string): Flags => ({
  harness: text('<name>', 'Only of this one: claude, codex, grok, cursor or opencode'),
  server: there.server as Flag,
  brief: { help: brief },
});
const NEXT = 'Go on from here: the page before names it';
const paged: Flags = { ...limit, cursor: text('<cursor>', NEXT) };
const cut: Flags = { offset: number('<n>', NEXT), ...limit };
export const descendants: Flags = {
  descendants: { help: 'With its sub-agents, under one cursor' },
};

export const model: Flags = {
  model: text('<id>', 'A model, by its id in options'),
  effort: text('<effort>', 'How hard it thinks: one of the efforts options has for the model'),
};
/** Which vendor, which account and which server. */
export const choice: Flags = {
  server: text(
    '<name>',
    'A name of servers, or auto. A named one is only ever replaced by a fallback',
    'box',
  ),
  'allowed-servers': list(
    '<a,b>',
    'The only servers auto and a fallback may take',
    'allowed_boxes',
  ),
  'excluded-servers': list('<a,b>', 'Servers it must not run on', 'excluded_boxes'),
  'on-capacity': text('<what>', 'With no free slot: fail (as without this), queue or fallback'),
  ...repo,
  harness: text('<name>', 'claude, codex, grok, cursor or opencode'),
  account: text('<name>', 'An account, or auto: the one with the most use left'),
};

/** Prints `text`, or says on stderr that there is nothing. */
export const orNone = ({ io }: Given, rows: unknown[], none: string, some: string): string => {
  if (rows.length === 0) io.stderr(`${none}\n`);
  return rows.length === 0 ? '' : some;
};
const more = ({ io, again }: Given, flag: string, at: unknown): void => {
  if (str(at)) io.stderr(`There is more: ${clean(again({ [flag]: str(at) }))}\n`);
};

const agent = (chat: Obj) => [chat.harness, chat.model].map(str).filter(Boolean).join(' ');
const chatRow = (chat: Obj) => [
  chat.id,
  chat.state,
  chat.box,
  agent(chat),
  day(chat.updated_at),
  chat.title,
];
const chatTable = (chats: Obj[]) =>
  columns('CHAT STATE SERVER AGENT UPDATED TITLE', chats.map(chatRow));

/** One chat: what it is, and where it runs. */
export function chatText(chat: Obj): string {
  const { id, title, state, box, account, cwd, branch, repo, linear, parent, effort } = chat;
  const meta = obj(chat.meta);
  return `${cell(id)}  ${cell(title)}\n${facts({
    state,
    server: box,
    agent: agent(chat),
    effort: effort ?? meta.effort,
    mode: chat.mode ?? meta.mode,
    account,
    repository: repo,
    branch,
    folder: cwd,
    linear,
    parent,
    share: obj(meta.share).url ?? chat.share_folder,
    updated: day(chat.updated_at),
  })}`;
}

const used = (reading: unknown): string => {
  const { used } = obj(reading);
  return used === undefined || used === null ? '' : `${cell(used)}%`;
};
const plans = (accounts: Obj[]) =>
  columns(
    'HARNESS ACCOUNT NAME WEEKLY 5-HOUR SIGNED-IN',
    accounts.map((one) => {
      const usage = { ...one, ...obj(one.usage) };
      const where = objs(one.logins).filter(({ state }) => state === 'signed_in');
      return [
        one.harness,
        one.account,
        one.name,
        used(usage.weekly),
        used(usage.five_hour),
        one.logins ? where.map((login) => login.server) : one.servers,
      ];
    }),
  );

/** A figure of a use: ~ for an estimate, + where a part of the sum is unknown, - where nobody said. */
const figure = (value: unknown): string => {
  const { value: number, source, partial } = obj(value);
  if (typeof number !== 'number') return '-';
  const short = Number.isInteger(number) ? number : Number(number.toFixed(4));
  return `${source === 'estimated' ? '~' : ''}${short}${partial ? '+' : ''}`;
};
const useRow = (name: string, one: Obj) => {
  const { used, size } = obj(one.context);
  const figures = [one.input, one.cached, one.output, one.reasoning, used, size, one.cost];
  return [name, ...figures.map(figure)];
};

function usageText(answer: Obj, given: Given): string {
  if (answer.accounts) return plans(objs(answer.accounts));
  if (!answer.thread) return outline(answer);
  const rows = [
    ...objs(answer.turns).map((one) => useRow(`turn ${cell(one.turn)}`, one)),
    useRow('chat', obj(answer.thread)),
    ...(answer.tree ? [useRow('with children', obj(answer.tree))] : []),
  ];
  const cost = `COST(${str(answer.currency) || '?'})`;
  if (!given.json) given.io.stderr('~ is an estimate, + leaves something out, - is not known.\n');
  return columns(`OF INPUT CACHED OUTPUT REASONING CONTEXT SIZE ${cost}`, rows);
}

function treeText(node: Obj, before = ''): string {
  const { origin, title, state, harness, model, server, requests, children } = node;
  const id = str(obj(node.chat).id) || (origin === 'provider_native' ? 'native' : str(node.chat));
  const open = Number(requests) || objs(requests).length;
  const asks = open > 0 ? [`${open} open request${open > 1 ? 's' : ''}`] : [];
  const parts = [id, state, agent({ harness, model }), server, title].map(cell);
  const line = `${before}${[...parts, ...asks].filter((part) => part !== '-').join('  ')}\n`;
  return (
    line +
    objs(children)
      .map((child) => treeText(child, `${before}  `))
      .join('')
  );
}

const gib = (value: unknown): string => {
  const { free_gib: free, total_gib: total } = obj(value);
  return typeof free === 'number' ? `${Math.round(free)} of ${cell(total)} GiB` : '';
};
function serversText({ servers }: Obj, given: Given): string {
  const all = objs(servers);
  const rows = all.map((one) => [
    one.name,
    one.state,
    typeof one.load === 'number' ? `${one.load} of ${cell(one.cpus)}` : '',
    gib(one.ram),
    gib(one.disk),
    one.active_agents,
    one.free_slots ?? (one.state === 'ok' ? 'no limit' : ''),
    one.error,
  ]);
  const table = columns('SERVER STATE LOAD RAM-FREE DISK-FREE AGENTS SLOTS NOTE', rows);
  const [only] = all;
  if (all.length !== 1 || !only) return orNone(given, all, 'No servers.', table);
  const { repositories, harnesses, accounts } = only;
  return `${table}\n${facts({
    repositories,
    harnesses: objs(harnesses).map((one) => `${cell(one.name)} ${str(one.version)}`),
  })}${accounts ? `\n${plans(objs(accounts))}` : ''}`;
}

/** An item of `needs`. A chat has its own id, which the other commands take, also where it has an issue. */
const needRow = ({ kind, since, source, id, item, limit, title, text: says }: Obj) => {
  const { which, until } = obj(limit);
  const stops = which ? `${cell(which)} limit${until ? `, resets ${cell(until)}` : ''}` : '';
  const chat = source === 'chat' || source === 'terminal';
  const asks = chat ? [title, stops || says] : [stops, says ?? title];
  const words = asks.filter(Boolean).map(cell).join(': ');
  return [kind, day(since), source, source === 'chat' ? id : (item ?? id), words.slice(0, 160)];
};
function needsText({ items, whole, counts }: Obj, given: Given): string {
  const { io, body, again } = given;
  const table = (rows: Obj[]) => columns('KIND SINCE FROM WHICH ASKS', rows.map(needRow));
  const [fresh, old] = [false, true].map((older) =>
    objs(items).filter((one) => (one.older === true) === older),
  ) as [Obj[], Obj[]];
  if (whole === false) io.stderr('The chats alone: the rest needs a key with agents:admin too.\n');
  const kinds = Object.entries(obj(obj(counts).older));
  const left = kinds
    .filter(([kind]) => !body.kind || kind === body.kind)
    .reduce((sum, [, n]) => sum + Number(n), 0);
  if (left && !body.older)
    io.stderr(`${left} older than a day: ${clean(again({ older: true }))}\n`);
  const shown = orNone(given, fresh, 'Nothing new needs you.', table(fresh));
  return body.older && old.length ? `${shown}\nOlder than a day\n${table(old)}` : shown;
}

function optionsText(answer: Obj): string {
  const part = (names: string, key: string, row: (one: Obj) => unknown[]) =>
    columns(names, objs(answer[key]).map(row));
  return [
    part('SERVER ANSWERS NOTE', 'boxes', (one) => [one.box, one.ok, one.closed ?? one.error]),
    part('HARNESS NAME SERVERS', 'harnesses', (one) => [one.name, one.label, one.boxes]),
    part('MODEL HARNESS EFFORTS SERVERS', 'models', (one) => [
      one.id,
      one.harness,
      one.efforts,
      one.boxes,
    ]),
    part('REPOSITORY BRANCH SERVERS', 'repos', (one) => [one.name, one.default_branch, one.boxes]),
    plans(objs(answer.accounts)),
  ].join('\n');
}

/** Prints an answer of a thread as it comes: as text, or as one line of JSON. */
export function printThread({ io, body, values, json }: Given, answer: Obj): void {
  io.stdout(
    json
      ? `${exact(answer, 0)}\n`
      : clean(threadText(io, str(body.id), answer, values.types !== undefined)),
  );
}

/** `events`, also under the name `logs --events`. */
const events = (name: string): AgentCommand => ({
  name,
  op: 'events',
  about:
    'What happened in a chat after a cursor, the oldest first. Times are UTC.\n--follow goes on until the chat has ended, also over a lost connection. With --json it prints one answer a line.',
  args: '<id>',
  flags: {
    cursor: text('<cursor>', 'After this place: show --full and the answer before name it'),
    since: number('<n>', 'After the event with this number, in place of a cursor'),
    follow: { help: 'Go on with what happens next', field: null },
    types: text('<a,b>', 'Only these types, such as text,tool.end'),
    ...descendants,
    ...limit,
    wait: number('<seconds>', 'Wait this long for a first one, 25 at most'),
  },
  show: (answer, given) => {
    const next = str(answer.cursor);
    if (objs(answer.events).length === 0) given.io.stderr('Nothing new.\n');
    if (next)
      given.io.stderr(
        `Go on from here: ${clean(given.again({ cursor: next, since: undefined }))}\n`,
      );
    return threadText(given.io, str(given.body.id), answer, given.values.types !== undefined);
  },
  run: async (given) => {
    const { io, ask, body } = given;
    for await (const answer of happening(io, ask, body)) printThread(given, answer);
    return 0;
  },
  runs: ({ values }) => values.follow === true,
});

const wait: AgentCommand = {
  name: 'wait',
  op: 'wait',
  about: `Waits until a chat is done or needs somebody, and prints its last text.
Exit codes, as ob-agent run has them: 0 done, 1 failed or no end in --timeout, 2 it waits for an answer.
With 2, stderr has the question, its request and the command that answers it.`,
  args: '<id>',
  flags: {
    for: text('<what>', 'any_child or all_children, in place of the chat itself'),
    timeout: text('<seconds>', 'Give up after this long. Without it: until there is an end', null),
  },
  show: () => '',
  run: async ({ io, ask, body, values, json }) => {
    const timeout = values.timeout === undefined ? undefined : Number(values.timeout);
    if (Number.isNaN(timeout)) throw misuse(wait, '--timeout must be a number of seconds.');
    const answer = await waiting(io, ask, body, timeout);
    if (json) io.stdout(`${exact(answer)}\n`);
    return endOf(io, answer, timeout, json);
  },
};

/** `[q]...`, the words that are left, as one text. */
const withWords = ({ body }: Pick<Given, 'body'>): Obj =>
  body.q ? { ...body, q: (body.q as string[]).join(' ') } : body;

const menuRow = (id: unknown, { args, hint, can, why, needs, about }: Obj) => {
  const takes = hint || (args === 'required' ? '<args>' : args === 'optional' ? '[args]' : '');
  const admin = needs === 'admin' ? 'Needs agents:admin. ' : '';
  // One that can run and has a why waits for the turn that runs.
  const runs = can === true && why ? 'later' : can === true;
  return [id, takes, runs, `${admin}${cell(can === true ? about : why || about).slice(0, 160)}`];
};
/** What an answer could not read, on stderr. */
const unread = ({ io }: Given, errors: unknown): void => {
  for (const [where, why] of Object.entries(obj(errors))) {
    io.stderr(clean(`${cell(where)}: ${cell(why)}\n`));
  }
};
const commands: AgentCommand = {
  name: 'commands',
  op: 'commands',
  about: `What / can do in a chat: the commands of its harness and the skills, and which can run.
One that runs later waits for the turn that runs now. Run a command with onebrain agents command, and a skill with onebrain agents skills invoke.`,
  args: '<id> [q]...',
  flags: {
    kind: text('<which>', 'commands or skills alone'),
    brief: { help: 'Of each only its name, whether it can run, and why not' },
    ...paged,
  },
  body: withWords,
  show: (answer, given) => {
    unread(given, answer.errors);
    const own = objs(answer.commands).map((one) => menuRow(`/${cell(one.name)}`, one));
    const skills = objs(answer.skills).map((one) => menuRow(one.id, one));
    const tables = [
      ...(own.length ? [columns('COMMAND ARGS RUNS NOTE', own)] : []),
      ...(skills.length ? [columns('SKILL ARGS RUNS NOTE', skills)] : []),
    ];
    const recent = cell(answer.recent);
    if (recent !== '-') given.io.stderr(`Used last: ${clean(recent)}\n`);
    more(given, 'cursor', answer.next);
    return orNone(given, tables, 'No such command or skill.', tables.join('\n'));
  },
};

const chat = (
  name: string,
  op: string,
  about: string,
  show: AgentCommand['show'],
): AgentCommand => ({
  name,
  op,
  about,
  args: '<id>',
  show,
});

/** The commands that look and change nothing. */
export const READS: AgentCommand[] = [
  {
    name: 'options',
    op: 'options',
    about: `What a new chat may pick from: servers, harnesses, models, repositories and accounts.
With words only the models that have them.`,
    args: '[q]...',
    flags: narrowed('Names and numbers, and models only with --harness or words'),
    body: withWords,
    show: (answer, { body }) => (body.brief ? outline(answer) : optionsText(answer)),
  },
  {
    name: 'servers',
    op: 'servers',
    about:
      'Every server: its health, load, memory, disk, agents and free slots. With a name: all of that one',
    args: '[name]',
    show: serversText,
  },
  {
    name: 'accounts',
    op: 'accounts',
    about: `The accounts the agents run under, where each is signed in and how much of it is used.
With words only those that have them in their name.`,
    args: '[q]...',
    flags: narrowed('A line for each: usable or why not, and what is left'),
    body: withWords,
    show: (answer, given) => {
      if (!given.body.brief) return plans(objs(answer.accounts));
      unread(given, answer.errors);
      const rows = [answer.accounts ?? []].flat();
      return orNone(given, rows, 'No such account.', `${rows.map(cell).join('\n')}\n`);
    },
  },
  {
    name: 'pick',
    op: 'pick',
    about: 'Which server and which account a start would take, and why. It starts nothing',
    flags: { ...choice, model: model.model as Flag },
    show: ({ box, account }) =>
      columns(
        'WHAT TAKES WHY',
        [
          ['server', obj(box).value, obj(box).reason],
          ['account', obj(account).value, obj(account).reason],
          ['next best', obj(account).runner_up, ''],
        ].filter(([, value]) => value),
      ),
  },
  {
    name: 'branches',
    op: 'branches',
    about: 'The branches of a repository',
    flags: there,
    show: ({ branches }, given) => {
      const rows = objs(branches).map((one) => [one.name, one.age_days]);
      return orNone(given, rows, 'No branches.', columns('BRANCH AGE-IN-DAYS', rows));
    },
  },
  {
    name: 'worktrees',
    op: 'worktrees',
    about: 'The worktrees of a repository that a chat can start in, the one used last first',
    flags: there,
    show: ({ worktrees, errors }, given) => {
      for (const [box, why] of Object.entries(obj(errors))) {
        given.io.stderr(clean(`${cell(box)}: ${cell(why)}\n`));
      }
      const rows = objs(worktrees).map((one) => [one.box, one.branch, day(one.used_at), one.path]);
      return orNone(given, rows, 'No worktrees.', columns('SERVER BRANCH USED FOLDER', rows));
    },
  },
  {
    name: 'list',
    op: 'list',
    about: 'The chats, the one that changed last first. Times are UTC',
    flags: {
      mine: { help: 'Only those you started' },
      state: text('<state>', 'Only these: idle, busy, waiting_question, ended and so on'),
      needs: text('<kind>', 'Only those that wait: decision, work or limit', 'needs_kind'),
      root: text('<id>', 'This chat and everything under it'),
      ...there,
      ...paged,
    },
    show: ({ chats, next }, given) => {
      more(given, 'cursor', next);
      return orNone(given, objs(chats), 'No chats.', chatTable(objs(chats)));
    },
  },
  {
    name: 'needs',
    op: 'needs',
    about: `What needs you: decisions first, then work, then agents at a usage limit.
With agents:read it has the chats. The questions of pages and issues, and the terminals that stopped, need agents:admin too.`,
    flags: {
      kind: text('<kind>', 'Only these: decision, work or limit'),
      older: { help: 'Also those older than a day' },
    },
    show: needsText,
  },
  chat(
    'show',
    'get',
    'One chat: its state, server, account, model, folder, pull requests and children',
    (answer) => {
      const pulls = objs(answer.pull_requests).map((one) => {
        const checks = Object.entries(obj(one.checks)).map(([name, count]) => `${count} ${name}`);
        return [`#${cell(one.number)}`, one.state, checks, one.title, one.url];
      });
      const children = objs(answer.children);
      return [
        chatText(obj(answer.chat)),
        ...(pulls.length ? [columns('PULL-REQUEST STATE CHECKS TITLE ADDRESS', pulls)] : []),
        ...(children.length ? [chatTable(children)] : []),
      ].join('\n');
    },
  ),
  {
    name: 'show --full',
    op: 'read',
    about:
      'A chat with its newest messages, its open requests and its children, and a cursor to go on from',
    args: '<id>',
    flags: {
      messages: number('<n>', 'How many messages, the newest'),
      before: text('<cursor>', 'Only the messages before these: the answer before names it'),
    },
    show: (answer, { io, body, again }) => {
      const id = str(body.id);
      const next = str(answer.cursor);
      const before = str(answer.before);
      if (before) io.stderr(`Older messages: ${clean(again({ before }))}\n`);
      if (next) {
        io.stderr(`Go on from here: ${clean(command(io, 'events', id, '--cursor', next))}\n`);
      }
      const children = objs(answer.children);
      return [
        ...(answer.chat ? [chatText(obj(answer.chat))] : []),
        threadText(io, id, answer),
        ...(children.length ? [chatTable(children)] : []),
      ].join('\n');
    },
  },
  events('events'),
  events('logs --events'),
  {
    name: 'logs',
    op: 'logs',
    about: 'What the runner, the adapter or the session of a chat wrote down, without secrets',
    args: '<id>',
    flags: {
      source: text('<who>', 'runner (as without this), adapter or session'),
      ...cut,
    },
    show: (answer, given) => {
      more(given, 'offset', answer.next);
      const all = Array.isArray(answer.lines) ? answer.lines : [];
      if (answer.available === false) given.io.stderr('There is no such log.\n');
      return all.map((line) => (typeof line === 'string' ? line : cell(line))).join('\n');
    },
  },
  {
    name: 'output',
    op: 'tool_output',
    about:
      'All that a tool call was given or gave back, in pages. The events name the call in brackets',
    args: '<id> <item>',
    flags: { side: text('<side>', 'output (as without this) or input'), ...cut },
    show: (answer, given) => {
      more(given, 'offset', answer.next);
      if (answer.whole === false) given.io.stderr('Not all of it was kept.\n');
      return str(answer.text);
    },
  },
  {
    name: 'diff',
    op: 'diff',
    about:
      'What a chat changed: all of it or one turn, every file or one.\nThe text has no control characters. For a patch to apply, take `patch` of --json.',
    args: '<id>',
    flags: {
      turn: number('<n>', 'What this turn changed'),
      path: text('<path>', 'This file or folder alone'),
      ...cut,
    },
    show: (answer, given) => {
      more(given, 'offset', answer.next);
      const stat = objs(answer.stat).map(
        ({ added, removed, path }) => `+${cell(added)} -${cell(removed)}  ${cell(path)}\n`,
      );
      return orNone(given, stat, 'Nothing changed.', `${stat.join('')}\n${str(answer.patch)}`);
    },
  },
  chat(
    'tree',
    'tree',
    'The whole tree a chat stands in, on every server',
    (answer) => `${treeText(obj(answer.root))}${missingText(answer)}`,
  ),
  wait,
  {
    name: 'usage',
    op: 'usage',
    about: `The tokens, context and cost of a chat, or how much of the accounts' plans is used.
Without an id: every account. With --harness and --account: the history of that one.`,
    args: '[id]',
    flags: {
      turn: number('<n>', 'This turn alone'),
      tree: { help: 'With the sum of the chat and its sub-agents' },
      harness: text('<name>', 'The harness of the account'),
      account: text('<name>', 'The account'),
      range: text('<time>', 'How far back: 24h, 7d or 30d'),
    },
    body: ({ body }) =>
      body.id ? body : { action: body.account ? 'account' : 'accounts', ...body },
    show: usageText,
  },
  {
    name: 'share',
    op: 'share',
    about: "A chat's share page: its address and its files, or the text of one of them",
    args: '<id>',
    flags: { file: text('<path>', 'The text of this file of it'), ...cut },
    show: ({ url, files, text, next }, given) => {
      more(given, 'offset', next);
      if (given.body.file) return str(text);
      const rows = objs(files).map((one) => [one.path, one.kind, day(one.changed)]);
      const table = rows.length
        ? `
${columns('FILE KIND CHANGED', rows)}`
        : '';
      return orNone(
        given,
        url ? [url] : [],
        'It has no share page.',
        `${cell(url)}
${table}`,
      );
    },
  },
  chat('screen', 'screen', "What a chat's terminal shows now", (answer) => str(answer.text)),
  commands,
  {
    name: 'skills list',
    op: 'skills',
    about: 'The skills an agent can be given, by words of their name or what they are for',
    args: '[q]...',
    flags: {
      source: text('<where>', 'ken-plugins, onebrain or repo'),
      server: text('<name>', 'Those that are on this server'),
      ...repo,
      harness: text('<name>', 'Those this harness loads by itself'),
      ...paged,
    },
    body: withWords,
    show: ({ skills, next, errors }, given) => {
      unread(given, errors);
      more(given, 'cursor', next);
      const rows = objs(skills).map(({ id, description }) => [id, cell(description).slice(0, 160)]);
      return orNone(given, rows, 'No skills.', columns('SKILL WHAT-FOR', rows));
    },
  },
  {
    name: 'skills show',
    op: 'skill',
    about: 'One skill: what it is, its files and the text of its SKILL.md or of another of them',
    args: '<id>',
    flags: {
      file: text('<path>', 'This file of it, in place of SKILL.md'),
      version: text('<version>', 'This version'),
      server: text('<name>', 'As it is on this server'),
    },
    show: ({ id, name, description, version, server, files, file }) => {
      const paths = objs(files).map((one) => one.path);
      const about = facts({ id, name, description, version, server, files: paths });
      return `${about}\n${lines(str(obj(file).text))}`;
    },
  },
];
