import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { MESSAGE_HOOK_TIMEOUT_S, messageHooks, TOUCHED_TOOLS } from '../messages/hooks.ts';
import { child, contextMarkers, dropHooks, messageMark, upsertHook } from './files.ts';
import { type Hooks, hookClient, jsonMcp, putContextHooks } from './hook-client.ts';
import type { ContextHooks, Env } from './index.ts';

// MCP: ~/.claude.json, top-level mcpServers; ${VAR} expands in headers (code.claude.com/docs/en/mcp).
// Hooks: ~/.claude/settings.json, hooks.SessionEnd, SessionStart, UserPromptSubmit and Stop, and the
// events of messageHooks (code.claude.com/docs/en/hooks).
// With CLAUDE_CONFIG_DIR set, Claude Code keeps both in that folder: <dir>/.claude.json and <dir>/settings.json.
export const claudeFolder = (home: string, env: Env = {}) =>
  env.CLAUDE_CONFIG_DIR || join(home, '.claude');
const mcpFile = (home: string, env?: Env) => join(env?.CLAUDE_CONFIG_DIR || home, '.claude.json');
const settings = (home: string, env?: Env) => join(claudeFolder(home, env), 'settings.json');
/**
 * PowerShell commands (`& ...`, as on Windows) need the hook's `shell`: Claude Code
 * defaults to Git Bash there.
 */
const shellOf = (command: string) => (command.startsWith('& ') ? { shell: 'powershell' } : {});

type Doc = Record<string, unknown>;

/** The event of a message hook, where it is not the key itself: a second hook of that event. */
const EVENTS: Record<string, string> = {
  StopWake: 'Stop',
  Startup: 'SessionStart',
  TaskStop: 'PostToolUse',
  Touched: 'PostToolUse',
  Ran: 'PostToolUse',
  RanFailure: 'PostToolUseFailure',
  Planted: 'PostToolUse',
  PlantedFailure: 'PostToolUseFailure',
};
/** The tools or kinds of start a message hook is for. The others run each time. */
const MATCHERS: Record<string, string> = {
  PreToolUse: 'mcp__onebrain__message',
  SessionStart: 'clear|resume|compact|fork',
  Startup: 'startup',
  TaskStop: 'TaskStop',
  Touched: TOUCHED_TOOLS,
  Ran: 'Bash',
  RanFailure: 'Bash',
  // Every tool, as with no matcher: this one tells them from the hooks that show what waits.
  Planted: '.*',
  PlantedFailure: '.*',
};
/**
 * Seconds for a message hook without its own limit: it reads local files, so this only frees a hung
 * call.
 */
const MESSAGE_S = 10;

/** Puts these message hooks in place of ours and takes out ours that are no more. */
export function putMessageHooks(
  doc: Doc,
  hooks: Record<string, string>,
  platform: NodeJS.Platform = process.platform,
): void {
  const times: Record<string, number> = MESSAGE_HOOK_TIMEOUT_S;
  const mark = messageMark('claude-code');
  const isOurs = ({ command }: Doc) => typeof command === 'string' && command.includes(mark);
  const written = new Set<Doc>();
  for (const [key, command] of Object.entries(hooks)) {
    const event = EVENTS[key] ?? key;
    const matcher = MATCHERS[key];
    const wakes = key === 'StopWake';
    let own: Doc | undefined;
    const isIt = (handler: Doc, group: Doc) => {
      const same = (handler.asyncRewake === true) === wakes && group.matcher === matcher;
      if (!same || !isOurs(handler)) return false;
      own = handler;
      return true;
    };
    const extra = {
      timeout: times[key] ?? MESSAGE_S,
      ...(wakes ? { asyncRewake: true } : {}),
      // Git Bash there: they are sh.
      ...(platform === 'win32' ? { shell: 'bash' } : {}),
    };
    upsertHook(
      doc,
      'groups',
      event,
      command,
      isIt,
      extra,
      matcher === undefined ? {} : { matcher },
    );
    // A new one is the last of its event.
    const last = (doc.hooks as Record<string, { hooks: Doc[] }[]>)[event]?.at(-1);
    const now = own ?? last?.hooks[0];
    if (now) written.add(now);
  }
  dropHooks(doc, (hook) => isOurs(hook) && !written.has(hook));
}

/** `onebrain mcp` as Claude Code keeps a server that it starts itself, in .claude.json. */
const stdioServer = (command: string, args: string[]) => ({ type: 'stdio', command, args });

/**
 * What connect writes into Claude Code's settings for messages (hooks, MCP server, and the `marks`
 * they are known by), for a machine whose own sync writes settings (`onebrain mail --settings
 * claude-code`). With `context`, the brief and recall hooks too.
 */
export function messageSettings(
  node: string,
  cli: string,
  context?: ContextHooks,
  platform: NodeJS.Platform = process.platform,
): { mark: string; marks?: string[]; hooks: Doc; mcpServers: { onebrain: Doc } } {
  const doc: Doc = {};
  const mark = messageMark('claude-code');
  // In connect's order: a sync that comes after it finds them as it would write them.
  if (context) putContextHooks(SPEC, doc, context);
  putMessageHooks(doc, messageHooks(node, cli, platform), platform);
  return {
    mark,
    ...(context ? { marks: [mark, ...Object.values(contextMarkers('claude-code'))] } : {}),
    hooks: child(doc, 'hooks'),
    mcpServers: { onebrain: stdioServer(node, [cli, 'mcp']) },
  };
}

/** Whether Claude Code on Windows finds a Git Bash to run hooks in. `env` is the machine's. */
export function hasGitBash(env: Env): boolean {
  const { ProgramFiles, 'ProgramFiles(x86)': x86, LOCALAPPDATA, CLAUDE_CODE_GIT_BASH_PATH } = env;
  const bash = join('Git', 'bin', 'bash.exe');
  return [
    CLAUDE_CODE_GIT_BASH_PATH,
    ProgramFiles && join(ProgramFiles, bash),
    x86 && join(x86, bash),
    LOCALAPPDATA && join(LOCALAPPDATA, 'Programs', bash),
  ].some((path) => path && existsSync(path));
}

const SPEC: Hooks = {
  name: 'claude-code',
  label: 'Claude Code',
  file: settings,
  shape: 'groups',
  events: { turn: 'Stop', start: 'SessionStart', end: 'SessionEnd', prompt: 'UserPromptSubmit' },
  perSecond: 1,
  handler: shellOf,
  messages: (node, cli) => (doc) => putMessageHooks(doc, messageHooks(node, cli)),
};

export const claudeCode = hookClient(
  SPEC,
  jsonMcp(
    mcpFile,
    (url, keyEnv) => ({
      type: 'http',
      url,
      ...(keyEnv ? { headers: { Authorization: `Bearer \${${keyEnv}}` } } : {}),
    }),
    stdioServer,
  ),
);
