// Task 34: session-start and prompt hooks for Codex, Cursor and Gemini CLI (D19). At the end, the
// capture hooks and the MCP server onebrain connect sets up in every client.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { text } from 'node:stream/consumers';
import { describe, expect, it } from 'vitest';
import { END, removeBlock, removeOurs, START } from '../src/agents/files.ts';
import { type ClientName, clients } from '../src/agents/index.ts';
import { readSessions } from '../src/capture/state.ts';
import { senderLock, targetOf } from '../src/capture/target.ts';
import { hookCommand } from '../src/commands/init.ts';
import { homeVars, testIo } from './helpers.ts';
import { endHook } from './support/old-init.ts';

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
    endHook(home, 'codex', `${CLI} init hook codex --private`);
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
    endHook(home, 'cursor', `${CLI} init hook cursor --private`);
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
/** The direct connection a person or an earlier set-up wrote. */
const remote = { url: 'https://brain.test/mcp' };
const local = {
  name: 'onebrain' as const,
  command: '/usr/bin/node',
  args: ['/opt/one brain/index.js', 'mcp'],
};

/** What disconnect runs on a client's settings files. Returns the files it changed. */
const takeOut = (name: ClientName, ...paths: string[]) =>
  [...new Set(paths)].flatMap((path) =>
    path.endsWith('.toml') ? removeBlock(path) : removeOurs(path, name),
  );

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
    endHook(home, name, capture(name, '--private'));
    client.installCaptureHooks(home, capture(name));
    expect(read(home, file).split(' init hook ')).toHaveLength(4);
    expect(read(home, file)).not.toContain('--private');
  });

  it('taking ours out leaves theirs, and writes nothing where there is nothing of ours', () => {
    const home = homeWith(name);
    install(home);
    const mcp = client.registerStdioMcp(home, local);
    expect(new Set(takeOut(name, join(home, file), mcp))).toEqual(new Set([join(home, file), mcp]));
    expect(JSON.parse(read(home, file))).toEqual(
      mcp === join(home, file) ? { ...theirs, mcpServers: {} } : theirs,
    );
    expect(readFileSync(mcp, 'utf8')).not.toContain('onebrain');

    const odd = '{ "hooks":{"Stop" : []},\n\n"mcpServers": {"other": {}} }';
    writeFileSync(join(home, file), odd);
    expect(takeOut(name, join(home, file), mcp)).toEqual([]);
    expect(read(home, file)).toBe(odd);

    const empty = testIo().home;
    expect(takeOut(name, join(empty, file))).toEqual([]);
    expect(readdirSync(empty)).toEqual([]);
  });

  // Cursor's entries have no groups.
  it.skipIf(name === 'cursor')('taking ours out keeps a hook that shares a group with ours', () => {
    const mixed = { matcher: 'startup', hooks: [run('echo hi'), run(hooksFor(name).start)] };
    const home = homeWith(name, { hooks: { SessionStart: [mixed] } });
    takeOut(name, join(home, file));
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
    mkdirSync(dirname(join(home, file)), { recursive: true });
    writeFileSync(join(home, file), written({ mcpServers: { onebrain: remote } }));
    for (let i = 0; i < 2; i++) {
      expect(clients[name].registerStdioMcp(home, local)).toBe(join(home, file));
      expect(read(home, file)).toBe(written({ mcpServers: { onebrain: server } }));
    }
    writeFileSync(
      join(home, file),
      written({ mcpServers: { other: { url: 'x' }, onebrain: server } }),
    );
    expect(takeOut(name, join(home, file))).toEqual([join(home, file)]);
    expect(read(home, file)).toBe(written({ mcpServers: { other: { url: 'x' } } }));
  });

  it('codex: in its block of config.toml, and taking it out gives the rest of the file back', () => {
    const { home } = testIo();
    const file = join(home, '.codex/config.toml');
    const theirs = 'model = "x" # mine\n\n[mcp_servers.other]\ncommand = "y"\n';
    mkdirSync(join(home, '.codex'));
    // Our block with an address, as `onebrain init` wrote it.
    const addressed = `[mcp_servers.onebrain]\nurl = "${remote.url}"`;
    writeFileSync(file, `${theirs}\n${START}\n${addressed}\n${END}\n`);
    const windows = { ...local, command: 'C:\\Program Files\\node.exe' };
    for (let i = 0; i < 2; i++) {
      expect(clients.codex.registerStdioMcp(home, windows)).toBe(file);
      expect(readFileSync(file, 'utf8')).toBe(
        `${theirs}\n${START}\n[mcp_servers.onebrain]\ncommand = "C:\\\\Program Files\\\\node.exe"\nargs = ["/opt/one brain/index.js","mcp"]\n${END}\n`,
      );
    }
    expect(takeOut('codex', file)).toEqual([file]);
    expect(readFileSync(file, 'utf8')).toBe(theirs);

    // A table the person wrote by hand is theirs.
    writeFileSync(file, '[mcp_servers.onebrain]\nurl = "x"\n');
    expect(() => clients.codex.registerStdioMcp(home, local)).toThrow(/did not write/);
    expect(takeOut('codex', file)).toEqual([]);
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
      expect(new Set(takeOut(name, hooks, mcp)), name).toEqual(new Set([hooks, mcp]));
      expect(readFileSync(hooks, 'utf8'), name).not.toContain(' init hook ');
      expect(readFileSync(mcp, 'utf8'), name).not.toMatch(/"onebrain"|mcp_servers\.onebrain/);
    }
    expect(readdirSync(home).sort()).toEqual(['claude-work', 'codex-work']);
  });
});
