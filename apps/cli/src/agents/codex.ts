import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { clientHooks } from '../messages/client-hooks.ts';
import {
  alignCaptureHooks,
  contextMarkers,
  findNestedHook,
  findTomlKey,
  HOOK_TIMEOUT_S,
  parseHookInput,
  putClientHooks,
  removeBlock,
  removeCaptureHooks,
  removeEach,
  removeOurs,
  replaceBlock,
  updateJson,
  upsertNestedHook,
} from './files.ts';
import type { AgentClient, Env } from './index.ts';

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

export const codex: AgentClient = {
  name: 'codex',
  label: 'Codex',
  detect: (home, env) => existsSync(folder(home, env)),
  hookNote: 'run /hooks in Codex once to trust the hook',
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
    const url = codex.mcpUrl(home, env)?.replace(/\/+$/, '');
    return writeServer(home, name, lines, env, url !== undefined && url === instead);
  },
  installHook(home, command, env) {
    const file = hooksFile(home, env);
    updateJson(file, (doc) => {
      upsertNestedHook(doc, 'SessionEnd', command, ' init hook codex');
      alignCaptureHooks(doc, 'codex', command);
    });
    return file;
  },
  installCaptureHooks(home, command, env) {
    const file = hooksFile(home, env);
    updateJson(file, (doc) => {
      for (const event of ['Stop', 'SessionStart', 'SessionEnd']) {
        upsertNestedHook(doc, event, command, ' init hook codex', {
          timeout: HOOK_TIMEOUT_S.capture,
        });
      }
    });
    return file;
  },
  installMessageHooks(home, node, cli, env) {
    if (process.platform === 'win32') return null; // they are sh
    const file = hooksFile(home, env);
    updateJson(file, (doc) => putClientHooks(doc, 'codex', clientHooks('codex', node, cli)));
    return file;
  },
  removeCaptureHooks: (home, env) => removeCaptureHooks(hooksFile(home, env), 'codex'),
  remove: (home, env) =>
    removeEach([
      () => removeOurs(hooksFile(home, env), 'codex'),
      () => removeBlock(configFile(home, env)),
    ]),
  installContextHooks(home, hooks, env) {
    const file = hooksFile(home, env);
    const marker = contextMarkers('codex');
    updateJson(file, (doc) => {
      upsertNestedHook(doc, 'SessionStart', hooks.start, marker.start, {
        timeout: HOOK_TIMEOUT_S.start,
      });
      upsertNestedHook(doc, 'UserPromptSubmit', hooks.prompt, marker.prompt, {
        timeout: HOOK_TIMEOUT_S.prompt,
      });
    });
    return { file, prompt: true };
  },
  installedHook: (home, env) =>
    findNestedHook(hooksFile(home, env), 'SessionEnd', ' init hook codex'),
  readHook: parseHookInput,
};
