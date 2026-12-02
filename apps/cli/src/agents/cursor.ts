import { join } from 'node:path';
import {
  child,
  contextMarkers,
  HOOK_TIMEOUT_S,
  hasFolder,
  parseHookInput,
  readJson,
  updateJson,
} from './files.ts';
import type { AgentClient } from './index.ts';

// MCP: ~/.cursor/mcp.json, mcpServers.<name> = { url, headers }; ${env:VAR} in headers (cursor.com/docs/context/mcp).
// Hooks: ~/.cursor/hooks.json, { version: 1, hooks: { sessionEnd: [{ command }], sessionStart: [{ command, timeout }] } } (cursor.com/docs/agent/hooks). Its prompt hook, beforeSubmitPrompt, can only allow or block a prompt, so recall has no hook here.
const MARKER = ' init hook cursor';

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
  registerMcp(home, server) {
    const file = join(home, '.cursor', 'mcp.json');
    updateJson(file, (doc) => {
      child(doc, 'mcpServers')[server.name] = {
        url: server.url,
        ...(server.keyEnv ? { headers: { Authorization: `Bearer \${env:${server.keyEnv}}` } } : {}),
      };
    });
    return file;
  },
  installHook(home, command) {
    const file = join(home, '.cursor', 'hooks.json');
    updateJson(file, (doc) => upsertFlatHook(doc, 'sessionEnd', command, MARKER));
    return file;
  },
  installContextHooks(home, hooks) {
    const file = join(home, '.cursor', 'hooks.json');
    updateJson(file, (doc) =>
      upsertFlatHook(doc, 'sessionStart', hooks.start, contextMarkers('cursor').start, {
        timeout: HOOK_TIMEOUT_S.start,
      }),
    );
    return { file, prompt: false };
  },
  installedHook(home) {
    const hooks = readJson(join(home, '.cursor', 'hooks.json'))?.hooks as
      | Record<string, unknown>
      | undefined;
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
