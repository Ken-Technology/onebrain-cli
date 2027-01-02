import { z } from 'zod';
import {
  chat,
  choice,
  count,
  cut,
  flag,
  model,
  needs,
  optional,
  paged,
  place,
  text,
} from './fields.ts';
import { type AgentOperation, type Row, row } from './row.ts';

/** They hold a request for `wait` seconds at most, and nothing here takes longer to look up. */
const READ_MS = 35_000;
const read = (tool: string, op: string, said: Row): AgentOperation =>
  row({ limitMs: READ_MS, ...said, tool, op, scope: 'agents:read', change: false });

const onServer = optional({
  box: text('A server, by its name in agent_servers. Without one: every server'),
});
const repo = { repo: text('A repository, by its name in agent_options') };
const missing = 'Only when a server did not answer: its chats, by `chat_id`, and why';
const readAt = { read_at: 'When this was read, in epoch seconds' };
/** What makes a long answer short: the whole of these two is more than an agent can read. */
const narrowed = (brief: string, q: string) =>
  optional({ brief: flag(brief), harness: choice.harness, ...onServer, q: text(q) });
const inBrief = {
  total: 'With brief: how many there are',
  more: 'With brief: what shows the rest',
};

/** What looks at the coding agents and changes nothing. */
export const READS: readonly AgentOperation[] = [
  read('agent_options', 'options', {
    commands: ['options'],
    help: 'What a new chat may pick from: servers, harnesses, models, accounts and repositories. For the models of one harness, name it in harness.',
    input: narrowed(
      'Names and numbers, and models only with harness or q. false: all of it, very long',
      'Words of a model',
    ),
    answer: {
      harnesses:
        'The harnesses, and what each can do. With brief: where each is signed in, its default model and how many it has',
      models:
        'The models, with their efforts. With brief: only with harness or q, and one row has the `ids` of all that differ in nothing else',
      accounts:
        'The accounts, with their use and their servers. With brief: how many are signed in and have room, by harness and server',
      boxes: 'The servers, and whether each answered. With brief: the state of each in words',
      repos: 'The repositories. With brief: their names',
      modes: 'With brief: the modes a start takes',
      worktrees: 'With brief: the worktrees a start takes',
      auto: 'What auto would take',
      ...inBrief,
      ...readAt,
    },
  }),
  read('agent_pick', 'pick', {
    commands: ['pick'],
    help: 'Which server and which account a start would take, and why. It starts nothing.',
    input: { ...choice, model: model.model },
    answer: {
      box: 'The server and the reason',
      account: 'The account, the reason and the next best',
    },
  }),
  read('agent_servers', 'servers', {
    commands: ['servers'],
    help: 'Every server: its health, CPU, memory, disk, agents, free slots, repositories, harnesses and accounts.',
    input: optional({ name: text('This server alone') }),
    answer: { servers: 'The servers', ...readAt },
  }),
  read('agent_accounts', 'accounts', {
    commands: ['accounts'],
    help: 'The accounts the agents run under, where each is signed in, and how much of each is used.',
    input: narrowed(
      'A line for each: usable or why not, and what is left. false: all of it, very long',
      'Words of a name',
    ),
    answer: {
      providers: 'The vendors. Not with brief',
      accounts: 'The accounts, with their sign-ins and their use. With brief: a line for each',
      usable: 'With brief: how many can be used now',
      boxes: 'With brief: the servers the lines are about',
      errors: 'With brief: the servers that did not answer, and why',
      can_act: 'Whether you may change them',
      ...inBrief,
      ...readAt,
    },
  }),
  read('agent_branches', 'branches', {
    commands: ['branches'],
    help: 'The branches of a repository.',
    input: { ...repo, ...onServer },
    answer: { branches: 'Each with its name and its age in days' },
  }),
  read('agent_worktrees', 'worktrees', {
    commands: ['worktrees'],
    help: 'The worktrees of a repository a chat can start in.',
    input: { ...repo, ...onServer },
    answer: {
      worktrees: 'The worktrees, the one used last first',
      errors: 'The servers that did not answer, and why',
    },
  }),
  read('agent_list', 'list', {
    commands: ['list'],
    help: 'The chats, the one that changed last first. Filter them, and page through them.',
    input: {
      ...optional({
        root: text('This chat and everything under it'),
        state: text(
          'starting, queued, idle, busy, waiting_approval, waiting_question, waiting_dialog, unreachable, error or ended',
        ),
        needs_kind: needs('Only those that wait, as in agent_needs'),
        mine: flag('Only those you started'),
        ...repo,
      }),
      ...onServer,
      ...paged,
    },
    answer: { chats: 'The chats', next: 'The cursor of the next page' },
  }),
  read('agent_needs', 'needs', {
    commands: ['needs'],
    help: 'What needs you: chats that wait or failed. With agents:admin also open questions and terminals.',
    input: optional({
      kind: needs('An answer, a task, or a stop at a usage limit'),
      older: flag('Also those older than a day'),
    }),
    answer: {
      person: 'Whose list it is: yours',
      whole: 'Whether it has more than the chats',
      counts: 'How many of each kind: new, and older than a day, also when those are left out',
      items: 'The items, decisions first, each the longest waiting first',
    },
  }),
  read('agent_get', 'get', {
    commands: ['show'],
    help: 'One chat: its state, server, account, model, worktree and pull requests, and its children.',
    input: chat,
    answer: {
      chat: 'The chat',
      children: 'The chats under it',
      pull_requests: 'The pull requests of its branch',
      pull_requests_read: 'When GitHub was last asked, and why it did not answer',
    },
  }),
  read('agent_read', 'read', {
    commands: ['show --full'],
    help: 'A snapshot of a thread: its messages, open requests and children, with a cursor for agent_events.',
    input: {
      ...chat,
      ...optional({
        messages: count('How many messages, the newest'),
        before: text('Only the messages before this one: `before` of the answer before'),
      }),
    },
    answer: {
      chat: 'The chat',
      messages: 'The messages, as events, the oldest first. Each has its chat as `chat_id`',
      requests: 'What waits for an answer, that of a child too. Each has its chat as `chat_id`',
      children: 'The chats under it',
      cursor: 'Where agent_events goes on from',
      before: 'Where the messages before these are, null at the start',
      missing,
    },
  }),
  read('agent_events', 'events', {
    commands: ['events', 'logs --events'],
    help: 'What happened in a thread after a cursor. It can wait for the next thing to happen.',
    input: {
      ...chat,
      ...optional({
        cursor: text('Where to go on from: `cursor` of agent_read or of the answer before'),
        since: place('Or the number of an event of this chat, for those after it. Not with cursor'),
        limit: count('How many at most'),
        wait: z.number().min(0).max(25).describe('Seconds to wait for a first one, 25 at most'),
        types: text('Only these types, with commas between, like text,tool.end'),
        descendants: flag('With those of its sub-agents'),
        cursors: flag('With a cursor for each event, to go on from right after it'),
      }),
    },
    answer: {
      events: 'The events, the oldest first. Each has its chat as `chat_id`',
      cursor: 'Where to go on from',
      cursors: 'When asked for: as many as `events`, each right after its event',
      more: 'Whether there are more now',
      state: 'The state of the chat now',
      missing,
    },
  }),
  read('agent_tool_output', 'tool_output', {
    commands: ['output'],
    help: 'All that a tool call was given or gave back, in pages. An event has only the start of it.',
    input: {
      ...chat,
      item: text('The tool call, by the id its events have'),
      ...optional({ side: z.enum(['input', 'output']).describe('output, as without this') }),
      ...cut,
    },
    answer: {
      item: 'The tool call',
      side: 'input or output',
      text: 'This page, without the lines that look like a secret',
      offset: 'Where this page starts',
      next: 'Where the next page starts, null at the end',
      size: 'The characters there are',
      whole: 'Whether everything was kept',
    },
  }),
  read('agent_logs', 'logs', {
    commands: ['logs'],
    help: 'What the runner, the adapter or the session wrote down, in pages, without secrets.',
    input: {
      ...chat,
      ...optional({
        source: z.enum(['runner', 'adapter', 'session']).describe('runner, as without this'),
      }),
      ...cut,
    },
    answer: {
      source: 'Whose log this is',
      lines: 'The lines',
      next: 'Where the next page starts, null at the end',
      available: 'Whether there is such a log',
    },
  }),
  read('agent_diff', 'diff', {
    commands: ['diff'],
    limitMs: 45_000, // a large repository's
    help: 'What a chat changed: the whole of it or one turn, every file or one.',
    input: {
      ...chat,
      ...optional({
        turn: count('What this turn changed, and not the whole chat'),
        path: text('This file or folder alone, as `stat` names it'),
      }),
      ...cut,
    },
    answer: {
      base: 'The commit it is compared with',
      stat: 'The files, with the lines added and removed',
      patch: 'The patch, or this page of it',
      truncated: 'Whether there is more',
      next: 'Where the next page starts, null at the end',
      turn: 'The turn',
      turns: 'The turns that can be asked for',
    },
  }),
  read('agent_tree', 'tree', {
    commands: ['tree'],
    help: "A chat and everything under it, with the sub-agents its vendor's own tool started.",
    input: chat,
    answer: {
      root: 'The first chat of its tree, as a node with its children. A sub-agent of the vendor has no id',
      missing: 'The chats whose server did not answer, each with why',
    },
  }),
  read('agent_wait', 'wait', {
    commands: ['wait'],
    limitMs: 48_000, // its `timeout` and a little more
    help: 'Waits until a chat, any child of it or all of them are done or need somebody.',
    input: {
      ...chat,
      ...optional({
        for: z
          .enum(['turn', 'any_child', 'all_children'])
          .describe('turn, as without this: the turn of the chat itself'),
        timeout: z
          .number()
          .min(0)
          .max(45)
          .describe('Seconds to wait, 45 at most. Call again to go on waiting'),
      }),
    },
    answer: {
      done: 'false: nothing happened in time, so ask again',
      chats: 'Each with its state, why its turn ended, its last text and what waits for an answer',
    },
  }),
  read('agent_usage', 'usage', {
    commands: ['usage'],
    help: 'The tokens, context and cost of a chat, a turn or a tree, or how much of the accounts is used.',
    input: optional({
      ...chat,
      turn: count('This turn alone'),
      tree: flag('With the sum of the chat and its sub-agents'),
      action: z
        .enum(['accounts', 'account'])
        .describe("Not a chat's use but that of the plans: every account, or one with its history"),
      harness: text('With account: its harness'),
      account: text('With account: its name'),
      range: z.enum(['24h', '7d', '30d']).describe('With accounts or account: how far back'),
    }),
    answer: {
      thread: 'The whole chat. Each figure says if it is reported, estimated or unavailable',
      turns: 'Each turn',
      tree: 'The sum with its sub-agents',
      children: 'Its sub-agents',
      currency: 'What the cost is in',
      accounts: 'The accounts, with what is used',
      samples: 'The history of one account',
    },
  }),
  read('agent_share', 'share', {
    commands: ['share'],
    help: "A chat's share page: its address and its files, or the text of one file.",
    input: {
      ...chat,
      ...optional({ file: text('The text of this file, by its path in `files`') }),
      ...cut,
    },
    answer: {
      url: 'The address, null without a share page',
      files: 'Its files: path, kind and when each changed',
      file: 'With file: its path',
      text: 'With file: its text from offset on',
      offset: 'Where this starts',
      next: 'The offset of the next page, null at the end',
      size: 'How long all of it is',
    },
  }),
  read('agent_page_answers', 'page_answers', {
    commands: ['answers'],
    help: "The questions on a chat's share page, and what each is answered with: open, staged or sent.",
    input: chat,
    answer: {
      questions:
        'The questions: id, question, options, state and answer. `id` is what a stage takes',
      total: 'How many there are',
      answered: 'How many have an answer, staged or sent',
      staged: 'How many answers wait to be sent',
      goes_out_in: 'The seconds until the staged ones go by themselves. null: none waits',
      box: 'The server the page is on',
      folder: 'The folder of the page',
    },
  }),
  read('agent_screen', 'screen', {
    commands: ['screen'],
    help: "What a chat's terminal shows now, as text.",
    input: chat,
    answer: { text: 'The screen', window: 'Which window it is', at: 'When, in epoch seconds' },
  }),
  read('agent_skills_list', 'skills', {
    commands: ['skills list'],
    help: 'The skills an agent can be given, by source, server, repository, harness or words.',
    input: {
      ...optional({
        source: z.enum(['ken-plugins', 'onebrain', 'repo']).describe('Where they come from'),
        server: text('Those that are on this server'),
        ...repo,
        harness: text('Those this harness loads by itself'),
        q: text('Words of the name or the description'),
      }),
      ...paged,
    },
    answer: {
      skills: 'The skills, by id',
      next: 'The cursor of the next page',
      errors: 'What could not be read',
    },
  }),
  read('agent_skills_get', 'skill', {
    commands: ['skills show'],
    help: 'One skill: what it is, the text of its SKILL.md or of another file, and its files.',
    input: {
      id: text('The skill, by its id, or by its name when one skill has it'),
      ...optional({
        file: text('This file of it, and not SKILL.md'),
        version: text('This version'),
        server: text('As it is on this server'),
      }),
    },
    answer: {
      id: 'Its id',
      name: 'Its name',
      description: 'What it is for',
      source: 'Where it comes from',
      version: 'Its version',
      server: 'The server it was read on',
      files: 'Its files',
      file: 'The file asked for, with its text',
    },
  }),
  read('agent_commands', 'commands', {
    commands: ['commands'],
    help: "What the / menu of a chat has: its harness's commands and the skills, and which can run now.",
    input: {
      ...chat,
      ...optional({
        q: text('Words of the name or of what it does'),
        kind: z.enum(['commands', 'skills']).describe('These alone'),
        brief: flag('Of each only its name, whether it can run, and why not'),
      }),
      ...paged,
    },
    answer: {
      harness: 'The harness of the chat',
      version: 'Its version',
      commands:
        'Its commands, for agent_command_run: what each takes, `can` for whether it can run, `why` when it cannot or has to wait for its turn, and `needs`',
      skills: 'The skills, for agent_skill_invoke, with the same fields and an id',
      recent: 'What you ran last in any chat, by name or skill id, the newest first',
      next: 'The cursor of the next page, null at the end',
      errors: 'What could not be read, and why',
    },
  }),
];
