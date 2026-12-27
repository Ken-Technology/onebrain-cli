import { join } from 'node:path';
import { clientHooks } from '../messages/client-hooks.ts';
import {
  alignCaptureHooks,
  child,
  contextMarkers,
  findMcpUrl,
  findNestedHook,
  HOOK_TIMEOUT_S,
  hasFolder,
  parseHookInput,
  putClientHooks,
  removeCaptureHooks,
  removeOurs,
  updateJson,
  upsertNestedHook,
} from './files.ts';
import type { AgentClient } from './index.ts';

// MCP: ~/.gemini/settings.json, mcpServers.<name> = { httpUrl, headers } or { command, args }; settings strings expand $VAR / ${VAR}.
// Hooks: the same file, hooks.SessionEnd, SessionStart, BeforeAgent, BeforeTool, AfterTool and AfterAgent; timeout in milliseconds (github.com/google-gemini/gemini-cli, docs/hooks and docs/tools/mcp-server.md).
const settings = (home: string) => join(home, '.gemini', 'settings.json');

export const gemini: AgentClient = {
  name: 'gemini',
  label: 'Gemini CLI',
  detect: (home) => hasFolder(home, '.gemini'),
  mcpUrl: (home) => findMcpUrl(join(home, '.gemini', 'settings.json')),
  registerMcp(home, server) {
    const file = settings(home);
    updateJson(file, (doc) => {
      child(doc, 'mcpServers')[server.name] = {
        httpUrl: server.url,
        ...(server.keyEnv ? { headers: { Authorization: `Bearer $${server.keyEnv}` } } : {}),
      };
    });
    return file;
  },
  registerStdioMcp(home, { name, command, args }) {
    const file = settings(home);
    updateJson(file, (doc) => {
      child(doc, 'mcpServers')[name] = { command, args };
    });
    return file;
  },
  installHook(home, command) {
    const file = settings(home);
    updateJson(file, (doc) => {
      upsertNestedHook(doc, 'SessionEnd', command, ' init hook gemini');
      alignCaptureHooks(doc, 'gemini', command);
    });
    return file;
  },
  installCaptureHooks(home, command) {
    const file = settings(home);
    updateJson(file, (doc) => {
      // AfterAgent is Gemini CLI's event for the end of a turn.
      for (const event of ['AfterAgent', 'SessionStart', 'SessionEnd']) {
        upsertNestedHook(doc, event, command, ' init hook gemini', {
          timeout: HOOK_TIMEOUT_S.capture * 1000,
        });
      }
    });
    return file;
  },
  installMessageHooks(home, node, cli) {
    if (process.platform === 'win32') return null; // they are sh
    const file = settings(home);
    updateJson(file, (doc) => putClientHooks(doc, 'gemini', clientHooks('gemini', node, cli)));
    return file;
  },
  removeCaptureHooks: (home) => removeCaptureHooks(settings(home), 'gemini'),
  remove: (home) => removeOurs(settings(home), 'gemini'),
  installContextHooks(home, hooks) {
    const file = settings(home);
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
  installedHook: (home) => findNestedHook(settings(home), 'SessionEnd', ' init hook gemini'),
  readHook: parseHookInput,
};
