import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { MESSAGE_HOOK_TIMEOUT_S, messageHooks, TOUCHED_TOOLS } from '../messages/hooks.ts';
import {
  alignCaptureHooks,
  child,
  contextMarkers,
  dropHooks,
  findMcpUrl,
  findNestedHook,
  HOOK_TIMEOUT_S,
  messageMark,
  parseHookInput,
  removeCaptureHooks,
  removeEach,
  removeOurs,
  updateJson,
  upsertNestedHook,
} from './files.ts';
import type { AgentClient, ContextHooks, Env } from './index.ts';

// MCP: ~/.claude.json, top-level mcpServers; ${VAR} expands in headers (code.claude.com/docs/en/mcp).
// Hooks: ~/.claude/settings.json, hooks.SessionEnd, SessionStart, UserPromptSubmit and Stop, and the
// events of messageHooks (code.claude.com/docs/en/hooks).
// With CLAUDE_CONFIG_DIR set, Claude Code keeps both in that folder: <dir>/.claude.json and <dir>/settings.json.
export const claudeFolder = (home: string, env: Env = {}) =>
  env.CLAUDE_CONFIG_DIR || join(home, '.claude');
const mcpFile = (home: string, env?: Env) => join(env?.CLAUDE_CONFIG_DIR || home, '.claude.json');
const settings = (home: string, env?: Env) => join(claudeFolder(home, env), 'settings.json');
/**
 * A command in PowerShell's form (`& '<node>' '<cli>' ...`, what init writes on Windows) runs in
 * PowerShell. Claude Code's default there is Git Bash, or PowerShell when Git Bash is missing; the
 * hook's own `shell` makes it PowerShell either way.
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
 * How long a message hook may take, in seconds, where it has no time of its own. It reads files of
 * this machine only: this frees a tool call on one that hangs.
 */
const MESSAGE_S = 10;

/**
 * Puts these message hooks into a settings document, each in the place of the one it had there, and
 * takes out those of ours that are no more. installMessageHooks calls it with messageHooks(node, cli).
 */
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
    upsertNestedHook(doc, event, command, isIt, extra, matcher === undefined ? {} : { matcher });
    // A new one is the last of its event.
    const last = (doc.hooks as Record<string, { hooks: Doc[] }[]>)[event]?.at(-1);
    const now = own ?? last?.hooks[0];
    if (now) written.add(now);
  }
  dropHooks(doc, (hook) => isOurs(hook) && !written.has(hook));
}

/** Puts the brief's hook and the recall's into a settings document, each in the place of the one there. */
function putContextHooks(doc: Doc, hooks: ContextHooks): void {
  const marker = contextMarkers('claude-code');
  upsertNestedHook(doc, 'SessionStart', hooks.start, marker.start, {
    timeout: HOOK_TIMEOUT_S.start,
    ...shellOf(hooks.start),
  });
  upsertNestedHook(doc, 'UserPromptSubmit', hooks.prompt, marker.prompt, {
    timeout: HOOK_TIMEOUT_S.prompt,
    ...shellOf(hooks.prompt),
  });
}

/** `onebrain mcp` as Claude Code keeps a server that it starts itself, in .claude.json. */
const stdioServer = (command: string, args: string[]) => ({ type: 'stdio', command, args });

/**
 * What connect writes into Claude Code's settings for messages: the hooks as they stand in a
 * settings.json that had none, `onebrain mcp` as it stands in .claude.json, and the text by which
 * every one of these hooks is known. For a machine whose settings a sync of its own writes, which
 * reads it from `onebrain mail --settings claude-code` and so never keeps a copy that goes stale.
 *
 * With `context` (`--context` there) the brief's hook and the recall's are among the hooks. They hold
 * texts of their own, so `marks` names every text by which one of these hooks is known.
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
  if (context) putContextHooks(doc, context);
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

export const claudeCode: AgentClient = {
  name: 'claude-code',
  label: 'Claude Code',
  detect: (home, env) => existsSync(claudeFolder(home, env)),
  mcpUrl: (home, env) => findMcpUrl(mcpFile(home, env)),
  registerMcp(home, server, env) {
    const file = mcpFile(home, env);
    updateJson(file, (doc) => {
      child(doc, 'mcpServers')[server.name] = {
        type: 'http',
        url: server.url,
        ...(server.keyEnv ? { headers: { Authorization: `Bearer \${${server.keyEnv}}` } } : {}),
      };
    });
    return file;
  },
  registerStdioMcp(home, { name, command, args }, env) {
    const file = mcpFile(home, env);
    updateJson(file, (doc) => {
      child(doc, 'mcpServers')[name] = stdioServer(command, args);
    });
    return file;
  },
  installHook(home, command, env) {
    const file = settings(home, env);
    updateJson(file, (doc) => {
      upsertNestedHook(doc, 'SessionEnd', command, ' init hook claude-code', shellOf(command));
      alignCaptureHooks(doc, 'claude-code', command);
    });
    return file;
  },
  installCaptureHooks(home, command, env) {
    const file = settings(home, env);
    updateJson(file, (doc) => {
      for (const event of ['Stop', 'SessionStart', 'SessionEnd']) {
        upsertNestedHook(doc, event, command, ' init hook claude-code', {
          timeout: HOOK_TIMEOUT_S.capture,
          ...shellOf(command),
        });
      }
    });
    return file;
  },
  removeCaptureHooks: (home, env) => removeCaptureHooks(settings(home, env), 'claude-code'),
  remove: (home, env) =>
    removeEach(
      [settings(home, env), mcpFile(home, env)].map(
        (file) => () => removeOurs(file, 'claude-code'),
      ),
    ),
  installContextHooks(home, hooks, env) {
    const file = settings(home, env);
    updateJson(file, (doc) => putContextHooks(doc, hooks));
    return { file, prompt: true };
  },
  installMessageHooks(home, node, cli, env) {
    const file = settings(home, env);
    updateJson(file, (doc) => putMessageHooks(doc, messageHooks(node, cli)));
    return file;
  },
  installedHook: (home, env) =>
    findNestedHook(settings(home, env), 'SessionEnd', ' init hook claude-code'),
  readHook: parseHookInput,
};
