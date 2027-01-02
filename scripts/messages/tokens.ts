// Step 12 of the acceptance test of agent messages: what having messages on costs a session nobody
// writes to. `node scripts/messages/tokens.ts` gives the real Claude Code 20 prompts with messages
// on and the same 20 with them off, against a made-up Anthropic API in this process, and compares
// what it would have sent. So it needs no login and no model. It counts characters, and says tokens
// as a quarter of them.
import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { json } from 'node:stream/consumers';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { rest, type Stack, startStack } from '../../apps/api/test/acceptance/helpers.ts';
import { putMessageHooks } from '../../apps/cli/src/agents/claude-code.ts';
import { addressWords, messageHooks, startWords } from '../../apps/cli/src/messages/hooks.ts';
import { makeMail } from '../../apps/cli/src/messages/mail.ts';
import { Missing, readOptions, runScript, type Undo, type Verdict } from './numbers.ts';

const USAGE = `Usage: node scripts/messages/tokens.ts [--prompts 20]
--prompts  how many prompts each of the two sessions gets, 3 at least`;
/** How long a session may take for one prompt. */
const PROMPT_MS = 60_000;
const TOOL = 'mcp__onebrain__message';
/**
 * The most an introduction may take, in tokens: what its contract says (SessionCard in
 * packages/domain/src/messages/types.ts). Against its own words alone a long one looks right.
 */
export const INTRO_MOST = 150;
/** The feature's second goal, in tokens: the report says when the introduction is over it. */
const INTRO_GOAL = 60;
/** What Claude Code puts around each part of the introduction, at most: 46 characters in 2.1.358. */
const AROUND_MOST = 50;
const cli = fileURLToPath(new URL('../../apps/cli/src/index.ts', import.meta.url));

type Request = { system?: unknown; tools?: { name: string }[]; messages: { content: unknown }[] };
/** What an agent is told once, part by part as it comes, and the address in it. */
export type Intro = { parts: string[]; address: string };
/** What one session sent: the characters of the last request of each prompt, and what is in the last. */
export type Session = {
  sizes: number[];
  /** The names of the tools. */
  tools: string[];
  /** The characters of the definition of the tool `message`. */
  definition: number;
  intros: number;
};

/** A text as it stands inside the JSON of a request. */
const inJson = (text: string): string => JSON.stringify(text).slice(1, -1);

const lengthOf = ({ parts }: Intro, as = (part: string) => part): number =>
  parts.reduce((sum, part) => sum + as(part).length, 0);

/** `intro` is what this version itself says, null when no agent was registered. */
export const inSession = (last: Request[], intro: Intro | null): Session => {
  const { tools = [], messages } = last.at(-1) ?? { messages: [] };
  // Without the address: a second introduction, or one with messages off, has another one.
  const [words = ''] = intro
    ? intro.parts.flatMap((part) => part.split(intro.address)).sort((a, b) => b.length - a.length)
    : [];
  const tool = tools.find(({ name }) => name === TOOL);
  return {
    sizes: last.map((sent) => JSON.stringify([sent.system, sent.tools, sent.messages]).length),
    tools: tools.map(({ name }) => name),
    definition: tool ? JSON.stringify(tool).length + 1 : 0, // with its comma
    intros: words ? JSON.stringify(messages).split(inJson(words)).length - 1 : 0,
  };
};

/** How many characters more the last request has with messages on. */
const moreIn = (on: Session, off: Session): number =>
  (on.sizes.at(-1) as number) - (off.sizes.at(-1) as number);

/**
 * With messages on a session may cost the introduction and the definition of one tool more, as this
 * version sends them, once. Prompt 1 is left out of the comparison: the address comes with its tool
 * call, so it is in no other prompt's.
 */
export function judge(on: Session, off: Session, intro: Intro | null): Verdict {
  if (off.tools.includes(TOOL) || off.intros > 0)
    return 'fail: with messages off, the tool or introduction is there';
  const times = on.tools.filter((name) => name === TOOL).length;
  if (times !== 1) return `fail: the tool message is there ${times} times and not once`;
  if (intro === null || on.intros !== 1)
    return `fail: the introduction is there ${on.intros} times and not once`;
  const others = on.tools.filter((name) => name !== TOOL);
  const added = others.filter((name) => !off.tools.includes(name));
  if (added.length > 0) return `fail: more tools with messages on: ${added.join(', ')}`;
  if (others.length !== off.tools.length) {
    return `fail: ${others.length} other tools with messages on, and ${off.tools.length} with them off`;
  }
  if (on.sizes.length !== off.sizes.length) {
    return `fail: ${on.sizes.length} and ${off.sizes.length} prompts cannot be compared`;
  }
  const more = on.sizes.map((size, i) => size - (off.sizes[i] as number));
  const other = more.findIndex((size, i) => i > 1 && size !== more[1]);
  if (other !== -1) {
    return `fail: prompt ${other + 1} costs ${more[other]} characters more than without messages, and prompt 2 costs ${more[1]}`;
  }
  const length = lengthOf(intro);
  if (length > INTRO_MOST * 4) {
    return `fail: the introduction has ${length} characters, and ${INTRO_MOST} tokens are about ${INTRO_MOST * 4}`;
  }
  const around = moreIn(on, off) - on.definition - lengthOf(intro, inJson);
  const most = AROUND_MOST * intro.parts.length;
  if (around >= 0 && around <= most) return 'pass';
  return `fail: beside the introduction and the definition of the tool a request has ${around} characters more, and Claude Code puts at most ${most} around them`;
}

/**
 * An Anthropic API that says "ok" to everything, and keeps the last request it got. `isReady`: whether
 * the first prompt may have its tool call. The introduction has to be in the session's folder by then.
 */
async function startAnthropic(undo: Undo, file: string, isReady: () => boolean) {
  let last: Request | undefined;
  let count = 0;
  const events = async (request: Request) => {
    count += 1;
    const start = {
      id: `msg_${count}`, // Claude Code makes one message of two with the same id
      type: 'message',
      role: 'assistant',
      model: 'claude-haiku-4-5',
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 1, output_tokens: 1 },
    };
    // Every message, and not the last one: Claude Code puts one of its own behind the prompt.
    const all = JSON.stringify(request.messages);
    const reads = all.includes('Prompt 01') && !all.includes('"tool_result"');
    for (let tries = 0; reads && !isReady() && tries < 100; tries += 1) await sleep(100);
    const [block, delta] = reads
      ? [
          { type: 'tool_use', id: 'toolu_1', name: 'Read', input: {} },
          { type: 'input_json_delta', partial_json: JSON.stringify({ file_path: file }) },
        ]
      : [
          { type: 'text', text: '' },
          { type: 'text_delta', text: 'ok' },
        ];
    const stop = { stop_reason: reads ? 'tool_use' : 'end_turn', stop_sequence: null };
    return [
      { type: 'message_start', message: start },
      { type: 'content_block_start', index: 0, content_block: block },
      { type: 'content_block_delta', index: 0, delta },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: stop, usage: { output_tokens: 1 } },
      { type: 'message_stop' },
    ];
  };
  const answer = async (request: IncomingMessage, response: ServerResponse) => {
    if (request.method === 'HEAD') return response.writeHead(200).end();
    const { pathname } = new URL(request.url ?? '/', 'http://localhost');
    if (request.method !== 'POST' || pathname !== '/v1/messages') {
      request.resume();
      return response.writeHead(404).end();
    }
    last = (await json(request)) as Request;
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const event of await events(last)) {
      response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    }
    return response.end();
  };
  const server = createServer((request, response) => {
    answer(request, response).catch(() => response.destroy());
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  undo(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    last: () => last as Request,
  };
}

/** Claude Code's settings, connected to One Brain, with the hooks `onebrain connect` writes. */
function writeSettings(folder: string, stack: Stack, key: string): void {
  const save = (name: string, value: unknown) =>
    writeFileSync(join(folder, 'claude', name), JSON.stringify(value), { mode: 0o600 });
  for (const dir of ['home', 'claude', 'work']) mkdirSync(join(folder, dir), { recursive: true });
  writeFileSync(join(folder, 'work', 'notes.txt'), 'The shop\n');
  const settings = {};
  putMessageHooks(settings, messageHooks(process.execPath, cli));
  save('settings.json', settings);
  const env = { ONEBRAIN_URL: stack.url, ONEBRAIN_API_KEY: key };
  save('.claude.json', {
    hasCompletedOnboarding: true,
    theme: 'dark',
    projects: { [join(folder, 'work')]: { hasTrustDialogAccepted: true } },
    mcpServers: { onebrain: { type: 'stdio', command: process.execPath, args: [cli, 'mcp'], env } },
  });
}

/** One Claude Code session that gets the prompts one after the other. */
async function runSession(undo: Undo, folder: string, url: string): Promise<ChildProcess> {
  const { PATH, TERM, USER, TMPDIR } = process.env;
  const child = spawn(
    'claude',
    [
      ...['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose'],
      ...['--model', 'haiku', '--allowedTools', `Read,${TOOL}`],
    ],
    {
      cwd: join(folder, 'work'),
      env: {
        PATH,
        TERM,
        USER,
        TMPDIR,
        LANG: 'C.UTF-8',
        HOME: join(folder, 'home'),
        CLAUDE_CONFIG_DIR: join(folder, 'claude'),
        DISABLE_AUTOUPDATER: '1',
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        ANTHROPIC_BASE_URL: url,
        ANTHROPIC_AUTH_TOKEN: 'none',
        // Else Claude Code only names an MCP tool, and nobody sees what its definition takes.
        ENABLE_TOOL_SEARCH: 'false',
      },
      stdio: ['pipe', 'pipe', 'inherit'],
    },
  );
  undo(async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const gone = new Promise((resolve) => child.once('exit', resolve));
    child.kill('SIGTERM');
    const timer = setTimeout(() => child.kill('SIGKILL'), 5_000);
    await gone;
    clearTimeout(timer);
  });
  return child;
}

async function ask(child: ChildProcess, count: number, last: () => Request): Promise<Request[]> {
  const sent: Request[] = [];
  const results = createInterface({ input: child.stdout as NodeJS.ReadableStream });
  let took: ((error?: Error) => void) | undefined;
  results.on('line', (line) => {
    if (JSON.parse(line).type === 'result') took?.();
  });
  const gone = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  void gone.then(() => took?.(new Error('Claude Code ended before it had all prompts')));
  child.stdin?.on('error', () => {}); // its end says so
  for (let n = 1; n <= count; n += 1) {
    const content = `Prompt ${String(n).padStart(2, '0')}: say ok`;
    const prompt = { type: 'user', message: { role: 'user', content } };
    await new Promise<void>((resolve, reject) => {
      const late = new Error(`Claude Code did not answer prompt ${n} in time`);
      const timer = setTimeout(() => reject(late), PROMPT_MS);
      took = (error) => {
        clearTimeout(timer);
        if (error) reject(error);
        else resolve();
      };
      child.stdin?.write(`${JSON.stringify(prompt)}\n`);
    });
    sent.push(last());
  }
  took = undefined;
  // It ends by itself when its input does, and the hooks and `onebrain mcp` with it.
  child.stdin?.end();
  await Promise.race([gone, sleep(20_000, undefined, { ref: false })]);
  return sent;
}

export function main(argv: string[]): Promise<number> {
  return runScript(async (undo) => {
    const { prompts } = readOptions(argv, USAGE, { prompts: 20 });
    if (prompts < 3) throw new Missing(USAGE);
    let version: string;
    try {
      version = execFileSync('claude', ['--version'], { encoding: 'utf8' }).trim();
    } catch {
      throw new Missing('This needs the claude command on the PATH');
    }
    const stack = await startStack();
    undo(stack.stop);
    await stack.bootstrap('Kenso', 'admin@test', 'kenso');
    const admin = rest(stack, await stack.token('admin@test'));
    const agent = await admin.post('agents', { name: 'laptop', owner: 'admin@test' });
    const { key } = (await admin.post(`agents/${agent.body.id}/keys`, {})).body;

    // Paths of one length: they are in what Claude Code sends.
    const folder = mkdtempSync(join(tmpdir(), 'onebrain-tokens-'));
    undo(() => rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
    const session = async (name: string, agentMessages: boolean) => {
      await admin.patch('/v1/workspaces/kenso', { agentMessages });
      const own = join(folder, name);
      writeSettings(own, stack, key);
      if (agentMessages) makeMail(join(own, 'home'), 'claude-code'); // as `onebrain connect` does
      const mail = join(own, 'home/.config/onebrain/mail/claude-code');
      // The folder of the session has its id as its name. Other files there start with a dot.
      const ids = () => (existsSync(mail) ? readdirSync(mail).filter((id) => id[0] !== '.') : []);
      const isReady = () => !agentMessages || ids().some((id) => existsSync(join(mail, id, 'new')));
      const api = await startAnthropic(undo, join(own, 'work', 'notes.txt'), isReady);
      const last = await ask(await runSession(undo, own, api.url), prompts, api.last);
      return { last, id: ids()[0] };
    };
    const on = await session('with', true);
    // From the server itself, and not from the folder: what the client adds to it would be there too.
    // The words around the address are the command line's own.
    const about = { harness: 'claude-code', session: on.id, state: 'ended' };
    const card = on.id ? (await rest(stack, key).put('agent-sessions', about)).body : {};
    const { address } = card;
    const intro: Intro | null = address
      ? { parts: [startWords(null), addressWords(address)], address }
      : null;
    const off = await session('none', false);
    const sent = { on: inSession(on.last, intro), off: inSession(off.last, intro) };
    const total = (sizes: number[]) => sizes.at(-1) as number;
    const row = (what: string, chars: number) =>
      `| ${what} | ${chars} | ${Math.round(chars / 4)} |`;
    const more = moreIn(sent.on, sent.off);
    const words = intro ? lengthOf(intro, inJson) : 0;
    console.log(
      [
        '',
        `Claude Code ${version}, ${prompts} prompts, nobody writes`,
        '| the last request | characters | tokens, roughly |',
        '|---|---|---|',
        row('with messages', total(sent.on.sizes)),
        row('without', total(sent.off.sizes)),
        row('the difference', more),
        row('of it the definition of the tool', sent.on.definition),
        row('of it the introduction', words),
        row('of it anything else', more - sent.on.definition - words),
        '',
        `Prompts 2 to ${prompts} cost more: ${[...new Set(sent.on.sizes.slice(1).map((size, i) => size - (sent.off.sizes[i + 1] as number)))].join(', ')} characters`,
        `Claude Code puts at most ${AROUND_MOST} characters around each of its two parts. That is all that else may be.`,
        ...(words > INTRO_GOAL * 4
          ? [`The introduction is longer than the feature's goal of ${INTRO_GOAL} tokens.`]
          : []),
        'This is the most it can be: with the real API Claude Code may only name the tool until it is used.',
        '',
      ].join('\n'),
    );
    return judge(sent.on, sent.off, intro);
  });
}

if (import.meta.main) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
    setTimeout(() => process.exit(), 5_000).unref();
  });
}
