import { join } from 'node:path';
import { hookClient, jsonMcp, shMessages } from './hook-client.ts';

// MCP: ~/.gemini/settings.json, mcpServers.<name> = { httpUrl, headers } or { command, args }; settings strings expand $VAR / ${VAR}.
// Hooks: the same file, hooks.SessionEnd, SessionStart, BeforeAgent, BeforeTool, AfterTool and AfterAgent; timeout in milliseconds (github.com/google-gemini/gemini-cli, docs/hooks and docs/tools/mcp-server.md).
const settings = (home: string) => join(home, '.gemini', 'settings.json');

const mcp = jsonMcp(settings, (url, keyEnv) => ({
  httpUrl: url,
  ...(keyEnv ? { headers: { Authorization: `Bearer $${keyEnv}` } } : {}),
}));

export const gemini = hookClient(
  {
    name: 'gemini',
    label: 'Gemini CLI',
    file: settings,
    shape: 'groups',
    events: { turn: 'AfterAgent', start: 'SessionStart', end: 'SessionEnd', prompt: 'BeforeAgent' },
    perSecond: 1000,
    messages: shMessages('gemini', 'groups'),
  },
  mcp,
);
