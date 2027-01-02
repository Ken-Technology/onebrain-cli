import { z } from 'zod';
import {
  chat,
  count,
  files,
  flag,
  launch,
  mode,
  model,
  optional,
  place,
  text,
  texts,
} from './fields.ts';
import { type AgentOperation, type Row, row } from './row.ts';

/**
 * A start can take minutes. The web server in front ends a call after 60 seconds and `onebrain mcp` gives a
 * tool 55, gate waits included. So this ends first and says how to ask again: the start goes on, and the same
 * idempotency_key gets its answer.
 */
const CHANGE_MS = 45_000;
const repeat = optional({
  idempotency_key: text(
    'A name for this call, like a uuid. The same key again within 24 hours does nothing and gets the first answer',
  ),
});
const change =
  (scope: AgentOperation['scope']) =>
  (tool: string, op: string, said: Row): AgentOperation =>
    row({
      limitMs: CHANGE_MS,
      ...said,
      tool,
      op,
      scope,
      change: true,
      input: { ...said.input, ...repeat },
    });
const control = change('agents:control');
const admin = change('agents:admin');

const done = { done: 'What the runner said: it took the command' };
const theChat = { chat: 'The chat' };
const delivery = z
  .enum(['queue', 'step', 'steer'])
  .describe(
    'queue, as without this: after the turn that runs. step: at its next step. steer: into it',
  );
const staged = {
  questions: 'The questions, each with what it is answered with now',
  staged: 'How many answers wait to be sent',
  goes_out_in: 'The seconds until they go by themselves',
};
const started = { ...theChat, picked: 'The server and the account it took, and why' };

const linear = { linear: text('The Linear issue it works on, like DEV-123') };
/** A sub-agent has the repository and the branch of its parent. */
const { repo: _repo, base: _base, ...launchUnder } = launch;

/** They stand on the first chat of a tree and hold for all of it, so a sub-agent takes none. */
const limits = {
  max_depth: place('How deep sub-agents may start sub-agents. 0: no sub-agents'),
  max_children: count('How many sub-agents may run at once'),
  max_tokens: count('How many tokens the whole tree may use'),
};
/** null takes it away. The words are said again, since `nullable` loses them. */
const orNone = <T extends z.ZodType>(field: T) =>
  field.nullable().describe(field.description ?? '');
const limitsOrNone = {
  max_depth: orNone(limits.max_depth),
  max_children: orNone(limits.max_children),
  max_tokens: orNone(limits.max_tokens),
};

/** What starts and steers the coding agents. */
export const CONTROLS: readonly AgentOperation[] = [
  control('agent_file_add', 'file_add', {
    commands: ['files add'],
    help: 'Upload a file for an agent, up to about 780 KB. Its id goes into `files` of a start, a message, a fork or a skill.',
    input: {
      name: text('Its name, with its ending'),
      ...optional({
        content: text('Its bytes in base64. Or send `text`'),
        text: text('What is in it, for a file of words'),
      }),
    },
    answer: { file: 'The file. `id` is what `files` takes, and only from whoever uploaded it' },
  }),
  control('agent_create', 'create', {
    commands: ['start'],
    help: 'Start a coding agent on one of your servers. Pass an idempotency_key: a second try then starts no second agent.',
    input: {
      ...launch,
      ...optional({
        share: text('A share page to go on with, or new'),
        ...linear,
        limits: z
          .strictObject(optional(limits))
          .describe('Limits for it and everything under it. Without them there are none'),
      }),
    },
    answer: started,
  }),
  control('agent_subagent_create', 'subagent', {
    commands: ['subagent'],
    help: 'Start a sub-agent of a chat, on the same server or another. It may do no more than its parent.',
    input: {
      parent: text('The chat it belongs to, by its id'),
      ...launchUnder,
      ...optional({
        ...linear,
        keep: flag('Leave it up after its answer'),
        timeout: count('Seconds it may take'),
      }),
    },
    answer: {
      ...started,
      notice: 'On another server: what its parent has not pushed or committed, so it is not there',
    },
  }),
  control('agent_send', 'send', {
    commands: ['send'],
    help: 'Send a chat a message: after the turn that runs, or into it.',
    input: {
      ...chat,
      text: text('The message'),
      ...optional({
        delivery,
        files,
      }),
    },
    answer: {
      done: 'What the runner said. `cmd` is the id of the message, for agent_waiting',
      text: 'With files: the message as it went out',
    },
  }),
  control('agent_waiting', 'waiting', {
    commands: ['waiting'],
    destructive: true,
    help: 'Send a message that still waits in a chat now, which ends the turn that runs, or take it out.',
    input: {
      ...chat,
      message: text('Its id: `done.cmd` of agent_send, or `id` in the newest `queue` event'),
      do: z.enum(['now', 'remove']).describe('now also says no to a question that is open'),
    },
    answer: done,
  }),
  control('agent_skill_invoke', 'skill_invoke', {
    commands: ['skills invoke'],
    help: 'Run a skill in a chat that runs, as picking it in the / menu does, or attach it for later.',
    input: {
      ...chat,
      skill: text('The skill, by its id, or by its name when one skill has it'),
      ...optional({
        mode: z.enum(['invoke', 'attach']).describe('invoke, as without this: run it now'),
        args: text('What to run it with'),
        version: text('This version'),
        delivery,
        files,
      }),
    },
    answer: { ...done, skill: 'The skill it got, by its id, name and version' },
  }),
  control('agent_command_run', 'command_run', {
    commands: ['command'],
    destructive: true, // one of them clears the chat
    help: "Run a command of a chat's harness, like compact or model. agent_commands lists them.",
    input: {
      ...chat,
      name: text('The command, by its name in agent_commands'),
      ...optional({
        args: text('What to run it with, like the model for model'),
        delivery: z.enum(['queue', 'steer']).describe('Either way it goes between two turns'),
      }),
    },
    answer: {
      done: 'false: it did not work, and `result` says why',
      command: 'The command, by its name',
      how: 'harness: its own CLI ran it. one_brain: One Brain did what it stands for',
      result: 'What it said, as `text`, or null',
      waits: 'true: no result yet. It comes as the event command.result',
    },
  }),
  control('agent_answer', 'answer', {
    commands: ['answer'],
    destructive: true,
    help: 'Answer a question or an approval of a chat. It takes one answer only.',
    input: {
      ...chat,
      request: text('The request, by the id its event has'),
      ...optional({
        chat_id: text('For a request of a chat under this one: the `chat_id` it has'),
        option: text('For an approval: the id of the option'),
        answers: z
          .record(z.string(), z.array(z.string()))
          .describe('For questions: by the id of each, the ids of the options or your own words'),
      }),
    },
    answer: done,
  }),
  control('agent_page_answer_stage', 'page_answer_stage', {
    commands: ['answers stage'],
    destructive: true,
    help: "Stage an answer to a question on a chat's share page, or change one that went. It goes with agent_page_answer_send, or in 5 minutes. An agent in a chat may not.",
    input: {
      ...chat,
      question: text('The question, by its id in agent_page_answers'),
      ...optional({
        options: texts('The values of the options. One, unless the question takes several'),
        other: text('Your own words, where an option has own_words'),
        note: text('A note that goes with the answer. It replaces the one that is staged'),
        skip: flag('Skip the question: the agent goes with its recommendation'),
        clear: flag('Take back what is staged. What went before stays'),
      }),
    },
    answer: staged,
  }),
  control('agent_page_answer_send', 'page_answer_send', {
    commands: ['answers send'],
    help: "Send every staged answer of a chat's share page together, with its notes. An agent in a chat may not.",
    input: chat,
    answer: {
      sent: 'Whether something went',
      answers: 'How many answers went',
      delivery: 'Whether an agent has them, waits for them, or none listens',
      warning: 'Why nobody reads them soon, when that is so',
    },
  }),
  control('agent_keys', 'keys', {
    commands: ['keys'],
    destructive: true,
    help: "Press keys in a chat's terminal, for a dialog that is no question.",
    input: { ...chat, keys: texts('Names of keys as tmux has them, like 1, Enter or Escape') },
    answer: done,
  }),
  control('agent_interrupt', 'interrupt', {
    commands: ['interrupt'],
    destructive: true,
    help: 'End the turn that runs. The agent stays, and takes the next message.',
    input: { ...chat, ...optional({ tree: flag('With everything under it, not this one alone') }) },
    answer: done,
  }),
  control('agent_close', 'close', {
    commands: ['close'],
    destructive: true,
    idempotent: true,
    help: 'End a running turn and the programs of a chat, and keep the chat. The next message goes on in it.',
    input: chat,
    answer: done,
  }),
  control('agent_stop', 'stop', {
    commands: ['stop'],
    destructive: true,
    help: 'End an agent and everything under it. agent_resume brings it back.',
    input: { ...chat, ...optional({ only: flag('This one alone, and nothing under it') }) },
    answer: {
      ...done,
      chats: 'The chats it was about: id, server, state, and why one did not end',
      pending: 'The chats of a server that did not answer, each with why. They may still run',
    },
  }),
  control('agent_resume', 'resume', {
    commands: ['resume'],
    idempotent: true,
    help: 'Bring back an agent that ended, with its session.',
    input: chat,
    answer: { ...theChat, sent: 'An answer that waited for it and went to it now' },
  }),
  control('agent_configure', 'configure', {
    commands: ['configure'],
    destructive: true,
    idempotent: true,
    help: "Change a chat's title, model, effort or mode, or the limits of the agents under it.",
    input: {
      ...chat,
      ...optional({
        title: text('Its new title'),
        limits: z
          .strictObject(optional(limitsOrNone))
          .describe('Only those named change. null takes a limit away'),
      }),
      ...model,
      ...mode,
    },
    answer: {
      took: 'What changed, by its name',
      refused: 'What did not, each with why. The rest changed all the same',
    },
  }),
  control('agent_fork', 'fork', {
    commands: ['fork'],
    help: 'Open a side chat that knows what the chat knows, in the same worktree.',
    input: {
      ...chat,
      prompt: text('The first message of the side chat'),
      ...optional({ title: text('A title'), files }),
      ...model,
      ...mode,
    },
    answer: theChat,
  }),
  control('agent_handoff', 'handoff', {
    commands: ['handoff'],
    destructive: true,
    help: 'Let a chat go on under another account, as when its own is used up.',
    input: { ...chat, ...optional({ account: text('This account, or auto as without this') }) },
    answer: { ...theChat, handoff: 'From which account to which, and why' },
  }),
  control('agent_mark_seen', 'seen', {
    commands: ['seen'],
    idempotent: true,
    help: 'Mark a chat as read up to an event.',
    input: { ...chat, seq: place('The number of the last event you read') },
    answer: theChat,
  }),
  control('agent_settle', 'settle', {
    commands: ['settle'],
    idempotent: true,
    help: 'Put a chat away as settled, or take it back.',
    input: { ...chat, settled: flag('true: settled. false: open again') },
    answer: theChat,
  }),
];

const server = text('The server, by its name');

/** What manages the servers and the accounts the coding agents run on. */
export const ADMINS: readonly AgentOperation[] = [
  admin('agent_server_manage', 'server_manage', {
    commands: ['servers add', 'servers set', 'servers remove'],
    destructive: true,
    help: 'Add or remove a server, turn it on or off, drain it, or say how many agents it takes.',
    input: {
      action: z.enum(['add', 'set', 'remove']).describe('What to do with it'),
      name: server,
      ...optional({
        ssh: text('With add: how ssh reaches it'),
        enabled: flag('false: it takes no new agent, and those on it go on'),
        draining: flag('true: the same, for a server on its way out or back'),
        max_agents: z
          .number()
          .int()
          .min(1)
          .nullable()
          .describe('How many agents it takes at once. null: no limit'),
      }),
    },
    answer: {},
  }),
  admin('agent_account_manage', 'account_manage', {
    commands: ['accounts login', 'accounts check', 'accounts remove'],
    readActions: ['login_read'],
    destructive: true,
    help: 'Sign an account in on a server, check whether it is signed in, or remove it.',
    input: {
      action: z
        .enum(['login', 'login_read', 'login_input', 'login_cancel', 'check', 'remove'])
        .describe(
          'login starts a sign-in, login_read shows it, login_input types into it, login_cancel ends it',
        ),
      ...optional({
        harness: text('With login, check and remove: claude, codex, grok, cursor or opencode'),
        account: text('With login, check and remove: the account'),
        server,
        id: text('With login_read, login_input and login_cancel: the sign-in, by its id'),
        text: text('With login_input: what to type'),
        again: flag('With login: also when it is signed in there'),
      }),
    },
    answer: { state: 'Whether it is signed in', server: 'The server' },
  }),
  admin('agent_limits', 'limits', {
    commands: ['limits'],
    readActions: ['get'],
    idempotent: true,
    help: 'Whether a chat whose account is used up goes on under another by itself: read it or set it.',
    input: {
      action: z.enum(['get', 'set']).describe('Read it or set it'),
      ...optional({ auto: flag('With set: true for by itself') }),
    },
    answer: { auto: 'Whether it does', boxes: 'The servers that were not told, and why' },
  }),
  admin('agent_webhooks', 'webhooks', {
    commands: ['webhooks'],
    readActions: ['list'],
    destructive: true,
    help: 'The addresses that are called when something happens in a chat: list, set, remove or test them.',
    input: {
      action: z.enum(['list', 'set', 'remove', 'test']).describe('What to do'),
      ...optional({
        id: text('With set, remove and test: the webhook, by its id. set without one makes one'),
        url: text('With set: a public https address'),
        events: z
          .array(
            z.enum([
              'turn.completed',
              'approval.requested',
              'question.requested',
              'agent.error',
              'pr.updated',
            ]),
          )
          .min(1)
          .describe('With set: what it is called for'),
        root: orNone(text('With set: only this chat and those under it. null: no longer')),
        repo: orNone(
          text('With set, not with root: only the chats of this repository. null: no longer'),
        ),
        on: flag(
          'With set. false: it is not called, and is not told later what happened meanwhile',
        ),
      }),
    },
    answer: {
      webhooks: 'The webhooks, each with its last deliveries',
      secret: 'With a new one: its secret, shown this once',
      delivery: 'With test: how the call went, as id, status and error',
    },
  }),
];
