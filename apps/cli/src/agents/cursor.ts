import { join } from 'node:path';
import { clientHooks } from '../messages/client-hooks.ts';
import {
  alignCaptureHooks,
  child,
  contextMarkers,
  dropOldMessages,
  findMcpUrl,
  HOOK_TIMEOUT_S,
  hasFolder,
  messageMark,
  parseHookInput,
  readJson,
  removeCaptureHooks,
  removeEach,
  removeOurs,
  updateJson,
} from './files.ts';
import type { AgentClient } from './index.ts';

// MCP: ~/.cursor/mcp.json, mcpServers.<name> = { url, headers } or { command, args }; ${env:VAR} in headers (cursor.com/docs/context/mcp).
// Hooks: ~/.cursor/hooks.json, { version: 1, hooks: { sessionEnd: [{ command }], sessionStart: [{ command, timeout }], stop: [...] } } (docs.grok.com/build/agents-window/hooks, formerly cursor.com/docs/agent/hooks). Its prompt hook, beforeSubmitPrompt, can only allow or block a prompt, so recall has no hook here.
const MARKER = ' init hook cursor';
const mcpFile = (home: string) => join(home, '.cursor', 'mcp.json');
const hooksFile = (home: string) => join(home, '.cursor', 'hooks.json');

/** Puts `command` under `hooks.<event>` in Cursor's flat shape, replacing the entry holding `marker`. */
function upsertFlatHook(
  doc: Record<string, unknown>,
  event: string,
  command: string,
  marker: string,
  extra: Record<string, unknown> = {},
): void {
  doc.version ??= 1;
  const hooks = child(doc, 'hooks');
  const entries = Array.isArray(hooks[event]) ? (hooks[event] as Record<string, unknown>[]) : [];
  hooks[event] = entries;
  const own = entries.find(
    (entry) => typeof entry.command === 'string' && entry.command.includes(marker),
  );
  if (own) Object.assign(own, { command }, extra);
  else entries.push({ command, ...extra });
}

export const cursor: AgentClient = {
  name: 'cursor',
  label: 'Cursor',
  detect: (home) => hasFolder(home, '.cursor'),
  mcpUrl: (home) => findMcpUrl(join(home, '.cursor', 'mcp.json')),
  registerMcp(home, server) {
    const file = mcpFile(home);
    updateJson(file, (doc) => {
      child(doc, 'mcpServers')[server.name] = {
        url: server.url,
        ...(server.keyEnv ? { headers: { Authorization: `Bearer \${env:${server.keyEnv}}` } } : {}),
      };
    });
    return file;
  },
  registerStdioMcp(home, { name, command, args }) {
    const file = mcpFile(home);
    updateJson(file, (doc) => {
      child(doc, 'mcpServers')[name] = { command, args };
    });
    return file;
  },
  installHook(home, command) {
    const file = hooksFile(home);
    updateJson(file, (doc) => {
      upsertFlatHook(doc, 'sessionEnd', command, MARKER);
      alignCaptureHooks(doc, 'cursor', command);
    });
    return file;
  },
  installCaptureHooks(home, command) {
    const file = hooksFile(home);
    updateJson(file, (doc) => {
      for (const event of ['stop', 'sessionStart', 'sessionEnd']) {
        upsertFlatHook(doc, event, command, MARKER, { timeout: HOOK_TIMEOUT_S.capture });
      }
    });
    return file;
  },
  installMessageHooks(home, node, cli) {
    if (process.platform === 'win32') return null; // they are sh
    const file = hooksFile(home);
    updateJson(file, (doc) => {
      const hooks = clientHooks('cursor', node, cli);
      for (const { event, command, timeout, more } of hooks) {
        upsertFlatHook(doc, event, command, messageMark('cursor'), { timeout, ...more });
      }
      dropOldMessages(doc, 'cursor', hooks);
    });
    return file;
  },
  removeCaptureHooks: (home) => removeCaptureHooks(hooksFile(home), 'cursor'),
  remove: (home) =>
    removeEach([hooksFile(home), mcpFile(home)].map((file) => () => removeOurs(file, 'cursor'))),
  installContextHooks(home, hooks) {
    const file = hooksFile(home);
    updateJson(file, (doc) =>
      upsertFlatHook(doc, 'sessionStart', hooks.start, contextMarkers('cursor').start, {
        timeout: HOOK_TIMEOUT_S.start,
      }),
    );
    return { file, prompt: false };
  },
  installedHook(home) {
    const hooks = readJson(hooksFile(home))?.hooks as Record<string, unknown> | undefined;
    const entries = Array.isArray(hooks?.sessionEnd)
      ? (hooks.sessionEnd as { command?: unknown }[])
      : [];
    const own = entries.find(
      (entry) => typeof entry.command === 'string' && entry.command.includes(MARKER),
    );
    return (own?.command as string | undefined) ?? null;
  },
  readHook: parseHookInput,
};
