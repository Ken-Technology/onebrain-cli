// Task 33: onebrain init writes the session-start and prompt hooks (D19) and --scope (D20).
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { hasGitBash, putMessageHooks } from '../src/agents/claude-code.ts';
import {
  contextMarkers,
  HOOK_TIMEOUT_S,
  markersOf,
  messageMark,
  upsertNestedHook,
} from '../src/agents/files.ts';
import { clients } from '../src/agents/index.ts';
import init from '../src/commands/init.ts';
import { clientHooks } from '../src/messages/client-hooks.ts';
import { messageHooks } from '../src/messages/hooks.ts';
import { readScope } from '../src/scope.ts';
import { hookShape, native, testIo } from './helpers.ts';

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

describe('Claude Code message hooks', () => {
  type Handler = { command: string; asyncRewake?: boolean; shell?: string };
  type Groups = Record<string, { matcher?: string; hooks: Handler[] }[]>;
  const install = (home: string, node = '/n', cli = '/c') =>
    clients['claude-code'].installMessageHooks?.(home, node, cli);
  const text = (home: string) => readFileSync(join(home, '.claude/settings.json'), 'utf8');
  const groupsOf = (doc: Record<string, unknown>) => doc.hooks as Groups;
  const command = (command: string, timeout: number, more = {}) => ({
    type: 'command',
    command,
    timeout,
    ...more,
  });
  /** A command as a later task adds it. */
  const later = (event: string) =>
    `[ -e "$HOME/.config/onebrain/mail/claude-code/$CLAUDE_CODE_SESSION_ID/new" ] || exit 0; exec '/n' '/c' mail --hook claude-code ${event}`;
  const all = () => ({
    ...messageHooks('/n', '/c'),
    PreToolUse: later('PreToolUse'),
    SessionStart: later('SessionStart'),
    SubagentStop: later('SubagentStop'),
  });

  it('go into an empty file as Claude Code reads them', () => {
    const { home } = testIo();
    const ours = messageHooks('/n', '/c');
    expect(install(home)).toBe(join(home, '.claude/settings.json'));
    expect(JSON.parse(text(home))).toEqual({
      hooks: {
        PreToolUse: [{ matcher: 'mcp__onebrain__message', hooks: [command(ours.PreToolUse, 10)] }],
        PostToolUse: [
          { hooks: [command(ours.PostToolUse, 10)] },
          { matcher: 'TaskStop', hooks: [command(ours.TaskStop, 10)] },
          {
            matcher: 'Edit|Write|MultiEdit|NotebookEdit',
            hooks: [command(ours.Touched, 10)],
          },
          { matcher: 'Bash', hooks: [command(ours.Ran, 10)] },
          { matcher: '.*', hooks: [command(ours.Planted, 10)] },
        ],
        PostToolUseFailure: [
          { hooks: [command(ours.PostToolUseFailure, 10)] },
          { matcher: 'Bash', hooks: [command(ours.RanFailure, 10)] },
          { matcher: '.*', hooks: [command(ours.PlantedFailure, 10)] },
        ],
        SessionStart: [
          { matcher: 'startup', hooks: [command(ours.Startup, 10)] },
          { matcher: 'clear|resume|compact|fork', hooks: [command(ours.SessionStart, 10)] },
        ],
        UserPromptSubmit: [{ hooks: [command(ours.UserPromptSubmit, 10)] }],
        SubagentStart: [{ hooks: [command(ours.SubagentStart, 10)] }],
        SubagentStop: [{ hooks: [command(ours.SubagentStop, 660)] }],
        Stop: [
          { hooks: [command(ours.Stop, 660)] },
          { hooks: [command(ours.StopWake, 2_073_600, { asyncRewake: true })] },
        ],
        SessionEnd: [{ hooks: [command(ours.SessionEnd, 10)] }],
      },
    });
  });

  it('take the keys that come later, each with its matcher', () => {
    const doc: Record<string, unknown> = {};
    putMessageHooks(doc, all(), 'linux');
    const groups = groupsOf(doc);
    expect(groups.PreToolUse).toEqual([
      { matcher: 'mcp__onebrain__message', hooks: [command(later('PreToolUse'), 10)] },
    ]);
    expect(groups.SessionStart).toEqual([
      { matcher: 'startup', hooks: [command(all().Startup, 10)] },
      { matcher: 'clear|resume|compact|fork', hooks: [command(later('SessionStart'), 10)] },
    ]);
    expect(groups.SubagentStop).toEqual([{ hooks: [command(later('SubagentStop'), 660)] }]);
    expect(groups.PostToolUse).toEqual([
      { hooks: [command(all().PostToolUse, 10)] },
      { matcher: 'TaskStop', hooks: [command(all().TaskStop, 10)] },
      {
        matcher: 'Edit|Write|MultiEdit|NotebookEdit',
        hooks: [command(all().Touched, 10)],
      },
      { matcher: 'Bash', hooks: [command(all().Ran, 10)] },
      { matcher: '.*', hooks: [command(all().Planted, 10)] },
    ]);
    expect(groups).not.toHaveProperty('Touched');
    expect(groups).not.toHaveProperty('StopWake');
  });

  it('go where they are no more: a key that is gone, one with another matcher, a second copy', () => {
    const doc: Record<string, unknown> = {};
    putMessageHooks(doc, all(), 'linux');
    groupsOf(doc).PostToolUse?.push({ matcher: 'Edit', hooks: [{ command: all().Touched }] });
    groupsOf(doc).Stop?.push({ hooks: [{ command: all().Stop }] }); // and one that is there twice
    const { SubagentStop, ...rest } = all();
    putMessageHooks(doc, rest, 'linux');
    const fresh: Record<string, unknown> = {};
    putMessageHooks(fresh, rest, 'linux');
    expect(doc).toEqual(fresh);
    expect(JSON.stringify(doc)).not.toContain('SubagentStop');
  });

  it('change no byte the second time, and stay where they stood with another CLI', () => {
    const { home } = testIo();
    install(home);
    const first = text(home);
    install(home);
    expect(text(home)).toBe(first);

    install(home, '/n', '/new');
    const now = messageHooks('/n', '/new');
    expect(text(home)).not.toContain("'/c'");
    expect(handlers(home, 'Stop').map((hook) => hook.command)).toEqual([now.Stop, now.StopWake]);
    expect(Object.values(settingsOf(home).hooks).flat()).toHaveLength(Object.keys(now).length);
    // Only the path is another one: every line but those of a command is as it was.
    expect(text(home).replaceAll("'/new'", "'/c'")).toBe(first);
  });

  it("keep a person's hooks before and after them in their place", () => {
    const { home } = testIo();
    mkdirSync(join(home, '.claude'));
    const own = (words: string) => ({ hooks: [{ type: 'command', command: words }] });
    const start = { hooks: { Stop: [own('echo a')], PostToolUse: [own('echo b')] } };
    writeFileSync(join(home, '.claude/settings.json'), JSON.stringify(start));
    install(home);
    const doc = JSON.parse(text(home));
    doc.hooks.Stop.push(own('echo c'));
    // Beside one of ours, in its group.
    doc.hooks.PostToolUse[1].hooks.push(own('echo d').hooks[0]);
    writeFileSync(join(home, '.claude/settings.json'), JSON.stringify(doc));
    install(home, '/n', '/new');
    const now = messageHooks('/n', '/new');
    expect(handlers(home, 'Stop').map((hook) => hook.command)).toEqual([
      'echo a',
      now.Stop,
      now.StopWake,
      'echo c',
    ]);
    expect(handlers(home, 'PostToolUse').map((hook) => hook.command)).toEqual([
      'echo b',
      now.PostToolUse,
      'echo d',
      now.TaskStop,
      now.Touched,
      now.Ran,
      now.Planted,
    ]);
  });

  it('are never taken for the context and capture hooks, nor those for them', () => {
    const { home } = testIo();
    const capture = `${CLI} init hook claude-code --shared`;
    const everything = () => {
      clients['claude-code'].installContextHooks?.(home, hooks);
      clients['claude-code'].installCaptureHooks(home, capture);
      install(home);
    };
    everything();
    const first = text(home);
    everything();
    expect(text(home)).toBe(first);
    const messages = messageHooks('/n', '/c');
    const commands = Object.keys(settingsOf(home).hooks)
      .flatMap((event) => handlers(home, event))
      .map((hook) => hook.command);
    expect(commands.sort()).toEqual(
      [...Object.values(hooks), capture, capture, capture, ...Object.values(messages)].sort(),
    );
    // Each kind is known by a text of its own.
    const mark = messageMark('claude-code');
    const others = markersOf('claude-code').filter((marker) => marker !== mark);
    expect(others).toEqual([
      ' init hook claude-code',
      ' context --hook claude-code',
      ' recall --hook claude-code',
    ]);
    for (const command of Object.values(messages)) {
      expect(command).toContain(mark);
      for (const other of others) expect(command).not.toContain(other);
    }
    for (const command of [...Object.values(hooks), capture]) expect(command).not.toContain(mark);
  });

  it('run in Git Bash on Windows', () => {
    const doc: Record<string, unknown> = {};
    putMessageHooks(doc, all(), 'win32');
    const written = Object.values(groupsOf(doc))
      .flat()
      .flatMap((group) => group.hooks);
    expect(written).toHaveLength(17);
    for (const hook of written) expect(hook.shell).toBe('bash');
  });

  it('find Git Bash in each place Claude Code looks for it', () => {
    const root = mkdtempSync(join(tmpdir(), 'onebrain-git-'));
    const place = (...path: string[]) => {
      const file = join(root, ...path);
      mkdirSync(join(file, '..'), { recursive: true });
      writeFileSync(file, '');
      return file;
    };
    const nowhere = {
      ProgramFiles: join(root, 'no'),
      'ProgramFiles(x86)': join(root, 'no'),
      LOCALAPPDATA: join(root, 'no'),
      CLAUDE_CODE_GIT_BASH_PATH: join(root, 'no', 'bash.exe'),
    };
    expect([hasGitBash({}), hasGitBash(nowhere)]).toEqual([false, false]);
    place('64', 'Git', 'bin', 'bash.exe');
    place('32', 'Git', 'bin', 'bash.exe');
    place('own', 'Programs', 'Git', 'bin', 'bash.exe');
    for (const env of [
      { CLAUDE_CODE_GIT_BASH_PATH: place('mine', 'bash.exe') },
      { ProgramFiles: join(root, '64') },
      { 'ProgramFiles(x86)': join(root, '32') },
      { LOCALAPPDATA: join(root, 'own') },
    ]) {
      expect(hasGitBash({ ...nowhere, ...env }), Object.keys(env)[0]).toBe(true);
    }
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
    expect(start?.command).toMatch(hookShape('claude-code', 'context --hook claude-code'));
    expect(prompt?.command).toMatch(hookShape('claude-code', 'recall --hook claude-code'));
    expect(handlers(t.home, 'SessionStart')).toHaveLength(1);
    expect(handlers(t.home, 'UserPromptSubmit')).toHaveLength(1);
    expect(handlers(t.home, 'SessionEnd')[0]?.command).toMatch(/ init hook claude-code --private$/);
    // The three commands start the same way: one node, one CLI.
    const head = (command = '') => command.replace(/ (context --hook|init hook) .*$/, '');
    expect(head(start?.command)).toBe(head(handlers(t.home, 'SessionEnd')[0]?.command));
    expect(t.stdout()).toContain(
      native(
        'Claude Code: MCP server in ~/.claude.json, session-end hook in ~/.claude/settings.json, session-start and prompt hooks in ~/.claude/settings.json\n',
      ),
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
    expect(t.stdout()).toBe(native('Claude Code: MCP server in ~/.claude.json\n'));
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

// DEV-33728: the hooks that show an agent of Codex, Cursor or Gemini CLI its messages.
describe('the message hooks', () => {
  const FILES = {
    codex: '.codex/hooks.json',
    cursor: '.cursor/hooks.json',
    gemini: '.gemini/settings.json',
  } as const;
  const NAMES = ['codex', 'cursor', 'gemini'] as const;
  const install = (client: (typeof NAMES)[number], home: string, env = {}) =>
    clients[client].installMessageHooks?.(home, '/n', '/c', env);
  const read = (home: string, client: (typeof NAMES)[number]) =>
    readFileSync(join(home, FILES[client]), 'utf8');

  it.skipIf(process.platform === 'win32').each(NAMES)(
    'of %s are written into an empty file, and twice is once',
    (client) => {
      const { home } = testIo();
      const file = join(home, FILES[client]);
      expect(install(client, home)).toBe(file);
      const first = read(home, client);
      const ours = clientHooks(client, '/n', '/c');
      const commandOf = (event: string, matcher?: string) =>
        ours.find((hook) => hook.event === event && hook.matcher === matcher)?.command;
      const handler = (event: string, more: object, matcher?: string) => ({
        hooks: [{ type: 'command', command: commandOf(event, matcher), ...more }],
      });
      const group = (event: string, more: object) => ({ [event]: [handler(event, more)] });
      const flat = (event: string, more: object) => ({
        [event]: [{ command: commandOf(event), ...more }],
      });
      const matched = (event: string, ...matchers: string[]) => ({
        [event]: matchers.map((matcher) => ({
          matcher,
          ...handler(event, { timeout: 10_000, name: 'One Brain messages' }, matcher),
        })),
      });
      const name = 'One Brain messages';
      expect(JSON.parse(first)).toEqual(
        {
          codex: {
            hooks: {
              ...group('UserPromptSubmit', { timeout: 10, additionalContextLimit: 0 }),
              ...group('PostToolUse', { timeout: 10, additionalContextLimit: 0 }),
              ...group('Stop', { timeout: 660 }),
              ...group('SessionEnd', { timeout: 3 }),
            },
          },
          cursor: {
            version: 1,
            hooks: {
              ...flat('sessionStart', { timeout: 10 }),
              ...flat('beforeSubmitPrompt', { timeout: 10 }),
              ...flat('postToolUse', { timeout: 10 }),
              ...flat('postToolUseFailure', { timeout: 10 }),
              ...flat('stop', { timeout: 660 }),
              ...flat('sessionEnd', { timeout: 3 }),
            },
          },
          gemini: {
            hooks: {
              ...group('BeforeAgent', { timeout: 10_000, name }),
              ...matched('BeforeTool', '^invoke_agent$'),
              ...matched('AfterTool', '^invoke_agent$', '^(?!invoke_agent$)'),
              ...group('AfterAgent', { timeout: 660_000, name }),
              ...group('SessionEnd', { timeout: 3_000, name }),
            },
          },
        }[client],
      );
      expect(install(client, home)).toBe(file);
      expect(read(home, client)).toBe(first);
    },
  );

  it.skipIf(process.platform === 'win32').each(NAMES)(
    'of %s stand beside those of the person and our own others, and each is replaced alone',
    (client) => {
      const { home } = testIo();
      const file = join(home, FILES[client]);
      const events = clientHooks(client, '/n', '/c').map(({ event }) => event);
      const own = (event: string) =>
        client === 'cursor'
          ? { command: `echo ${event}` }
          : { hooks: [{ type: 'command', command: `echo ${event}` }] };
      mkdirSync(join(file, '..'), { recursive: true });
      const mine = { hooks: Object.fromEntries(events.map((event) => [event, [own(event)]])) };
      writeFileSync(file, JSON.stringify({ version: 1, theme: 'dark', ...mine }));
      const context = {
        start: `${CLI} context --hook ${client}`,
        prompt: `${CLI} recall --hook ${client}`,
      };
      const all = () => {
        install(client, home);
        clients[client].installContextHooks?.(home, context);
        clients[client].installCaptureHooks(home, `${CLI} init hook ${client}`);
      };
      all();
      const first = read(home, client);
      const { hooks: found, theme } = JSON.parse(first);
      expect(theme).toBe('dark');
      const commands = Object.values(found as Record<string, Record<string, unknown>[]>)
        .flat()
        .flatMap((entry) => (entry.hooks as Record<string, unknown>[]) ?? [entry])
        .map(({ command }) => String(command));
      const with_ = (words: string) => commands.filter((one) => one.includes(words)).length;
      expect(with_('echo ')).toBeGreaterThanOrEqual(events.length);
      expect(with_(messageMark(client))).toBe(events.length);
      expect(with_(` context --hook ${client}`)).toBe(1);
      expect(with_(` recall --hook ${client}`)).toBe(client === 'cursor' ? 0 : 1);
      expect(with_(` init hook ${client}`)).toBe(3);
      for (const event of events) expect(found[event][0]).toEqual(own(event));
      all();
      expect(read(home, client)).toBe(first);
      // Another Node: the old command goes where it stood.
      clients[client].installMessageHooks?.(home, '/other/n', '/c');
      expect(read(home, client)).toBe(first.replaceAll("'\\\\''/n'", "'\\\\''/other/n'"));
      expect(read(home, client)).not.toBe(first);
    },
  );

  it.skipIf(process.platform === 'win32').each(NAMES)(
    'of %s that another version had go, and nothing else',
    (client) => {
      const { home } = testIo();
      install(client, home);
      const now = read(home, client);
      const doc = JSON.parse(now);
      const stamp = `exec sh -c 'd="$HOME/.config${messageMark(client)}$s"; stamp'`;
      const entry = (command: string) =>
        client === 'cursor'
          ? { command, matcher: 'MCP:message' }
          : { matcher: 'message', hooks: [{ type: 'command', command }] };
      doc.hooks.preToolUse = [entry(stamp), entry('echo mine')];
      const [event = ''] = Object.keys(doc.hooks);
      doc.hooks[event].push(entry(stamp));
      writeFileSync(join(home, FILES[client]), JSON.stringify(doc));
      install(client, home);
      const after = JSON.parse(read(home, client));
      expect(after.hooks.preToolUse).toEqual([entry('echo mine')]);
      delete after.hooks.preToolUse;
      expect(after).toEqual(JSON.parse(now));
    },
  );

  it.skipIf(process.platform === 'win32')('of Codex follow CODEX_HOME', () => {
    const { home } = testIo();
    const folder = join(home, 'elsewhere');
    expect(install('codex', home, { CODEX_HOME: folder })).toBe(join(folder, 'hooks.json'));
    expect(existsSync(join(home, '.codex'))).toBe(false);
  });

  it('are not written on Windows', () => {
    const real = Object.getOwnPropertyDescriptor(process, 'platform') as PropertyDescriptor;
    Object.defineProperty(process, 'platform', { ...real, value: 'win32' });
    try {
      const { home } = testIo();
      for (const client of NAMES) {
        expect(install(client, home)).toBeNull();
        expect(existsSync(join(home, FILES[client]))).toBe(false);
      }
    } finally {
      Object.defineProperty(process, 'platform', real);
    }
  });
});
