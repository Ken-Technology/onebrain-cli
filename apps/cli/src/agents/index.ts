import { claudeCode } from './claude-code.ts';
import { codex } from './codex.ts';
import { cursor } from './cursor.ts';
import { gemini } from './gemini.ts';

export type ClientName = 'claude-code' | 'codex' | 'cursor' | 'gemini';

/** keyEnv: the env var holding the agent key; null means the client signs the person in. */
export type McpServer = { name: 'onebrain'; url: string; keyEnv: string | null };

/** The session-start and prompt hook commands init writes (D19). */
export type ContextHooks = { start: string; prompt: string };

/** The environment init runs in: a client may keep its files where a variable says (CLAUDE_CONFIG_DIR, CODEX_HOME). */
export type Env = Record<string, string | undefined>;

export type AgentClient = {
  name: ClientName;
  label: string;
  detect(home: string, env?: Env): boolean;
  /** Returns the file it changed. Throws a CliError for a file it cannot safely edit. */
  registerMcp(home: string, server: McpServer, env?: Env): string;
  /** Returns the file it changed, or null when the client has no session-end hook. */
  installHook(home: string, command: string, env?: Env): string | null;
  /** The command of the session-end hook init installed before, or null. */
  installedHook(home: string, env?: Env): string | null;
  readHook(input: string): { transcriptPath: string; sessionId: string } | null;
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
};

export const clients: Record<ClientName, AgentClient> = {
  'claude-code': claudeCode,
  codex,
  cursor,
  gemini,
};
