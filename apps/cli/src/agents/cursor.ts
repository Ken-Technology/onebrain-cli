import { join } from 'node:path';
import { hookClient, jsonMcp, shMessages } from './hook-client.ts';

// MCP: ~/.cursor/mcp.json, mcpServers.<name> = { url, headers } or { command, args }; ${env:VAR} in headers (cursor.com/docs/context/mcp).
// Hooks: ~/.cursor/hooks.json, { version: 1, hooks: { sessionEnd: [{ command }], sessionStart: [{ command, timeout }], stop: [...] } } (docs.grok.com/build/agents-window/hooks, formerly cursor.com/docs/agent/hooks). Its prompt hook, beforeSubmitPrompt, can only allow or block a prompt, so recall has no hook here.
const mcp = jsonMcp(
  (home) => join(home, '.cursor', 'mcp.json'),
  (url, keyEnv) => ({
    url,
    ...(keyEnv ? { headers: { Authorization: `Bearer \${env:${keyEnv}}` } } : {}),
  }),
);

export const cursor = hookClient(
  {
    name: 'cursor',
    label: 'Cursor',
    file: (home) => join(home, '.cursor', 'hooks.json'),
    shape: 'list',
    events: { turn: 'stop', start: 'sessionStart', end: 'sessionEnd', prompt: null },
    perSecond: 1,
    messages: shMessages('cursor', 'list'),
  },
  mcp,
);
