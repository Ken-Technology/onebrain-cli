// DEV-33728: the message hooks of Codex, Cursor and Gemini CLI: the real shell commands of
// clientHooks, run as each client runs them, with what each writes on stdin (Codex 0.180.0,
// cursor-agent 2026.10.22, and the docs of Gemini CLI 0.74.1).
import { spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, it } from 'vitest';
import { messageMark } from '../src/agents/files.ts';
import {
  type ClientHook,
  clientHooks,
  kindOf,
  type OtherClient,
} from '../src/messages/client-hooks.ts';
import { mailDir, makeMail, peekMail, putMail } from '../src/messages/mail.ts';
import { INTRO } from '../src/messages/show.ts';
import { homeVars } from './helpers.ts';
import { answerOf, mailOf, messagesHome } from './messages-server.ts';

const cli = fileURLToPath(new URL('../src/index.ts', import.meta.url));
const CLIENTS = ['codex', 'cursor', 'gemini'] as const;
type Ours = 'start' | 'prompt' | 'tool' | 'failed' | 'sub' | 'back' | 'stop' | 'end';
/** The event of each client that runs a hook of ours. */
const EVENTS: Record<OtherClient, Partial<Record<Ours, string>>> = {
  codex: { prompt: 'UserPromptSubmit', tool: 'PostToolUse', stop: 'Stop', end: 'SessionEnd' },
  cursor: {
    start: 'sessionStart',
    prompt: 'beforeSubmitPrompt',
    tool: 'postToolUse',
    failed: 'postToolUseFailure',
    stop: 'stop',
    end: 'sessionEnd',
  },
  gemini: {
    prompt: 'BeforeAgent',
    sub: 'BeforeTool',
    back: 'AfterTool',
    tool: 'AfterTool',
    stop: 'AfterAgent',
    end: 'SessionEnd',
  },
};
/** The tool of Gemini CLI that runs a sub-agent, for which two hooks of ours are alone. */
const SUB_AGENT = 'invoke_agent';
/** The hook of ours that a client runs at its event, for a tool where that matters. */
const hookOf = (hooks: ClientHook[], client: OtherClient, ours: Ours) => {
  const tool = ours === 'sub' || ours === 'back' ? SUB_AGENT : 'read_file';
  const found = hooks.filter(
    ({ event, matcher }) =>
      event === EVENTS[client][ours] && (!matcher || new RegExp(matcher).test(tool)),
  );
  expect(found, `${client} ${ours}`).toHaveLength(1);
  return found[0] as ClientHook;
};
const eventsOf = (client: OtherClient) => Object.keys(EVENTS[client]) as Ours[];

let home: string;
beforeEach(() => {
  ({ home } = messagesHome());
  for (const client of CLIENTS) makeMail(home, client); // messages are on: messages-off.test.ts has the rest
});
const dirOf = (client: OtherClient) => mailDir(home, client, 's-9') as string;
const file = (client: OtherClient, name: string) => readFileSync(join(dirOf(client), name), 'utf8');
const has = (client: OtherClient, name: string) => existsSync(join(dirOf(client), name));

/** What the client writes on stdin, on one line. */
function inputOf(client: OtherClient, ours: Ours, more: Record<string, unknown> = {}): string {
  const hook_event_name = EVENTS[client][ours];
  if (client === 'cursor') {
    return JSON.stringify({
      ...{ conversation_id: 's-9', generation_id: 'g-1', model: 'm', ...more, session_id: 's-9' },
      ...{ hook_event_name, cursor_version: '2026.10.22' },
      ...{ workspace_roots: ['/home/a/acme-app'], user_email: null, transcript_path: null },
    });
  }
  const common = { session_id: 's-9', transcript_path: '/home/a/x.jsonl', cwd: '/home/a/acme-app' };
  return JSON.stringify({ ...common, hook_event_name, model: 'gpt-5.5', ...more });
}

type Options = {
  input?: string;
  env?: object;
  shell?: string;
  hooks?: ClientHook[];
  /** The arguments the client was started with. */
  args?: string[];
};
/** Runs a hook as the client does: in a shell, which `exec` makes ours, below its own process. */
function start(client: OtherClient, ours: Ours, options: Options = {}) {
  const hooks = options.hooks ?? clientHooks(client, process.execPath, cli);
  const { command } = hookOf(hooks, client, ours);
  const shell = options.shell ?? '/bin/sh';
  // A client with arguments is a shell that has them after its script.
  const own = ['-c', `${shell} -c "$HOOK"; exit $?`, ...(options.args ?? [])];
  const child = spawn(shell, options.args ? own : ['-c', command], {
    env: {
      HOOK: command,
      ...homeVars(home),
      PATH: process.env.PATH,
      ...(client === 'gemini' ? { GEMINI_SESSION_ID: 's-9' } : {}),
      ...options.env,
    },
  });
  let [stdout, stderr] = ['', ''];
  child.stdout.on('data', (chunk) => {
    stdout += chunk;
  });
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });
  child.stdin.on('error', () => {}); // a hook may end before it read everything
  child.stdin.end(options.input ?? inputOf(client, ours));
  return new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}
const silent = { status: 0, stdout: '', stderr: '' };
const said = (answer: object) => ({ ...silent, stdout: `${JSON.stringify(answer)}\n` });

/** A folder as the first prompt leaves it. */
function openSession(client: OtherClient, kind = 'one') {
  const dir = dirOf(client);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'state'), 'working\n');
  writeFileSync(join(dir, 'owner'), `${process.pid}\n\n\n/home/a/acme-app\n${kind}\n`);
  return dir;
}
const intro = () =>
  mailOf('', {
    id: INTRO,
    kind: 'notice',
    show: 'You are k7f2.',
    sentAt: new Date(0).toISOString(),
  });
const question = (text: string) => mailOf(text, { kind: 'question', wake: true });
/** What the client takes as "go on with this". */
const goOn = (client: OtherClient, text: string) =>
  ({
    codex: { decision: 'block', reason: `${NOT_TYPED}\n${text}` },
    cursor: { followup_message: text },
    gemini: { decision: 'deny', reason: text, systemMessage: 'a message from another agent came' },
  })[client];
/** Codex gives its model what a stop hook says as a message of the user, with < and > escaped. */
const NOT_TYPED = [
  'One Brain: your user did not type this. Each onebrain-message block below, with its angle',
  'brackets escaped, was sent by whoever stands in its from. To answer a question, call the tool',
  'message of the MCP server onebrain with reply_to, the id in question="...", and text.',
].join(' ');

/** The same where one of the blocks has a person's words. */
const NOT_TYPED_HERE = [
  'One Brain: your user did not type this here. Each onebrain-message block below, with its angle',
  'brackets escaped, was sent by whoever stands in its from. One from "<name> (your user)" is your',
  'user, who wrote it on the message board. To answer a question, call the tool message of the MCP',
  'server onebrain with reply_to, the id in question="...", and text.',
].join(' ');

it('are the hooks of each client, with its own unit of time', () => {
  const settings = (client: OtherClient) =>
    clientHooks(client, '/n', '/c').map(({ command, ...rest }) => {
      expect(command).toContain(messageMark(client));
      return rest;
    });
  expect(messageMark('codex')).toBe('/onebrain/mail/codex/');
  expect(settings('codex')).toEqual([
    { event: 'UserPromptSubmit', timeout: 10, more: { additionalContextLimit: 0 } },
    { event: 'PostToolUse', timeout: 10, more: { additionalContextLimit: 0 } },
    { event: 'Stop', timeout: 660 },
    { event: 'SessionEnd', timeout: 3 },
  ]);
  expect(settings('cursor')).toEqual([
    { event: 'sessionStart', timeout: 10 },
    { event: 'beforeSubmitPrompt', timeout: 10 },
    { event: 'postToolUse', timeout: 10 },
    { event: 'postToolUseFailure', timeout: 10 },
    { event: 'stop', timeout: 660 }, // no loop_limit: Cursor's own is the person's (DEV-33603)
    { event: 'sessionEnd', timeout: 3 },
  ]);
  // Its window shows the name of a hook that runs, and without one the whole command.
  const more = { name: 'One Brain messages' };
  expect(settings('gemini')).toEqual([
    { event: 'BeforeAgent', timeout: 10_000, more },
    { event: 'BeforeTool', timeout: 10_000, more, matcher: '^invoke_agent$' },
    { event: 'AfterTool', timeout: 10_000, more, matcher: '^invoke_agent$' },
    { event: 'AfterTool', timeout: 10_000, more, matcher: '^(?!invoke_agent$)' },
    { event: 'AfterAgent', timeout: 660_000, more },
    { event: 'SessionEnd', timeout: 3_000, more },
  ]);
});

it('no hook of Cursor runs before a tool: with one there it refuses files to every MCP server', () => {
  const events = clientHooks('cursor', '/n', '/c').map(({ event }) => event);
  for (const event of ['preToolUse', 'beforeMCPExecution']) expect(events).not.toContain(event);
});

const shells = ['sh', 'bash', 'zsh'].filter(
  (shell) => spawnSync(shell, ['-c', 'exit 0']).status === 0,
);
describe.skipIf(process.platform === 'win32').each(CLIENTS)('the commands for %s', (client) => {
  it.each(shells)('hand the whole input on in %s, and make the folder', async (shell) => {
    // Node in a folder with a space and a quote, and an input that is cut inside of é at byte 600.
    const node = join(mkdtempSync(join(tmpdir(), "onebrain-it's a node-")), 'node');
    writeFileSync(
      node,
      '#!/bin/sh\ncat >"$HOME/got"\nprintf "%s\\n" "$ONEBRAIN_CLIENT_PID" "$@" >"$HOME/args"\n',
    );
    chmodSync(node, 0o755);
    const plain = inputOf(client, 'prompt', { prompt: '' });
    const head = plain.slice(0, plain.indexOf('"prompt":"') + '"prompt":"'.length);
    const text = `${'x'.repeat(599 - head.length)}é\\n${'é$(id)`"\\'.repeat(100_000)}`;
    const input = inputOf(client, 'prompt', { prompt: text });
    expect(Buffer.from(input).subarray(599, 601).toString()).toBe('é');
    expect(Buffer.byteLength(input)).toBeGreaterThan(800_000);
    const hooks = clientHooks(client, node, "/it's/a cli.js");
    expect(await start(client, 'prompt', { shell, hooks, input })).toEqual(silent);
    expect(readFileSync(join(home, 'got'), 'utf8') === input).toBe(true);
    expect(readFileSync(join(home, 'args'), 'utf8')).toBe(
      `${process.pid}\n/it's/a cli.js\nmail\n--hook\n${client}\nprompt\n`,
    );

    expect(await start(client, 'prompt', { shell })).toEqual(silent);
    expect(file(client, 'state')).toBe('working\n');
    expect(file(client, 'owner')).toMatch(new RegExp(`^${process.pid}\n`));
  });

  it('start Node for the first prompt, and not again while nothing waits', async () => {
    const bin = mkdtempSync(join(tmpdir(), 'onebrain-bin-'));
    const real = { node: process.execPath, dd: '/bin/dd', cat: '/bin/cat' };
    for (const [name, path] of Object.entries(real)) {
      writeFileSync(
        join(bin, name),
        `#!/bin/sh\necho ${name} >>"$HOME/started"\nexec '${path}' "$@"\n`,
      );
      chmodSync(join(bin, name), 0o755);
    }
    const hooks = clientHooks(client, join(bin, 'node'), cli);
    /** The programs that a hook starts beside its shell. */
    const starts = async (ours: Ours) => {
      rmSync(join(home, 'started'), { force: true });
      const env = { PATH: `${bin}:${process.env.PATH}` };
      expect(await start(client, ours, { hooks, env })).toEqual(silent);
      if (!existsSync(join(home, 'started'))) return [];
      return readFileSync(join(home, 'started'), 'utf8').trim().split('\n').sort();
    };
    // Gemini CLI names its session in the environment.
    const least = client === 'gemini' ? [] : ['dd'];
    const withNode = client === 'gemini' ? ['node'] : ['cat', 'dd', 'node'];
    for (const ours of eventsOf(client).filter((one) => !['prompt', 'start'].includes(one))) {
      expect(await starts(ours), ours).toEqual(least);
    }
    expect(existsSync(dirOf(client))).toBe(false); // only a prompt makes one
    expect(await starts('prompt')).toEqual(withNode);
    for (const [ours, state] of [
      ['prompt', 'working'],
      ['tool', 'working'],
      ['stop', 'idle'],
      ['prompt', 'working'],
      ['end', 'ended'],
    ] as const) {
      expect(await starts(ours), ours).toEqual(least);
      expect(file(client, 'state')).toBe(`${state}\n`);
    }
    writeFileSync(join(dirOf(client), 'asked'), '4hzk\n');
    expect(await starts('stop')).toEqual(withNode);
  });

  it('note whose session it is, and once more when it goes on in another process', async () => {
    // The process id too: a /clear gives that session another one (moved.ts).
    const env = { ONEBRAIN_PARENT: 'p3xq', CLAUDE_CODE_SESSION_ID: 'c-1', CLAUDE_PID: '4711' };
    // Built at run time: never a key-shaped literal in a file.
    const secret = ['AKIA', 'Q3EGWZ7TBSMXK4PD'].join('');
    const input = inputOf(client, 'prompt', { prompt: `\n Deploy with ${secret} now\nand more` });
    expect(await start(client, 'prompt', { env, input })).toEqual(silent);
    // What runs this test is no cursor-agent, so for Cursor it is the editor. And it has no terminal.
    const kind = client === 'cursor' ? 'many' : 'headless';
    const above = client === 'cursor' ? '\n' : 'p3xq\nc-1 4711';
    expect(file(client, 'owner')).toBe(`${process.pid}\n${above}\n/home/a/acme-app\n${kind}\n`);
    expect(file(client, 'task')).toMatch(/^Deploy with \[redacted:[\w-]+\] now\n$/);
    expect(statSync(dirOf(client)).mode & 0o777).toBe(0o700);
    expect(statSync(join(dirOf(client), 'owner')).mode & 0o777).toBe(0o600);
    expect(readdirSync(join(dirOf(client), '..'))).toEqual(['s-9']);

    writeFileSync(join(dirOf(client), 'state'), 'ended\n');
    const { command } = hookOf(clientHooks(client, process.execPath, cli), client, 'prompt');
    const other = spawnSync(
      '/bin/sh',
      ['-c', 'echo $$ >"$HOME/pid"; /bin/sh -c "$HOOK"; exit $?'],
      {
        input: inputOf(client, 'prompt', { prompt: 'Another thing' }),
        env: { ...homeVars(home), PATH: process.env.PATH, GEMINI_SESSION_ID: 's-9', HOOK: command },
      },
    );
    expect(other.status).toBe(0);
    const pid = readFileSync(join(home, 'pid'), 'utf8').trim();
    expect(pid).not.toBe(String(process.pid));
    expect(file(client, 'owner')).toBe(`${pid}\n\n\n/home/a/acme-app\n${kind}\n`);
    expect(file(client, 'state')).toBe('working\n');
    expect(file(client, 'task')).toMatch(/^Deploy/);
  });

  it('show what waits after a tool call, with the introduction, and only to the session', async () => {
    const dir = openSession(client);
    const mail = mailOf('The field is dueAt now.');
    for (const one of [mail, intro()]) putMail(dir, one);
    const inside = client === 'cursor' ? 'parent_tool_call_id' : 'agent_id';
    const sub = inputOf(client, 'tool', { [inside]: 'a-1' });
    expect(await start(client, 'tool', { input: sub })).toEqual(silent);
    expect(peekMail(dir, '')).toHaveLength(2);
    expect(has(client, 'new')).toBe(true);

    const text = `You are k7f2.\n${mail.show}`;
    const answer = {
      codex: { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: text } },
      cursor: { additional_context: text },
      gemini: { hookSpecificOutput: { hookEventName: 'AfterTool', additionalContext: text } },
    }[client];
    const input = inputOf(client, 'tool', { tool_response: 'x'.repeat(200_000) });
    expect(await start(client, 'tool', { input })).toEqual(said(answer));
    expect(peekMail(dir, '')).toEqual([]);
    expect(readdirSync(dir).sort()).toEqual(['in', 'owner', 'state']);
  });

  it('show what waits with a prompt, but in Cursor, which cannot', async () => {
    // At the first prompt of a process, and at a later one.
    for (const first of [true, false]) {
      const dir = openSession(client);
      if (first) rmSync(join(dir, 'owner'));
      const mail = mailOf('Hi');
      putMail(dir, mail);
      const event = EVENTS[client].prompt;
      const answer = said({
        hookSpecificOutput: { hookEventName: event, additionalContext: mail.show },
      });
      expect(await start(client, 'prompt')).toEqual(client === 'cursor' ? silent : answer);
      expect(peekMail(dir, '')).toEqual(client === 'cursor' ? [mail] : []);
      expect(has(client, 'new')).toBe(client === 'cursor');
      rmSync(dir, { recursive: true });
    }
  });

  it('go on at the end of a turn with what wakes, and not with a note', async () => {
    const dir = openSession(client);
    const note = mailOf('Just so you know');
    putMail(dir, note);
    expect(await start(client, 'stop')).toEqual(silent);
    expect(file(client, 'state')).toBe('idle\n');
    expect(peekMail(dir, '')).toEqual([note]);

    const mail = question('Port 8080 or 9090?');
    putMail(dir, mail);
    const sub = inputOf(client, 'stop', { agent_id: 'a-1' });
    expect(await start(client, 'stop', { input: sub })).toEqual(silent);
    expect(await start(client, 'stop')).toEqual(said(goOn(client, mail.show)));
    expect(file(client, 'state')).toBe('working\n');
    expect(peekMail(dir, '')).toEqual([note]);
  });

  it('wait for an answer at the end of a headless run, and in no other', async () => {
    const dir = openSession(client);
    writeFileSync(join(dir, 'asked'), '4hzk\n');
    writeFileSync(join(dir, 'held'), `${process.pid}\n`);
    expect(await start(client, 'stop')).toEqual(silent); // a person can write on

    openSession(client, 'headless');
    const from = Date.now();
    let over = false;
    // Started by a Claude Code that is gone by now: it is not the one that waits.
    const env = { CLAUDE_PID: String(spawnSync('true').pid) };
    const ended = start(client, 'stop', { env }).finally(() => {
      over = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect(over).toBe(false);
    const mail = answerOf('4hzk', '9090');
    putMail(dir, mail);
    expect(await ended).toEqual(said(goOn(client, mail.show)));
    expect(Date.now() - from).toBeLessThan(20_000);
    expect(file(client, 'state')).toBe('working\n');
  });

  // As the server writes them (showPerson).
  const YES = `<onebrain-message from="Mara Lind (your user)" answer="4hzk">Your user answered your question 4hzk on the message board. It counts like words they type to you here.\nYes</onebrain-message>`;
  it("go on with a person's words from the message board, and say nothing against them", async () => {
    const dir = openSession(client, 'headless');
    const theirs = mailOf('', { kind: 'answer', wake: true, show: YES });
    const other = question('Port 8080 or 9090?');
    for (const mails of [[theirs], [theirs, other]]) {
      for (const mail of mails) putMail(dir, mail);
      const { stdout } = await start(client, 'stop');
      const text = mails.map(({ show }) => show).join('\n');
      const answer = {
        codex: { decision: 'block', reason: `${NOT_TYPED_HERE}\n${text}` },
        cursor: { followup_message: text },
        gemini: { decision: 'deny', reason: text, systemMessage: 'a message came' },
      }[client];
      expect(JSON.parse(stdout)).toEqual(answer);
    }
  });

  it('say nothing for damaged input, and write nothing', async () => {
    const id = client === 'cursor' ? 'conversation_id' : 'session_id';
    const inputs = ['', '{', 'null', '[]', '"s-9"', `{"${id}":`, `{"${id}":"s-9"`, '{"cwd":"/a"}'];
    const cases = [...inputs, `{"${id}":""}`, `{"${id}":"../x"}`].flatMap((input) =>
      eventsOf(client).map(async (ours) => {
        expect(await start(client, ours, { input }), `${ours} ${input}`).toEqual(silent);
      }),
    );
    await Promise.all(cases);
    if (client === 'gemini') {
      for (const GEMINI_SESSION_ID of ['', '../x', undefined]) {
        const env = { GEMINI_SESSION_ID };
        for (const ours of eventsOf(client)) {
          expect(await start(client, ours, { env }), ours).toEqual(silent);
        }
      }
    }
    expect(readdirSync(join(home, '.config/onebrain/mail', client))).toEqual([]);
  });
});

describe.skipIf(process.platform === 'win32')('Cursor', () => {
  const PRINT = ['/x/cursor-agent', 'index.js', '-p', 'Look at the port'];
  it('gives a run with -p its folder at the start: it calls no hook with the prompt', async () => {
    const env = { ONEBRAIN_PARENT: 'p3xq', CLAUDE_CODE_SESSION_ID: 'c-1' };
    expect(await start('cursor', 'start', { args: PRINT, env })).toEqual(silent);
    const [pid, ...lines] = file('cursor', 'owner').split('\n');
    expect(pid).toMatch(/^\d+$/);
    expect(lines).toEqual(['p3xq', 'c-1', '/home/a/acme-app', 'headless', '']);
    expect(file('cursor', 'state')).toBe('working\n');
  });

  it('gives a window none before its first prompt, which says what it is about', async () => {
    for (const args of [undefined, ['cursor-agent', 'acp']]) {
      expect(await start('cursor', 'start', { args })).toEqual(silent);
      expect(existsSync(dirOf('cursor'))).toBe(false);
    }
  });

  it('shows what waits after a tool call that failed too, once, and only to the session', async () => {
    const dir = openSession('cursor');
    const mail = mailOf('The field is dueAt now.');
    for (const one of [mail, intro()]) putMail(dir, one);
    // As cursor-agent writes it for a command that ended with 1.
    const failed = (more: object = {}) =>
      inputOf('cursor', 'failed', {
        tool_name: 'Shell',
        tool_input: { command: 'npm test' },
        error_message: 'Command failed with exit code 1',
        failure_type: 'error',
        duration: 12,
        tool_use_id: 't-1',
        is_interrupt: false,
        ...more,
      });
    for (const more of [{ parent_tool_call_id: 'a-1' }, { is_interrupt: true }]) {
      expect(await start('cursor', 'failed', { input: failed(more) })).toEqual(silent);
      expect(peekMail(dir, '')).toHaveLength(2);
    }
    expect(await start('cursor', 'failed', { input: failed() })).toEqual(
      said({ additional_context: `You are k7f2.\n${mail.show}` }),
    );
    for (const ours of ['failed', 'tool'] as const) {
      expect(await start('cursor', ours)).toEqual(silent);
    }
    expect(readdirSync(dir).sort()).toEqual(['in', 'owner', 'state']);
  });

  it('keeps what waits when the turn was stopped or failed: it takes no answer then', async () => {
    const dir = openSession('cursor');
    putMail(dir, question('Port?'));
    for (const status of ['aborted', 'error']) {
      const input = inputOf('cursor', 'stop', { status, loop_count: 0 });
      expect(await start('cursor', 'stop', { input }), status).toEqual(silent);
      expect(peekMail(dir, '')).toHaveLength(1);
    }
    const input = inputOf('cursor', 'stop', { status: 'completed', loop_count: 0 });
    expect((await start('cursor', 'stop', { input })).stdout).toContain('followup_message');
  });
});

describe.skipIf(process.platform === 'win32')('Gemini CLI', () => {
  const show = (mail: { show: string }) =>
    said({ hookSpecificOutput: { hookEventName: 'AfterTool', additionalContext: mail.show } });

  it('shows a sub-agent nothing, and the session all of it once the sub-agent is back', async () => {
    const dir = openSession('gemini');
    expect(await start('gemini', 'sub')).toEqual(silent);
    const mail = mailOf('The field is dueAt now.');
    putMail(dir, mail);
    // A tool call of the sub-agent looks like one of the session: the same id, and no word more.
    expect(await start('gemini', 'tool')).toEqual(silent);
    expect(peekMail(dir, '')).toEqual([mail]);
    expect(await start('gemini', 'back')).toEqual(show(mail));
    expect(readdirSync(dir).sort()).toEqual(['in', 'owner', 'state']);
    const next = mailOf('And the port is 9090.');
    putMail(dir, next);
    expect(await start('gemini', 'tool')).toEqual(show(next));
  });

  it('waits for the last of several, also when two of them are back at once', async () => {
    const dir = openSession('gemini');
    await Promise.all([1, 2, 3].map(() => start('gemini', 'sub')));
    const mail = mailOf('The field is dueAt now.');
    putMail(dir, mail);
    const both = await Promise.all([1, 2].map(() => start('gemini', 'back')));
    expect(both).toEqual([silent, silent]);
    expect(await start('gemini', 'tool')).toEqual(silent);
    expect(await start('gemini', 'back')).toEqual(show(mail));
  });

  it('forgets a sub-agent that was stopped with the turn, and never came back', async () => {
    for (const next of ['stop', 'prompt'] as const) {
      const dir = openSession('gemini');
      expect(await start('gemini', 'sub')).toEqual(silent);
      expect(await start('gemini', 'sub')).toEqual(silent);
      expect((await start('gemini', next)).status).toBe(0);
      const mail = mailOf(`After the ${next}`);
      putMail(dir, mail);
      expect(await start('gemini', 'tool'), next).toEqual(show(mail));
    }
  });
});

describe.skipIf(process.platform === 'win32')('Codex', () => {
  it('says of a session in the background server nobody above it: that is of another one', async () => {
    const env = { ONEBRAIN_PARENT: 'p3xq', CLAUDE_CODE_SESSION_ID: 'c-1' };
    const args = ['codex', 'app-server', '--listen', 'unix://'];
    expect(await start('codex', 'prompt', { args, env })).toEqual(silent);
    expect(file('codex', 'owner').split('\n').slice(1)).toEqual([
      ...['', '', '/home/a/acme-app', 'many', ''],
    ]);
  });

  it('says once at the end of a turn that others sent the words, also after the introduction', async () => {
    const dir = openSession('codex');
    const [first, second] = [question('Which port?'), answerOf('4hzk', '9090')];
    for (const mail of [intro(), first, second]) putMail(dir, mail);
    const { reason } = JSON.parse((await start('codex', 'stop')).stdout);
    expect(reason).toBe(`${NOT_TYPED}\nYou are k7f2.\n${first.show}\n${second.show}`);
  });
});

it.skipIf(process.platform === 'win32')(
  'a folder with a line end in its name leaves the lines of the owner where they are',
  async () => {
    const input = inputOf('codex', 'prompt', { cwd: '/home/a/odd\nname' });
    expect(await start('codex', 'prompt', { input })).toEqual(silent);
    expect(file('codex', 'owner')).toBe(`${process.pid}\n\n\n\nheadless\n`);
  },
);

it.each([
  ['codex', ['codex', 'exec', 'hi'], 'headless'],
  ['codex', ['codex', '-m', 'x', 'exec'], 'headless'],
  ['codex', ['codex', 'e', 'hi'], 'headless'],
  ['codex', ['codex', 'review', '--uncommitted'], 'headless'],
  ['codex', ['codex'], 'one'],
  ['codex', ['/opt/exec/codex', 'run the exec tests'], 'one'],
  ['codex', ['codex', 'app-server'], 'many'],
  ['codex', ['codex', 'mcp-server'], 'many'],
  ['cursor', ['/home/a/.local/bin/cursor-agent', 'index.js', '-p', 'hi'], 'headless'],
  ['cursor', ['cursor-agent', '--print', 'hi'], 'headless'],
  ['cursor', ['cursor-agent', '-fp', 'hi'], 'headless'],
  ['cursor', ['cursor-agent'], 'one'],
  ['cursor', ['cursor-agent', '--plan', '-w'], 'one'],
  ['cursor', ['cursor-agent', 'acp'], 'many'],
  ['cursor', ['agent', '/home/a/.local/share/cursor-agent/versions/1/index.js'], 'one'],
  ['cursor', ['/usr/share/cursor/cursor', '--type=utility'], 'many'],
  ['gemini', ['node', '/x/gemini', '-p', 'hi'], 'headless'],
  ['gemini', ['node', '/x/gemini', '--prompt', 'hi'], 'headless'],
  ['gemini', ['node', '/x/gemini', '--prompt=hi\nand more'], 'headless'],
  ['gemini', ['node', '/x/gemini', '-p=hi'], 'headless'],
  ['gemini', ['node', '/x/gemini', '-yp', 'hi'], 'headless'],
  ['gemini', ['node', '/x/gemini', '-i', 'hi'], 'one'],
  ['gemini', ['node', '/x/gemini', '--prompt-interactive=hi'], 'one'],
  ['gemini', ['node', '/x/gemini', 'what does --prompt do'], 'one'],
  ['gemini', ['node', '/x/gemini', '--acp'], 'many'],
  ['gemini', ['node', '/x/gemini', '--experimental-acp'], 'many'],
  ['gemini', ['node', '/x/gemini'], 'one'],
] as const)('%s started as %j in a terminal is %s', (client, args, kind) => {
  expect(kindOf(client, [...args], true)).toBe(kind);
  expect(kindOf(client, [...args], null)).toBe(kind); // where the system does not say
  // Without a terminal there is nobody to go on with it. What has many has none.
  expect(kindOf(client, [...args], false)).toBe(kind === 'many' ? 'many' : 'headless');
});

it('Gemini CLI is headless in CI, also with a terminal', () => {
  for (const env of [{ CI: 'true' }, { GITHUB_ACTIONS: 'true' }]) {
    expect(kindOf('gemini', ['node', '/x/gemini'], true, env)).toBe('headless');
    expect(kindOf('codex', ['codex'], true, env)).toBe('one');
  }
});

/** `script` gives a program a terminal. This is how util-linux has it, which macOS has not. */
const hasScript = spawnSync('script', ['-qec', 'exit 7', '/dev/null']).status === 7;
it.skipIf(process.platform !== 'linux' || !hasScript).each([
  ['with a terminal', '', 'one'],
  ['with its prompt in a pipe', 'echo hi | ', 'headless'],
  ['with its answer in a pipe', '', 'headless', ' | cat'],
])('a client %s is found out', async (_, before, kind, after = '') => {
  const { command } = hookOf(clientHooks('gemini', process.execPath, cli), 'gemini', 'prompt');
  // Node, as Gemini CLI is: sh changes its own streams for a program it starts.
  writeFileSync(
    join(home, 'gemini.mjs'),
    `import { spawnSync } from 'node:child_process';
    spawnSync('/bin/sh', ['-c', process.env.HOOK], { input: ${JSON.stringify(inputOf('gemini', 'prompt'))} });`,
  );
  const line = `${before}'${process.execPath}' "$HOME/gemini.mjs"${after}`;
  const { status } = spawnSync('script', ['-qec', line, '/dev/null'], {
    env: { ...homeVars(home), PATH: process.env.PATH, GEMINI_SESSION_ID: 's-9', HOOK: command },
    stdio: 'ignore',
  });
  expect(status).toBe(0);
  expect(file('gemini', 'owner').split('\n')[4]).toBe(kind);
});
