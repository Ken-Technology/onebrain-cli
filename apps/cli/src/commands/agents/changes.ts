import { FILE, going, withText } from './change.ts';
import {
  type AgentCommand,
  type Flags,
  type Given,
  list,
  misuse,
  number,
  numberOf,
  text,
} from './command.ts';
import { cell, clean, command, type Obj, obj, objs, str } from './print.ts';
import { choice, model } from './reads.ts';

const mode: Flags = {
  mode: text(
    '<mode>',
    'auto asks a person before what needs one. bypass is full access, for admins',
  ),
};
const title: Flags = { title: text('<text>', 'A title') };
/** The limits of a tree of agents. With `none`, the word takes one away. */
const limits = (value: string, more: { none?: true } = {}): Flags =>
  Object.fromEntries(
    [
      ['max-depth', 'How deep sub-agents may start others. 0: no sub-agents'],
      ['max-children', 'How many sub-agents run at once'],
      ['max-tokens', 'How many tokens the whole tree may use'],
    ].map(([name = '', help = '']) => {
      const field = `limits.${name.replace('-', '_')}`;
      return [name, { ...number(value, help), field, ...more }];
    }),
  );
const when: Flags = {
  steer: { help: 'Into the turn that runs, and not after it', field: null },
  step: { help: 'At the next step of the turn that runs, and not after it', field: null },
};
function delivery(used: AgentCommand, { steer, step }: Given['values']): Obj {
  if (steer && step) throw misuse(used, 'Take one of --steer and --step.');
  return steer ? { delivery: 'steer' } : step ? { delivery: 'step' } : {};
}
const attachments: Flags = {
  attachments: {
    ...list(
      '<path,id>',
      'Files to send along: each a path here, or the id of an upload. Again for more',
      'files',
    ),
    many: true,
  },
};

/** What a start and a sub-agent have in common. */
const launch: Flags = {
  ...FILE,
  ...choice,
  ...model,
  ...mode,
  ...title,
  provider: text('<name>', 'The provider of the model, where a harness has several'),
  base: text('<branch>', 'The branch a new worktree is cut from'),
  worktree: text(
    '<which>',
    "new, existing (the one at --cwd), shared (its parent's) or none (no repository)",
  ),
  'worktree-name': text('<name>', 'A name for a new worktree and its branch'),
  cwd: text('<folder>', 'The folder of an existing worktree on the server'),
  skill: { ...text('<id>', 'A skill it can use. For several: again', null), many: true },
  'invoke-skill': {
    ...text(
      '<id> [args]',
      'A skill to run at once. The word behind the id is its args if the prompt is elsewhere',
      null,
    ),
    tail: true,
  },
  'skill-version': {
    ...text('<id=version>', 'Pin one of these skills to a version. For several: again', null),
    many: true,
  },
  ...attachments,
};

async function launched(used: AgentCommand, given: Omit<Given, 'ask'>): Promise<Obj> {
  const { skill, 'invoke-skill': invoke } = given.values;
  const skills: Obj[] = [skill ?? []].flat().map((id) => ({ id }));
  if (invoke !== undefined) {
    const [, id, args] = /^(\S*)\s*(.*)$/s.exec(str(invoke)) ?? [];
    skills.push({ id, mode: 'invoke', ...(args ? { args } : {}) });
  }
  for (const one of [given.values['skill-version'] ?? []].flat().map(String)) {
    const at = one.lastIndexOf('=');
    const skill = skills.find(({ id }) => id === one.slice(0, at));
    const version = one.slice(at + 1);
    if (!skill || !version) {
      throw misuse(used, `--skill-version is <id>=<version> of a skill it gets, not ${one}`);
    }
    skill.version = version;
  }
  const without = invoke !== undefined || given.body.files !== undefined;
  const body = await withText(used, given, 'prompt', without);
  return skills.length ? { ...body, skills } : body;
}

/** The id alone on stdout, so that a script can take it, and where it runs on stderr. */
function startedText(answer: Obj, { io }: Given): string {
  const chat = obj(answer.chat);
  const places = Object.entries(obj(answer.picked)).flatMap(([what, one]) => {
    const { value, reason } = obj(one);
    return value ? [`${what === 'box' ? 'server' : what} ${cell(value)} (${cell(reason)})`] : [];
  });
  const how = chat.state === 'queued' ? 'It waits for a free slot' : 'Started';
  io.stderr(clean(`${[how, ...places].join(', ')}\n`));
  if (answer.notice) io.stderr(clean(`${cell(answer.notice)}\n`));
  return str(chat.id);
}

/** Names the chats of a tree that did not end, and those whose server did not say, and is then 1. */
function endedAll({ chats, pending }: Obj, { io }: Given): number {
  const where = (one: Obj) => `${cell(one.id ?? one.chat_id)} on ${cell(one.box)}`;
  const left = [
    ...objs(chats).flatMap((one) =>
      one.why ? [`${where(one)} did not end: ${cell(one.why)}\n`] : [],
    ),
    ...objs(pending).map((one) => `${where(one)} may still run: ${cell(one.why)}\n`),
  ];
  if (left.length) io.stderr(clean(left.join('')));
  return left.length ? 1 : 0;
}

/** A command on one chat that the runner takes or refuses: there is nothing to tell but that. */
const told = (name: string, about: string, says: string, more: Partial<AgentCommand> = {}) => ({
  name,
  op: name,
  change: true as const,
  about,
  args: '<id>',
  show: () => says,
  ...more,
});

const linear = { linear: text('<key>', 'The Linear issue it works on, like DEV-123') };

const start: AgentCommand = {
  name: 'start',
  op: 'create',
  change: true,
  about: `Starts a coding agent. The prompt is its words, --file, or stdin, and stdout gets the chat's id.
Words behind -- are the prompt, whatever stands before them. With --invoke-skill or --attachments it can go
without a prompt, and reads stdin only for -.`,
  args: '[prompt|-]...',
  flags: {
    ...launch,
    share: text('<id|new>', 'A share page to go on with, or a new one'),
    ...linear,
    ...limits('<n>'),
  },
  body: (given) => launched(start, given),
  show: startedText,
};

/** A sub-agent has the repository and the branch of its parent. */
const { repo: _repo, base: _base, ...launchUnder } = launch;

const subagent: AgentCommand = {
  name: 'subagent',
  op: 'subagent',
  change: true,
  about: `Starts a sub-agent of a chat, on the same server or another. It may do no more than its parent.
The prompt is the words behind the parent, --file, or stdin, and stdout gets the chat's id.`,
  args: '<parent> [prompt|-]...',
  flags: {
    ...launchUnder,
    ...linear,
    keep: { help: 'Leave it up after its answer' },
    timeout: number('<seconds>', 'How long it may take'),
  },
  body: (given) => launched(subagent, given),
  show: startedText,
};

const send: AgentCommand = told(
  'send',
  'Sends a chat a message, from the words, --file or stdin: after the turn that runs, or into it',
  'Sent',
  {
    args: '<id> [text|-]...',
    flags: {
      ...FILE,
      ...when,
      ...attachments,
    },
    body: async (given) => {
      const into = delivery(send, given.values);
      return { ...(await withText(send, given, 'text')), ...into };
    },
  },
);

const waiting: AgentCommand = told(
  'waiting',
  `Sends a message that still waits in a chat now, which ends the turn that runs, or takes it out.
The message is its id: done.cmd in what send --json printed, or id in the newest queue event of the chat.`,
  '',
  {
    args: '<id> <message>',
    flags: { do: text('<now|remove>', 'Send it now, or take it out') },
    body: ({ body }) => {
      if (body.do === undefined) throw misuse(waiting, 'Take --do now or --do remove.');
      return body;
    },
    show: (_, { body }) => (body.do === 'now' ? 'Sent now' : 'Taken out'),
  },
);

/** `q1=a` for each, and more of one question together. */
function answersOf(said: string[]): Record<string, string[]> {
  const answers = new Map<string, string[]>();
  for (const one of said) {
    const at = one.indexOf('=');
    if (at < 1) throw misuse(answer, `--answer is <question>=<option or words>, not ${one}`);
    const question = one.slice(0, at);
    answers.set(question, [...(answers.get(question) ?? []), one.slice(at + 1)]);
  }
  return Object.fromEntries(answers);
}

const answer: AgentCommand = told(
  'answer',
  'Answers an approval or a question of a chat, once. show --full and wait print the commands to do it',
  'Answered',
  {
    args: '<id> <request>',
    flags: {
      chat: text('<id>', 'Whose request it is, for one of a chat under this one', 'chat_id'),
      option: text('<id>', 'For an approval: the option'),
      answer: {
        ...text(
          '<question=option>',
          'For a question: an option or your own words. Again for more',
          null,
        ),
        many: true,
      },
      answers: text('<json|->', 'For questions: {"<question>": ["<option or words>"]}', null),
    },
    body: async ({ io, body, values }) => {
      const said = [values.option, values.answer, values.answers].filter(
        (one) => one !== undefined,
      );
      if (said.length !== 1) throw misuse(answer, 'Take one of --option, --answer and --answers.');
      if (values.option !== undefined) return body;
      if (values.answer) return { ...body, answers: answersOf([values.answer].flat().map(String)) };
      const json = values.answers === '-' ? await io.readStdin() : str(values.answers);
      let answers: unknown = null;
      try {
        answers = JSON.parse(json ?? '');
      } catch {}
      if (answers === null || typeof answers !== 'object' || Array.isArray(answers)) {
        throw misuse(
          answer,
          '--answers must be a JSON object: {"<question>": ["<option or words>"]}',
        );
      }
      return { ...body, answers };
    },
  },
);

const fork: AgentCommand = told(
  'fork',
  `Opens a side chat that knows what the chat knows, in the same worktree.
Its first message is the words, --file, or stdin, and stdout gets the new chat's id.`,
  '',
  {
    args: '<id> [prompt|-]...',
    flags: { ...FILE, ...title, ...model, ...mode, ...attachments },
    body: (given) => withText(fork, given, 'prompt'),
    show: startedText,
  },
);

const seen: AgentCommand = told(
  'seen',
  'Marks a chat as read up to an event, by its number',
  'Seen',
  {
    args: '<id> <seq>',
    body: ({ body }) => ({ ...body, seq: numberOf(seen, '<seq>', str(body.seq)) }),
  },
);

const runCommand: AgentCommand = told(
  'command',
  `Runs a command of the harness of a chat, such as compact or model, and prints what it said.
onebrain agents commands lists them. Words behind -- are its args, also when they look like flags.`,
  '',
  {
    op: 'command_run',
    args: '<id> <name> [args]...',
    body: ({ body: { name, args, ...body } }) => ({
      ...body,
      name: str(name).replace(/^\//, ''),
      ...(args ? { args: (args as string[]).join(' ') } : {}),
    }),
    show: (answer, { io, body }) => {
      const said = str(obj(answer.result).text);
      const name = `/${cell(answer.command ?? body.name)}`;
      if (answer.done === false) io.stderr(clean(`${name} was not done\n`));
      else if (!answer.waits) return said || `Ran ${name}`;
      else {
        const see = command(io, 'events', str(body.id), '--types', 'command.result');
        io.stderr(clean(`${name} has no result yet. See it later with: ${see}\n`));
      }
      return said;
    },
    ends: ({ done }) => (done === false ? 1 : 0),
  },
);

const invoke: AgentCommand = told(
  'skills invoke',
  'Runs a skill in a chat that runs, or attaches it for later',
  '',
  {
    op: 'skill_invoke',
    args: '<id> <skill> [args]...',
    flags: {
      attach: { help: 'Do not run it now: it is there to use', field: null },
      version: text('<version>', 'This version'),
      ...when,
      ...attachments,
    },
    body: ({ body: { args, ...body }, values }) => ({
      ...body,
      ...(args ? { args: (args as string[]).join(' ') } : {}),
      ...(values.attach ? { mode: 'attach' } : {}),
      ...delivery(invoke, values),
    }),
    show: (_, { values }) => (values.attach ? 'Attached' : 'Invoked'),
  },
);

/** The commands that start and steer the coding agents. */
export const CHANGES: AgentCommand[] = [
  going(start),
  going(subagent),
  going(send),
  waiting,
  going(answer),
  told(
    'keys',
    'Presses keys in the terminal of a chat, for a dialog that is no question',
    'Pressed',
    {
      args: '<id> <keys>...',
    },
  ),
  told(
    'interrupt',
    'Ends the turn that runs. The agent stays, and takes the next message',
    'Interrupted',
    { flags: { tree: { help: 'With everything under it, not this one alone' } } },
  ),
  told(
    'close',
    'Ends a running turn and the programs of a chat, and keeps the chat. The next message goes on in it',
    'Closed',
  ),
  told('stop', 'Ends an agent and everything under it. resume brings it back', 'Stopped', {
    flags: { only: { help: 'This one alone, and nothing under it' } },
    ends: endedAll,
  }),
  told('resume', 'Brings back an agent that ended, with its session', '', {
    show: ({ chat, sent }) =>
      `${cell(obj(chat).id)} is ${cell(obj(chat).state)}${sent ? ', and the answer that waited for it went to it' : ''}`,
  }),
  told(
    'configure',
    'Changes the title, model, effort or mode of a chat, or the limits under it',
    '',
    {
      flags: { ...title, ...model, ...mode, ...limits('<n|none>', { none: true }) },
      show: ({ took }) => (Array.isArray(took) && took.length ? `Changed: ${cell(took)}` : ''),
      ends: ({ refused }, { io }) => {
        const parts = Object.entries(obj(refused));
        for (const [part, why] of parts)
          io.stderr(clean(`Not changed, ${cell(part)}: ${cell(why)}\n`));
        return parts.length ? 1 : 0;
      },
    },
  ),
  runCommand,
  going(fork),
  told('handoff', 'Lets a chat go on under another account, as when its own is used up', '', {
    flags: { account: text('<name>', 'This account, or auto as without this') },
    show: ({ chat, handoff }) => {
      const { from, account, to = account, reason } = obj(handoff);
      return `${cell(obj(chat).id)} goes on from ${cell(from)} to ${cell(to)} (${cell(reason)})`;
    },
  }),
  seen,
  told('settle', 'Puts a chat away as settled, or takes it back', '', {
    flags: { undo: { help: 'Take it back: it is open again', field: null } },
    body: ({ body, values }) => ({ ...body, settled: values.undo !== true }),
    show: (_, { body }) => (body.settled ? 'Settled' : 'It is open again'),
  }),
  going(invoke),
];
