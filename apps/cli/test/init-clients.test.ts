// Task 34: session-start and prompt hooks for Codex, Cursor and Gemini CLI (D19). At the end, the
// capture hooks and the MCP server onebrain connect sets up in every client.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { text } from 'node:stream/consumers';
import { describe, expect, it } from 'vitest';
import { END, START } from '../src/agents/files.ts';
import { type ClientName, clients } from '../src/agents/index.ts';
import { readSessions } from '../src/capture/state.ts';
import { senderLock, targetOf } from '../src/capture/target.ts';
import { CliError } from '../src/client.ts';
import init, { hookCommand } from '../src/commands/init.ts';
import { homeVars, hookShape, native, testIo } from './helpers.ts';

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
    expect(out).toContain(native('session-start and prompt hooks in ~/.codex/hooks.json'));
    expect(out).toContain(native('session-start hook in ~/.cursor/hooks.json'));
    expect(out).toContain(native('session-start and prompt hooks in ~/.gemini/settings.json'));
    expect(out).toContain(native('session-start and prompt hooks in ~/.claude/settings.json'));
    expect(nested(json(t.home, '.codex/hooks.json'), 'UserPromptSubmit')[0]?.command).toMatch(
      hookShape('codex', 'recall --hook codex'),
    );
    expect(json(t.home, '.cursor/hooks.json').hooks.sessionStart[0].command).toMatch(
      hookShape('cursor', 'context --hook cursor'),
    );
    expect(nested(json(t.home, '.gemini/settings.json'), 'BeforeAgent')[0]?.command).toMatch(
      hookShape('gemini', 'recall --hook gemini'),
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
      native(
        'Claude Code: MCP server in ~/claude-work/.claude.json, session-end hook in ~/claude-work/settings.json, session-start and prompt hooks in ~/claude-work/settings.json\n',
      ),
    );
    expect(t.stdout()).toContain(
      native(
        'Codex: MCP server in ~/codex-work/config.toml, session-end hook in ~/codex-work/hooks.json',
      ),
    );
    expect(t.stdout()).toContain('Kept from before;');
  });
});

// Task 22 (DEV-32623): the capture hook after every turn, at the start and at the end.
const NAMES = Object.keys(clients) as ClientName[];
const capture = (name: string, flag = '--shared') => `${CLI} init hook ${name} ${flag}`;
const run = (command: string, timeout?: number) => ({
  type: 'command',
  command,
  ...(timeout ? { timeout } : {}),
});
const group = (command: string, timeout?: number) => ({ hooks: [run(command, timeout)] });

/** Per client: its hooks file, what the person had in it, and what it holds once ours are in. */
const RECORDED: Record<ClientName, { file: string; theirs: object; after: object }> = {
  'claude-code': {
    file: '.claude/settings.json',
    theirs: {
      model: 'opus',
      hooks: {
        Stop: [group('say done')],
        SessionStart: [{ matcher: 'startup', ...group('echo hi') }],
        PreToolUse: [{ matcher: 'Bash', ...group('./check.sh', 9) }],
      },
    },
    after: {
      model: 'opus',
      hooks: {
        Stop: [group('say done'), group(capture('claude-code'), 3)],
        SessionStart: [
          { matcher: 'startup', ...group('echo hi') },
          group(hooksFor('claude-code').start, 5),
          group(capture('claude-code'), 3),
        ],
        PreToolUse: [{ matcher: 'Bash', ...group('./check.sh', 9) }],
        UserPromptSubmit: [group(hooksFor('claude-code').prompt, 3)],
        SessionEnd: [group(capture('claude-code'), 3)],
      },
    },
  },
  codex: {
    file: '.codex/hooks.json',
    theirs: { hooks: { Stop: [group('say done')], SessionEnd: [group('echo bye')] } },
    after: {
      hooks: {
        Stop: [group('say done'), group(capture('codex'), 3)],
        SessionEnd: [group('echo bye'), group(capture('codex'), 3)],
        SessionStart: [group(hooksFor('codex').start, 5), group(capture('codex'), 3)],
        UserPromptSubmit: [group(hooksFor('codex').prompt, 3)],
      },
    },
  },
  cursor: {
    file: '.cursor/hooks.json',
    theirs: {
      version: 1,
      hooks: { stop: [{ command: './audit.sh', loop_limit: 10 }], sessionEnd: [{ command: 'x' }] },
    },
    after: {
      version: 1,
      hooks: {
        stop: [
          { command: './audit.sh', loop_limit: 10 },
          { command: capture('cursor'), timeout: 3 },
        ],
        sessionEnd: [{ command: 'x' }, { command: capture('cursor'), timeout: 3 }],
        sessionStart: [
          { command: hooksFor('cursor').start, timeout: 5 },
          { command: capture('cursor'), timeout: 3 },
        ],
      },
    },
  },
  gemini: {
    file: '.gemini/settings.json',
    theirs: { theme: 'x', hooks: { AfterAgent: [group('say done', 9000)] } },
    after: {
      theme: 'x',
      hooks: {
        AfterAgent: [group('say done', 9000), group(capture('gemini'), 3000)],
        SessionStart: [group(hooksFor('gemini').start, 5000), group(capture('gemini'), 3000)],
        BeforeAgent: [group(hooksFor('gemini').prompt, 3000)],
        SessionEnd: [group(capture('gemini'), 3000)],
      },
    },
  },
};
const written = (doc: object) => `${JSON.stringify(doc, null, 2)}\n`;
const read = (home: string, path: string) => readFileSync(join(home, path), 'utf8');
/** A home where the client's hooks file holds `doc`. */
function homeWith(name: ClientName, doc: object = RECORDED[name].theirs): string {
  const { home } = testIo();
  const path = join(home, RECORDED[name].file);
  mkdirSync(dirname(path));
  writeFileSync(path, written(doc));
  return home;
}
const local = {
  name: 'onebrain' as const,
  command: '/usr/bin/node',
  args: ['/opt/one brain/index.js', 'mcp'],
};
const remote = { name: 'onebrain' as const, url: 'https://brain.test/mcp', keyEnv: null };

describe.each(NAMES)('the hooks after every turn: %s', (name) => {
  const client = clients[name];
  const { file, theirs, after } = RECORDED[name];
  const install = (home: string) => {
    client.installContextHooks?.(home, hooksFor(name));
    return client.installCaptureHooks(home, capture(name));
  };

  it('writes the recorded file beside the hooks of the person, and the same bytes again', () => {
    const home = homeWith(name);
    for (let i = 0; i < 2; i++) {
      expect(install(home)).toBe(join(home, file));
      expect(read(home, file)).toBe(written(after));
    }
  });

  it('takes the place of the hook onebrain init wrote', () => {
    const home = homeWith(name, {});
    client.installHook(home, capture(name, '--private'));
    client.installCaptureHooks(home, capture(name));
    expect(read(home, file).split(' init hook ')).toHaveLength(4);
    expect(read(home, file)).not.toContain('--private');
  });

  it('shares nothing any more once onebrain init made the captures private', () => {
    const home = homeWith(name);
    install(home);
    client.installHook(home, capture(name, '--private'));
    expect(read(home, file)).toBe(written(after).replaceAll('--shared', '--private'));
  });

  it('remove takes out ours alone, and writes nothing where there is nothing of ours', () => {
    const home = homeWith(name);
    install(home);
    const mcp = client.registerStdioMcp(home, local);
    expect(new Set(client.remove(home))).toEqual(new Set([join(home, file), mcp]));
    expect(JSON.parse(read(home, file))).toEqual(
      mcp === join(home, file) ? { ...theirs, mcpServers: {} } : theirs,
    );
    expect(readFileSync(mcp, 'utf8')).not.toContain('onebrain');

    const odd = '{ "hooks":{"Stop" : []},\n\n"mcpServers": {"other": {}} }';
    writeFileSync(join(home, file), odd);
    expect(client.remove(home)).toEqual([]);
    expect(read(home, file)).toBe(odd);

    const empty = testIo().home;
    expect(client.remove(empty)).toEqual([]);
    expect(readdirSync(empty)).toEqual([]);
  });

  // Cursor's entries have no groups.
  it.skipIf(name === 'cursor')('remove keeps a hook that shares a group with ours', () => {
    const mixed = { matcher: 'startup', hooks: [run('echo hi'), run(hooksFor(name).start)] };
    const home = homeWith(name, { hooks: { SessionStart: [mixed] } });
    client.remove(home);
    expect(JSON.parse(read(home, file))).toEqual({
      hooks: { SessionStart: [{ matcher: 'startup', hooks: [run('echo hi')] }] },
    });
  });

  // On Windows package.test.ts runs a hook in PowerShell.
  it.skipIf(process.platform === 'win32')(
    'answers each event with exit 0 and no word',
    async () => {
      const home = homeWith(name, {});
      client.installCaptureHooks(home, hookCommand(name, `init hook ${name} --shared`));
      // A sender that runs, this process, so that no hook starts one: it would go on writing in the
      // home while the file's temp folder is cleared.
      const lock = JSON.stringify({ pid: process.pid, started: null, id: 'x' });
      writeFileSync(senderLock(home, targetOf({ env: homeVars(home), home })), lock);
      const { hooks } = json(home, file) as { hooks: Record<string, unknown[]> };
      const events = Object.keys(hooks);
      expect(events).toHaveLength(3);
      const answers = events.map(async (event) => {
        const [own] = hooks[event] as { command?: string; hooks?: { command: string }[] }[];
        const child = spawn(
          '/bin/sh',
          ['-c', own?.command ?? own?.hooks?.[0]?.command ?? 'exit 9'],
          {
            env: { PATH: process.env.PATH, ...homeVars(home) },
            stdio: ['pipe', 'pipe', 'ignore'],
          },
        );
        const transcript = join(home, `${event}.jsonl`);
        child.stdin.end(
          JSON.stringify({
            session_id: event,
            transcript_path: transcript,
            cwd: home,
            hook_event_name: event,
          }),
        );
        const [out, [code]] = await Promise.all([text(child.stdout), once(child, 'close')]);
        return { event, out, code };
      });
      expect(await Promise.all(answers)).toEqual(
        events.map((event) => ({ event, out: '', code: 0 })),
      );
      const sessions = readSessions(home).map(({ sessionId, ended }) => [sessionId, ended]);
      expect(Object.fromEntries(sessions)).toEqual(
        Object.fromEntries(events.map((event) => [event, /end$/i.test(event)])),
      );
      // The log a hook opens for the sender it starts.
      expect(existsSync(join(home, '.config/onebrain/capture.log'))).toBe(false);
    },
  );
});

describe('the MCP server the client starts itself', () => {
  const { command, args } = local;
  const servers: [ClientName, string, object][] = [
    ['claude-code', '.claude.json', { type: 'stdio', command, args }],
    ['cursor', '.cursor/mcp.json', { command, args }],
    ['gemini', '.gemini/settings.json', { command, args }],
  ];
  it.each(servers)('%s: in %s, in place of the one with an address', (name, file, server) => {
    const { home } = testIo();
    clients[name].registerMcp(home, remote);
    for (let i = 0; i < 2; i++) {
      expect(clients[name].registerStdioMcp(home, local)).toBe(join(home, file));
      expect(read(home, file)).toBe(written({ mcpServers: { onebrain: server } }));
    }
    writeFileSync(
      join(home, file),
      written({ mcpServers: { other: { url: 'x' }, onebrain: server } }),
    );
    expect(clients[name].remove(home)).toEqual([join(home, file)]);
    expect(read(home, file)).toBe(written({ mcpServers: { other: { url: 'x' } } }));
  });

  it('codex: in its block of config.toml, and remove gives the rest of the file back', () => {
    const { home } = testIo();
    const file = join(home, '.codex/config.toml');
    const theirs = 'model = "x" # mine\n\n[mcp_servers.other]\ncommand = "y"\n';
    mkdirSync(join(home, '.codex'));
    writeFileSync(file, theirs);
    clients.codex.registerMcp(home, remote);
    const windows = { ...local, command: 'C:\\Program Files\\node.exe' };
    for (let i = 0; i < 2; i++) {
      expect(clients.codex.registerStdioMcp(home, windows)).toBe(file);
      expect(readFileSync(file, 'utf8')).toBe(
        `${theirs}\n${START}\n[mcp_servers.onebrain]\ncommand = "C:\\\\Program Files\\\\node.exe"\nargs = ["/opt/one brain/index.js","mcp"]\n${END}\n`,
      );
    }
    expect(clients.codex.remove(home)).toEqual([file]);
    expect(readFileSync(file, 'utf8')).toBe(theirs);

    // A table the person wrote by hand is theirs.
    writeFileSync(file, '[mcp_servers.onebrain]\nurl = "x"\n');
    expect(() => clients.codex.registerStdioMcp(home, local)).toThrow(/did not write/);
    expect(clients.codex.remove(home)).toEqual([]);
  });
});

describe('the hooks after every turn on Windows', () => {
  it("are in PowerShell's form, which Claude Code is told to run in PowerShell", () => {
    for (const name of NAMES) {
      const { home } = testIo();
      const command = hookCommand(
        name,
        `init hook ${name} --shared`,
        'win32',
        'C:\\Program Files\\node.exe',
        "C:\\Dana O'Brien\\index.js",
      );
      clients[name].installCaptureHooks(home, command);
      const { hooks } = json(home, RECORDED[name].file);
      const found = Object.values(hooks as Record<string, Record<string, unknown>[]>)
        .flat()
        .flatMap((entry) => (entry.hooks as Record<string, unknown>[]) ?? [entry]);
      expect(found, name).toHaveLength(3);
      for (const hook of found) {
        expect(hook.command, name).toBe(command);
        expect(hook.shell, name).toBe(name === 'claude-code' ? 'powershell' : undefined);
      }
    }
  });
});

// The JSON files remove reads, per client. Codex keeps its server in config.toml, Gemini both in one.
const JSON_FILES: Record<ClientName, string[]> = {
  'claude-code': ['.claude/settings.json', '.claude.json'],
  codex: ['.codex/hooks.json'],
  cursor: ['.cursor/hooks.json', '.cursor/mcp.json'],
  gemini: ['.gemini/settings.json'],
};
const ALL_FILES: Record<ClientName, string[]> = {
  ...JSON_FILES,
  codex: ['.codex/hooks.json', '.codex/config.toml'],
};

describe.each(NAMES)('remove with a file it cannot read: %s', (name) => {
  const client = clients[name];
  const setUp = () => {
    const { home } = testIo();
    client.installContextHooks?.(home, hooksFor(name));
    client.installCaptureHooks(home, capture(name));
    client.registerStdioMcp(home, local);
    return home;
  };

  it.each(JSON_FILES[name])('takes ours out of the other files when %s is broken', (broken) => {
    const clean = setUp();
    client.remove(clean);
    const home = setUp();
    writeFileSync(join(home, broken), '{ "mcpServers": ');
    let error: unknown;
    try {
      client.remove(home);
    } catch (thrown) {
      error = thrown;
    }
    expect(error).toBeInstanceOf(CliError);
    expect((error as Error).message).toContain(`${join(home, broken)} is not valid JSON`);
    // Running init again would put the hooks back.
    expect((error as Error).message).not.toContain('onebrain init');
    for (const file of ALL_FILES[name].filter((file) => file !== broken)) {
      expect(read(home, file), file).toBe(read(clean, file));
    }
  });
});

describe('the hooks after every turn in a config folder of its own', () => {
  it('go where CLAUDE_CONFIG_DIR and CODEX_HOME say, and come out of there', () => {
    const { home } = testIo();
    const claude = join(home, 'claude-work');
    const codex = join(home, 'codex-work');
    const env = { CLAUDE_CONFIG_DIR: claude, CODEX_HOME: codex };
    const files: [ClientName, string, string][] = [
      ['claude-code', join(claude, 'settings.json'), join(claude, '.claude.json')],
      ['codex', join(codex, 'hooks.json'), join(codex, 'config.toml')],
    ];
    for (const [name, hooks, mcp] of files) {
      expect(clients[name].installCaptureHooks(home, capture(name), env), name).toBe(hooks);
      expect(readFileSync(hooks, 'utf8').split(' init hook '), name).toHaveLength(4);
      expect(clients[name].registerStdioMcp(home, local, env), name).toBe(mcp);
      expect(new Set(clients[name].remove(home, env)), name).toEqual(new Set([hooks, mcp]));
      expect(readFileSync(hooks, 'utf8'), name).not.toContain(' init hook ');
      expect(readFileSync(mcp, 'utf8'), name).not.toMatch(/"onebrain"|mcp_servers\.onebrain/);
    }
    expect(readdirSync(home).sort()).toEqual(['claude-work', 'codex-work']);
  });
});

describe('onebrain init after the hooks after every turn', () => {
  it('keeps sharing the captures that the hooks with --shared shared', async () => {
    const t = testIo();
    const shared = hookCommand('claude-code', 'init hook claude-code --shared');
    clients['claude-code'].installCaptureHooks(t.home, shared);
    expect(await init.run(['--skip-skills'], t.io)).toBe(0);
    const settings = json(t.home, '.claude/settings.json');
    const own = ['Stop', 'SessionStart', 'SessionEnd']
      .flatMap((event) => nested(settings, event))
      .filter((hook) => hook.command.includes(' init hook '));
    expect(own).toHaveLength(3);
    for (const hook of own) expect(hook.command).toMatch(/ --share-captures$/);
    expect(t.stdout()).toContain(
      "Session captures go to the workspace's capture folder when one is set. Kept from before;",
    );
  });
});
