import { claudeCode } from './claude-code.ts';
import { codex } from './codex.ts';
import { cursor } from './cursor.ts';
import { gemini } from './gemini.ts';

export type ClientName = 'claude-code' | 'codex' | 'cursor' | 'gemini';

/** keyEnv: the env var holding the agent key; null means the client signs the person in. */
export type McpServer = { name: 'onebrain'; url: string; keyEnv: string | null };

/**
 * A server the client starts itself and talks to over stdin and stdout. `instead`: the address of a
 * direct connection it takes the place of, also of one that was written by hand.
 */
export type StdioServer = { name: 'onebrain'; command: string; args: string[]; instead?: string };

/** The session-start and prompt hook commands init writes (D19). */
export type ContextHooks = { start: string; prompt: string };

/** The environment init runs in: a client may keep its files where a variable says (CLAUDE_CONFIG_DIR, CODEX_HOME). */
export type Env = Record<string, string | undefined>;

export type AgentClient = {
  name: ClientName;
  label: string;
  detect(home: string, env?: Env): boolean;
  /** The address the client's One Brain server is registered with, or null: it has none, or runs a command. */
  mcpUrl(home: string, env?: Env): string | null;
  /** Returns the file it changed. Throws a CliError for a file it cannot safely edit. */
  registerMcp(home: string, server: McpServer, env?: Env): string;
  /** Registers a server the harness starts itself. Returns and throws as registerMcp does. */
  registerStdioMcp(home: string, server: StdioServer, env?: Env): string;
  /** Returns the file it changed, or null when the client has no session-end hook. */
  installHook(home: string, command: string, env?: Env): string | null;
  /** The command of the session-end hook init installed before, or null. */
  installedHook(home: string, env?: Env): string | null;
  /**
   * The capture hook on each turn, start and end: a session that is never closed is heard of too.
   * It takes the place of the one installHook wrote. Returns the file it changed.
   */
  installCaptureHooks(home: string, command: string, env?: Env): string;
  /** Takes those out again and leaves the rest. Returns the file when it changed. */
  removeCaptureHooks(home: string, env?: Env): string[];
  /**
   * Takes out every hook and the MCP server of ours. Returns the files it changed. Tries every
   * file, then throws a CliError for the first it cannot safely edit. The server goes by its name,
   * as registerMcp writes it: a JSON `onebrain` entry written by hand goes too, a Codex table
   * written by hand stays.
   */
  remove(home: string, env?: Env): string[];
  readHook(input: string): { transcriptPath: string; sessionId: string; cwd?: string } | null;
  /** Something the person still has to do before the hook runs. */
  hookNote?: string;
  /**
   * Writes the session-start and prompt hooks. Returns the file it changed and whether it wrote
   * the prompt hook (a client may have a session-start event alone). Absent: the client has neither.
   */
  installContextHooks?(
    home: string,
    hooks: ContextHooks,
    env?: Env,
  ): { file: string; prompt: boolean };
  /** Writes the hooks that show messages. Returns the file it changed, or null where this system cannot run them. */
  installMessageHooks?(home: string, node: string, cli: string, env?: Env): string | null;
};

export const clients: Record<ClientName, AgentClient> = {
  'claude-code': claudeCode,
  codex,
  cursor,
  gemini,
};
