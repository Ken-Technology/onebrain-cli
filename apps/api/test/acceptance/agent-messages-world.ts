// The world of the files 98-agent-messages-*.test.ts, which take the acceptance table of the agent
// messages spec (DEV-33588) step by step: Alice and Bob in one workspace, Carol in another, and
// machines for their agents. A machine is a home folder where the real `onebrain connect` ran. A
// session of Claude Code on it is what the server and our own code see of one: the `onebrain mcp`
// that its settings name, below a process that stands for Claude Code, and the message hooks out of its
// settings, run with the input that Claude Code writes for them. No model is asked anywhere: what an
// agent would decide is a line in the test.
import { type ChildProcess, spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { serve } from '@hono/node-server';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { CallToolResultSchema, McpError } from '@modelcontextprotocol/sdk/types.js';
import { QUEUES } from '@onebrain/core';
import type { Ctx } from '@onebrain/domain';
import { expect } from 'vitest';
import { messageMark } from '../../../cli/src/agents/files.ts';
import { saveDevice } from '../../../cli/src/device.ts';
import type { Mail } from '../../../cli/src/messages/mail.ts';
import { createApp } from '../../src/app.ts';
import { type Json, type Reply, type Rest, repoRoot, rest, type Stack } from './helpers.ts';
import { settingsOf } from './memory-only-world.ts';

const CLI = join(repoRoot, 'apps/cli/src/index.ts');

export const made = async (reply: Promise<Reply>, status = 201): Promise<Json> => {
  const { status: got, body } = await reply;
  expect(got, JSON.stringify(body)).toBe(status);
  return body;
};

/** What this file's tests opened, the newest last. */
const open: (() => Promise<void>)[] = [];
/** Closes all of it, and then the stack: a line that a failed test left open would hold the server up. */
export async function endAll(stack: Stack | undefined): Promise<void> {
  for (const close of open.splice(0).reverse()) await close();
  await stack?.stop();
}

/** Asks until `probe` answers something, with a limit. */
export async function until<T>(
  what: string,
  probe: () => T | Promise<T>,
  limitMs = 20_000,
): Promise<NonNullable<Exclude<T, false | ''>>> {
  for (const end = performance.now() + limitMs; ; await sleep(25)) {
    const found = await probe();
    if (found) return found as NonNullable<Exclude<T, false | ''>>;
    if (performance.now() > end) throw new Error(`${what}: not within ${limitMs} ms`);
  }
}

/**
 * Kenso with its admin, Alice and Bob, and Harbor, which is Carol's alone. Messages are on in both, and in Kenso
 * the loop too: summaries and access rules need it.
 */
export async function startTeam(stack: Stack) {
  await stack.bootstrap('Kenso', 'admin@test', 'kenso');
  await stack.bootstrap('Harbor', 'carol@test', 'harbor');
  const admin = rest(stack, await stack.token('admin@test'));
  for (const name of ['alice', 'bob']) {
    await made(admin.post('members', { email: `${name}@test`, role: 'editor' }));
  }
  const person = async (name: string) =>
    rest(stack, await stack.token(`${name}@test`), name === 'carol' ? 'harbor' : 'kenso');
  const [alice, bob, carol] = await Promise.all(['alice', 'bob', 'carol'].map(person));
  await made(admin.put('loop/settings', { enabled: true, monthlyCapCents: 1_000 }), 200);
  await made(admin.patch('/v1/workspaces/kenso', { agentMessages: true }), 200);
  await made((carol as Rest).patch('/v1/workspaces/harbor', { agentMessages: true }), 200);
  return { admin, alice: alice as Rest, bob: bob as Rest, carol: carol as Rest };
}
export type Team = Awaited<ReturnType<typeof startTeam>>;

/**
 * Every summary that is due by now is written, each with these words: one answer fits a talk, a job and the paragraph on top.
 * `look`: the requests that ask for a paragraph. The image's worker starts on it at once, so they go out only when
 * the model has its answers: asked before that it gives a bad one, and the board says `none` for ten minutes (DEV-38152).
 */
export async function summarized(stack: Stack, words: Json = {}, look?: () => Promise<unknown>) {
  // A talk is due once it was quiet for 2 minutes.
  await stack.adminSql`update agent_talks set last_at = last_at - interval '3 minutes' where unsummarized > 0`;
  const answer = {
    ...{
      state: 'settled',
      messages: [],
      unanswered: [],
      title: 'Outcome',
      detail: null,
    },
    ...{ question: null, options: [] },
    ...{ label: 'Job', now: 'Done', summary: 'Summary', text: '[Paragraph](T1)' },
    ...words,
  };
  await stack.model.script(Array.from({ length: 50 }, () => ({ answer })));
  await look?.();
  await stack.runQueue(QUEUES.messageSummaryTick);
  await stack.runJobs();
  await stack.model.script([]);
}

/** An access rule that lets only this group read what its sentence says, switched on. */
export async function ruleOn(stack: Stack, { admin }: Team, sentence: string, groupId: string) {
  // The preview has to have something to look at.
  await made(admin.post('folders', { path: 'team' }));
  await made(admin.post('memories', { text: 'The office opens at nine', folder: 'team' }));
  await stack.runJobs();
  const rule = await made(
    admin.post('access-rules', { sentence, principalIds: [], groupIds: [groupId] }),
  );
  const clear = { answer: { answers: [{ n: 1, rules: [], unsure: false }] } };
  await stack.model.script([clear, clear]);
  await made(admin.post(`access-rules/${rule.id}/preview`), 202);
  await stack.runJobs();
  await made(admin.post(`access-rules/${rule.id}/activate`), 200);
  await stack.runJobs();
}

/** The talk that a session with this address wrote in: the only one. */
export async function talkOf(stack: Stack, { address }: { address: string }): Promise<string> {
  const rows = await stack.adminSql`
    select distinct m.talk_id as id from agent_messages m join agent_sessions s on s.id = m.from_id
     where s.address = ${address} and m.talk_id is not null`;
  expect(rows).toHaveLength(1);
  return rows[0]?.id as string;
}

/** The key of an agent of this person's: what one of their machines signs in with. */
export async function keyOf(person: Rest, email: string): Promise<string> {
  const name = `laptop-${randomBytes(4).toString('hex')}`;
  const { id } = await made(person.post('agents', { name, owner: email }));
  return (await made(person.post(`agents/${id}/keys`, {}))).key;
}

/** What a tool call answered: its words, and whether it was refused. */
export type Said = { text: string; isError: boolean };
const saidBy = (result: Json): Said => {
  const { content, isError } = CallToolResultSchema.parse(result);
  return {
    text: content.map((part) => (part.type === 'text' ? part.text : '')).join('\n'),
    isError: isError === true,
  };
};

/** A call of a client's tool `message`. One that got no answer from the server is an error the agent reads. */
const called = async (client: Client, args: Json, _meta: Json): Promise<Said> => {
  try {
    return saidBy(await client.callTool({ name: 'message', arguments: args, _meta }));
  } catch (error) {
    if (!(error instanceof McpError)) throw error;
    return { text: error.message, isError: true };
  }
};

/**
 * A session as the server knows one, without a machine: it is told of over HTTP, writes with the tool
 * `message` at /mcp and reads its open line. For the steps where it is the server that decides.
 */
export async function session(stack: Stack, key: string, about: Json = {}, workspace = 'kenso') {
  const as = rest(stack, key, workspace);
  const client = randomUUID();
  const tell = (more: Json = {}) =>
    made(
      as.put('agent-sessions', {
        harness: 'claude-code',
        session: client,
        state: 'working',
        ...about,
        ...more,
      }),
      200,
    );
  const { address, orchestrator } = await tell();
  /** The tool `message`, as `onebrain mcp` sends it on: with the sender filled in. */
  const message = async (args: Json): Promise<Said> => {
    const response = await fetch(`${stack.url}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'MCP-Protocol-Version': '2025-06-18',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'message', arguments: { from: address, ...args } },
      }),
    });
    const { result, error } = (await response.json()) as Json;
    if (error) throw new Error(`the tool message: ${JSON.stringify(error)}`);
    return saidBy(result);
  };
  return {
    as,
    key,
    client,
    address: address as string,
    orchestrator: orchestrator as string | null,
    tell,
    message,
    /** Sends a message that has to go out. Answers the id of a question. */
    async send(to: string, text: string, more: Json = {}): Promise<string | undefined> {
      const { text: said, isError } = await message({ to, text, ...more });
      expect([said, isError]).toEqual([said, false]);
      return JSON.parse(said).id;
    },
    /** What waits for this session: each message as its agent will read it. */
    waiting: async (): Promise<string[]> =>
      (await made(as.get(`agent-messages/waiting?session=${address}`), 200)).data.map(
        (one: Mail) => one.show,
      ),
    /** The files this session changed, as `onebrain mcp` reports them. */
    changed: (repo: string, path: string, branch: string) =>
      made(as.post('agent-files', { session: address, repo, path, branch }), 204),
    line: () => openLine(stack, key, address, workspace),
  };
}
export type Session = Awaited<ReturnType<typeof session>>;

/** The open line of a session: server-sent events. `got` is all that came down it, confirmed as `onebrain mcp` does. */
export async function openLine(stack: Stack, key: string, address: string, workspace = 'kenso') {
  const closing = new AbortController();
  const response = await fetch(
    `${stack.url}/v1/workspaces/${workspace}/agent-messages/line?session=${address}`,
    { headers: { Authorization: `Bearer ${key}` }, signal: closing.signal },
  );
  expect(response.status).toBe(200);
  expect(response.headers.get('content-type')).toContain('text/event-stream');
  const as = rest(stack, key, workspace);
  const got: (Mail & { at: number })[] = [];
  let isOpen = false;
  const reading = (async () => {
    let rest = '';
    const body = response.body as ReadableStream<Uint8Array>;
    for await (const chunk of body.pipeThrough(new TextDecoderStream())) {
      isOpen = true; // it says so first: ": open"
      const events = (rest + chunk).split('\n\n');
      rest = events.pop() as string;
      for (const event of events) {
        const data = /^data: (.*)$/m.exec(event)?.[1];
        if (!data) continue;
        const mail = JSON.parse(data) as Mail;
        got.push({ ...mail, at: performance.now() });
        void as.post('agent-messages/received', { session: address, ids: [mail.id] });
      }
    }
  })().catch(() => {}); // closed, or the server went
  open.push(async () => {
    closing.abort();
    await reading;
  });
  await until('the line is open', () => isOpen);
  return {
    got,
    /** The message that says this. */
    says: (words: string) =>
      until(`"${words}" comes down the line of ${address}`, () =>
        got.find(({ show }) => show.includes(words)),
      ),
  };
}

/**
 * The server of a step that stops it. In process a second one on the same database, whose port stays
 * the same, as the stack's own cannot be stopped. On the image the API's container itself.
 */
export async function stoppableServer(stack: Stack) {
  if (stack.ctx) {
    const app = createApp({ ctx: stack.ctx as Ctx });
    let server: ReturnType<typeof serve> | undefined;
    const listen = (port: number) =>
      new Promise<number>((resolve) => {
        server = serve({ fetch: app.fetch, port, hostname: '127.0.0.1' }, (info) =>
          resolve(info.port),
        );
      });
    const port = await listen(0);
    const stop = () =>
      new Promise<void>((resolve) => {
        if (!server) return resolve();
        server.close(() => resolve());
        if ('closeAllConnections' in server) server.closeAllConnections();
        server = undefined;
      });
    const start = async () => void (await listen(port));
    open.push(stop);
    return { url: `http://127.0.0.1:${port}`, stop, start };
  }
  // The API of the stack this file runs on, by the name boot-image.sh gave it (DEV-35565).
  const container = process.env.ONEBRAIN_ACCEPTANCE_API_CONTAINER;
  if (!container) throw new Error('ONEBRAIN_ACCEPTANCE_API_CONTAINER is not set');
  const docker = async (...args: string[]) => {
    const ran = await run('docker', [...args, container]);
    expect(ran.code, ran.err).toBe(0);
  };
  const isUp = async () => (await fetch(`${stack.url}/healthz`).catch(() => null))?.ok;
  let stopped = false;
  const start = async () => {
    await docker('start');
    await until('the API is back', isUp, 60_000);
    stopped = false;
  };
  // The files after this one need it.
  open.push(async () => {
    if (stopped) await start();
  });
  return {
    url: stack.url,
    stop: async () => {
      stopped = true;
      await docker('stop', '-t', '40');
    },
    start,
  };
}

type Ran = { code: number | null; out: string; err: string };
type RunOptions = { cwd?: string; env?: NodeJS.ProcessEnv; stdin?: string };
/** Starts a command. Without `env` it has this process's own. */
function begin(file: string, args: string[], { cwd, env, stdin = '' }: RunOptions = {}) {
  const child = spawn(file, args, { cwd, env: env ?? process.env });
  let [out, err] = ['', ''];
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    out += chunk;
  });
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
    err += chunk;
  });
  child.stdin.on('error', () => {}); // a command that reads no input may be gone by now
  child.stdin.end(stdin);
  const ended = new Promise<Ran>((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, out, err }));
  });
  return { child, ended };
}
const run = (file: string, args: string[], options?: RunOptions) =>
  begin(file, args, options).ended;

/** The settings of the clients as somebody has them before One Brain comes. */
const FILES: Record<string, string> = {
  '.claude.json': '{\n  "projects": {}\n}\n',
  '.claude/settings.json':
    '{\n    "model": "opus",\n    "hooks": {"Stop": [{"hooks": [{"type": "command", "command": "true"}]}]}\n}',
  '.codex/config.toml': '# mine\nmodel = "gpt"\n',
  '.cursor/mcp.json': '{"mcpServers":{}}',
  '.gemini/settings.json': '{\n\t"ui": {}\n}\n',
};

/** A hook in the settings of a client. */
type Hook = { command: string; asyncRewake?: boolean };
/** What a hook of Claude Code or Codex hands its agent. */
const contextIn = (out: string): string =>
  out.trim() === '' ? '' : (JSON.parse(out).hookSpecificOutput?.additionalContext ?? '');

/**
 * A machine of the person with this email: a home folder with the settings of four clients, a key as
 * a sign-in gets one, and `onebrain connect` run over it. `url`: the server it is connected to.
 */
export async function machine(stack: Stack, email: string, url = stack.url) {
  const scratch = mkdtempSync(join(tmpdir(), 'onebrain-agents-'));
  const home = join(scratch, 'home');
  for (const [path, text] of Object.entries(FILES)) {
    mkdirSync(dirname(join(home, path)), { recursive: true });
    writeFileSync(join(home, path), text);
  }
  // Nothing of the machine that runs the tests: no sign-in, and no capture script to be found.
  const bin = join(scratch, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'systemctl'), '#!/bin/sh\necho inactive\nexit 3\n', { mode: 0o755 });
  writeFileSync(join(bin, 'launchctl'), '#!/bin/sh\nexit 113\n', { mode: 0o755 });
  const PATH = [bin, dirname(process.execPath), process.env.PATH ?? '/usr/bin:/bin'].join(
    delimiter,
  );
  const env = { PATH, HOME: home };
  const cli = (args: string[], options: RunOptions = {}) =>
    run(process.execPath, [CLI, ...args], {
      cwd: home,
      ...options,
      env: { ...env, ...options.env },
    });

  const before = settingsOf(home);
  // The browser's part of a sign-in, which cli-connect.test.ts has, takes 5 seconds on each machine.
  const person = rest(stack, await stack.token(email));
  const device = await made(person.post('/v1/device', { machine: 'laptop' }));
  saveDevice(home, { ...device, url, own: true });
  const connected = await cli(['connect', '--no-update']);
  expect(connected.code, connected.err).toBe(0);

  /** Our message hooks of an event, by the tool or the kind of start it is for. */
  const hooksOf = (client: 'claude-code' | 'codex', event: string, what: string): Hook[] => {
    const file = client === 'codex' ? '.codex/hooks.json' : '.claude/settings.json';
    const groups: Json[] = JSON.parse(readFileSync(join(home, file), 'utf8')).hooks[event] ?? [];
    return groups
      .filter(({ matcher }) => !matcher || new RegExp(`^(?:${matcher})$`).test(what))
      .flatMap(({ hooks }) => hooks as Hook[])
      .filter(({ command }) => command.includes(messageMark(client)));
  };
  const windows: { close(): Promise<void> }[] = [];
  open.push(async () => {
    await Promise.all(windows.map((window) => window.close()));
    rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  /** A repository of this machine, as git leaves one. */
  function repository(name: string, branch: string): string {
    const root = join(scratch, 'work', `${name}-${randomBytes(3).toString('hex')}`);
    for (const folder of ['objects', 'refs']) {
      mkdirSync(join(root, '.git', folder), { recursive: true });
    }
    writeFileSync(
      join(root, '.git/config'),
      `[remote "origin"]\n\turl = git@example.com:acme/${name}.git\n`,
    );
    writeFileSync(join(root, '.git/HEAD'), `ref: refs/heads/${branch}\n`);
    return root;
  }

  type Options = {
    /** `claude -p`. */
    headless?: boolean;
    /** Who started it: ONEBRAIN_PARENT. */
    parent?: string;
    /** The shell it is started in has this key, ONEBRAIN_API_KEY, which goes before the machine's own. */
    key?: string;
  };
  /** Claude Code in a folder. It has begun, and its agent knows its address by its first tool call. */
  async function claude(cwd: string, { headless = false, parent, key }: Options = {}) {
    const id = randomUUID();
    const vars = {
      ...env,
      CLAUDE_CODE_SESSION_ID: id,
      CLAUDE_CODE_ENTRYPOINT: headless ? 'sdk-cli' : 'cli',
      ...(parent ? { ONEBRAIN_PARENT: parent } : {}),
      ...(key ? { ONEBRAIN_API_KEY: key } : {}),
    };
    const { command, args } = JSON.parse(readFileSync(join(home, '.claude.json'), 'utf8'))
      .mcpServers.onebrain;
    const transport = new StdioClientTransport({
      // The shell stands for Claude Code: it is above `onebrain mcp`, and the hooks get its id.
      command: '/bin/sh',
      args: ['-c', '"$@"; exit $?', 'claude', command, ...args],
      cwd,
      env: vars,
      stderr: 'ignore',
    });
    const client = new Client({ name: 'claude-code', version: '2.1.358' });
    await client.connect(transport);
    const hookEnv = { ...vars, CLAUDE_PID: String(transport.pid) };
    const transcript = join(home, '.claude/projects/work', `${id}.jsonl`);
    const waits: ChildProcess[] = [];
    /** What the hooks showed each agent since seen() was last asked, '' for the session. */
    const shown = new Map<string, string>();
    const show = (text: string, agent = '') => {
      shown.set(agent, (shown.get(agent) ?? '') + text);
      return text;
    };

    const start = (hook: Hook, event: string, more: Json, agent?: string) =>
      begin('/bin/sh', ['-c', hook.command], {
        cwd,
        env: hookEnv,
        stdin: JSON.stringify({
          session_id: id,
          transcript_path: transcript,
          cwd,
          permission_mode: 'default',
          ...(agent ? { agent_id: agent, agent_type: 'general-purpose' } : {}),
          hook_event_name: event,
          ...more,
        }),
      });
    /** Runs all of an event's hooks at once, as Claude Code does. Answers what its agent gets to read. */
    const hooks = async (event: string, what: string, more: Json = {}, agent?: string) => {
      const ran = await Promise.all(
        hooksOf('claude-code', event, what)
          .filter(({ asyncRewake }) => !asyncRewake)
          .map((hook) => start(hook, event, more, agent).ended),
      );
      // A hook never fails and never shows the person anything of its own.
      expect(ran.map(({ code, err }) => [code, err])).toEqual(ran.map(() => [0, '']));
      return ran.map(({ out }) => out).filter((out) => out !== '');
    };
    /** A tool call of the session, or of a sub-agent in it. Answers what the hooks put behind it. */
    const tool = async (name: string, input: Json = {}, agent?: string, gave: unknown = '') => {
      const call = { tool_name: name, tool_input: input, tool_response: gave };
      const used = { ...call, tool_use_id: `toolu_${randomBytes(6).toString('hex')}` };
      return show((await hooks('PostToolUse', name, used, agent)).map(contextIn).join('\n'), agent);
    };
    /** The tool `message`, with what the hooks do around it. */
    const message = async (args: Json, agent?: string): Promise<Said> => {
      const name = 'mcp__onebrain__message';
      const toolUse = `toolu_${randomBytes(6).toString('hex')}`;
      const call = { tool_name: name, tool_input: args };
      await hooks('PreToolUse', name, { ...call, tool_use_id: toolUse }, agent);
      const said = await called(client, args, { 'claudecode/toolUseId': toolUse });
      const [event, gave] = said.isError
        ? ['PostToolUseFailure', { error: said.text }]
        : ['PostToolUse', { tool_response: said.text }];
      const after = { ...call, ...gave, tool_use_id: toolUse };
      show((await hooks(event as string, name, after, agent)).map(contextIn).join('\n'), agent);
      return said;
    };
    /** Works on until the hooks showed it these words, and answers all they showed since the last time. */
    const seen = (words: string | RegExp, agent = '') =>
      until(`${id} is shown ${words}`, async () => {
        const all = shown.get(agent) ?? '';
        if (typeof words === 'string' ? all.includes(words) : words.test(all)) {
          shown.delete(agent);
          return all;
        }
        await tool('Read', { file_path: join(cwd, 'notes.md') }, agent || undefined);
        return null;
      });
    const addressIn = async (agent?: string) =>
      /One Brain: you are (\S+)\./.exec(await seen(/you are \S+\./, agent))?.[1] as string;

    const told = (await hooks('SessionStart', 'startup', { source: 'startup' }))
      .map(contextIn)
      .join('');
    // Its line opens once it gave its tools.
    const tools = (await client.listTools()).tools;
    /** Its first prompt, whose first line is its task. */
    const prompt = async (words: string) =>
      (await hooks('UserPromptSubmit', '', { prompt: words })).map(contextIn).join('\n');

    const self = {
      id,
      cwd,
      told,
      tools,
      prompt,
      tool,
      message,
      seen,
      addressIn,
      /** `onebrain ...` in a terminal of this session. */
      cli: (...words: string[]) => cli(words, { cwd, env: vars }),
      /** A sub-agent of this session, once it knows its own address. */
      async subAgent(description: string) {
        const agent = `a${randomBytes(8).toString('hex')}`;
        const folder = join(dirname(transcript), id, 'subagents');
        mkdirSync(folder, { recursive: true });
        writeFileSync(join(folder, `agent-${agent}.meta.json`), JSON.stringify({ description }));
        const start = (await hooks('SubagentStart', '', {}, agent)).map(contextIn).join('');
        return {
          agent,
          told: start,
          address: await addressIn(agent),
          tool: (name: string, input: Json = {}) => tool(name, input, agent),
          message: (args: Json) => message(args, agent),
          seen: (words: string) => seen(words, agent),
          end: () => hooks('SubagentStop', '', { stop_hook_active: false }, agent),
        };
      },
      /**
       * The turn is over. `answer`: what holds the end of the turn back in a headless run, "" for
       * nothing. `woken`: what a later message wakes the idle session with.
       */
      async idle() {
        const more = { stop_hook_active: false, background_tasks: [] };
        const waiting = hooksOf('claude-code', 'Stop', '')
          .filter(({ asyncRewake }) => asyncRewake)
          .map((hook) => start(hook, 'Stop', more));
        waits.push(...waiting.map(({ child }) => child));
        let isOver = false;
        const woken = Promise.all(waiting.map(({ ended }) => ended)).then((ran) => {
          isOver = true;
          // 2: Claude Code starts a turn with what stands on stderr.
          return ran.find(({ code }) => code === 2)?.err ?? null;
        });
        const [out] = await hooks('Stop', '', more);
        return {
          answer: out === undefined ? '' : (JSON.parse(out).reason as string),
          woken,
          isOver: () => isOver,
        };
      },
      async end() {
        await hooks('SessionEnd', '', { reason: 'prompt_input_exit' });
        await self.close();
      },
      async close() {
        for (const child of waits.splice(0)) child.kill('SIGKILL');
        await client.close();
      },
    };
    windows.push(self);
    return self;
  }

  /**
   * Codex in a folder, with the input it writes for its hooks (0.180.0). This process stands for it:
   * it has no terminal, so it is a run of `codex exec`.
   */
  async function codex(cwd: string, words: string, { parent }: Pick<Options, 'parent'> = {}) {
    const id = randomUUID();
    const vars = { ...env, ...(parent ? { ONEBRAIN_PARENT: parent } : {}) };
    const hooks = async (event: string, what: string, more: Json = {}): Promise<string[]> => {
      const input = { session_id: id, transcript_path: null, cwd, hook_event_name: event };
      const stdin = JSON.stringify({ ...input, model: 'gpt', permission_mode: 'default', ...more });
      const ran = await Promise.all(
        hooksOf('codex', event, what).map(
          ({ command }) => begin('/bin/sh', ['-c', command], { cwd, env: vars, stdin }).ended,
        ),
      );
      expect(ran.map(({ code, err }) => [code, err])).toEqual(ran.map(() => [0, '']));
      return ran.map(({ out }) => out).filter((out) => out !== '');
    };
    const prompt = async (typed: string) =>
      (await hooks('UserPromptSubmit', '', { turn_id: 't', prompt: typed }))
        .map(contextIn)
        .join('\n');
    const tool = async (name: string, more: Json = {}) =>
      (await hooks('PostToolUse', name, { tool_name: name, tool_use_id: 'call_1', ...more }))
        .map(contextIn)
        .join('\n');
    await prompt(words);
    const toml = readFileSync(join(home, '.codex/config.toml'), 'utf8');
    const value = (key: string) =>
      JSON.parse(new RegExp(`^${key} = (.*)$`, 'm').exec(toml)?.[1] as string);
    const client = new Client({ name: 'codex-mcp-client', version: '0.180.0' });
    await client.connect(
      new StdioClientTransport({
        command: value('command'),
        args: value('args'),
        cwd,
        env: vars,
        stderr: 'ignore',
      }),
    );
    await client.listTools();
    const seen = (what: RegExp) => {
      let all = '';
      return until(`Codex is shown ${what}`, async () => {
        all += await tool('exec_command', { tool_input: { cmd: 'ls' }, tool_response: '' });
        return what.test(all) && all;
      });
    };
    const self = {
      id,
      address: /you are (\S+?)[.,]/i.exec(await seen(/you are \S+/i))?.[1] as string,
      prompt,
      seen,
      message: (args: Json) => called(client, args, { sessionId: id }),
      /** The turn is over. Answers what Codex goes on with, "" for nothing. */
      async stop(): Promise<string> {
        const [out] = await hooks('Stop', '', { stop_hook_active: false });
        return out === undefined ? '' : JSON.parse(out).reason;
      },
      close: () => client.close(),
    };
    windows.push(self);
    return self;
  }

  return {
    home,
    /** The API with this machine's key. */
    api: rest(stack, device.key),
    cli,
    repository,
    claude,
    codex,
    hooksOf,
    env,
    /** The settings of its clients as they were before `connect`, and as they are now. */
    before,
    settings: () => settingsOf(home),
  };
}
export type Machine = Awaited<ReturnType<typeof machine>>;
export type Claude = Awaited<ReturnType<Machine['claude']>>;
