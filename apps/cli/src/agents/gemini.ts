import { join } from 'node:path';
import {
  child,
  contextMarkers,
  findNestedHook,
  HOOK_TIMEOUT_S,
  hasFolder,
  parseHookInput,
  updateJson,
  upsertNestedHook,
} from './files.ts';
import type { AgentClient } from './index.ts';

// MCP: ~/.gemini/settings.json, mcpServers.<name> = { httpUrl, headers }; settings strings expand $VAR / ${VAR}.
// Hooks: the same file, hooks.SessionEnd, SessionStart and BeforeAgent; timeout in milliseconds (github.com/google-gemini/gemini-cli, docs/hooks and docs/tools/mcp-server.md).
export const gemini: AgentClient = {
  name: 'gemini',
  label: 'Gemini CLI',
  detect: (home) => hasFolder(home, '.gemini'),
  registerMcp(home, server) {
    const file = join(home, '.gemini', 'settings.json');
    updateJson(file, (doc) => {
      child(doc, 'mcpServers')[server.name] = {
        httpUrl: server.url,
        ...(server.keyEnv ? { headers: { Authorization: `Bearer $${server.keyEnv}` } } : {}),
      };
    });
    return file;
  },
  installHook(home, command) {
    const file = join(home, '.gemini', 'settings.json');
    updateJson(file, (doc) => upsertNestedHook(doc, 'SessionEnd', command, ' init hook gemini'));
    return file;
  },
  installContextHooks(home, hooks) {
    const file = join(home, '.gemini', 'settings.json');
    const marker = contextMarkers('gemini');
    updateJson(file, (doc) => {
      // Gemini CLI counts a hook's timeout in milliseconds; the other clients in seconds.
      upsertNestedHook(doc, 'SessionStart', hooks.start, marker.start, {
        timeout: HOOK_TIMEOUT_S.start * 1000,
      });
      // BeforeAgent runs after the prompt is sent and before the model plans: Gemini CLI's
      // event that can add context for a prompt.
      upsertNestedHook(doc, 'BeforeAgent', hooks.prompt, marker.prompt, {
        timeout: HOOK_TIMEOUT_S.prompt * 1000,
      });
    });
    return { file, prompt: true };
  },
  installedHook: (home) =>
    findNestedHook(join(home, '.gemini', 'settings.json'), 'SessionEnd', ' init hook gemini'),
  readHook: parseHookInput,
};
