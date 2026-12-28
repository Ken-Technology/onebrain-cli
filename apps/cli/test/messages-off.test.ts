// DEV-33603: with messages off for the workspace, or on a machine whose clients have none of the
// message hooks, `onebrain mcp` does what it did before there were messages: no request, no file, no
// other text. The hooks that stay in a settings file end at their first test, in one shell.
import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clients } from '../src/agents/index.ts';
import { saveDevice } from '../src/device.ts';
import { clientHooks, type OtherClient } from '../src/messages/client-hooks.ts';
import { messageHooks } from '../src/messages/hooks.ts';
import { makeMail, peekMail, putAside, putMail } from '../src/messages/mail.ts';
import { onAgain } from '../src/messages/off.ts';
import {
  cli,
  end,
  introOf,
  type MessagesServer,
  mailOf,
  messagesHome,
  messagesServer,
} from './messages-server.ts';

const CLIENTS = {
  'claude-code': 'claude-code',
  codex: 'codex-mcp-client',
  cursor: 'cursor-vscode',
  gemini: 'gemini-cli-mcp-client',
} as const;
type Name = keyof typeof CLIENTS;
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let server: MessagesServer;
let home: string;
let dir: string;
const children: ChildProcess[] = [];
beforeEach(async () => {
  server = await messagesServer();
  ({ home, dir } = messagesHome(false));
});
afterEach(async () => {
  for (const child of children.splice(0)) await end(child);
  await server.stop();
});

const mail = () => join(home, '.config/onebrain/mail');
/** What is in One Brain's folder, but for the copy of the last answers, which was always there. */
const files = () => {
  const root = join(home, '.config/onebrain');
  return existsSync(root)
    ? (readdirSync(root, { recursive: true }) as string[]).filter((one) => one !== 'mcp-tools.json')
    : [];
};
/** What the server was asked beside /mcp. */
const asked = () => server.calls.map(({ what }) => what).filter((what) => what !== 'POST /mcp');
/** What `onebrain connect` writes where messages are on. */
const withHooks = (client: Name) => {
  mkdirSync(join(home, `.${client === 'claude-code' ? 'claude' : client}`), { recursive: true });
  clients[client].installMessageHooks?.(home, process.execPath, cli);
};

type Answer = { id: number; result: { content: { text: string }[]; capabilities?: object } };
/** The real `onebrain mcp`, as a client starts it, once it has said hello and given its tools. */
async function start(client: Name, env: Record<string, string> = {}) {
  const child = spawn(process.execPath, [cli, 'mcp'], {
    env: { ...server.env(home), ...env },
    cwd: home,
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  children.push(child);
  const answers: Answer[] = [];
  let rest = '';
  child.stdout.on('data', (chunk) => {
    rest += chunk;
    const lines = rest.split('\n');
    rest = lines.pop() as string;
    for (const line of lines) answers.push(JSON.parse(line));
  });
  let last = 0;
  const ask = async (method: string, params: object = {}): Promise<Answer> => {
    const id = ++last;
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    const isIt = (one: Answer) => one.id === id;
    return vi.waitUntil(() => answers.find(isIt), { interval: 10, timeout: 15_000 });
  };
  const hello = await ask('initialize', { clientInfo: { name: CLIENTS[client], version: '0' } });
  await ask('tools/list');
  const call = async (name: string, args: object = {}) =>
    (await ask('tools/call', { name, arguments: args })).result.content.map(({ text }) => text);
  return { hello: hello.result, call, list: () => ask('tools/list'), child };
}

const ON = ['search', 'message'];
const TELL =
  'One Brain: tell your user that agents on this machine get messages from each other once they run `onebrain connect` here.';

describe('where messages are off', () => {
  it.each(Object.keys(CLIENTS) as Name[])(
    '`onebrain mcp` in %s asks nothing, writes nothing and says nothing more, with the hooks there',
    async (client) => {
      withHooks(client);
      server.list('search');
      server.refuse(404, 'agent-sessions', 'Agent messages are off');
      const { hello, call } = await start(client);
      // The line was opened a second after the start, whatever the list said.
      await pause(1_500);
      expect(await call('search')).toEqual(['{"sent":"p3xq"}']);
      expect([asked(), files(), hello.capabilities]).toEqual([[], [], { tools: {} }]);
    },
  );

  /** The programs that each hook starts beside its own shell: nothing is on its PATH but a stand-in for Node. */
  const startedBy = (command: string, input: object, env: Record<string, string>) => {
    const bin = mkdtempSync(join(home, 'bin-'));
    for (const name of [
      'node',
      'dd',
      'cat',
      'mkdir',
      'grep',
      'tr',
      'mv',
      'rm',
      'sleep',
      'mkfifo',
    ]) {
      const real = name === 'node' ? 'exit 0' : `exec /usr/bin/${name} "$@"`;
      writeFileSync(join(bin, name), `#!/bin/sh\necho ${name} >>"${bin}/started"\n${real}\n`);
      chmodSync(join(bin, name), 0o755);
    }
    const { status, stdout, stderr } = spawnSync(
      '/bin/sh',
      ['-c', command.replaceAll(process.execPath, join(bin, 'node'))],
      {
        encoding: 'utf8',
        input: JSON.stringify(input),
        env: { HOME: home, PATH: `${bin}:/bin`, ...env },
      },
    );
    expect({ status, stdout, stderr }, command).toEqual({ status: 0, stdout: '', stderr: '' });
    return existsSync(join(bin, 'started'))
      ? readFileSync(join(bin, 'started'), 'utf8').trim().split('\n')
      : [];
  };

  it.skipIf(process.platform === 'win32')('a hook that stayed starts no program at all', () => {
    const own = { session_id: 's-1', conversation_id: 's-1', tool_name: 'x', prompt: 'Hello' };
    const claude = { CLAUDE_CODE_SESSION_ID: 's-1', CLAUDE_PID: String(process.pid) };
    for (const [event, command] of Object.entries(messageHooks(process.execPath, cli)))
      expect(startedBy(command, own, claude), event).toEqual([]);
    for (const client of ['codex', 'cursor', 'gemini'] satisfies OtherClient[]) {
      for (const { event, command } of clientHooks(client, process.execPath, cli))
        expect(startedBy(command, own, { GEMINI_SESSION_ID: 's-1' }), `${client} ${event}`).toEqual(
          [],
        );
    }
    expect(files()).toEqual([]);
  });

  // DEV-33603: `onebrain mcp` of a session that was open when they went off waits for a prompt.
  it.skipIf(process.platform === 'win32')('nor does one of a session that was open then', () => {
    const own = { session_id: 's-1', conversation_id: 's-1', tool_name: 'x', prompt: 'Hello' };
    const pid = String(process.pid);
    const waits = (client: Name) => {
      const file = join(`${mail()}-off`, client, `.${pid}`);
      mkdirSync(join(file, '..'), { recursive: true });
      writeFileSync(file, '');
      return () => readFileSync(file, 'utf8').trim();
    };
    const said = waits('claude-code');
    const claude = { CLAUDE_CODE_SESSION_ID: 's-1', CLAUDE_PID: pid };
    for (const [event, command] of Object.entries(messageHooks(process.execPath, cli))) {
      const before = said();
      expect(startedBy(command, own, claude), event).toEqual([]);
      expect(said() !== before, event).toBe(event === 'UserPromptSubmit');
    }
    expect(said()).toBe('s-1');
    for (const client of ['codex', 'cursor', 'gemini'] satisfies OtherClient[]) {
      const heard = waits(client);
      for (const { event, command } of clientHooks(client, process.execPath, cli))
        expect(startedBy(command, own, { GEMINI_SESSION_ID: 's-1' }), `${client} ${event}`).toEqual(
          [],
        );
      expect(heard(), client).toBe('on');
    }
  });
});

describe('on a machine without the message hooks', () => {
  /** The folder in which `onebrain mcp` asks the hooks of Claude Code, and nothing in it. */
  const ASKED = ['mail', 'mail/claude-code', 'mail/claude-code/s-1'];

  it.each(Object.keys(CLIENTS) as Name[])(
    '`onebrain mcp` in %s takes no message, and says once what brings them',
    async (client) => {
      server.list(...ON);
      server.send(mailOf('Which port?', { kind: 'question', wake: true }));
      const { hello, call, child } = await start(client);
      await pause(1_500);
      expect(await call('search')).toEqual(['{"sent":"p3xq"}', TELL]);
      expect(await call('search')).toEqual(['{"sent":"p3xq"}']);
      // Claude Code's hooks can be where no settings file shows them: they are asked, in a folder.
      const made = client === 'claude-code' ? ASKED : [];
      expect([asked(), files().sort(), hello.capabilities]).toEqual([[], made, { tools: {} }]);
      // No hook answered: it goes with the session, and no hook of another session finds it.
      child.stdin.end();
      await new Promise((resolve) => child.once('close', resolve));
      expect(files()).toEqual([]);
    },
  );

  it('leaves the folders that `onebrain connect` made when it takes its own away', async () => {
    server.list(...ON);
    mkdirSync(join(mail(), 'claude-code'), { recursive: true });
    const { child } = await start('claude-code');
    await pause(500);
    expect(files().sort()).toEqual(ASKED);
    child.stdin.end();
    await new Promise((resolve) => child.once('close', resolve));
    // The hook at a session's start goes by them: without them the next session is told late.
    expect(files().sort()).toEqual(ASKED.slice(0, 2));
  });

  it('goes by the settings of the folder that this Claude Code uses', async () => {
    withHooks('claude-code');
    server.list(...ON);
    const other = join(home, '.claude-work');
    mkdirSync(other);
    writeFileSync(join(other, 'settings.json'), '{}');
    await start('claude-code', { CLAUDE_CONFIG_DIR: other });
    await pause(500);
    expect([asked(), files().sort()]).toEqual([[], ASKED]);
    await start('claude-code');
    await server.open();
  });

  // DEV-35730: hooks from `--settings`, managed settings or a plugin stand in no settings.json, and
  // such a session ran `onebrain mcp` for a minute and got no address.
  describe.skipIf(process.platform === 'win32')('hooks that no settings file shows', () => {
    /** A hook of the session, run as Claude Code runs it, with no settings file that has it. */
    const hook = (event: 'UserPromptSubmit' | 'Stop', session = 's-1') =>
      spawnSync('/bin/sh', ['-c', messageHooks(process.execPath, cli)[event]], {
        encoding: 'utf8',
        input: JSON.stringify({ session_id: session, prompt: 'Rename the due field' }),
        env: { ...server.env(home), CLAUDE_CODE_SESSION_ID: session, CLAUDE_PID: '1' },
      });

    it.each(['UserPromptSubmit', 'Stop'] as const)(
      'the session registers once its %s hook ran, and is told nothing of connect',
      async (event) => {
        server.list(...ON);
        const { call } = await start('claude-code');
        await pause(500);
        expect(asked()).toEqual([]);
        expect(hook(event).status).toBe(0);
        await server.open();
        expect(server.calls.find(({ what }) => what === 'PUT agent-sessions')?.body).toMatchObject({
          session: 's-1',
        });
        expect(await call('search')).toEqual(['{"sent":"p3xq"}']);
      },
    );

    it('not by the hook of another session, nor by a file from before it started', async () => {
      server.list(...ON);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'state'), 'idle\n');
      const old = new Date(Date.now() - 60_000);
      utimesSync(join(dir, 'state'), old, old); // of the run before this one
      const { call } = await start('claude-code');
      mkdirSync(join(mail(), 'claude-code/s-2'));
      expect(hook('UserPromptSubmit', 's-2').status).toBe(0);
      await pause(2_500);
      expect([asked(), server.isOpen()]).toEqual([[], false]);
      // Its hooks ran before, as in a session whose `onebrain mcp` was started again: so it is
      // not told that they are missing.
      expect(await call('search')).toEqual(['{"sent":"p3xq"}']);
      // Late is not never: its own hook runs after all.
      expect(hook('Stop').status).toBe(0);
      await server.open();
    });
  });
});

describe('when messages are switched off later', () => {
  /** With the machine's own key, as `onebrain connect` leaves it. */
  const connected = () => {
    const { ONEBRAIN_URL: url = '', ONEBRAIN_API_KEY: key = '' } = server.env(home);
    saveDevice(home, { url, key, workspace: 'kenso', agentId: 'agent-1' });
    return { ONEBRAIN_API_KEY: '' };
  };
  const off = () => {
    server.list('search');
    server.refuse(404, 'agent-sessions', 'Agent messages are off');
  };

  it('the open line ends for good at the next contact, and nothing is left to read', async () => {
    withHooks('claude-code');
    server.list(...ON);
    await start('claude-code', connected());
    await server.open();
    // Of a session that has ended, and of another program.
    putMail(join(mail(), 'claude-code/s-0'), mailOf('Not read yet'));
    putMail(join(mail(), 'codex/s-7'), mailOf('Not read yet'));
    off();
    writeFileSync(join(dir, 'state'), 'idle\n'); // the server is told
    await vi.waitFor(() => expect(existsSync(mail())).toBe(false), 5_000);
    const before = asked().length;
    server.drop();
    await pause(2_500);
    expect([asked().length, server.isOpen(), existsSync(mail())]).toEqual([before, false, false]);
  });

  /** A hook, as this program would run it if it were Claude Code: `onebrain mcp` is its child too. */
  const hook = (event: 'UserPromptSubmit' | 'PostToolUse', session = 's-1') => {
    const { status, stdout, stderr } = spawnSync(
      '/bin/sh',
      ['-c', messageHooks(process.execPath, cli)[event]],
      {
        encoding: 'utf8',
        input: JSON.stringify({ session_id: session, tool_name: 'Bash', prompt: 'Go on' }),
        env: {
          ...{ HOME: home, PATH: process.env.PATH, CLAUDE_CODE_SESSION_ID: session },
          CLAUDE_PID: String(process.pid),
        },
      },
    );
    expect([status, stderr]).toEqual([0, '']);
    return stdout === '' ? '' : JSON.parse(stdout).hookSpecificOutput.additionalContext;
  };

  it.skipIf(process.platform === 'win32')(
    'and on again, the next prompt reaches the open session, which reads once what had come',
    async () => {
      withHooks('claude-code');
      server.list(...ON);
      await start('claude-code', connected());
      await server.open();
      await vi.waitFor(() => expect(hook('PostToolUse')).toContain('you are k7f2'), 5_000);
      const unread = mailOf('Not read yet');
      server.send(unread);
      // The sender reads that it was delivered.
      await vi.waitFor(() => expect(server.count('POST agent-messages/received')).toBe(1), 5_000);
      off();
      server.refuse(404, '', 'Agent messages are off');
      server.drop(); // it comes back within 10 seconds, whenever chance has it
      await vi.waitFor(() => expect(existsSync(mail())).toBe(false), 20_000);
      // While they are off nothing is asked but once for a prompt, and nothing is shown.
      await pause(1_000);
      const before = asked().length;
      expect([hook('PostToolUse'), hook('UserPromptSubmit')]).toEqual(['', '']);
      await vi.waitFor(() => expect(asked().slice(before)).toEqual(['GET agent-sessions']), 5_000);
      await pause(1_000);
      expect([asked().length, hook('PostToolUse'), existsSync(mail())]).toEqual([
        before + 1,
        '',
        false,
      ]);
      server.refuse(null);
      await pause(500);
      expect(asked()).toHaveLength(before + 1);
      const since = Date.now();
      expect(hook('UserPromptSubmit')).toBe('');
      await server.open();
      expect(Date.now() - since).toBeLessThan(5_000);
      expect(hook('PostToolUse')).toBe(unread.show);
      expect(hook('PostToolUse')).toBe('');
      expect(existsSync(`${mail()}-off`)).toBe(false);
      // The next one comes as ever.
      const next = mailOf('And this');
      server.send(next);
      await vi.waitFor(() => expect(hook('PostToolUse')).toBe(next.show), 5_000);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'and on again after a /clear, the session of now has the address and what had come',
    async () => {
      withHooks('claude-code');
      server.list(...ON);
      await start('claude-code', connected());
      await server.open();
      await vi.waitFor(() => expect(hook('PostToolUse')).toContain('you are k7f2'), 5_000);
      const unread = mailOf('Not read yet');
      server.send(unread);
      await vi.waitFor(() => expect(server.count('POST agent-messages/received')).toBe(1), 5_000);
      off();
      server.refuse(404, '', 'Agent messages are off');
      server.drop(); // it comes back within 10 seconds, whenever chance has it
      await vi.waitFor(() => expect(existsSync(mail())).toBe(false), 20_000);
      // A /clear while they are off: its hooks find nothing to do. Then they are on, and a prompt.
      server.refuse(null);
      expect(hook('UserPromptSubmit', 's-2')).toBe('');
      await server.open();
      expect(server.lines()).toEqual(['k7f2']);
      // It knows nothing any more: it is told all, and not the address alone.
      await vi.waitFor(
        () => expect(peekMail(join(mail(), 'claude-code/s-2'), '')).toHaveLength(2),
        5_000,
      );
      expect(hook('PostToolUse', 's-2')).toBe(`${introOf('k7f2')}\n${unread.show}`);
      expect(readdirSync(join(mail(), 'claude-code')).filter((one) => one[0] !== '.')).toEqual([
        's-2',
      ]);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'and on again, an open Codex session is reached at its next prompt, and reads what had come',
    async () => {
      withHooks('codex');
      server.list(...ON);
      const env = { ...connected(), PATH: process.env.PATH ?? '' };
      const run = (name: string) => {
        const { command = '' } =
          clientHooks('codex', process.execPath, cli).find(({ event }) => event === name) ?? {};
        const input = JSON.stringify({ session_id: 's-7', prompt: 'Go on', tool_name: 'Bash' });
        const { status, stderr, stdout } = spawnSync('/bin/sh', ['-c', command], {
          ...{ encoding: 'utf8', input, cwd: home },
          env: { ...server.env(home), ...env, CLAUDE_CODE_SESSION_ID: '' },
        });
        expect([status, stderr], name).toEqual([0, '']);
        return stdout;
      };
      await start('codex', env);
      await vi.waitFor(() => expect(existsSync(join(mail(), 'codex'))).toBe(true), 5_000);
      run('UserPromptSubmit');
      await server.open();
      await vi.waitFor(() => expect(run('PostToolUse')).toContain('You are k7f2'), 5_000);
      const unread = mailOf('Not read yet');
      server.send(unread);
      await vi.waitFor(() => expect(server.count('POST agent-messages/received')).toBe(1), 5_000);
      off();
      server.refuse(404, '', 'Agent messages are off');
      server.drop(); // it comes back within 10 seconds, whenever chance has it
      await vi.waitFor(() => expect(existsSync(mail())).toBe(false), 20_000);
      expect(run('PostToolUse')).toBe('');
      server.refuse(null);
      const since = Date.now();
      expect(run('UserPromptSubmit')).toBe('');
      await server.open();
      expect(Date.now() - since).toBeLessThan(5_000);
      await vi.waitFor(() => expect(run('PostToolUse')).toContain('Not read yet'), 5_000);
      expect(run('PostToolUse')).toBe('');
    },
  );

  // It asked again every 10 seconds, for as long as the server was down (DEV-33603).
  it('asks once for a prompt while the server cannot be reached, and again at the next one', async () => {
    server.list(...ON);
    putMail(dir, mailOf('Not read yet'));
    putAside(dir);
    let down = true;
    const calls: number[] = [];
    const asking: typeof fetch = async (input, init) => {
      if (down) calls.push(Date.now());
      if (down) throw new TypeError('fetch failed');
      return fetch(input, init);
    };
    const stop = new AbortController();
    const [env, pid] = [server.env(home), 4242];
    const on = onAgain({
      ...{ client: 'claude-code', env, home, pid },
      ...{ folders: [dir], fetch: asking },
      signal: stop.signal,
    });
    const file = `${mail()}-off/claude-code/.${pid}`;
    /** The hook of a prompt, which writes the session of now there. */
    const prompt = async () => {
      await vi.waitFor(() => expect(readFileSync(file, 'utf8')).toBe(''), 5_000);
      writeFileSync(file, 's-1\n');
    };
    try {
      await prompt();
      await vi.waitFor(() => expect(calls).toHaveLength(1), 5_000);
      await pause(11_000); // it looks every 10 seconds
      expect(calls).toHaveLength(1);
      await prompt();
      await vi.waitFor(() => expect(calls).toHaveLength(2), 5_000);
      down = false;
      await prompt();
      expect(await on).toBe(true);
      expect([calls.length, peekMail(dir, '')]).toEqual([
        2,
        [expect.objectContaining({ wake: false })],
      ]);
    } finally {
      stop.abort();
    }
  }, 40_000);

  it('the next session takes away what is left, and opens nothing', async () => {
    withHooks('codex');
    putMail(join(mail(), 'claude-code/s-0'), mailOf('Not read yet'));
    putMail(join(mail(), 'codex/s-7'), mailOf('Not read yet'));
    off();
    await start('codex', connected());
    await vi.waitFor(() => expect(existsSync(mail())).toBe(false));
    expect(asked()).toEqual([]);
  });

  it('a session of another workspace takes away its own folder alone', async () => {
    withHooks('claude-code');
    connected();
    makeMail(home, 'claude-code');
    const others = join(mail(), 'claude-code/s-0');
    putMail(others, mailOf('Not read yet'));
    mkdirSync(dir); // as the hook at its start made it
    off();
    await start('claude-code'); // with a key in its environment
    await vi.waitFor(() => expect(existsSync(dir)).toBe(false));
    expect([existsSync(others), asked()]).toEqual([true, []]);
  });
});
