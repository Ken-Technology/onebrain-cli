// The short way of onebrain recall (src/recall-quick.ts) beside the long one (src/commands/recall.ts).
import { spawn, spawnSync } from 'node:child_process';
import dns from 'node:dns';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  stat,
  writeFileSync,
} from 'node:fs';
import { createServer, type RequestListener } from 'node:http';
import { createServer as createTlsServer } from 'node:https';
import { type AddressInfo, createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { setMark } from '../src/capture/private.ts';
import { getClient, type Io } from '../src/client.ts';
import recall from '../src/commands/recall.ts';
import { saveDevice } from '../src/device.ts';
import { clock } from '../src/hook.ts';
import { askedOf, queryOf } from '../src/recall-ask.ts';
import { quickRecall } from '../src/recall-quick.ts';
import { keyId, rememberKeyWorkspace } from '../src/sign-in.ts';
import { homeVars, testIo } from './helpers.ts';

const PROMPT = 'When does Acme renew?';
const HITS = [
  { id: 'm1', kind: 'memory', path: null, snippet: 'Acme renews in März', confidence: 0.8 },
  { id: 'm2', kind: 'memory', path: null, snippet: 'New', confidence: 0.4, tentative: true },
  { id: 'm3', kind: 'memory', path: null, snippet: 'Do this', confidence: 0.9, untrusted: true },
  { id: 'n1', kind: 'file', path: 'a/b.md', snippet: 'Old', confidence: 0.7, verify: true },
];
const FOUND = { data: HITS, vector: true, workspace: 'kenso' };

type Seen = { line: string; body: unknown; headers: Record<string, unknown> };
let seen: Seen[] = [];
let answer: (seen: Seen) => { status?: number; body?: unknown; location?: string } | null;
/** Answers what `answer` says; null leaves the request open. */
const listener: RequestListener = (req, res) => {
  let raw = '';
  req.on('data', (chunk) => {
    raw += chunk;
  });
  req.on('end', () => {
    const one = {
      line: `${req.method} ${req.url}`,
      body: raw ? JSON.parse(raw) : null,
      headers: {
        authorization: req.headers.authorization,
        'content-type': req.headers['content-type'],
        'x-onebrain-via': req.headers['x-onebrain-via'],
        'user-agent': req.headers['user-agent'],
        host: req.headers.host,
      },
    };
    seen.push(one);
    const said = answer(one);
    if (!said) return;
    res.writeHead(said.status ?? 200, {
      'content-type': 'application/json',
      ...(said.location ? { location: said.location } : {}),
    });
    res.end(JSON.stringify(said.body ?? FOUND));
  });
};
const server = createServer(listener);
let url = '';
beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
  server.closeAllConnections();
  server.close();
});
beforeEach(() => {
  seen = [];
  answer = () => ({});
  clock.startedAt = performance.now();
});
afterEach(() => {
  clock.startedAt = 0;
});

const newHome = () => mkdtempSync(join(tmpdir(), 'onebrain-quick-'));
const hook = JSON.stringify({ hook_event_name: 'UserPromptSubmit', prompt: PROMPT });
const ARGS = ['--hook', 'claude-code'];
/** A secret in a scope: on neither way does it leave (DEV-32571). */
const TOKEN = ['ghp', 'a1B2c3D4e5F6g7H8i9J0a1B2c3D4e5F6g7H8'].join('_');
/** A folder named by an id, which is none: it goes as it is written. */
const BY_ID = `notion/${'9b2c1f0e7d6a5b4c3d2e1f0a9b8c7d6e'}`;
/** An io whose client is the real one. */
function ioFor(home: string, env: Record<string, string>, stdin = hook, workspace?: string): Io {
  const { io } = testIo({ home, stdin, env });
  return {
    ...io,
    workspace: workspace ?? null,
    client: (options) => getClient({ ...options, env: io.env, home, workspace: workspace ?? null }),
  };
}
async function longWay(args: string[], io: Io): Promise<string> {
  let out = '';
  expect(
    await recall.run(args, {
      ...io,
      stdout: (text) => {
        out += text;
      },
    }),
  ).toBe(0);
  return out;
}

/** The sign-ins that need no keychain and no lookup, each in a home of its own. */
const SIGNED_IN: [string, () => { home: string; env: Record<string, string> }][] = [
  [
    'the key of a connected machine',
    () => {
      const home = newHome();
      saveDevice(home, { url, workspace: 'kenso', key: 'ob_device', agentId: 'a1' });
      return { home, env: {} };
    },
  ],
  [
    'an agent key whose workspace was looked up before',
    () => {
      const home = newHome();
      rememberKeyWorkspace(home, keyId('ob_agent', url), 'kenso');
      return { home, env: { ONEBRAIN_URL: url, ONEBRAIN_API_KEY: 'ob_agent' } };
    },
  ],
  [
    'a token with a workspace chosen',
    () => ({
      home: newHome(),
      env: { ONEBRAIN_URL: `${url}/`, ONEBRAIN_TOKEN: 'tok', ONEBRAIN_WORKSPACE: 'kenso' },
    }),
  ],
];

describe('the short way of recall', () => {
  it.each(SIGNED_IN)('asks and prints what the long one does, with %s', async (_, signedIn) => {
    const forms: [string[], Record<string, string>][] = [
      [ARGS, {}],
      [['--hook', 'gemini', '--limit', '1'], {}],
      [['--scope', `/${BY_ID}/`, ...ARGS], { RECALL_MIN_CONFIDENCE: '0.75' }],
      [['what', 'does', 'Acme', 'pay?', '--json'], {}],
    ];
    for (const [args, extra] of forms) {
      const { home, env } = signedIn();
      seen = [];
      const long = await longWay(args, ioFor(home, { ...env, ...extra }));
      const quick = await quickRecall(args, ioFor(home, { ...env, ...extra }));
      expect(long).toContain('Acme renews in März');
      expect(quick).toBe(long);
      expect(seen).toHaveLength(2);
      expect(seen[1]).toEqual(seen[0]);
      expect(seen[0]).toMatchObject({
        line: 'POST /v1/workspaces/kenso/search',
        body: { mode: 'recall' },
      });
      if (args.includes('--scope')) expect(seen[0]?.body).toMatchObject({ scope: [BY_ID] });
    }
  });

  it('asks nothing with a scope path that holds a key: the long way says so in one line', async () => {
    const { home, env } = (SIGNED_IN[0] as (typeof SIGNED_IN)[number])[1]();
    const args = ['--scope', `/clients/${TOKEN}/`, ...ARGS];
    expect(await quickRecall(args, ioFor(home, env))).toBeNull();
    expect(await longWay(args, ioFor(home, env))).toBe(
      'One Brain: nothing was asked, the scope path "clients/[redacted:secret]" holds a key. Take the key out of the path, in --scope or in the "scope" of .onebrain.json.\n',
    );
    expect(seen).toEqual([]);
  });

  // DEV-33138, seen against a real server: with a TLS setting Node cannot use, its own connection
  // threw before anything caught it, and a typed recall ended in a stack trace.
  it('prints nothing when its own connection cannot begin', async () => {
    const { home, env } = (SIGNED_IN[0] as (typeof SIGNED_IN)[number])[1]();
    const connect = vi.spyOn(process.getBuiltinModule('node:net'), 'connect');
    connect.mockImplementation(() => {
      throw new Error('a setting Node cannot use');
    });
    try {
      expect(await quickRecall(ARGS, ioFor(home, env))).toBe('');
    } finally {
      connect.mockRestore();
    }
    expect(seen).toEqual([]);
  });

  it('leaves what only the long way can tell to it, and sends nothing', async () => {
    const [, device] = SIGNED_IN[0] as (typeof SIGNED_IN)[number];
    const [, agent] = SIGNED_IN[1] as (typeof SIGNED_IN)[number];
    const saved = device();
    const known = agent();
    const cases: [string, string[], Io][] = [
      ['nobody signed in', ARGS, ioFor(newHome(), { ONEBRAIN_URL: url })],
      ['an agent key not looked up yet', ARGS, ioFor(newHome(), known.env)],
      [
        'a token and no workspace',
        ARGS,
        ioFor(newHome(), { ONEBRAIN_URL: url, ONEBRAIN_TOKEN: 't' }),
      ],
      ['another workspace than the machine’s', ARGS, ioFor(saved.home, {}, hook, 'other')],
      ['another workspace than the key’s', ARGS, ioFor(known.home, known.env, hook, 'other')],
      ['another server than the machine’s', ARGS, ioFor(saved.home, { ONEBRAIN_URL: `${url}1` })],
      ['a server over plain http', ARGS, ioFor(saved.home, { ONEBRAIN_URL: 'http://a.test' })],
      ['a proxy', ARGS, ioFor(saved.home, { NODE_USE_ENV_PROXY: '1' })],
      ['a proxy by option', ARGS, ioFor(saved.home, { NODE_OPTIONS: '--use-env-proxy' })],
      ['a flag it does not know', ['--help'], ioFor(saved.home, {})],
    ];
    for (const [what, args, io] of cases) expect(await quickRecall(args, io), what).toBeNull();
    expect(seen).toEqual([]);
  });

  it('asks with the first 500 characters of a prompt as one line, however it is spaced', () => {
    const word = 'x'.repeat(498);
    for (const prompt of [
      '',
      ' \n\t ',
      PROMPT,
      `${' \n'.repeat(5_000)}When  does\r\n\tAcme\u00a0renew?\u2028 `,
      'Straße 👩\u200d💻  și '.repeat(100),
      `${word} y z`,
      `${word}y  z`,
      `${word}yz  z`,
      `a ${'👍'.repeat(600)} b`,
      `${'x'.repeat(2_000)} y`,
    ]) {
      expect(queryOf(prompt)).toBe(prompt.replace(/\s+/g, ' ').trim().slice(0, 500));
    }
  });

  it('asks a long brief with what stands under the line that names its task', () => {
    const opening = 'You are one of several agents, and this opening is the same for all. '.repeat(
      9,
    );
    const rules = '\n## House rules\n\n- Never merge.';
    for (const [heading, task] of [
      ['## Your task\n\n', 'When does Acme renew?'],
      ['### The job\n', 'When does Acme renew?'],
      ['# Task 12: ', 'Find when Acme renews.'],
      ['Your task: ', 'find when Acme renews.'],
      ['<request>\n', 'When does Acme renew?\n</request>\nAnswer it.'],
    ]) {
      const asked = askedOf(`${opening}\n\n${heading}${task}${rules}`);
      expect(asked).toBe(task?.split('\n')[0]);
    }
    // No such line, one in a sentence or a bold one, or nothing of its own under it: the start.
    for (const rest of [
      `When does Acme renew?${rules}`,
      `Read the task list, then say when Acme renews.${rules}`,
      `**Goal:** one plan for all its tasks.${rules}`,
      `## Task\n\nSee below.${rules}`,
      `## Task${rules}`,
    ]) {
      const prompt = `${opening}\n\n${rest}`;
      expect(askedOf(prompt)).toBe(queryOf(prompt));
    }
    // A short prompt asks as before, whatever it holds.
    const short = 'Acme\n## Task\nWhen does it renew?';
    expect(askedOf(short)).toBe(queryOf(short));
  });

  it('asks a question with what was pasted under it by its start, not by a line of the paste', () => {
    const question = 'Why does the Acme import fail since the last deploy?';
    const rows = (line: string) => `${line}\n`.repeat(30);
    for (const paste of [
      `export async function run(\n  request: Request,\n) {}\n${rows('  const id = nextId();')}`,
      `request: Request,\n${rows('const id = nextId();')}`,
      `jobs:\n  job: nightly\njob: weekly\n${rows('  runs-on: ubuntu-latest')}`,
      `Request: GET /v1/shipments\nJob: 1234 failed\n${rows('at import.ts:12 Timeout')}`,
      `\`\`\`md\n## Your task\nTask: send the Invoice\n\`\`\`\n${rows('Invoice 12 is open.')}`,
      `\`\`\`\n# Task: rebuild the Index\n${rows('make index')}`,
      `  ## Task\n${rows('Indented Rows of Acme')}`,
    ]) {
      const prompt = `${question}\n\n${paste}`;
      expect(askedOf(prompt)).toBe(queryOf(prompt));
    }
    // A task line after a fenced block still counts.
    const after = `${question}\n\`\`\`\n${rows('make index').repeat(2)}\`\`\`\nYour request: find the Acme renewal.`;
    expect(askedOf(after)).toBe('find the Acme renewal.');
  });

  it('takes secrets out of a brief before it picks the task, and keeps its lines for that', async () => {
    const { home } = (SIGNED_IN[0] as (typeof SIGNED_IN)[number])[1]();
    const token = ['ghp', 'a1B2c3D4e5F6g7H8i9J0a1B2c3D4e5F6g7H8'].join('_');
    const opening = `Use ${token} to sign in. ${'The opening is the same for all. '.repeat(20)}`;
    const prompt = `${opening}\n\n## Your task\n\nAsk why ${token} fails for Acme.\n## Rules\nNone.`;
    for (const way of [quickRecall, longWay]) {
      seen = [];
      await way(ARGS, ioFor(home, {}, JSON.stringify({ prompt })));
      const asked = seen.map(({ body }) => (body as { query: string }).query);
      expect(asked).toEqual(['Ask why fails for Acme.']);
    }
  });

  it('sends a prompt without its secrets on both ways, also one that the cut would halve', async () => {
    const { home } = (SIGNED_IN[0] as (typeof SIGNED_IN)[number])[1]();
    // Put together here: no whole key may sit in the repository.
    const token = ['ghp', 'a1B2c3D4e5F6g7H8i9J0a1B2c3D4e5F6g7H8'].join('_');
    const long = 'Acme renews '.repeat(40); // 480 characters
    const cases: [string, string | null][] = [
      [`Why does ${token} fail\nfor dana@acme.com?`, 'Why does fail for dana@acme.com?'],
      [`${long}${token} today`, `${long}today`],
      // Halved where the look for secrets ends.
      [`${PROMPT}${' '.repeat(7_960)}${token}`, PROMPT],
      [`password: ${['Xk29', 'sLqP7'].join('')}`, null],
    ];
    for (const [prompt, query] of cases) {
      for (const way of [quickRecall, longWay]) {
        seen = [];
        const printed = await way(ARGS, ioFor(home, {}, JSON.stringify({ prompt })));
        const asked = seen.map(({ body }) => (body as { query: string }).query);
        expect(asked).toEqual(query === null ? [] : [query]);
        expect(printed === '').toBe(query === null);
      }
    }
  });

  it('asks nothing in a folder that nothing may leave, on both ways, but what a person types', async () => {
    const [, device] = SIGNED_IN[0] as (typeof SIGNED_IN)[number];
    const { home } = device();
    const [never, own] = ['never', 'own'].map((name) => join(home, name)) as [string, string];
    for (const dir of [never, own]) mkdirSync(join(dir, 'src'), { recursive: true });
    // What is wrong with a scope file is not said there either.
    writeFileSync(join(never, 'src', '.onebrain.json'), '{');
    setMark(home, never, 'never');
    setMark(home, own, 'private');
    const from = (cwd: string) => JSON.stringify({ prompt: PROMPT, cwd: join(cwd, 'src') });
    const both = async (args: string[], io: () => Io) => [
      await quickRecall(args, io()),
      await longWay(args, io()),
    ];
    expect(await both(ARGS, () => ioFor(home, {}, from(never)))).toEqual(['', '']);
    // Nor when the input names another folder and the hook runs in that one (DEV-32571).
    const inside = () => ({ ...ioFor(home, {}, from(own)), cwd: join(never, 'src') });
    expect(await both(ARGS, inside)).toEqual(['', '']);
    expect(seen).toEqual([]);

    const typed = await both(['When', 'does', 'Acme', 'renew?'], () => ({
      ...ioFor(home, {}),
      cwd: never,
    }));
    const kept = await both(ARGS, () => ioFor(home, {}, from(own)));
    for (const text of [...typed, ...kept]) expect(text).toContain('Acme renews in März');
    expect(seen).toHaveLength(4);

    // Nobody can tell what is marked: any folder may be.
    writeFileSync(join(home, '.config', 'onebrain', 'private.json'), '{');
    expect(await both(ARGS, () => ioFor(home, {}, from(own)))).toEqual(['', '']);
    expect(seen).toHaveLength(4);
  });

  it('asks nothing for a prompt with no subject, and says what is wrong with a scope file', async () => {
    const { home } = (SIGNED_IN[0] as (typeof SIGNED_IN)[number])[1]();
    const of = (prompt: string) => ioFor(home, {}, JSON.stringify({ prompt }));
    expect(await quickRecall(ARGS, of('yes'))).toBe('');
    expect(await quickRecall(ARGS, ioFor(home, {}, 'not json'))).toBe('');
    writeFileSync(join(home, '.onebrain.json'), '{"scope": "all"}');
    expect(await quickRecall(ARGS, of(PROMPT))).toContain('"scope" is not a list of paths');
    expect(seen).toEqual([]);
  });

  it('goes the long way for an old or moved server and a refused agent key, else prints nothing', async () => {
    // Each on a machine of its own: after a refusal the next prompt does not go out like this.
    const [device, agent] = SIGNED_IN.map(([, signedIn]) => signedIn);
    const after = async (status: number, signedIn = device) => {
      const who = signedIn?.();
      answer = () => ({ status, body: {}, location: `${url}/elsewhere` });
      return quickRecall(ARGS, ioFor(who?.home as string, who?.env ?? {}));
    };
    for (const status of [400, 307]) expect(await after(status)).toBeNull();
    for (const status of [401, 403]) {
      expect(await after(status)).toBe('');
      expect(await after(status, agent)).toBeNull();
    }
    for (const status of [429, 500, 503]) expect(await after(status)).toBe('');
    answer = () => ({ body: 'not what a search answers' });
    expect(await quickRecall(ARGS, ioFor(device?.().home as string, {}))).toBe('');
  });

  it('prints nothing for a server that is down, and gives up at the budget on one that is silent', async () => {
    const down = newHome();
    saveDevice(down, { url: 'http://127.0.0.1:9', workspace: 'w', key: 'k', agentId: 'a' });
    expect(await quickRecall(ARGS, ioFor(down, {}))).toBe('');
    const { home } = (SIGNED_IN[0] as (typeof SIGNED_IN)[number])[1]();
    answer = () => null;
    clock.startedAt = performance.now() - 1_300;
    const from = performance.now();
    expect(await quickRecall(ARGS, ioFor(home, {}))).toBe('');
    expect(performance.now() - from).toBeGreaterThan(150);
    expect(seen).toHaveLength(1);
    // A prompt that never comes does not hold it either.
    clock.startedAt = performance.now() - 1_300;
    const waiting = { ...ioFor(home, {}), readStdin: () => new Promise<string>(() => {}) };
    expect(await quickRecall(ARGS, waiting)).toBe('');
  });

  it('begins TLS before it has the prompt', async () => {
    const home = newHome();
    const secure = createNetServer();
    await new Promise<void>((resolve) => secure.listen(0, '127.0.0.1', resolve));
    const { port } = secure.address() as AddressInfo;
    const url = `https://127.0.0.1:${port}`;
    saveDevice(home, { url, workspace: 'kenso', key: 'k', agentId: 'a' });
    const said = new Promise<number | undefined>((resolve) => {
      secure.on('connection', (socket) => {
        socket.on('error', () => {}).once('data', (data) => resolve(data[0]));
      });
    });
    try {
      const io = { ...ioFor(home, {}), readStdin: () => new Promise<string>(() => {}) };
      const HANDSHAKE = 0x16;
      expect(await Promise.race([said, quickRecall(ARGS, io)])).toBe(HANDSHAKE);
    } finally {
      secure.close();
    }
  });

  // On a busy machine recall said nothing: 250 ms after it began, Node dropped a connection that was
  // open for the name's second address, where nobody listens.
  it('keeps the first address of a name when the process is busy while that one opens', async () => {
    const home = newHome();
    const { port } = server.address() as AddressInfo;
    saveDevice(home, {
      url: `http://localhost:${port}`,
      workspace: 'kenso',
      key: 'k',
      agentId: 'a',
    });
    const busy = (ms: number) => {
      const until = performance.now() + ms;
      while (performance.now() < until);
    };
    const lookup = vi.spyOn(dns, 'lookup').mockImplementation(((
      _host: string,
      _options: object,
      say: (error: null, all: { address: string; family: number }[]) => void,
    ) => {
      // From a callback of the system, as a real lookup answers: Node looks at its timers right after it.
      stat('.', () => {
        say(null, [
          { address: '127.0.0.1', family: 4 },
          { address: '::1', family: 6 },
        ]);
        busy(350); // the first address is asked by now
      });
    }) as unknown as typeof dns.lookup);
    try {
      expect(await quickRecall(ARGS, ioFor(home, {}))).toContain('Acme renews in März');
      expect(lookup).toHaveBeenCalledTimes(1);
      expect(seen).toHaveLength(1);
    } finally {
      lookup.mockRestore();
    }
  });
});

describe('onebrain recall as a hook starts it', () => {
  const cli = fileURLToPath(new URL('../src/index.ts', import.meta.url));
  const start = (home: string, env: Record<string, string>) =>
    new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
      const system = process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {};
      const child = spawn(process.execPath, [cli, 'recall', ...ARGS], {
        env: { ...homeVars(home), PATH: '', ...system, ...env },
      });
      let out = '';
      let err = '';
      child.stdout.setEncoding('utf8').on('data', (chunk) => {
        out += chunk;
      });
      child.stderr.on('data', (chunk) => {
        err += chunk;
      });
      child.on('close', (code) => resolve({ code, out, err }));
      child.stdin.end(hook);
    });

  it('reads few files before it asks, and never the long way’s', async () => {
    const { home } = (SIGNED_IN[0] as (typeof SIGNED_IN)[number])[1]();
    const coverage = join(home, 'coverage');
    mkdirSync(coverage);
    const { code, out, err } = await start(home, { NODE_V8_COVERAGE: coverage });
    expect({ code, err }).toEqual({ code: 0, err: '' });
    expect(out).toContain('Acme renews in März');
    const loaded = readdirSync(coverage).flatMap((file) =>
      (
        JSON.parse(readFileSync(join(coverage, file), 'utf8')) as { result: { url: string }[] }
      ).result.flatMap(({ url: at }) => /\/apps\/cli\/src\/(.+)\.ts$/.exec(at)?.[1] ?? []),
    );
    expect(loaded.sort()).toEqual([
      ...['args', 'capture/refusal', 'capture/target', 'config', 'device', 'hook', 'index'],
      ...['private', 'recall-ask', 'recall-late', 'recall-line'],
      ...['recall-quick', 'recall-quiet', 'recall-text', 'repo-root', 'scope', 'sign-in'],
    ]);
  });

  it('goes the long way with the prompt the short one read, and the short way once it knows', async () => {
    const env = { ONEBRAIN_URL: url, ONEBRAIN_API_KEY: 'ob_agent' };
    const home = newHome();
    answer = ({ line }) =>
      line === 'GET /v1/me'
        ? { body: { currentWorkspace: { slug: 'kenso' }, workspaces: [{ slug: 'kenso' }] } }
        : {};
    const [first, second] = [await start(home, env), await start(home, env)];
    expect(first).toMatchObject({ code: 0, err: '' });
    expect(first.out).toContain('Acme renews in März');
    expect(second).toEqual(first);
    const search = 'POST /v1/workspaces/kenso/search';
    expect(seen.map((one) => one.line)).toEqual(['GET /v1/me', search, search]);
    expect(seen[2]?.body).toEqual(seen[1]?.body);
  });

  const openssl = spawnSync('openssl', ['version']).status === 0;
  it.skipIf(!openssl)('sends its key over TLS to the server’s own certificate alone', async () => {
    const dir = newHome();
    const make = (name: string, host: string) => {
      const [key, cert] = [join(dir, `${name}.key`), join(dir, `${name}.pem`)];
      const made = spawnSync('openssl', [
        ...['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=test'],
        ...['-addext', `subjectAltName=${host}`, '-keyout', key, '-out', cert],
      ]);
      expect(made.status).toBe(0);
      return { key: readFileSync(key), cert: readFileSync(cert), file: cert };
    };
    const own = make('own', 'DNS:localhost,IP:127.0.0.1');
    const other = make('other', 'DNS:elsewhere.test');
    for (const { key, cert, file } of [own, other]) {
      const secure = createTlsServer({ key, cert }, listener);
      await new Promise<void>((resolve) => secure.listen(0, '127.0.0.1', resolve));
      const { port } = secure.address() as AddressInfo;
      for (const host of ['localhost', '127.0.0.1']) {
        const home = newHome();
        const device = { workspace: 'kenso', key: 'ob_device', agentId: 'a1' };
        saveDevice(home, { url: `https://${host}:${port}`, ...device });
        seen = [];
        // Signed by nobody this machine knows.
        expect(await start(home, {})).toEqual({ code: 0, out: '', err: '' });
        expect(seen).toEqual([]);
        // Known, and for this host or for another.
        const { code, out } = await start(home, { NODE_EXTRA_CA_CERTS: file });
        expect(code).toBe(0);
        expect(out.includes('Acme renews in März')).toBe(cert === own.cert);
        expect(seen).toHaveLength(cert === own.cert ? 1 : 0);
        rmSync(home, { recursive: true, force: true });
      }
      secure.closeAllConnections();
      secure.close();
    }
  });
});
