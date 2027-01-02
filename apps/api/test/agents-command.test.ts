// AMEM-162: `onebrain agents` and the server's list of operations are one list. The command line may
// import nothing of the server, so it has the names and the fields of its own: here both can be read.
import { fileURLToPath } from 'node:url';
import { AGENT_OPERATIONS, agentOperation, changesSomething } from '@onebrain/domain';
import { expect, it } from 'vitest';
import { AGENT_COMMANDS } from '../../cli/src/commands/agents.ts';
import { CHAT, ok, run } from '../../cli/test/agents-fake.ts';

/** What a start and a sub-agent have in common. */
const LAUNCH = [
  ...`--file - --harness claude --account auto --server auto --allowed-servers box,box-a
    --excluded-servers box-b --on-capacity queue --model opus --effort high --mode auto --title t
    --provider p --worktree new --worktree-name w --cwd /w --skill repo:a:b
    --skill-version repo:a:b=3
    --attachments f1,f2`.split(/\s+/),
  '--invoke-skill',
  'onebrain:x pr now',
];

/** Every command with every flag that fills a field, as somebody would type it. */
const TYPED: Record<string, string[]> = {
  options: ['opus', '5', ...'--harness claude --server dev --brief'.split(' ')],
  pick: `--harness claude --account auto --repo x --server auto --allowed-servers box,box-a
    --excluded-servers box-b --on-capacity queue --model opus`.split(/\s+/),
  servers: ['box-c'],
  accounts: ['ann', ...'--harness claude --server dev --brief'.split(' ')],
  branches: ['--repo', 'x', '--server', 'dev'],
  worktrees: ['--repo', 'x', '--server', 'dev'],
  list: '--root r --state idle --needs work --mine --repo x --server dev --limit 5 --cursor c'.split(
    ' ',
  ),
  needs: ['--kind', 'decision', '--older'],
  show: [CHAT],
  'show --full': [CHAT, '--messages', '5', '--before', 'b'],
  events: [
    CHAT,
    ...'--cursor c --since 0 --limit 5 --wait 2.5 --types text,error --descendants'.split(' '),
  ],
  'logs --events': [CHAT],
  output: [CHAT, 't1', '--side', 'input', '--offset', '0', '--limit', '5'],
  logs: [CHAT, '--source', 'session', '--offset', '0', '--limit', '5'],
  diff: [CHAT, '--turn', '1', '--path', 'a.ts', '--offset', '0', '--limit', '5'],
  tree: [CHAT],
  wait: [CHAT, '--for', 'any_child', '--timeout', '5'],
  usage: [CHAT, '--turn', '1', '--tree', '--harness', 'claude', '--account', 'a', '--range', '7d'],
  share: [CHAT, '--file', 'a.md', '--offset', '0', '--limit', '5'],
  screen: [CHAT],
  'skills list':
    'two words --source repo --server dev --repo x --harness codex --limit 5 --cursor c'.split(' '),
  commands: [CHAT, 'two', 'words', ...'--kind skills --brief --limit 5 --cursor c'.split(' ')],
  command: [CHAT, '/model', 'opus'],
  start: [
    ...LAUNCH,
    ...'--repo x --base main --share new --linear DEV-1 --max-depth 2 --max-children 3 --max-tokens 4'.split(
      ' ',
    ),
  ],
  subagent: [CHAT, ...LAUNCH, '--linear', 'DEV-1', '--keep', '--timeout', '60'],
  send: [CHAT, 'Go on', '--steer', '--attachments', 'f1'],
  'files add': [fileURLToPath(import.meta.url), '--name', 'a.ts'],
  waiting: [CHAT, 'm1', '--do', 'now'],
  answer: [CHAT, 'q3', '--chat', CHAT, '--answer', 'q1=a'],
  keys: [CHAT, '1', 'Enter'],
  interrupt: [CHAT, '--tree'],
  close: [CHAT],
  stop: [CHAT, '--only'],
  resume: [CHAT],
  configure: [
    CHAT,
    ...'--title t --model opus --effort high --mode bypass --max-depth 0'.split(' '),
    ...'--max-children none --max-tokens none'.split(' '),
  ],
  fork: [CHAT, 'Why?', ...'--title t --model m --effort e --mode auto --attachments f'.split(' ')],
  handoff: [CHAT, '--account', 'auto'],
  answers: [CHAT],
  'answers stage': [CHAT, 'q1', ...'--option a --other b --note c'.split(' ')],
  'answers send': [CHAT],
  seen: [CHAT, '0'],
  settle: [CHAT, '--undo'],
  'skills invoke': [CHAT, ...'x pr --attach --version 1 --steer --attachments f1'.split(' ')],
  'servers add': ['box-d', ...'--ssh d --enabled on --draining off --max-agents 4'.split(' ')],
  'servers set': ['box-d', '--max-agents', 'none'],
  'servers remove': ['box-d'],
  'accounts login': ['claude', 'a', '--server', 'dev', '--again'],
  'accounts check': ['claude', 'a', '--server', 'dev'],
  'accounts remove': ['claude', 'a'],
  limits: ['--auto', 'off'],
  webhooks: `set w1 --url https://x.test --events turn.completed,pr.updated --root none --repo x
    --on off`.split(/\s+/),
  'skills show': ['x', '--file', 'a.md', '--version', '1', '--server', 'dev'],
};
/** A field that no flag fills, as another form of the command does. */
const ELSEWHERE: Record<string, string[]> = {
  usage: ['action'],
  answer: ['option'],
  page_answer_stage: ['skip', 'clear'], // one of them, in place of an answer
  account_manage: ['id', 'text'],
  file_add: ['text'], // the command sends the bytes, whatever the file is
  command_run: ['delivery'], // a command goes between two turns, whatever it says
  events: ['cursors'], // only the stream of the server needs one for each event
};

it('has every command of the list, each for its operation, and no other', () => {
  const said = AGENT_COMMANDS.flatMap(({ name, op }) => (op === null ? [] : [[name, op]]));
  const listed = AGENT_OPERATIONS.flatMap(({ commands, op }) => commands.map((name) => [name, op]));
  expect(said.sort()).toEqual(listed.sort());
  expect(AGENT_COMMANDS.filter(({ op }) => op === null).map(({ name }) => name)).toEqual([
    'attach', // it reads, follows, sends, answers, interrupts and stops: each of them is here
    'login',
    'logout', // it deletes a file on this machine
  ]);
});

it('can say every field of an operation, and sends what the server takes', async () => {
  const filled = new Map<string, Set<string>>();
  for (const { name, op, change = false } of AGENT_COMMANDS) {
    if (op === null) continue;
    const args = TYPED[name];
    expect(args, name).toBeDefined();
    const { asked, err } = await run(
      [...name.split(' '), ...(args ?? []), '--json'],
      { [op]: [ok({ done: true, chats: [] })] },
      { stdin: 'Fix it' },
    );
    expect([name, asked.map(([called]) => called), err.includes('error:')]).toEqual([
      name,
      [op],
      false,
    ]);
    const operation = agentOperation(op);
    const body = asked[0]?.[1] ?? {};
    expect([name, operation?.input.safeParse(body).error?.message]).toEqual([name, undefined]);
    expect(operation && changesSomething(operation, body)).toBe(change);
    filled.set(op, new Set([...(filled.get(op) ?? []), ...Object.keys(body)]));
  }
  for (const { op, input } of AGENT_OPERATIONS) {
    const missing = Object.keys(input.shape).filter((field) => !filled.get(op)?.has(field));
    expect([op, missing]).toEqual([op, ELSEWHERE[op] ?? []]);
  }
});
