import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, readlinkSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { messageMark } from '../agents/files.ts';
import type { ClientName } from '../agents/index.ts';
import type { Io } from '../client.ts';
import { type HookAnswer, quoted } from './hooks.ts';
import { dropShown, mailDir } from './mail.ts';
import { holdsPerson, showMail } from './show.ts';
import { STATE, wake, wordsIn } from './wake.ts';

/**
 * The message hooks of Codex, Cursor and Gemini CLI (DEV-33728). Unlike Claude Code they do not
 * tell `onebrain mcp` whose session it is in. So the first prompt of a session notes in its mail
 * folder which process it belongs to, and the bridge takes the folders that name its own parent
 * (own-sessions.ts):
 *
 *   owner   five lines: the client's process id, ONEBRAIN_PARENT, the session of Claude Code around
 *           the client with the process id of that Claude Code, the folder the client works in, and
 *           what kind of process it is (kindOf)
 *   sub.*   one for each sub-agent of Gemini CLI that is at work
 */
export const OWNER = 'owner';

export type OtherClient = Exclude<ClientName, 'claude-code'>;
export type ClientHook = {
  event: string;
  command: string;
  /** In the client's own unit. */
  timeout: number;
  /** The tools it runs for, a regular expression. Absent: all. */
  matcher?: string;
  /** More fields of the hook in the client's settings. */
  more?: Record<string, unknown>;
};

type Hook = Omit<ClientHook, 'command'> & {
  /** What the client reads as `text` for its agent. Absent: it takes none here. */
  says?: (text: string) => object;
};
/** An event that takes context, as Codex and Gemini CLI write it. */
const context = (event: string, timeout: number): Hook => ({
  event,
  timeout,
  says: (additionalContext) => ({
    hookSpecificOutput: { hookEventName: event, additionalContext },
  }),
});
/** Codex cuts a longer text in the middle, unless the hook says that there is no limit. */
const whole = { more: { additionalContextLimit: 0 } };
/** The window of Gemini CLI shows the name of a hook that runs, and without one the whole command. */
const named = { more: { name: 'One Brain messages' } };
/**
 * What stands in front of the messages at the end of a turn in Codex: it gives its model what a stop
 * hook says as a message of the user, and has no other way. It escapes < and > there. The tags stay,
 * since in a message nobody can write one that looks the same, and the server finds a person's words
 * by them when it learns from the session. Those are the user's, though typed somewhere else.
 */
const notTyped = (text: string): string => {
  const [here, theirs] = holdsPerson(text)
    ? [' here', ' One from "<name> (your user)" is your user, who wrote it on the message board.']
    : ['', ''];
  return [
    `One Brain: your user did not type this${here}. Each onebrain-message block below, with its angle`,
    `brackets escaped, was sent by whoever stands in its from.${theirs} To answer a question, call the`,
    'tool message of the MCP server onebrain with reply_to, the id in question="...", and text.',
  ].join(' ');
};

/**
 * Our hooks by client. None of Cursor's runs before a tool: with one there, Cursor refuses a file as
 * the argument of any MCP server's tool. Its prompts show nothing: `cursor-agent` takes context there
 * (2026.10.22), but of the editor nobody knows, and what it drops would be lost. `cursor-agent -p`
 * has no hook for prompts: `start` does that part there.
 *
 * After a tool call that failed Cursor runs another hook, `failed`, also for a command that ended with
 * another code than 0. Gemini CLI runs the same one as after any call. So does Codex for a command,
 * but for a failed call of an MCP server or a patch it could not apply it runs none (0.180.0).
 */
const HOOKS: Record<OtherClient, Record<string, Hook>> = {
  codex: {
    prompt: { ...context('UserPromptSubmit', 10), ...whole },
    tool: { ...context('PostToolUse', 10), ...whole },
    // No `additionalContextLimit` here: Codex refuses it. It names the file with all of a long text.
    stop: {
      event: 'Stop',
      timeout: 660,
      says: (text) => ({
        decision: 'block',
        reason: text.includes('<onebrain-message from=') ? `${notTyped(text)}\n${text}` : text,
      }),
    },
    end: { event: 'SessionEnd', timeout: 3 },
  },
  cursor: {
    start: { event: 'sessionStart', timeout: 10 },
    prompt: { event: 'beforeSubmitPrompt', timeout: 10 },
    tool: { event: 'postToolUse', timeout: 10, says: (text) => ({ additional_context: text }) },
    failed: { event: 'postToolUseFailure', timeout: 10 },
    stop: {
      event: 'stop',
      timeout: 660,
      says: (text) => ({ followup_message: text }),
    },
    end: { event: 'sessionEnd', timeout: 3 },
  },
  // A sub-agent's own tool calls look like those of the session. So `sub` and `back` note when one is
  // at work: no message is shown then.
  gemini: {
    prompt: { ...context('BeforeAgent', 10_000), ...named },
    sub: { event: 'BeforeTool', timeout: 10_000, matcher: '^invoke_agent$', ...named },
    back: { ...context('AfterTool', 10_000), matcher: '^invoke_agent$', ...named },
    tool: { ...context('AfterTool', 10_000), matcher: '^(?!invoke_agent$)', ...named },
    stop: {
      event: 'AfterAgent',
      timeout: 660_000,
      ...named,
      // The window says "Agent execution blocked" and the message for the system, else all of the reason.
      says: (reason) => ({
        decision: 'deny',
        reason,
        systemMessage: holdsPerson(reason) ? 'a message came' : 'a message from another agent came',
      }),
    },
    end: { event: 'SessionEnd', timeout: 3_000, ...named },
  },
};
/** The first key of a hook's input, which names the session. */
const ID = { codex: 'session_id', cursor: 'conversation_id', gemini: 'session_id' } as const;

/**
 * The message hooks of a client, for its adapter. Each is sh, and starts Node only when there is
 * something to do: beside its shell it costs one `dd`, which reads the session's id from the start
 * of the input. Not `head`: on macOS that reads on, and `cat` would miss those bytes. A client runs
 * a hook in the person's own shell, which may be zsh or fish: `exec` puts ours in its place, so
 * that the client stays the parent process.
 */
export function clientHooks(client: OtherClient, node: string, cli: string): ClientHook[] {
  // Gemini CLI has the id in the environment.
  const inEnv = client === 'gemini';
  const id = inEnv
    ? 's=$GEMINI_SESSION_ID'
    : `h=$(dd bs=600 count=1 2>/dev/null); s=\${h#*'"${ID[client]}":"'}; s=\${s%%'"'*}`;
  // They went off while this client was open: `onebrain mcp` waits for a prompt to ask again (off.ts).
  const asked = `{ o="$HOME/.config/onebrain/mail-off/${client}/.$PPID"; [ ! -f "$o" ] || echo on >"$o"; exit 0; } 2>/dev/null`;
  // While messages are off there is no such folder (makeMail), and this one shell is all it costs.
  const inFolder = (hook: string) =>
    `m="$HOME/.config${messageMark(client)}"; [ -d "$m" ] || ${hook === 'prompt' ? asked : 'exit 0'}; ${id}; case "$s" in ''|*[!A-Za-z0-9_-]*) exit 0;; esac; d="$m$s"`;
  const run = (hook: string) => {
    const command = `ONEBRAIN_CLIENT_PID=$PPID ${quoted(node)} ${quoted(cli)} mail --hook ${client} ${hook}`;
    return inEnv ? command : `{ printf %s "$h"; cat; } | ${command}`;
  };
  const state = (word: string) => `{ echo ${word} >"$d/${STATE}"; } 2>/dev/null`;
  const shown = HOOKS[client].prompt?.says ? '[ -e "$d/new" ] || ' : '';
  // A sub-agent that was stopped with the turn has no `back`.
  const none = HOOKS[client].sub
    ? 'for f in "$d"/sub.*; do [ ! -e "$f" ] || rm -f "$f"; done; '
    : '';
  const alone = HOOKS[client].sub ? 'set -- "$d"/sub.*; [ ! -e "$1" ] || exit 0; ' : '';
  const tool = `[ -e "$d/new" ] || exit 0; ${alone}${run('tool')}`;
  const scripts: Record<string, string> = {
    start: run('start'),
    prompt: `${none}o=; { read -r o <"$d/${OWNER}"; } 2>/dev/null; if [ "$o" = "$PPID" ]; then ${state('working')}; ${shown}exit 0; fi; ${run('prompt')}`,
    tool,
    failed: tool, // and answers as that one does
    sub: '[ ! -d "$d" ] || : >"$d/sub.$$"; exit 0',
    // Takes one away. Of two at once each takes its own: `rm` says when a file was gone already.
    back: `for f in "$d"/sub.*; do [ -e "$f" ] && rm "$f" && break; done 2>/dev/null; [ -e "$d/new" ] || exit 0; ${alone}${run('tool')}`,
    stop: `[ -d "$d" ] || exit 0; ${none}${state('idle')}; [ -e "$d/new" ] || [ -e "$d/asked" ] || exit 0; ${run('stop')}`,
    end: `[ -d "$d" ] || exit 0; ${state('ended')}; exit 0`,
  };
  return Object.entries(HOOKS[client]).map(([hook, { says: _, ...rest }]) => ({
    ...rest,
    command: `exec sh -c ${quoted(`${inFolder(hook)}; ${scripts[hook]}`)}`,
  }));
}

/** The arguments that start a client for one prompt, in every form it takes them. */
const HEADLESS = {
  codex: /^(exec|e|review)$/,
  cursor: /^(--print|-[bcfkv]*p)$/,
  gemini: /^(--prompt(=|$)|-[dlsy]*p)/,
} satisfies Record<OtherClient, RegExp>;
/** Those that start it as a server, for the sessions of another program. */
const SERVER = {
  codex: ['app-server', 'mcp-server'],
  cursor: ['acp'],
  gemini: ['--acp', '--experimental-acp'],
} satisfies Record<OtherClient, string[]>;

/**
 * What kind of process a client is: `many` has many sessions at once, as an editor and the background
 * server of Codex do, `headless` ends with its first turn, and `one` has the session the person is
 * in. A client without a terminal is headless whatever its arguments say. `terminal` is null where
 * the system does not tell.
 */
export function kindOf(
  client: OtherClient,
  args: string[],
  terminal: boolean | null,
  env: Io['env'] = {},
): 'headless' | 'many' | 'one' {
  const inEditor = client === 'cursor' && !args.some((arg) => arg.includes('cursor-agent'));
  if (inEditor || args.some((arg) => (SERVER[client] as string[]).includes(arg))) return 'many';
  const inCi = client === 'gemini' && (env.CI === 'true' || env.GITHUB_ACTIONS === 'true');
  if (terminal === false || inCi) return 'headless';
  return args.some((arg) => HEADLESS[client].test(arg)) ? 'headless' : 'one';
}

/** Whether a process reads from a terminal and writes to one. Null where the system does not tell. */
function hasTerminal(pid: string): boolean | null {
  try {
    const ends =
      process.platform === 'linux'
        ? ['0', '1'].map((end) => readlinkSync(`/proc/${pid}/fd/${end}`))
        : execFileSync('/usr/sbin/lsof', ['-a', '-p', pid, '-d', '0,1', '-Fn'], {
            encoding: 'utf8',
            timeout: 2_000,
          })
            .split('\n')
            .flatMap((line) => (line.startsWith('n') ? [line.slice(1)] : []));
    return ends.length === 2 && ends.every((end) => /^\/dev\/(pts\/|tty|console)/.test(end));
  } catch {
    return null;
  }
}

function argsOf(pid: string): string[] {
  try {
    if (process.platform === 'linux')
      return readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0');
    const ps = execFileSync('/bin/ps', ['-o', 'args=', '-p', pid], {
      encoding: 'utf8',
      timeout: 2_000,
    });
    return ps.trim().split(/\s+/);
  } catch {
    return [];
  }
}

type Input = Record<string, unknown>;

/**
 * Notes whose session it is, when that is new: the folder, the task, the state and last the owner.
 * `only`: when it is of that kind.
 */
async function noteOwner(
  client: OtherClient,
  dir: string,
  input: Input,
  env: Io['env'],
  only?: 'headless',
) {
  const pid = env.ONEBRAIN_CLIENT_PID ?? '';
  if (!/^\d+$/.test(pid) || wordsIn(dir, OWNER)?.split('\n')[0] === pid) return;
  const kind = kindOf(client, argsOf(pid), hasTerminal(pid), env);
  if (only && kind !== only) return;
  // Its hooks have the environment it was started with, by whichever session came first. An
  // orchestrator may change what an agent does, so these sessions have none.
  const above = kind === 'many' ? {} : env;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // Not at the top: every command that knows the clients, as recall does, would load it too.
  const { noteTask } = await import('../commands/mail.ts');
  await noteTask(dir, input.prompt);
  writeFileSync(join(dir, STATE), 'working\n', { mode: 0o600 });
  const [root] = Array.isArray(input.workspace_roots) ? input.workspace_roots : [];
  const { CLAUDE_CODE_SESSION_ID: outer, CLAUDE_PID: claude } = above;
  const lines = [
    pid,
    above.ONEBRAIN_PARENT,
    outer && claude ? `${outer} ${claude}` : outer,
    input.cwd ?? root,
    kind,
  ].map((line) => (typeof line === 'string' && !/[\r\n]/.test(line) ? line : ''));
  // From beside the folder: the bridge watches that place, and hears of a resumed session too.
  const beside = `${dir}.${process.pid}`;
  writeFileSync(beside, `${lines.join('\n')}\n`, { mode: 0o600 });
  renameSync(beside, join(dir, OWNER));
}

/** What `wake` and `showMail` say to Claude Code, as the text alone. */
function textOf({ stdout, stderr }: HookAnswer): string | null {
  if (stderr !== undefined) return stderr.trimEnd();
  if (stdout === undefined) return null;
  const { reason, hookSpecificOutput } = JSON.parse(stdout);
  return reason ?? hookSpecificOutput.additionalContext;
}

/** `onebrain mail --hook <client> <hook>`. Answers the exit code. What it throws, its caller hides. */
export async function runClientHook(client: string, event: string, io: Io): Promise<number> {
  if (!Object.hasOwn(HOOKS, client)) return 0;
  const own = client as OtherClient;
  const input = JSON.parse((await io.readStdin()) ?? '') as Input;
  const session = input[ID[own]];
  const dir = typeof session === 'string' ? mailDir(io.home, own, session) : null;
  if (dir === null) return 0;
  // Inside a sub-agent, for which nothing of the session is: it has no address of its own here.
  const agent = input.agent_id ?? input.parent_tool_call_id;
  let answer: HookAnswer = {};

  if (event === 'start') {
    await noteOwner(own, dir, input, io.env, 'headless');
  } else if (event === 'prompt') {
    await noteOwner(own, dir, input, io.env);
    if (HOOKS[own].prompt?.says) answer = showMail({ event: 'UserPromptSubmit', dir, input });
  } else if (event === 'tool') {
    answer = showMail({ event: 'PostToolUse', dir, input: { ...input, agent_id: agent } });
  } else if (event === 'stop') {
    // Cursor takes no answer after a turn that was stopped or failed: what waits stays.
    const over = input.status === undefined || input.status === 'completed';
    const headless = wordsIn(dir, OWNER)?.split('\n')[4] === 'headless';
    if (over && !agent) {
      answer = await wake({ event: headless ? 'Stop' : 'StopWake', dir, input: {} });
    }
  }
  const text = textOf(answer);
  if (text !== null) io.stdout(`${JSON.stringify(HOOKS[own][event]?.says?.(text))}\n`);
  dropShown(answer.taken);
  return 0;
}
