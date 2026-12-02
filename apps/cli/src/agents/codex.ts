import { existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  contextMarkers,
  findNestedHook,
  HOOK_TIMEOUT_S,
  parseHookInput,
  replaceBlock,
  updateJson,
  upsertNestedHook,
} from './files.ts';
import type { AgentClient, Env } from './index.ts';

// MCP: ~/.codex/config.toml, [mcp_servers.<name>] with url and bearer_token_env_var.
// Hooks: ~/.codex/hooks.json, hooks.SessionEnd, SessionStart and UserPromptSubmit. Codex asks the person to trust a new hook with /hooks.
// CODEX_HOME, when set, takes the place of ~/.codex.
// (learn.chatgpt.com/docs/extend/mcp and learn.chatgpt.com/docs/hooks, formerly developers.openai.com/codex)
const folder = (home: string, env: Env = {}) => env.CODEX_HOME || join(home, '.codex');
const hooksFile = (home: string, env?: Env) => join(folder(home, env), 'hooks.json');

export const codex: AgentClient = {
  name: 'codex',
  label: 'Codex',
  detect: (home, env) => existsSync(folder(home, env)),
  hookNote: 'run /hooks in Codex once to trust the hook',
  registerMcp(home, server, env) {
    const file = join(folder(home, env), 'config.toml');
    const lines = [`[mcp_servers.${server.name}]`, `url = ${JSON.stringify(server.url)}`];
    if (server.keyEnv) lines.push(`bearer_token_env_var = ${JSON.stringify(server.keyEnv)}`);
    replaceBlock(
      file,
      lines.join('\n'),
      new RegExp(`^\\s*\\[mcp_servers\\.${server.name}[\\].]`, 'm'),
    );
    return file;
  },
  installHook(home, command, env) {
    const file = hooksFile(home, env);
    updateJson(file, (doc) => upsertNestedHook(doc, 'SessionEnd', command, ' init hook codex'));
    return file;
  },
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
