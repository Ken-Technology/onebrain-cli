// Task 33: onebrain init writes the session-start and prompt hooks (D19) and --scope (D20).
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { contextMarkers, HOOK_TIMEOUT_S, upsertNestedHook } from '../src/agents/files.ts';
import { clients } from '../src/agents/index.ts';
import init from '../src/commands/init.ts';
import { readScope } from '../src/scope.ts';
import { testIo } from './helpers.ts';

const CLI = '"/usr/bin/node" "/opt/onebrain/apps/cli/src/index.ts"';
const hooks = {
  start: `${CLI} context --hook claude-code`,
  prompt: `${CLI} recall --hook claude-code`,
};
const settingsOf = (home: string) =>
  JSON.parse(readFileSync(join(home, '.claude/settings.json'), 'utf8')) as {
    hooks: Record<string, { hooks: { type: string; command: string; timeout?: number }[] }[]>;
  };
const handlers = (home: string, event: string) =>
  (settingsOf(home).hooks[event] ?? []).flatMap((group) => group.hooks);

describe('Claude Code session-start and prompt hooks', () => {
  it('writes both with their timeouts once, and keeps the hooks the person wrote', () => {
    const { home } = testIo();
    mkdirSync(join(home, '.claude'));
    writeFileSync(
      join(home, '.claude/settings.json'),
      JSON.stringify({
        hooks: {
          SessionStart: [{ matcher: 'startup', hooks: [{ type: 'command', command: 'echo hi' }] }],
        },
      }),
    );
    const install = clients['claude-code'].installContextHooks;
    expect(install).toBeTypeOf('function');
    for (let i = 0; i < 2; i++) {
      expect(install?.(home, hooks)).toEqual({
        file: join(home, '.claude/settings.json'),
        prompt: true,
      });
    }
    expect(handlers(home, 'SessionStart')).toEqual([
      { type: 'command', command: 'echo hi' },
      { type: 'command', command: hooks.start, timeout: HOOK_TIMEOUT_S.start },
    ]);
    expect(handlers(home, 'UserPromptSubmit')).toEqual([
      { type: 'command', command: hooks.prompt, timeout: HOOK_TIMEOUT_S.prompt },
    ]);
  });

  it('replaces the command and the timeout of a hook it wrote before', () => {
    const doc: Record<string, unknown> = {};
    upsertNestedHook(
      doc,
      'SessionStart',
      `${CLI} context --hook claude-code`,
      ' context --hook claude-code',
      {
        timeout: 60,
      },
    );
    upsertNestedHook(
      doc,
      'SessionStart',
      'new context --hook claude-code',
      ' context --hook claude-code',
      {
        timeout: 5,
      },
    );
    expect(doc).toEqual({
      hooks: {
        SessionStart: [
          { hooks: [{ type: 'command', command: 'new context --hook claude-code', timeout: 5 }] },
        ],
      },
    });
    expect(contextMarkers('codex')).toEqual({
      start: ' context --hook codex',
      prompt: ' recall --hook codex',
    });
  });
});

describe('onebrain init', () => {
  it('writes the three hooks for Claude Code with the CLI it runs from, and says so', async () => {
    const t = testIo();
    mkdirSync(join(t.home, '.claude'));
    for (let i = 0; i < 2; i++) {
      expect(await init.run(['--skip-skills'], t.io)).toBe(0);
    }
    const [start] = handlers(t.home, 'SessionStart');
    const [prompt] = handlers(t.home, 'UserPromptSubmit');
    expect(start?.command).toMatch(/^".+" ".+index\.ts" context --hook claude-code$/);
    expect(prompt?.command).toMatch(/^".+" ".+index\.ts" recall --hook claude-code$/);
    expect(handlers(t.home, 'SessionStart')).toHaveLength(1);
    expect(handlers(t.home, 'UserPromptSubmit')).toHaveLength(1);
    expect(handlers(t.home, 'SessionEnd')[0]?.command).toMatch(/ init hook claude-code --private$/);
    // The three commands start the same way: one node, one CLI.
    const head = (command = '') => command.split('" "')[0];
    expect(head(start?.command)).toBe(head(handlers(t.home, 'SessionEnd')[0]?.command));
    expect(t.stdout()).toContain(
      'Claude Code: MCP server in ~/.claude.json, session-end hook in ~/.claude/settings.json, session-start and prompt hooks in ~/.claude/settings.json\n',
    );
  });

  it('backs up a settings file the person had, not one it created itself', async () => {
    const fresh = testIo();
    mkdirSync(join(fresh.home, '.claude'));
    expect(await init.run(['--client', 'claude-code', '--skip-skills'], fresh.io)).toBe(0);
    expect(handlers(fresh.home, 'UserPromptSubmit')).toHaveLength(1);
    expect(existsSync(join(fresh.home, '.claude/settings.json.onebrain-backup'))).toBe(false);

    const own = testIo();
    mkdirSync(join(own.home, '.claude'));
    const mine = JSON.stringify({ theme: 'dark' });
    writeFileSync(join(own.home, '.claude/settings.json'), mine);
    expect(await init.run(['--client', 'claude-code', '--skip-skills'], own.io)).toBe(0);
    expect(readFileSync(join(own.home, '.claude/settings.json.onebrain-backup'), 'utf8')).toBe(
      mine,
    );
  });

  it('writes none of the three with --skip-hook', async () => {
    const t = testIo();
    mkdirSync(join(t.home, '.claude'));
    expect(await init.run(['--skip-hook', '--skip-skills'], t.io)).toBe(0);
    expect(existsSync(join(t.home, '.claude/settings.json'))).toBe(false);
    expect(t.stdout()).toBe('Claude Code: MCP server in ~/.claude.json\n');
  });
});

describe('onebrain init --scope', () => {
  const repo = () => {
    const dir = mkdtempSync(join(tmpdir(), 'onebrain-repo-'));
    mkdirSync(join(dir, '.git'));
    mkdirSync(join(dir, 'src', 'deep'), { recursive: true });
    return dir;
  };

  it('writes .onebrain.json at the repository root, from any folder in it', async () => {
    const dir = repo();
    const t = testIo();
    const args = [
      '--scope',
      '/clients/acme/',
      '--scope',
      ' handbook ',
      '--scope',
      '/',
      '--skip-hook',
      '--skip-skills',
    ];
    expect(await init.run(args, { ...t.io, cwd: join(dir, 'src', 'deep') })).toBe(0);
    expect(readScope(dir)).toEqual(['clients/acme', 'handbook']);
    expect(readScope(join(dir, 'src'))).toEqual(['clients/acme', 'handbook']);
    expect(existsSync(join(dir, 'src', 'deep', '.onebrain.json'))).toBe(false);
    expect(t.stdout()).toContain('Scope clients/acme, handbook saved in ');
  });

  it('refuses outside a repository, or past 20 paths, before it writes anything', async () => {
    const t = testIo();
    mkdirSync(join(t.home, '.claude'));
    const outside = mkdtempSync(join(tmpdir(), 'onebrain-norepo-'));
    await expect(
      init.run(['--scope', 'clients/acme', '--skip-skills'], { ...t.io, cwd: outside }),
    ).rejects.toMatchObject({ exitCode: 2 });
    const many = Array.from({ length: 21 }, (_, i) => ['--scope', `p${i}`]).flat();
    await expect(
      init.run([...many, '--skip-skills'], { ...t.io, cwd: repo() }),
    ).rejects.toMatchObject({
      exitCode: 2,
    });
    expect(existsSync(join(t.home, '.claude.json'))).toBe(false);
    expect(existsSync(join(outside, '.onebrain.json'))).toBe(false);
  });

  it('refuses a path the API would refuse, by name, before it writes anything', async () => {
    const t = testIo();
    mkdirSync(join(t.home, '.claude'));
    const dir = repo();
    for (const bad of ['clients/Acme Corp', 'clients/../me', '.hidden', 'a//b', 'a'.repeat(1025)]) {
      await expect(
        init.run(['--scope', 'handbook', '--scope', bad, '--skip-skills'], { ...t.io, cwd: dir }),
        bad,
      ).rejects.toMatchObject({
        exitCode: 2,
        message: expect.stringContaining(`--scope ${bad} is not a One Brain path:`),
      });
    }
    expect(existsSync(join(t.home, '.claude.json'))).toBe(false);
    expect(existsSync(join(dir, '.onebrain.json'))).toBe(false);
  });
});
