import { existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  child,
  contextMarkers,
  findNestedHook,
  HOOK_TIMEOUT_S,
  parseHookInput,
  updateJson,
  upsertNestedHook,
} from './files.ts';
import type { AgentClient, Env } from './index.ts';

// MCP: ~/.claude.json, top-level mcpServers; ${VAR} expands in headers (code.claude.com/docs/en/mcp).
// Hooks: ~/.claude/settings.json, hooks.SessionEnd, SessionStart and UserPromptSubmit (code.claude.com/docs/en/hooks).
// With CLAUDE_CONFIG_DIR set, Claude Code keeps both in that folder: <dir>/.claude.json and <dir>/settings.json.
// Skills: ~/.claude/skills, or <dir>/skills with it set (code.claude.com/docs/en/skills).
export const claudeFolder = (home: string, env: Env = {}) =>
  env.CLAUDE_CONFIG_DIR || join(home, '.claude');
const settings = (home: string, env?: Env) => join(claudeFolder(home, env), 'settings.json');

export const claudeCode: AgentClient = {
  name: 'claude-code',
  label: 'Claude Code',
  detect: (home, env) => existsSync(claudeFolder(home, env)),
  registerMcp(home, server, env) {
    const file = join(env?.CLAUDE_CONFIG_DIR || home, '.claude.json');
    updateJson(file, (doc) => {
      child(doc, 'mcpServers')[server.name] = {
        type: 'http',
        url: server.url,
        ...(server.keyEnv ? { headers: { Authorization: `Bearer \${${server.keyEnv}}` } } : {}),
      };
    });
    return file;
  },
  installHook(home, command, env) {
    const file = settings(home, env);
    updateJson(file, (doc) =>
      upsertNestedHook(doc, 'SessionEnd', command, ' init hook claude-code'),
    );
    return file;
  },
  installContextHooks(home, hooks, env) {
    const file = settings(home, env);
    const marker = contextMarkers('claude-code');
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
    findNestedHook(settings(home, env), 'SessionEnd', ' init hook claude-code'),
  readHook: parseHookInput,
};
