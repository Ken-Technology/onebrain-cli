// DEV-33728: messages in the real Codex, against a made-up model: `codex exec`, and two terminals on
// the background server that all windows share, with the server and the hooks as the adapter writes
// them, in a home of its own. It signs in nowhere, and nothing goes to OpenAI. Skipped where no codex
// is on the PATH, as in CI; the terminals need tmux too.
import { spawn, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { zstdDecompressSync } from 'node:zlib';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { codex } from '../src/agents/codex.ts';
import { makeMail } from '../src/messages/mail.ts';
import {
  answerOf,
  type MessagesServer,
  mailOf,
  messagesHome,
  messagesServer,
} from './messages-server.ts';

const cli = fileURLToPath(new URL('../src/index.ts', import.meta.url));
const installed =
  process.platform !== 'win32' &&
  spawnSync('codex', ['--version'], { stdio: 'ignore' }).status === 0;
const hasTmux = spawnSync('tmux', ['-V'], { stdio: 'ignore' }).status === 0;

type Item = Record<string, unknown> & { type?: string };
const calls = (name: string, args: object, more: object = {}): Item => ({
  type: 'function_call',
  id: `f-${name}`,
  call_id: `c-${name}`,
  name,
  arguments: JSON.stringify(args),
  ...more,
});
const says = (text: string): Item => ({
  type: 'message',
  id: 'm1',
  role: 'assistant',
  content: [{ type: 'output_text', text }],
});

/** A model that answers each request with what `next` makes of its input. */
async function madeUpModel(next: (input: Item[]) => Promise<Item>) {
  const inputs: Item[][] = [];
  const bodyOf = async (req: IncomingMessage) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const bytes = Buffer.concat(chunks);
    const plain = req.headers['content-encoding'] === 'zstd' ? zstdDecompressSync(bytes) : bytes;
    return JSON.parse(plain.toString()) as { input: Item[] };
  };
  const server = createServer(async (req, res) => {
    if (req.method === 'GET') return res.end('{"models":[],"data":[]}');
    const { input } = await bodyOf(req);
    inputs.push(input);
    const item = await next(input);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const usage = { input_tokens: 1, output_tokens: 1, total_tokens: 2 };
    for (const [type, data] of Object.entries({
      'response.created': { response: { id: 'r1' } },
      'response.output_item.done': { output_index: 0, item },
      'response.completed': { response: { id: 'r1', usage } },
    })) {
      res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    }
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    inputs,
    url: `http://127.0.0.1:${port}/v1`,
    stop: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

let server: MessagesServer;
let home: string;
let codexHome: string;
/** The address of each session by its id: k7f2, but where a test gives them. */
let addresses: Record<string, string>;
beforeEach(async () => {
  addresses = {};
  server = await messagesServer(addresses);
  ({ home } = messagesHome());
  codexHome = join(home, 'codex-home');
});
afterEach(() => server.stop());

/**
 * Codex's settings: the server and the hooks as the adapter writes them, the made-up model, and `more`.
 * With the folder that onebrain connect makes: without it the first answer lets Codex keep the list of
 * tools, and the second terminal has no `onebrain mcp` of its own.
 */
function configure(url: string, more: string[] = []) {
  const env = { CODEX_HOME: codexHome };
  const file = codex.registerStdioMcp(
    home,
    { name: 'onebrain', command: process.execPath, args: [cli, 'mcp'] },
    env,
  );
  expect(codex.installMessageHooks?.(home, process.execPath, cli, env)).toBeTruthy();
  makeMail(home, 'codex');
  const { HOME, ONEBRAIN_URL, ONEBRAIN_API_KEY } = server.env(home);
  const table = (values: object) =>
    Object.entries(values).map(([key, value]) => `${key} = ${JSON.stringify(value)}`);
  const lines = [
    'model = "gpt-5.5"',
    'model_provider = "fake"',
    'approval_policy = "never"',
    'sandbox_mode = "danger-full-access"',
    'check_for_update_on_startup = false',
    'thread_unload_delay_secs = 1', // else a chat stays for minutes after its terminal closed
    // It fetches them from GitHub, also after its end.
    ...['[features]', 'plugins = false'],
    ...more,
    '[model_providers.fake]',
    ...table({ name: 'fake', base_url: url, wire_api: 'responses' }),
    readFileSync(file, 'utf8'),
    '[mcp_servers.onebrain.env]',
    ...table({ HOME, ONEBRAIN_URL, ONEBRAIN_API_KEY }),
  ];
  writeFileSync(file, `${lines.join('\n')}\n`);
}

/** All that Codex gets of this process's environment. */
const envOf = () => {
  const { PATH, TMPDIR } = process.env;
  return { PATH, TMPDIR, HOME: home, CODEX_HOME: codexHome, SHELL: '/bin/sh' };
};
/** `codex exec` in a folder of its own, to its end. */
async function run(prompt: string) {
  const cwd = mkdtempSync(join(tmpdir(), 'onebrain-codex-'));
  mkdirSync(codexHome, { recursive: true });
  const args = ['exec', '--dangerously-bypass-hook-trust', '--skip-git-repo-check', prompt];
  const child = spawn('codex', args, {
    cwd,
    env: envOf(),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  for (const stream of [child.stdout, child.stderr]) {
    stream.on('data', (chunk) => {
      out += chunk;
    });
  }
  const code = await new Promise<number | null>((resolve) => child.on('close', resolve));
  return { code, out };
}

it.skipIf(!installed)(
  'Codex shows a message after a tool call, says who asks, and waits for the answer',
  { timeout: 90_000 },
  async () => {
    const note = mailOf('The field is dueAt now.');
    const answer = answerOf('4hzk', 'Port 9090');
    const model = await madeUpModel(async (input) => {
      const step = input.filter(({ type }) => type === 'function_call_output').length;
      if (step === 0) {
        await server.open();
        server.send(note);
        // It is in the folder once the server hears that it arrived.
        await expect.poll(() => server.count('POST agent-messages/received')).toBe(1);
        return calls('exec_command', { cmd: 'echo hi' });
      }
      if (step === 1) {
        const question = { to: 'p3xq', text: 'Which port?', needs_reply: true };
        return calls('message', question, { namespace: 'mcp__onebrain' });
      }
      if (!JSON.stringify(input).includes('Port 9090')) {
        setTimeout(() => server.send(answer), 1_000);
      }
      return says('done');
    });
    try {
      configure(model.url);
      const { code, out } = await run('Look at the notes');
      expect(code, out).toBe(0);
      const seen = model.inputs.map((input) => JSON.stringify(input));
      expect(seen, out).toHaveLength(4);
      const times = (text = '', words: string) => text.split(words).length - 1;
      expect([0, 1, 2, 3].map((i) => times(seen[i], 'The field is dueAt now.'))).toEqual([
        0, 1, 1, 1,
      ]);
      expect([0, 1, 2, 3].map((i) => times(seen[i], 'You are k7f2.'))).toEqual([0, 1, 1, 1]);
      expect([0, 1, 2, 3].map((i) => times(seen[i], 'Port 9090'))).toEqual([0, 0, 0, 1]);
      // At the end of a turn it comes as a message of the user, so its words say that it is none.
      const last = JSON.stringify(model.inputs[3]?.findLast(({ role }) => role === 'user'));
      expect(last).toMatch(
        /<hook_prompt .*>One Brain: your user did not type this\..*&lt;onebrain-message from=/,
      );

      const sent = server.bodies('POST /mcp').filter(({ method }) => method === 'tools/call');
      expect(sent).toMatchObject([
        { params: { name: 'message', arguments: { from: 'k7f2', text: 'Which port?' } } },
      ]);
      const sessions = server.bodies('PUT agent-sessions');
      expect(sessions[0]).toMatchObject({ harness: 'codex' });
      expect(sessions.some(({ task }) => task === 'Look at the notes')).toBe(true);
      expect(sessions.at(-1)).toMatchObject({ state: 'ended' });
      const folders = readdirSync(join(home, '.config/onebrain/mail/codex'));
      expect(folders).toEqual([sessions[0]?.session]);
    } finally {
      await model.stop();
    }
  },
);

/** Terminals of a tmux server of this test's own, each with Codex in it as a person starts it. */
function terminals(cwd: string) {
  const socket = join(home, 'tmux');
  const tmux = (...args: string[]) =>
    spawnSync('tmux', ['-S', socket, '-f', '/dev/null', ...args], {
      env: envOf(),
      encoding: 'utf8',
    }).stdout ?? '';
  const see = (name: string) => tmux('capture-pane', '-p', '-S', '-100', '-t', name);
  const has = (name: string, words: string) =>
    vi
      .waitUntil(() => see(name).includes(words), { timeout: 20_000, interval: 100 })
      .catch(() => {
        throw new Error(`No "${words}" in:\n${see(name)}`);
      });
  const key = (name: string, ...keys: string[]) => tmux('send-keys', '-t', name, ...keys);
  return {
    has,
    open: async (name: string, env: Record<string, string> = {}) => {
      const own = Object.entries({ TERM: 'xterm-256color', ...env }).flatMap(([k, value]) => [
        '-e',
        `${k}=${value}`,
      ]);
      tmux('new-session', '-d', '-s', name, '-x', '150', '-y', '50', '-c', cwd, ...own, 'codex');
      await vi.waitUntil(() => /Hooks need review|GPT-5/.test(see(name)), { timeout: 30_000 });
      if (!see(name).includes('Hooks need review')) return;
      key(name, '2'); // Trust all and continue
      await new Promise((resolve) => setTimeout(resolve, 300));
      key(name, 'Enter');
      await has(name, 'GPT-5');
    },
    say: async (name: string, words: string) => {
      // Until it takes keys, right after its start, what is typed is lost.
      await vi.waitUntil(
        async () => {
          if (see(name).includes(words)) return true;
          key(name, '-l', words);
          await new Promise((resolve) => setTimeout(resolve, 700));
          return see(name).includes(words);
        },
        { timeout: 20_000 },
      );
      key(name, 'Enter');
    },
    close: (name: string) => tmux('kill-session', '-t', name),
    end: () => tmux('kill-server'),
  };
}

it.skipIf(!installed || !hasTmux)(
  'Codex in two terminals: nobody is above either, and the one left open keeps its line',
  { timeout: 120_000 },
  async () => {
    const names = ['k7f2', 'm3qa'];
    server.onRegistered(() => {
      const session = String(server.bodies('PUT agent-sessions').at(-1)?.session);
      addresses[session] ??= names.shift() ?? 'zzzz';
    });
    const model = await madeUpModel(async () => says('It is done'));
    const cwd = join(home, 'work');
    for (const dir of [cwd, codexHome]) mkdirSync(dir, { recursive: true });
    const tty = terminals(cwd);
    try {
      configure(model.url, [
        // Else a window asks about a newer model first, and whether it may work in this folder.
        ...['[notice.model_migrations]', '"gpt-5.5" = "gpt-6-sol"'],
        ...[`[projects.${JSON.stringify(cwd)}]`, 'trust_level = "trusted"'],
      ]);
      // The background server has the environment of the first one, and so do the hooks of all.
      await tty.open('first', { ONEBRAIN_PARENT: 'p3xq' });
      await tty.say('first', 'Hello from the first');
      await tty.has('first', 'It is done');
      await tty.open('second');
      await tty.say('second', 'Hello from the second');
      await tty.has('second', 'It is done');
      await server.open(2);
      const mail = join(home, '.config/onebrain/mail/codex');
      const owners = readdirSync(mail).map((session) =>
        readFileSync(join(mail, session, 'owner'), 'utf8').split('\n'),
      );
      expect(owners.map((lines) => lines[4])).toEqual(['many', 'many']); // else it had no such server
      const sessions = server.bodies('PUT agent-sessions');
      expect(sessions.map(({ parent }) => parent ?? null)).toEqual(sessions.map(() => null));

      tty.close('first');
      const [first, second] = ['k7f2', 'm3qa'].map((address) =>
        Object.keys(addresses).find((session) => addresses[session] === address),
      );
      const last = (session = '') =>
        server.bodies('PUT agent-sessions').findLast((body) => body.session === session)?.state;
      await vi.waitUntil(() => last(first) === 'ended', { timeout: 30_000 });
      // It goes with its process, or when that looks at the folder again.
      await server.open(1, 20_000);
      expect(last(second)).not.toBe('ended');
      server.send(mailOf('The field is dueAt now.', { to: 'm3qa' }));
      await vi.waitUntil(() => existsSync(join(mail, String(second), 'new')), { timeout: 5_000 });
      await tty.say('second', 'And once more');
      await vi.waitUntil(() => JSON.stringify(model.inputs.at(-1)).includes('dueAt now'), {
        timeout: 20_000,
      });
    } finally {
      tty.end();
      spawnSync('codex', ['app-server', 'daemon', 'stop'], { env: envOf(), stdio: 'ignore' });
      // That leaves its other process, which looks for a newer Codex for ever.
      const updater = join(codexHome, 'app-server-daemon/daemon-updater.pid');
      if (existsSync(updater)) process.kill(JSON.parse(readFileSync(updater, 'utf8')).pid);
      await model.stop();
      rmSync(codexHome, { recursive: true, force: true, maxRetries: 5 }); // 400 MB: a Codex of its own
    }
  },
);
