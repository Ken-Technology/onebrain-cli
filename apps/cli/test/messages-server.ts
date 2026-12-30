import { type ChildProcess, spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, vi } from 'vitest';
import { clients } from '../src/agents/index.ts';
import { addressWords, messageHooks, startWords } from '../src/messages/hooks.ts';
import { type Mail, mailDir } from '../src/messages/mail.ts';
import { homeVars } from './helpers.ts';

/** The tool, as far as a client has to know it to call it. */
const MESSAGE_TOOL = {
  name: 'message',
  description: 'Message another AI agent',
  inputSchema: {
    type: 'object',
    properties: {
      take: { type: 'boolean' },
      to: { type: 'string' },
      text: { type: 'string' },
      needs_reply: { type: 'boolean' },
    },
  },
};

/**
 * One Brain, as far as `onebrain mcp` needs it for messages, over real HTTP. A session gets the
 * address that `addresses` has for its id, else k7f2.
 */
export async function messagesServer(addresses: Record<string, string> = {}) {
  const calls: { at: number; what: string; body: Record<string, unknown> }[] = [];
  /** The open lines, each with the address it is for. */
  const lines = new Map<ServerResponse, string>();
  /** The status every request gets instead of its answer; null for the answer, 0 for none at all. */
  let refuse: number | null = null;
  let only = '';
  let words = 'Secret';
  /** The one path that gets no answer at all. */
  let held = '';
  let toolAnswer: object | null = null;
  /** How long the question who else is at work waits for its answer. Infinity: none comes. */
  let atWorkAfter = 0;
  let tools: object[] = [MESSAGE_TOOL];
  let onReceived = () => {};
  let onRegistered: (body: Record<string, unknown>) => unknown = () => {};
  /** The sub-agents of a session by Claude Code's id of them. Each keeps its address when it comes again. */
  const subs = new Map<unknown, Set<unknown>>();
  const subsOf = (session: unknown) => {
    const own = subs.get(session) ?? new Set();
    subs.set(session, own);
    return own;
  };
  let onFile = (_path: string) => 204;
  /** Whether it notes the files in `also`, and says how many it noted. A server before DEV-33603 did not. */
  let withAlso = true;
  const waiting: Mail[] = [];
  const write = (mail: Mail) => {
    for (const [line, address] of lines) {
      if (mail.to.split('.')[0] === address)
        line.write(`event: message\nid: ${mail.id}\ndata: ${JSON.stringify(mail)}\n\n`);
    }
  };
  const server: Server = createServer(async (req, res) => {
    let text = '';
    for await (const chunk of req) text += chunk;
    const body = text === '' ? {} : JSON.parse(text);
    const json = (status: number, value: unknown) =>
      res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value));
    // Which workspace the key opens: asked once, and again after a refusal. And whose a saved login is.
    if (req.url === '/v1/me') {
      const principal = { id: 'person-1' };
      return json(200, { principal, currentWorkspace: { slug: 'kenso' }, workspaces: [] });
    }
    // Asked by onebrain connect.
    const on = tools.some((tool) => 'name' in tool && tool.name === 'message');
    if (req.url === '/v1/workspaces/kenso') return json(200, { agentMessages: on });
    const path = (req.url ?? '').replace('/v1/workspaces/kenso/', '');
    const [, lineOf = ''] = path.split('line?session=');
    calls.push({ at: Date.now(), what: `${req.method} ${path}`, body });
    if (refuse === 0 || path === held) return;
    if (refuse !== null && words === '' && (only === '' || path === only))
      return res.writeHead(refuse, { 'content-type': 'text/plain' }).end('404 Not Found');
    if (refuse !== null && (only === '' || path === only))
      return json(refuse, { error: { code: 'refused', message: words } });
    if (path === '/mcp') {
      const { id, method, params } = body;
      const { needs_reply: asks, to } = params?.arguments ?? {};
      const two = [
        { to: 'k7f2.1', id: '4hzk' },
        { to: 'k7f2.2', id: '9mwt' },
      ];
      const said = !asks
        ? { sent: 'p3xq' }
        : to === 'sub-agents'
          ? { asked: two }
          : { asked: 'p3xq', id: '4hzk' };
      if (id === undefined) return res.writeHead(202).end(); // a notification
      if (params?.arguments?.at_work !== undefined && atWorkAfter > 0) {
        if (atWorkAfter === Number.POSITIVE_INFINITY) return;
        await new Promise((resolve) => setTimeout(resolve, atWorkAfter));
      }
      const results: Record<string, object> = {
        initialize: {
          protocolVersion: params?.protocolVersion ?? '2025-11-25',
          capabilities: { tools: {} },
          serverInfo: { name: 'onebrain', version: '0' },
        },
        'tools/list': { tools },
        'tools/call': toolAnswer ?? { content: [{ type: 'text', text: JSON.stringify(said) }] },
      };
      return json(200, { jsonrpc: '2.0', id, result: results[method] ?? {} });
    }
    if (path === 'agent-sessions') {
      // Counted when it comes, and named when it is answered.
      if (body.agent) subsOf(body.session).add(body.agent);
      await onRegistered(body);
      // One that `onebrain mcp` made up, as its own was taken (line.ts), is known to nobody.
      // Codex's own ids look the same.
      const isNew = body.harness === 'claude-code' && /^[0-9a-f-]{36}$/.test(body.session);
      const own = addresses[body.session] ?? (isNew ? 'n3w3' : 'k7f2');
      if (body.agent) {
        const address = `${own}.${[...subsOf(body.session)].indexOf(body.agent) + 1}`;
        json(200, { address, orchestrator: own, intro: `You are ${address}.` });
      } else {
        const orchestrator = body.parent ?? null;
        json(200, { address: own, orchestrator, intro: `You are ${own}.` });
      }
    } else if (path === 'agent-messages/received') {
      onReceived();
      for (const id of body.ids)
        waiting.splice(0, waiting.length, ...waiting.filter((m) => m.id !== id));
      res.writeHead(204).end();
    } else if (path === 'agent-files') {
      const status = onFile(body.path as string);
      const noted = 1 + ((body.also as string[] | undefined)?.length ?? 0);
      if (status === 204) res.writeHead(204, withAlso ? { 'files-noted': noted } : {}).end();
      else json(status, { error: { code: 'refused', message: 'Secret' } });
    } else if (lineOf !== '') {
      res.writeHead(200, { 'content-type': 'text/event-stream' }).write(': open\n\n');
      lines.set(res, lineOf);
      res.on('close', () => lines.delete(res));
      for (const mail of waiting) write(mail);
    } else json(500, {});
  });
  const listen = (port: number) =>
    new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
  await listen(0);
  const { port } = server.address() as AddressInfo;
  const count = (what: string) => calls.filter((call) => call.what.startsWith(what)).length;
  return {
    calls,
    count,
    bodies: (what: string) => calls.filter((call) => call.what === what).map(({ body }) => body),
    /** On every path, or on `path` alone. Without a message the answer is no JSON of ours. */
    refuse: (status: number | null, path = '', message = 'Secret') => {
      refuse = status;
      only = path;
      words = message;
    },
    hold: (path: string) => {
      held = path;
    },
    onReceived: (run: () => void) => {
      onReceived = run;
    },
    /** Before each answer to a registration, which waits for what this answers. */
    onRegistered: (run: (body: Record<string, unknown>) => unknown) => {
      onRegistered = run;
    },
    /** The status of the answer to a file that was changed, by its path. */
    /** A server from before `also`: it notes the first file of a report, and says nothing of it. */
    withoutAlso: () => {
      withAlso = false;
    },
    onFile: (answer: (path: string) => number) => {
      onFile = answer;
    },
    /** What every tool call answers from now on. */
    answerWith: (result: object) => {
      toolAnswer = result;
    },
    /** The question who else is at work is answered after this long, in milliseconds, or never. */
    atWorkAfter: (ms: number) => {
      atWorkAfter = ms;
    },
    /** The tools it lists, by their names. The one called message is there while messages are on. */
    list: (...names: string[]) => {
      tools = names.map((name) => ({ ...MESSAGE_TOOL, name }));
    },
    /** A message that is there until it is confirmed, on the line that is open too. */
    send: (mail: Mail) => {
      waiting.push(mail);
      write(mail);
    },
    /** The same bytes on the open line, with nothing said about it being confirmed. */
    write,
    beat: () => {
      for (const line of lines.keys()) line.write(': beat\n\n');
    },
    open: (count = 1, timeout = 5_000) =>
      vi.waitUntil(() => lines.size === count, { interval: 5, timeout }),
    /** What each line that is open now is for. */
    lines: () => [...lines.values()].sort(),
    /** The address of the session that registers with this id. */
    name: (session: string, address: string) => {
      addresses[session] = address;
    },
    isOpen: () => lines.size > 0,
    drop: () => {
      for (const line of lines.keys()) line.destroy();
    },
    stop: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
    start: () => listen(port),
    /** What `onebrain mcp` finds in its environment, for the session s-1 of Claude Code. */
    env: (home: string): Record<string, string> => ({
      ...homeVars(home),
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      ONEBRAIN_URL: `http://127.0.0.1:${port}`,
      ONEBRAIN_API_KEY: ['ob', 'messages', 'test'].join('_'),
      CLAUDE_CODE_SESSION_ID: 's-1',
    }),
  };
}
export type MessagesServer = Awaited<ReturnType<typeof messagesServer>>;

/**
 * A home whose key opens the workspace kenso, with the message hooks in the settings of each client as
 * onebrain connect writes them, and the folder of the session s-1 in it. `hooked` false: without them.
 */
export function messagesHome(hooked = true) {
  const home = mkdtempSync(join(tmpdir(), 'onebrain-messages-'));
  for (const { name, installMessageHooks } of hooked ? Object.values(clients) : []) {
    mkdirSync(join(home, name === 'claude-code' ? '.claude' : `.${name}`));
    installMessageHooks?.(home, process.execPath, cli);
  }
  return { home, dir: mailDir(home, 'claude-code', 's-1') as string };
}

let count = 0;
/** A message for the session itself, a note that wakes nobody unless `more` says otherwise. */
export function mailOf(text: string, more: Partial<Mail> = {}): Mail {
  count += 1;
  return {
    id: `m-${count}`,
    to: 'k7f2',
    agent: '',
    kind: 'note',
    wake: false,
    show: `<onebrain-message from="p3xq (another agent of yours)">${text}</onebrain-message>`,
    sentAt: new Date(Date.UTC(2026, 11, 25) + count).toISOString(),
    ...more,
  };
}
export const answerOf = (ref: string, text: string) =>
  mailOf(text, {
    kind: 'answer',
    wake: true,
    show: `<onebrain-message from="p3xq (your orchestrator)" answer="${ref}">${text}</onebrain-message>`,
  });

/** The open questions of the session, or of a sub-agent: the name and whom. Each has its time, of just now. */
export function askedOf(dir: string, agent = ''): string[] {
  const file = join(dir, agent === '' ? 'asked' : `asked-${agent}`);
  if (!existsSync(file)) return [];
  const lines = readFileSync(file, 'utf8').split('\n');
  expect(lines.pop()).toBe('');
  return lines.map((line) => {
    const [, question = '', at] = /^(\S+ \S+) (\d+)$/.exec(line) ?? [];
    expect(Math.abs(Date.now() - Number(at)), line).toBeLessThan(60_000);
    return question;
  });
}

/** A repository as git leaves it, without git, which takes it for one. */
export function repository(branch: string, url = 'git@example.com:acme/shop.git') {
  const root = mkdtempSync(join(tmpdir(), 'onebrain-repo-'));
  for (const folder of ['objects', 'refs']) {
    mkdirSync(join(root, '.git', folder), { recursive: true });
  }
  writeFileSync(join(root, '.git/config'), `[remote "origin"]\n\turl = ${url}\n`);
  const checkout = (name: string) =>
    writeFileSync(join(root, '.git/HEAD'), `ref: refs/heads/${name}\n`);
  checkout(branch);
  return { root, checkout };
}

/** The introduction of an agent of Claude Code that had no start words from a hook. */
export const introOf = (address: string, orchestrator: string | null = null): string =>
  `${startWords(orchestrator ?? /^(.*)\.\d+$/.exec(address)?.[1] ?? null)} ${addressWords(address)}`;

export const cli = fileURLToPath(new URL('../src/index.ts', import.meta.url));
export const hooks = messageHooks(process.execPath, cli);

/** A process that does nothing until it is ended: Claude Code, or another window's `onebrain mcp`. */
export const standIn = (): ChildProcess => spawn('sleep', ['600'], { stdio: 'ignore' });
/** Ends a process, and answers once it is gone. */
export const end = (child: ChildProcess, signal: NodeJS.Signals = 'SIGKILL') =>
  new Promise<void>((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve();
    child.on('close', () => resolve());
    child.kill(signal);
  });

/** A real `onebrain mcp` of a session, once it has said hello and given its tools. */
export async function startMcp(
  server: MessagesServer,
  home: string,
  session = 's-1',
): Promise<ChildProcess> {
  const child = spawn(process.execPath, [cli, 'mcp'], {
    env: { ...server.env(home), CLAUDE_CODE_SESSION_ID: session },
    cwd: home,
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  const params = { clientInfo: { name: 'claude-code', version: '0' } };
  for (const [id, method] of ['initialize', 'tools/list'].entries()) {
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  }
  await new Promise((resolve) => child.stdout.once('data', resolve));
  return child;
}

/** A window of a session: a process for its Claude Code, and the `onebrain mcp` that one started. */
export async function startWindow(server: MessagesServer, home: string) {
  const script = `
    const mcp = require('node:child_process').spawn(process.execPath, [process.argv[1], 'mcp'], {
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    const params = { clientInfo: { name: 'claude-code', version: '0' } };
    for (const [id, method] of ['initialize', 'tools/list'].entries())
      mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\\n');
    mcp.stdout.once('data', () => console.log(mcp.pid));
    setInterval(() => {}, 60_000);`;
  const claude = spawn(process.execPath, ['-e', script, cli], {
    env: { ...server.env(home), ONEBRAIN_TEST: home },
    cwd: home,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  const mcp = Number(await new Promise((resolve) => claude.stdout.once('data', resolve)));
  return { claude, mcp };
}

/** Starts a hook the way Claude Code, the process `claude`, does, and answers how it ended. */
export function startHook(
  home: string,
  event: keyof typeof hooks,
  options: {
    claude?: { pid?: number | undefined };
    headless?: boolean;
    tasks?: object[];
    /** The sub-agent it runs in. */
    agent?: string;
    /** The id of now, after a /clear, and what else the input says. */
    session?: string;
    input?: object;
    /** The commands of another system. */
    commands?: typeof hooks;
    env?: Record<string, string>;
  } = {},
) {
  const { session = 's-1' } = options;
  const child = spawn('/bin/sh', ['-c', (options.commands ?? hooks)[event]], {
    env: {
      ...homeVars(home),
      PATH: process.env.PATH,
      CLAUDE_CODE_SESSION_ID: session,
      CLAUDE_CODE_ENTRYPOINT: options.headless ? 'sdk-cli' : 'cli',
      ...(options.claude ? { CLAUDE_PID: String(options.claude.pid) } : {}),
      ONEBRAIN_TEST: home, // finds what it leaves behind
      ...options.env,
    },
  });
  child.stdin.on('error', () => {}); // without a folder a hook ends before it reads
  const { agent, tasks = [] } = options;
  const inside = agent === undefined ? {} : { agent_id: agent };
  const input = { session_id: session, ...inside, background_tasks: tasks, ...options.input };
  child.stdin.end(JSON.stringify(input));
  let [stdout, stderr, over] = ['', '', false];
  child.stdout.on('data', (chunk) => {
    stdout += chunk;
  });
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });
  const ended = new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
    child.on('close', (code) => {
      over = true;
      resolve({ code, stdout, stderr });
    });
  });
  return { child, ended, isOver: () => over };
}

/** The processes that are left of the hooks of a home, which `children` were started for. */
export function leftOf(home: string, children: ChildProcess[]): unknown[] {
  if (process.platform !== 'linux') return children.filter((child) => child.exitCode === null);
  return readdirSync('/proc').filter((pid) => {
    if (!/^\d+$/.test(pid) || Number(pid) === process.pid) return false;
    try {
      return readFileSync(`/proc/${pid}/environ`, 'utf8').includes(`ONEBRAIN_TEST=${home}\0`);
    } catch {
      return false;
    }
  });
}

/** The open files of a process, by their names. Only on Linux. */
export function filesOf(pid: number | string | undefined): string[] {
  const folder = `/proc/${pid}/fd`;
  return readdirSync(folder).flatMap((fd) => {
    try {
      return [readlinkSync(join(folder, fd))];
    } catch {
      return []; // closed meanwhile
    }
  });
}

/** Whether a process reads the FIFO, or sleeps in opening it until somebody writes. Only on Linux. */
export function reads(child: ChildProcess): boolean {
  try {
    return (
      /wait_for_partner/.test(readFileSync(`/proc/${child.pid}/wchan`, 'utf8')) ||
      filesOf(child.pid).some((name) => name.endsWith('/wake'))
    );
  } catch {
    return false; // it is over
  }
}

/** Until a hook waits at the FIFO. */
export async function waiting(...children: ChildProcess[]): Promise<void> {
  if (process.platform !== 'linux') return new Promise((resolve) => setTimeout(resolve, 300));
  // A kernel may not say, hence the catch.
  await vi.waitUntil(() => children.every(reads), { interval: 5, timeout: 5_000 }).catch(() => {});
}

/**
 * What Claude Code runs when a session goes on under another id: with /clear, a resume, a fork.
 * Answers what that put in front of the agent, or null. `env`: what SessionStart has beside its own.
 */
export async function goOnAs(
  home: string,
  from: string,
  to: string,
  source: 'clear' | 'resume' | 'fork' = 'clear',
  claude: { pid?: number | undefined } = { pid: process.ppid },
  env: Record<string, string> = {},
) {
  const reason = source === 'clear' ? source : 'resume';
  const ended = await startHook(home, 'SessionEnd', { claude, session: from, input: { reason } })
    .ended;
  const go = { claude, session: to, input: { source }, env };
  const started = await startHook(home, 'SessionStart', go).ended;
  const wrong = `${ended.stdout}${ended.stderr}${started.stderr}`;
  if (ended.code !== 0 || started.code !== 0 || wrong) throw new Error(`A hook said: ${wrong}`);
  return contextOf(started.stdout);
}

/** What a hook puts in front of the agent, from what it printed; null for nothing. */
export const contextOf = (stdout: string | undefined): string | null =>
  stdout ? JSON.parse(stdout).hookSpecificOutput.additionalContext : null;
