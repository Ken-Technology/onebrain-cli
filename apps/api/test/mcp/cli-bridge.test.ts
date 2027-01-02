// `onebrain mcp` against the real API: the process a harness starts, with this machine's sign-in.
// Here, not in apps/cli/test: the CLI's tests may not import this app.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { clients } from '../../../cli/src/agents/index.ts';
import { INSTRUCTIONS } from '../../src/mcp/server.ts';
import { repoRoot, rest, type Stack, startStack } from '../acceptance/helpers.ts';

type Answer = {
  id: number;
  result?: Record<string, unknown> & { content?: { text: string }[]; tools?: { name: string }[] };
  error?: { code: number; message: string };
};

let stack: Stack;
let token = '';

beforeAll(async () => {
  stack = await startStack();
  await stack.bootstrap('Kenso', 'admin@test', 'kenso');
  token = await stack.token('admin@test');
});
afterAll(() => stack?.stop());

/** Starts `onebrain mcp` as a harness does: a pipe on stdin and one on stdout. */
function startBridge(
  bearer: string,
  home = mkdtempSync(join(tmpdir(), 'onebrain-bridge-')),
  env: Record<string, string> = {},
) {
  const child = spawn(process.execPath, [join(repoRoot, 'apps/cli/src/index.ts'), 'mcp'], {
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: home,
      ONEBRAIN_URL: stack.url,
      ONEBRAIN_TOKEN: bearer,
      ...env,
    },
  });
  const waiting = new Map<number, (answer: Answer) => void>();
  const answers: Answer[] = [];
  let out = '';
  let err = '';
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    out += chunk;
    const lines = out.split('\n');
    out = lines.pop() ?? '';
    for (const line of lines) {
      const answer = JSON.parse(line) as Answer; // anything but JSON on stdout fails the test
      answers.push(answer);
      waiting.get(answer.id)?.(answer);
    }
  });
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
    err += chunk;
  });
  const closed = new Promise<number | null>((resolve) => child.on('close', resolve));
  let last = 0;
  const write = (message: object) =>
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  return {
    home,
    answers,
    stderr: () => err,
    notify: (method: string) => write({ method }),
    ask: (method: string, params: object = {}) => {
      const id = ++last;
      const answer = new Promise<Answer>((resolve) => waiting.set(id, resolve));
      write({ id, method, params });
      return answer;
    },
    end: async () => {
      child.stdin.end();
      const code = await closed;
      return { code, rest: out };
    },
  };
}

const HELLO = {
  protocolVersion: '2025-11-25',
  capabilities: {},
  clientInfo: { name: 'test', version: '0' },
};
const payload = (answer: Answer) => JSON.parse(answer.result?.content?.[0]?.text ?? 'null');

it('gives a harness initialize, tools/list, remember and search over stdin and stdout', async () => {
  const bridge = startBridge(token);
  const hello = await bridge.ask('initialize', HELLO);
  expect(hello.result).toMatchObject({
    protocolVersion: '2025-11-25',
    serverInfo: { name: 'onebrain' },
    instructions: INSTRUCTIONS,
  });
  bridge.notify('notifications/initialized'); // the API answers 202 with the body `null`

  const listed = await bridge.ask('tools/list');
  const names = listed.result?.tools?.map((tool) => tool.name);
  expect(names).toEqual(expect.arrayContaining(['search', 'read', 'list', 'remember', 'forget']));
  expect(names).not.toContain('write'); // a call by name still works, but it is not listed

  const text = 'The Zürich office renews its lease in April';
  const saved = await bridge.ask('tools/call', { name: 'remember', arguments: { text } });
  expect(saved.error).toBeUndefined();
  expect(saved.result?.isError).not.toBe(true);
  await stack.runQueue('chunk');
  const found = await bridge.ask('tools/call', {
    name: 'search',
    arguments: { query: 'Zürich office lease' },
  });
  expect(found.result?.isError).not.toBe(true);
  expect(JSON.stringify(payload(found))).toContain(text);

  expect(await bridge.end()).toEqual({ code: 0, rest: '' });
  expect(bridge.answers).toHaveLength(4); // one for each request, none for the notification
  expect(bridge.stderr()).toBe('');
  // The copy for a session that starts offline: what the server says of itself, never content.
  const copy = readFileSync(join(bridge.home, '.config/onebrain/mcp-tools.json'), 'utf8');
  expect(JSON.parse(copy)).toEqual({ initialize: hello.result, tools: listed.result?.tools });
  expect(copy).not.toContain('Zürich');
});

// DEV-35730: it said "Ask the person to run: onebrain connect", which every session of such a
// machine passed on to its person as a task. `onebrain status` tells the person.
it('gives the agent no tool and no task for a person when the API refuses its sign-in', async () => {
  const bridge = startBridge('not-a-token');
  const refused = await bridge.ask('tools/list');
  expect([refused.error, refused.result?.tools]).toEqual([undefined, []]);
  const called = await bridge.ask('tools/call', { name: 'search', arguments: { query: 'x' } });
  expect(called.error?.message).toBe(
    'One Brain is not connected on this machine, so this call did nothing. Go on without it.',
  );
  expect(await bridge.end()).toEqual({ code: 0, rest: '' });
  expect(bridge.stderr()).toBe('onebrain mcp: http_401\n'.repeat(2));
});

// DEV-33603: a machine that was connected before there were message hooks has the server in its
// settings, and nothing there that shows a message. The second one ran `onebrain connect` since.
it.skipIf(process.platform === 'win32').each([false, true])(
  'takes messages only where a hook can show them, and else its sender hears it. With hooks: %s',
  async (hooked) => {
    const admin = rest(stack, token);
    expect((await admin.patch('/v1/workspaces/kenso', { agentMessages: true })).status).toBe(200);
    const made = await admin.post('agents', { name: `laptop-${hooked}`, owner: 'admin@test' });
    const { key } = (await admin.post(`agents/${made.body.id}/keys`, {})).body;
    const machine = rest(stack, key);
    const session = `s-${hooked}`;
    const card = async (input: object) =>
      (await machine.put('agent-sessions', { harness: 'claude-code', ...input })).body.address;
    const sender = await card({ session: `sender-${hooked}`, state: 'working' });
    // It is known from a day before.
    const address = await card({ session, state: 'ended' });

    const home = mkdtempSync(join(tmpdir(), 'onebrain-bridge-'));
    const cli = join(repoRoot, 'apps/cli/src/index.ts');
    mkdirSync(join(home, '.claude'));
    if (hooked) clients['claude-code'].installMessageHooks?.(home, process.execPath, cli);
    const env = { ONEBRAIN_TOKEN: '', ONEBRAIN_API_KEY: key, CLAUDE_CODE_SESSION_ID: session };
    const bridge = startBridge('', home, env);
    await bridge.ask('initialize', HELLO);
    const { result } = await bridge.ask('tools/list');
    expect(result?.tools?.map(({ name }) => name)).toContain('message');
    // DEV-35730: beside the hooks every message is shown, so the tool is listed without `take`,
    // which the server refuses there. Without them it stays as the server lists it.
    const tool = result?.tools?.find(({ name }) => name === 'message') as
      | { inputSchema?: { properties?: object } }
      | undefined;
    const takes = Object.keys(tool?.inputSchema?.properties ?? {});
    expect(takes).toEqual(expect.arrayContaining(['find', 'to', 'text', 'reply_to']));
    expect(takes.includes('take')).toBe(!hooked);

    const state = async () =>
      (await stack.adminSql`select state from agent_sessions where address = ${address}`)[0]?.state;
    const comes = vi.waitUntil(async () => (await state()) === 'working', { timeout: 5_000 });
    expect(await comes.catch(() => false)).toBe(hooked);
    const { status, body } = await machine.post('agent-messages', {
      ...{ from: sender, to: address },
      text: 'Which port?',
    });
    const mail = join(home, '.config/onebrain/mail');
    if (hooked) {
      expect(status).toBe(201);
      const [{ id }] = body.data;
      await vi.waitFor(async () => {
        const [row] = await stack.adminSql`select state from agent_messages where id = ${id}`;
        expect(row?.state).toBe('delivered');
      }, 10_000);
      expect(existsSync(join(mail, 'claude-code', session, 'new'))).toBe(true);
    } else {
      expect([status, body.error?.message]).toEqual([409, `${address} has ended`]);
      // The hooks may be where no settings file shows them: they are asked, in an empty folder.
      expect(readdirSync(join(mail, 'claude-code'))).toEqual([session]);
      expect(readdirSync(join(mail, 'claude-code', session))).toEqual([]);
      // It says what is missing, once.
      const read = async () =>
        (await bridge.ask('tools/call', { name: 'list', arguments: {} })).result?.content?.map(
          ({ text }) => text.startsWith('One Brain: tell your user'),
        );
      expect([await read(), await read()]).toEqual([[false, true], [false]]);
    }
    expect((await bridge.end()).code).toBe(0);
    if (!hooked) expect(existsSync(mail)).toBe(false); // none answered: it goes with the session
  },
  30_000,
);
