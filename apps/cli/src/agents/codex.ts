import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { findTomlKey, replaceBlock } from './files.ts';
import { hookClient, type Mcp, shMessages } from './hook-client.ts';
import type { Env } from './index.ts';

// MCP: ~/.codex/config.toml, [mcp_servers.<name>] with url and bearer_token_env_var, or command and args.
// Hooks: ~/.codex/hooks.json, hooks.SessionEnd, SessionStart, UserPromptSubmit, PostToolUse and Stop. Codex asks the person to trust a new hook with /hooks.
// CODEX_HOME, when set, takes the place of ~/.codex.
// (learn.chatgpt.com/docs/extend/mcp and learn.chatgpt.com/docs/hooks, formerly developers.openai.com/codex)
const folder = (home: string, env: Env = {}) => env.CODEX_HOME || join(home, '.codex');
const hooksFile = (home: string, env?: Env) => join(folder(home, env), 'hooks.json');
const configFile = (home: string, env?: Env) => join(folder(home, env), 'config.toml');

/** Writes our MCP server's table, its name and then `lines`. */
function writeServer(
  home: string,
  name: string,
  lines: string[],
  env?: Env,
  instead = false,
): string {
  const file = configFile(home, env);
  const table = `[mcp_servers.${name}]`;
  const byHand = new RegExp(`^\\s*\\[mcp_servers\\.${name}[\\].]`, 'm');
  replaceBlock(file, [table, ...lines].join('\n'), byHand, instead);
  return file;
}

const mcp: Mcp = {
  mcpUrl(home, env) {
    const file = join(folder(home, env), 'config.toml');
    const text = existsSync(file) ? readFileSync(file, 'utf8') : '';
    const value = findTomlKey(text, 'mcp_servers.onebrain', 'url')?.value;
    return value?.replace(/^(["'])(.*)\1$/, '$2') ?? null;
  },
  registerMcp(home, server, env) {
    const lines = [`url = ${JSON.stringify(server.url)}`];
    if (server.keyEnv) lines.push(`bearer_token_env_var = ${JSON.stringify(server.keyEnv)}`);
    return writeServer(home, server.name, lines, env);
  },
  registerStdioMcp(home, { name, command, args, instead }, env) {
    const lines = [`command = ${JSON.stringify(command)}`, `args = ${JSON.stringify(args)}`];
    const url = mcp.mcpUrl(home, env)?.replace(/\/+$/, '');
    return writeServer(home, name, lines, env, url !== undefined && url === instead);
  },
};

export const codex = hookClient(
  {
    name: 'codex',
    label: 'Codex',
    file: hooksFile,
    shape: 'groups',
    events: { turn: 'Stop', start: 'SessionStart', end: 'SessionEnd', prompt: 'UserPromptSubmit' },
    perSecond: 1,
    messages: shMessages('codex', 'groups'),
  },
  mcp,
);
