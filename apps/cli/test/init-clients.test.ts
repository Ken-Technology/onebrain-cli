// Task 34: session-start and prompt hooks for Codex, Cursor and Gemini CLI (D19).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { clients } from '../src/agents/index.ts';
import init from '../src/commands/init.ts';
import { testIo } from './helpers.ts';

const CLI = '"/usr/bin/node" "/opt/onebrain/apps/cli/src/index.ts"';
const hooksFor = (name: string) => ({
  start: `${CLI} context --hook ${name}`,
  prompt: `${CLI} recall --hook ${name}`,
});
const json = (home: string, path: string) => JSON.parse(readFileSync(join(home, path), 'utf8'));
type Group = { hooks: { type: string; command: string; timeout?: number }[] };
const nested = (doc: { hooks: Record<string, Group[]> }, event: string) =>
  (doc.hooks[event] ?? []).flatMap((group) => group.hooks);

describe('Codex', () => {
  it('writes SessionStart and UserPromptSubmit in hooks.json once, timeouts in seconds', () => {
    const { home } = testIo();
    clients.codex.installHook(home, `${CLI} init hook codex --private`);
    for (let i = 0; i < 2; i++) {
      expect(clients.codex.installContextHooks?.(home, hooksFor('codex'))).toEqual({
        file: join(home, '.codex/hooks.json'),
        prompt: true,
      });
    }
    const doc = json(home, '.codex/hooks.json');
    expect(nested(doc, 'SessionStart')).toEqual([
      { type: 'command', command: hooksFor('codex').start, timeout: 5 },
    ]);
    expect(nested(doc, 'UserPromptSubmit')).toEqual([
      { type: 'command', command: hooksFor('codex').prompt, timeout: 3 },
    ]);
    expect(nested(doc, 'SessionEnd')).toHaveLength(1);
  });
});

describe('Gemini CLI', () => {
  it('writes SessionStart and BeforeAgent in settings.json once, timeouts in milliseconds', () => {
    const { home } = testIo();
    mkdirSync(join(home, '.gemini'));
    writeFileSync(join(home, '.gemini/settings.json'), JSON.stringify({ theme: 'x' }));
    for (let i = 0; i < 2; i++) {
      expect(clients.gemini.installContextHooks?.(home, hooksFor('gemini'))?.prompt).toBe(true);
    }
    const doc = json(home, '.gemini/settings.json');
    expect(doc.theme).toBe('x');
    expect(nested(doc, 'SessionStart')).toEqual([
      { type: 'command', command: hooksFor('gemini').start, timeout: 5000 },
    ]);
    expect(nested(doc, 'BeforeAgent')).toEqual([
      { type: 'command', command: hooksFor('gemini').prompt, timeout: 3000 },
    ]);
    expect(doc.hooks.UserPromptSubmit).toBeUndefined();
  });
});

describe('Cursor', () => {
  it('writes a flat sessionStart entry once and no prompt hook, and leaves sessionEnd as it was', () => {
    const { home } = testIo();
    mkdirSync(join(home, '.cursor'));
    writeFileSync(
      join(home, '.cursor/hooks.json'),
      JSON.stringify({ version: 1, hooks: { stop: [{ command: 'x' }] } }),
    );
    clients.cursor.installHook(home, `${CLI} init hook cursor --private`);
    for (let i = 0; i < 2; i++) {
      expect(clients.cursor.installContextHooks?.(home, hooksFor('cursor'))).toEqual({
        file: join(home, '.cursor/hooks.json'),
        prompt: false,
      });
    }
    const doc = json(home, '.cursor/hooks.json');
    expect(doc.version).toBe(1);
    expect(doc.hooks.stop).toEqual([{ command: 'x' }]);
    expect(doc.hooks.sessionEnd).toEqual([{ command: `${CLI} init hook cursor --private` }]);
    expect(doc.hooks.sessionStart).toEqual([{ command: hooksFor('cursor').start, timeout: 5 }]);
    expect(doc.hooks.beforeSubmitPrompt).toBeUndefined();
    expect(JSON.stringify(doc)).not.toContain('recall --hook');
  });
});

describe('onebrain init with every client', () => {
  it('installs the hooks each client has and says which', async () => {
    const t = testIo();
    for (const folder of ['.claude', '.codex', '.cursor', '.gemini'])
      mkdirSync(join(t.home, folder));
    expect(await init.run(['--skip-skills'], t.io)).toBe(0);
    const out = t.stdout();
    expect(out).toContain('session-start and prompt hooks in ~/.codex/hooks.json');
    expect(out).toContain('session-start hook in ~/.cursor/hooks.json');
    expect(out).toContain('session-start and prompt hooks in ~/.gemini/settings.json');
    expect(out).toContain('session-start and prompt hooks in ~/.claude/settings.json');
    expect(nested(json(t.home, '.codex/hooks.json'), 'UserPromptSubmit')[0]?.command).toMatch(
      /^".+" ".+index\.ts" recall --hook codex$/,
    );
    expect(json(t.home, '.cursor/hooks.json').hooks.sessionStart[0].command).toMatch(
      /^".+" ".+index\.ts" context --hook cursor$/,
    );
    expect(nested(json(t.home, '.gemini/settings.json'), 'BeforeAgent')[0]?.command).toMatch(
      /^".+" ".+index\.ts" recall --hook gemini$/,
    );
  });
});

describe('a client with a config folder of its own (D19)', () => {
  it('finds Claude Code by CLAUDE_CONFIG_DIR and Codex by CODEX_HOME, and writes there', async () => {
    const t = testIo();
    const claude = join(t.home, 'claude-work');
    const codex = join(t.home, 'codex-work');
    mkdirSync(claude);
    mkdirSync(codex);
    const io = { ...t.io, env: { ...t.io.env, CLAUDE_CONFIG_DIR: claude, CODEX_HOME: codex } };
    expect(await init.run(['--skip-skills', '--share-captures'], io)).toBe(0);
    // The second run reads the share choice back from the hooks it wrote there.
    expect(await init.run(['--skip-skills'], io)).toBe(0);
    const settings = json(claude, 'settings.json');
    for (const event of ['SessionStart', 'UserPromptSubmit', 'SessionEnd']) {
      expect(nested(settings, event), event).toHaveLength(1);
    }
    expect(nested(settings, 'SessionEnd')[0]?.command).toMatch(/ --share-captures$/);
    expect(json(claude, '.claude.json').mcpServers.onebrain.url).toMatch(/\/mcp$/);
    const hooks = json(codex, 'hooks.json');
    for (const event of ['SessionStart', 'UserPromptSubmit', 'SessionEnd']) {
      expect(nested(hooks, event), event).toHaveLength(1);
    }
    expect(readFileSync(join(codex, 'config.toml'), 'utf8')).toContain('[mcp_servers.onebrain]');
    for (const unused of ['.claude', '.claude.json', '.codex']) {
      expect(existsSync(join(t.home, unused)), unused).toBe(false);
    }
    expect(t.stdout()).toContain(
      'Claude Code: MCP server in ~/claude-work/.claude.json, session-end hook in ~/claude-work/settings.json, session-start and prompt hooks in ~/claude-work/settings.json\n',
    );
    expect(t.stdout()).toContain(
      'Codex: MCP server in ~/codex-work/config.toml, session-end hook in ~/codex-work/hooks.json',
    );
    expect(t.stdout()).toContain('Kept from before;');
  });
});
