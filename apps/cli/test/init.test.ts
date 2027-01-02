import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { clients } from '../src/agents/index.ts';
import { elapsedMs, processStart, type StartOf } from '../src/capture/desktop.ts';
import { readSessions } from '../src/capture/state.ts';
import init, { handleHook } from '../src/commands/init.ts';
import { loadCommands, main } from '../src/main.ts';
import { testIo } from './helpers.ts';

const server = {
  name: 'onebrain' as const,
  command: '/usr/bin/node',
  args: ['/opt/onebrain/apps/cli/src/index.ts', 'mcp'],
};
const command = (name: string) =>
  `"/usr/bin/node" "/opt/onebrain/apps/cli/src/index.ts" init hook ${name}`;
const json = (home: string, path: string) => JSON.parse(readFileSync(join(home, path), 'utf8'));
const text = (home: string, path: string) => readFileSync(join(home, path), 'utf8');

describe('Claude Code', () => {
  it('adds the server and the capture hooks once and keeps every other setting', () => {
    const { home } = testIo();
    writeFileSync(
      join(home, '.claude.json'),
      JSON.stringify({ theme: 'dark', mcpServers: { other: { type: 'stdio', command: 'x' } } }),
    );
    mkdirSync(join(home, '.claude'));
    writeFileSync(
      join(home, '.claude/settings.json'),
      JSON.stringify({
        hooks: { SessionEnd: [{ hooks: [{ type: 'command', command: 'echo bye' }] }] },
      }),
    );
    for (let i = 0; i < 2; i++) {
      clients['claude-code'].registerStdioMcp(home, server);
      clients['claude-code'].installCaptureHooks(home, command('claude-code'));
    }
    const config = json(home, '.claude.json');
    expect(config.theme).toBe('dark');
    expect(Object.keys(config.mcpServers)).toEqual(['other', 'onebrain']);
    expect(config.mcpServers.onebrain).toEqual({
      type: 'stdio',
      command: server.command,
      args: server.args,
    });
    const settings = text(home, '.claude/settings.json');
    expect(settings.match(/init hook claude-code/g)).toHaveLength(3);
    expect(settings).toContain('echo bye');
    expect(existsSync(join(home, '.claude.json.onebrain-backup'))).toBe(true);
  });

  it('reads the transcript path and session id from its hook input', () => {
    expect(
      clients['claude-code'].readHook(
        JSON.stringify({
          session_id: 's1',
          transcript_path: '/t/s1.jsonl',
          hook_event_name: 'SessionEnd',
        }),
      ),
    ).toEqual({ transcriptPath: '/t/s1.jsonl', sessionId: 's1' });
    expect(clients['claude-code'].readHook('not json')).toBeNull();
  });
});

describe('Codex', () => {
  it('replaces its managed TOML block and keeps the rest of the file', () => {
    const { home } = testIo();
    mkdirSync(join(home, '.codex'));
    const original = 'model = "gpt-5"\n\n[mcp_servers.other]\ncommand = "x"\n';
    writeFileSync(join(home, '.codex/config.toml'), original);
    clients.codex.registerStdioMcp(home, server);
    clients.codex.registerStdioMcp(home, { ...server, args: ['/other/index.js', 'mcp'] });
    const toml = text(home, '.codex/config.toml');
    expect(toml.startsWith(original)).toBe(true);
    expect(toml.match(/\[mcp_servers\.onebrain\]/g)).toHaveLength(1);
    expect(toml).toContain('args = ["/other/index.js","mcp"]');
    expect(existsSync(join(home, '.codex/config.toml.onebrain-backup'))).toBe(true);
  });
});

describe('Cursor', () => {
  it('needs a transcript path in its hook input', () => {
    const ok = JSON.stringify({
      conversation_id: 'c1',
      session_id: 'c1',
      transcript_path: '/t/c.jsonl',
    });
    expect(clients.cursor.readHook(ok)).toEqual({ transcriptPath: '/t/c.jsonl', sessionId: 'c1' });
    expect(
      clients.cursor.readHook(JSON.stringify({ session_id: 'c1', transcript_path: null })),
    ).toBeNull();
  });

  // What Cursor's PowerShell wrapper hands the hook on Windows (DEV-18922):
  // two byte order marks, and a line end of its own.
  it('reads its hook input behind the byte order marks Windows PowerShell puts in front', () => {
    const input = `\uFEFF\uFEFF${JSON.stringify({ session_id: 'c1', transcript_path: 'C:\\t\\c.jsonl' })}\n\r\n`;
    expect(clients.cursor.readHook(input)).toEqual({
      transcriptPath: 'C:\\t\\c.jsonl',
      sessionId: 'c1',
    });
    // Only the marks in front go: one inside the input is the input's own.
    const inside = `\uFEFF${JSON.stringify({ session_id: 'c\uFEFF1', transcript_path: 'C:\\t\\\uFEFFc.jsonl' })}`;
    expect(clients.cursor.readHook(inside)).toEqual({
      transcriptPath: 'C:\\t\\\uFEFFc.jsonl',
      sessionId: 'c\uFEFF1',
    });
  });
});

describe('init hook', () => {
  const input = (more: Record<string, unknown> = {}) =>
    JSON.stringify({ session_id: 's1', transcript_path: '/t/s1.jsonl', ...more });
  /** Runs a hook, and answers the sessions it noted and how often it started the sender. */
  const hook = async (args: string[], stdin: string | null, home?: string) => {
    const t = testIo({ stdin, ...(home ? { home } : {}) });
    let started = 0;
    const code = await handleHook(args, t.io, () => {
      started += 1;
    });
    expect([code, t.stdout() + t.stderr()]).toEqual([0, '']);
    return { sessions: readSessions(t.home), started, own: t.io.cwd };
  };

  it('notes the session the hook names and starts the sender, and exits 0 even on bad input', async () => {
    const { sessions, started } = await hook(
      ['claude-code', '--private'],
      input({ hook_event_name: 'SessionEnd' }),
    );
    expect(started).toBe(1);
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({
      client: 'claude-code',
      sessionId: 's1',
      path: '/t/s1.jsonl',
      private: true,
      ended: true,
      offset: 0,
    });
    // No session in it: what waits from before still goes out.
    for (const stdin of ['oops', 'null', '[]', null]) {
      expect(await hook(['claude-code', '--private'], stdin)).toMatchObject({
        sessions: [],
        started: 1,
      });
    }
    expect(await hook(['nope', '--private'], input())).toMatchObject({ sessions: [], started: 0 });
  });

  it('is private unless the hook says --shared or --share-captures, a hook from before the choice too', async () => {
    const isPrivate = async (...flags: string[]) =>
      (await hook(['codex', ...flags], input())).sessions[0]?.private;
    expect(await isPrivate('--shared')).toBe(false);
    expect(await isPrivate('--share-captures')).toBe(false);
    expect(await isPrivate()).toBe(true);
    expect(await isPrivate('--private')).toBe(true);
  });

  it("notes the folder the session worked in: the hook's cwd, Cursor's first workspace root, else its own", async () => {
    const cwdOf = async (name: string, extra: Record<string, unknown>) => {
      const { sessions, own } = await hook([name, '--shared'], input(extra));
      return { cwd: sessions[0]?.cwd, own };
    };
    expect((await cwdOf('claude-code', { cwd: '/work/acme-backend' })).cwd).toBe(
      '/work/acme-backend',
    );
    expect(
      (await cwdOf('cursor', { workspace_roots: ['/work/acme-frontend', '/work/other'] })).cwd,
    ).toBe('/work/acme-frontend');
    // How Cursor writes a folder on Windows.
    expect((await cwdOf('cursor', { workspace_roots: ['/c:/work/app'] })).cwd).toBe('c:/work/app');
    for (const extra of [{}, { cwd: '' }, { cwd: 7 }, { workspace_roots: [] }]) {
      const { cwd, own } = await cwdOf('codex', extra);
      expect(cwd, JSON.stringify(extra)).toBe(own);
    }
  });

  it('exits 0 when starting the sender throws', async () => {
    const boom = () => {
      throw new Error('no spawn');
    };
    const { io } = testIo({ stdin: input() });
    expect(await handleHook(['claude-code', '--private'], io, boom)).toBe(0);
  });

  const DAY = 24 * 3600_000;
  /** desktop.json as the Mac app writes it: the tools it captures, and when it was last seen. */
  const marker = (tools: unknown, ageMs = 0, pid?: number) =>
    JSON.stringify({
      sessions: true,
      tools,
      seenAt: new Date(Date.now() - ageMs).toISOString(),
      ...(pid === undefined ? {} : { pid }),
    });
  /**
   * How many sessions the hook noted with this content in desktop.json (null: no file), with the
   * system's own reading of a process's start unless `startOf` stands in for it. The sender starts
   * for each one noted, and only then.
   */
  const started = async (name: string, content: string | null, startOf?: StartOf) => {
    const t = testIo({ stdin: input() });
    if (content !== null) {
      mkdirSync(join(t.home, '.config/onebrain'), { recursive: true });
      writeFileSync(join(t.home, '.config/onebrain/desktop.json'), content);
    }
    let senders = 0;
    const start = () => {
      senders += 1;
    };
    expect(await handleHook([name, '--private'], t.io, start, startOf)).toBe(0);
    expect(readSessions(t.home)).toHaveLength(senders);
    return senders;
  };

  it('steps aside while the Mac app captures sessions, and only then', async () => {
    const all = marker(['claude-code', 'codex', 'cursor']);
    expect(await started('claude-code', all)).toBe(0);
    expect(await started('codex', all)).toBe(0);
    expect(await started('cursor', all)).toBe(0);
    expect(await started('gemini', all)).toBe(1); // the app does not watch Gemini CLI
    expect(await started('gemini', marker(['gemini']))).toBe(1);
    expect(await started('claude-code', null)).toBe(1);
    expect(await started('claude-code', all.replace('true', 'false'))).toBe(1);
    expect(await started('claude-code', all.replace('true', '"true"'))).toBe(1);
    expect(await started('claude-code', 'null')).toBe(1);
    expect(await started('claude-code', 'not json')).toBe(1);
  });

  it('steps aside only for the tools the app lists', async () => {
    // Cursor is switched off in the app, or the app did not find it: the hook captures it.
    const two = marker(['claude-code', 'codex']);
    expect(await started('claude-code', two)).toBe(0);
    expect(await started('codex', two)).toBe(0);
    expect(await started('cursor', two)).toBe(1);
    expect(await started('claude-code', marker([]))).toBe(1);
    expect(await started('claude-code', marker('claude-code'))).toBe(0); // no list: all three
    expect(await started('cursor', marker(undefined))).toBe(0);
  });

  it('steps aside only while the app was seen in the last 7 days', async () => {
    const mine = ['claude-code'];
    expect(await started('claude-code', marker(mine, 6 * DAY))).toBe(0);
    expect(await started('claude-code', marker(mine, 8 * DAY))).toBe(1); // in the Trash, or crashed
    expect(await started('claude-code', marker(mine, -8 * DAY))).toBe(1); // a time that cannot be
    expect(await started('claude-code', '{"sessions":true,"tools":["claude-code"]}')).toBe(1);
    expect(
      await started('claude-code', '{"sessions":true,"tools":["claude-code"],"seenAt":"lately"}'),
    ).toBe(1);
    // The marker of an app from before the list: all three tools, never seen, so stale at once.
    expect(await started('claude-code', '{"sessions":true}')).toBe(1);
    expect(await started('codex', '{ "sessions": true }')).toBe(1);
    expect(await started('cursor', '{"sessions":true}')).toBe(1);
  });

  it('steps aside only while the app that wrote the marker runs', async () => {
    const mine = ['claude-code'];
    expect(await started('claude-code', marker(mine, 0, process.pid))).toBe(0);
    // The app crashed or was forced to quit: its marker stayed, its process is gone.
    const gone = spawnSync(process.execPath, ['-e', '']).pid;
    expect(await started('claude-code', marker(mine, 0, gone))).toBe(1);
    expect(await started('claude-code', marker(mine, 0, -1))).toBe(1);
    // A marker from an app before the process id: the 7-day rule alone.
    expect(await started('claude-code', marker(mine))).toBe(0);
  });

  // DEV-19193: after a crash, another process may get the app's id. It started after the app
  // last wrote the marker, so it is not the app.
  it('does not step aside for a process that got the id of an app that is gone', async () => {
    const mine = ['claude-code'];
    // This process started minutes ago at most, long after a marker written a day ago.
    expect(await started('claude-code', marker(mine, DAY, process.pid))).toBe(1);
    // The same marker with the start as the system tells it for the app: before `seenAt`.
    const app = marker(mine, DAY, process.pid);
    const seenAt = Date.now() - DAY;
    expect(await started('claude-code', app, () => seenAt - 60_000)).toBe(0);
    // `ps` counts whole seconds, so a start a few seconds after `seenAt` is still the app's.
    expect(await started('claude-code', app, () => seenAt + 3_000)).toBe(0);
    expect(await started('claude-code', app, () => seenAt + 10_000)).toBe(1);
    // A start that cannot be read leaves the id's word: the app's.
    expect(await started('claude-code', app, () => null)).toBe(0);
    // Nothing is asked of the system for a client the app does not capture.
    const asked: number[] = [];
    const startOf = (pid: number) => {
      asked.push(pid);
      return null;
    };
    expect(await started('gemini', app, startOf)).toBe(1);
    expect(await started('cursor', app, startOf)).toBe(1);
    expect(asked).toEqual([]);
  });

  it("reads a process's start from the system", () => {
    const now = Date.now();
    const start = processStart(process.pid);
    expect(start).not.toBeNull();
    // `ps` tells the age in whole seconds.
    expect(Math.abs((start ?? 0) - (now - process.uptime() * 1000))).toBeLessThan(3_000);
    const gone = spawnSync(process.execPath, ['-e', '']).pid;
    expect(processStart(gone)).toBeNull();
    expect(processStart(-1)).toBeNull();
    expect(processStart(1.5)).toBeNull();
  });

  it("reads a process's age as ps prints it", () => {
    expect(elapsedMs('   05:07\n')).toBe(307_000);
    expect(elapsedMs('02:03:04')).toBe(7_384_000);
    expect(elapsedMs('1-02:03:04')).toBe(93_784_000);
    expect(elapsedMs('')).toBeNull();
    expect(elapsedMs('1-03:04')).toBeNull();
    expect(elapsedMs('soon')).toBeNull();
  });

  it('does not read stdin when it steps aside', async () => {
    const t = testIo();
    mkdirSync(join(t.home, '.config/onebrain'), { recursive: true });
    writeFileSync(join(t.home, '.config/onebrain/desktop.json'), marker(['claude-code']));
    let reads = 0;
    const io = {
      ...t.io,
      readStdin: async () => {
        reads++;
        return null;
      },
    };
    expect(await handleHook(['claude-code', '--private'], io, () => {})).toBe(0);
    expect(reads).toBe(0);
  });
});

describe('the hook a set-up installed', () => {
  it('is read back for each client', () => {
    const { home } = testIo();
    for (const name of ['claude-code', 'codex', 'cursor', 'gemini'] as const) {
      expect(clients[name].installedHook(home)).toBeNull();
      clients[name].installCaptureHooks(home, `${command(name)} --share-captures`);
      expect(clients[name].installedHook(home)).toBe(`${command(name)} --share-captures`);
    }
  });
});

describe('onebrain init, which sets nothing up any more', () => {
  const LINE =
    'onebrain init is gone: use onebrain connect. It shares what your sessions teach with your team; with --no-share-captures they stay private, as with init.';

  it('tells whoever types it in one line to use connect, and writes nothing', async () => {
    for (const args of [
      [],
      ['--client', 'claude-code', '--share-captures'],
      ['--scope', 'clients/acme'],
      ['--skip-skills'],
    ]) {
      const t = testIo();
      mkdirSync(join(t.home, '.claude'));
      expect(await init.run(args, t.io)).toBe(2);
      expect([t.stdout(), t.stderr()]).toEqual(['', `${LINE}\n`]);
      expect(readdirSync(t.home)).toEqual(['.claude']);
      expect(readdirSync(join(t.home, '.claude'))).toEqual([]);
    }
  });

  it('is not listed with the commands, and says the same to --help', async () => {
    const commands = await loadCommands();
    const list = testIo();
    expect(await main(['help'], list.io, commands)).toBe(0);
    expect(list.stdout()).toContain('  connect');
    expect(list.stdout()).not.toMatch(/^ {2}init /m);
    const help = testIo();
    expect(await main(['init', '--help'], help.io, commands)).toBe(0);
    expect(help.stdout()).toBe(`${LINE}\n`);
  });
});
