// DEV-32624: the memories each harness holds come in once, private, and only then does the harness's
// own memory go off. Every name and text here is invented.
import { spawn } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { redact } from '@useonebrain/sdk/redaction';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { findFolders, type HarnessFolder } from '../src/agents/folders.ts';
import type { ClientName } from '../src/agents/index.ts';
import { undoAll } from '../src/agents/ledger.ts';
import { setMark } from '../src/capture/private.ts';
import { connect } from '../src/client.ts';
import {
  type BroughtIn,
  bringIn,
  type HarnessMemory,
  type Imported,
  importHarnessMemories,
  readHarnessMemories,
  switchOff,
} from '../src/connect/memories.ts';
import { type FakeReply, type FakeRoutes, fakeApi, serveFake } from './helpers.ts';

const windows = process.platform === 'win32';
const PATH = '/v1/workspaces/acme/memories';
const written = new Date('2026-10-05T08:30:00.000Z');
const topic = (name: string, description: string, body: string) =>
  `---\nname: ${name}\ndescription: ${description}\nmetadata:\n  type: project\n---\n\n${body}\n`;

/** One recorded folder of each harness: 5 memories in Claude Code, 3 in Codex, 2 in Gemini CLI. */
const HOME: Record<string, string> = {
  '.claude/settings.json':
    '{\n    "model": "opus",\n    "autoMemoryDirectory": "~/notes/claude"\n}',
  '.claude/projects/-work-shop/memory/MEMORY.md': '- [Tests](tests.md) - how to run them\n',
  '.claude/projects/-work-shop/memory/tests.md': topic(
    'shop-tests',
    'How the shop runs its tests',
    'Run `make check` before a push.',
  ),
  '.claude/projects/-work-shop/memory/style.md': 'Buttons are green.\n',
  '.claude/projects/-work-shop/memory/data.json': '{}',
  '.claude/projects/-work-shop/session.jsonl': '{}',
  '.claude/projects/-work-blog/memory/MEMORY.md': 'The blog is built with Hugo.\n',
  '.claude/agent-memory/reviewer/MEMORY.md': 'Reviews start with the tests.\n',
  'notes/claude/release.md': 'Releases go out on Tuesdays.\n',
  '.codex/config.toml': '# mine\n[features]\nmemories = true # on\nother = 1\n',
  '.codex/memories/MEMORY.md': '# Shop\nThe API listens on port 4000.\n',
  '.codex/memories/rollout_summaries/one.md': 'Moved the cart to its own service.\n',
  '.codex/memories/.git/description.md': 'not a memory',
  '.codex/memories/state.sqlite': 'not text',
  '.codex/memories_v2/shop.txt': 'Prices are kept in cents.\n',
  '.cursor/hooks.json': '{}',
  '.gemini/settings.json': '{}',
  '.gemini/GEMINI.md':
    '# Mine\nAnswer in English.\n\n## Gemini Added Memories\n- The user likes short answers.\n- The user works in Lisbon.\n\n## Rules\nNo tabs.\n',
  '.gemini/tmp/shop/memory/deploy.md': 'Deploys need a tag.\n',
  '.gemini/tmp/shop/logs.json': '[]',
};

function put(home: string, path: string, text: string, at = written): void {
  const file = join(home, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
  utimesSync(file, at, at);
}

function recorded(files = HOME): string {
  const home = mkdtempSync(join(tmpdir(), 'onebrain-harness-'));
  for (const [path, text] of Object.entries(files)) put(home, path, text);
  return home;
}

type Sent = {
  text: string;
  folder?: string;
  visibility?: string;
  validFrom: string;
  source: { kind: string; ref: string; batch: string };
};

/** Saves as the server does: the same words again answer 200. `refuse` may answer first. */
function server(refuse: (text: string) => FakeReply | null = () => null) {
  const kept = new Set<string>();
  const { api, calls } = fakeApi({
    [`POST ${PATH}`]: (call) => {
      const { text } = call.body as Sent;
      const refusal = refuse(text);
      if (refusal) return refusal;
      const status = kept.has(text) ? 200 : 201;
      kept.add(text);
      return { status, body: { id: `m${kept.size}`, text } };
    },
  });
  return { api, calls, kept, sent: () => calls.map((call) => call.body as Sent) };
}
const refused = (code: string, status = 400, extra = {}): FakeReply => ({
  status,
  body: { error: { code, message: 'No', ...extra } },
});
/** The server's rule for every save: no guesses, and no state of a task. */
const guess = refused('invalid_request', 400, { reason: 'tentative' });

const counts = (some: Partial<Imported>): Imported => ({
  imported: 0,
  already: 0,
  leftOut: 0,
  failed: 0,
  ...some,
});
const brought = (some: Partial<BroughtIn>): BroughtIn => ({
  ...counts(some),
  held: 0,
  waiting: 0,
  off: false,
  leftOn: [],
  files: expect.anything(),
  ...some,
});

const ALL: ClientName[] = ['claude-code', 'codex', 'cursor', 'gemini'];
/** What connect does: every harness of the home, one after the other. */
async function connectAll(
  api: ReturnType<typeof server>['api'],
  home: string,
  now = new Date('2026-12-01T09:00:00Z'),
  url = 'https://one.test',
) {
  const folders = findFolders(home, {});
  const to = { api, workspace: 'acme', server: url };
  const all = {} as Record<ClientName, Awaited<ReturnType<typeof bringIn>>>;
  for (const client of ALL) all[client] = await bringIn(to, client, folders, home, { now });
  return all;
}
/** One harness, as connect calls it. */
const bring = (
  api: ReturnType<typeof server>['api'],
  home: string,
  client: ClientName,
  options: Parameters<typeof bringIn>[4] = {},
) => {
  const to = { api, workspace: 'acme', server: 'https://one.test' };
  return bringIn(to, client, findFolders(home, {}), home, options);
};
const folderOf = (home: string, client: ClientName) =>
  findFolders(home, {}).find((folder) => folder.client === client) as HarnessFolder;
const read = (home: string, client: ClientName) =>
  readHarnessMemories(folderOf(home, client), home);
const claudeSetting = (home: string, dir = '.claude') =>
  JSON.parse(readFileSync(join(home, dir, 'settings.json'), 'utf8')).autoMemoryEnabled;
const codexConfig = (home: string) => readFileSync(join(home, '.codex/config.toml'), 'utf8');

afterEach(() => vi.useRealTimers());

describe('readHarnessMemories', () => {
  it('finds what Claude Code keeps, with title, description, source and date', () => {
    const memories = read(recorded(), 'claude-code');
    expect(memories.map(({ text }) => text).sort()).toEqual([
      'Buttons are green.\n\nSource: Claude Code memory',
      'Releases go out on Tuesdays.\n\nSource: Claude Code memory',
      'Reviews start with the tests.\n\nSource: Claude Code memory',
      'The blog is built with Hugo.\n\nSource: Claude Code memory',
      'shop-tests\nHow the shop runs its tests\n\nRun `make check` before a push.\n\nSource: Claude Code memory',
    ]);
    for (const memory of memories) {
      expect(memory.client).toBe('claude-code');
      expect(memory.validFrom).toBe(written.toISOString());
      expect(memory.ref).toMatch(/^harness:claude-code:[0-9a-f]{64}$/);
      expect(redact(memory.ref).text).toBe(memory.ref); // the server masks refs too
    }
    expect(new Set(memories.map(({ ref }) => ref)).size).toBe(5);
  });

  it("takes the facts of Claude Code's MEMORY.md itself, beside topic files", () => {
    const memory = '.claude/projects/-shop/memory';
    const index = (...lines: string[]) => {
      const topics = {
        [`${memory}/deploy.md`]: 'Deploys need a tag.\n',
        [`${memory}/tests.md`]: 'Run make check.\n',
      };
      const home = recorded({
        '.claude/settings.json': '{}',
        [`${memory}/MEMORY.md`]: lines.join('\n'),
        ...topics,
      });
      const texts = read(home, 'claude-code').map(({ text }) => text);
      return texts.filter((text) => !Object.values(topics).some((one) => text.startsWith(one)));
    };
    const pointers = [
      '- [How we deploy](deploy.md) — tags, and who may',
      '* **[Tests](./tests.md)**: make check',
      '- `tests.md` - make check',
      '- See deploy.md.',
    ];
    expect(index('# Memory', '', '## Topics', ...pointers)).toEqual([]);
    const facts = [
      '# Memory',
      '- The shop runs on port 4000.',
      '- Never push on a Friday, see [deploys](deploy.md).',
      '- [The old wiki](wiki.md) is gone, ask Ada.',
      '## People',
      '### Ops',
      'Ada holds the keys.',
    ];
    const [head, port, friday, wiki, people, ops, ada] = facts;
    expect(
      index(
        ...[
          head,
          port,
          pointers[0],
          friday,
          wiki,
          '## Topics',
          pointers[1],
          people,
          ops,
          ada,
          '## More',
          pointers[2],
        ].map(String),
      ),
    ).toEqual([`${facts.join('\n')}\n\nSource: Claude Code memory`]);
  });

  describe('a line of MEMORY.md that names a memory file', () => {
    const memory = '.claude/projects/-shop/memory';
    const itself = (index: string, files: Record<string, string> = {}) => {
      const beside = {
        'deploy.md': 'Deploys need a tag.\n',
        'sub/tests.md': 'Run make check.\n',
        ...files,
      };
      const home = recorded({
        '.claude/settings.json': '{}',
        [`${memory}/MEMORY.md`]: index,
        ...Object.fromEntries(
          Object.entries(beside).map(([name, text]) => [`${memory}/${name}`, text]),
        ),
      });
      const [own = null, ...more] = read(home, 'claude-code')
        .filter(({ path }) => path === join(home, memory, 'MEMORY.md'))
        .map(({ text }) => text.replace(/\n\nSource: Claude Code memory$/, ''));
      expect(more).toEqual([]);
      return own;
    };

    it.each([
      '- [Deploys](deploy.md)',
      '- [Deploys](deploy.md) — tags, and who may',
      '1. deploy.md: tags',
      '- Deploys: [[deploy]]',
      '[[deploy]]',
      '[[deploy|How we deploy]], [[tests]]',
      '* [[Deploy.md]] (tags)',
      '- [Tests](sub/tests.md#shop)',
      '| [Deploys](deploy.md) | tags |',
      '| Topic | File |\n|---|:--|\n| Deploys | deploy.md |\n| Tests | [[tests]] |',
    ])('is a pointer: %j', (line) => {
      expect(itself(`# Memory\n\n## Topics\n${line}\n`)).toBeNull();
    });

    it.each([
      'deploy.md is outdated, ask Ada',
      '- deploy.md is outdated, ask Ada',
      '- [Deploys](deploy.md) is outdated, ask Ada',
      '- [Deploys](deploy.md) — outdated, ask Ada',
      '| [Deploys](deploy.md) | is outdated, ask Ada |',
      '[[deploy]]: never on a Friday',
      '- The [[deploy]] of the shop runs at night',
      '- [Deploys](deploy.md) — the staging server takes the port of the shop',
      '- [Never push to main without a word to Ada](deploy.md)',
      '- [Ports](deploy.md): the API on 4000',
      '- [Deploys](https://wiki.test/deploy.md)',
      '- [Wiki](wiki.md)',
      '| Port | File |\n|---|---|\n| 4000 | server.ts |',
    ])('is a fact: %j', (line) => {
      expect(itself(`# Memory\n${line}\n`)).toBe(`# Memory\n${line}`);
    });

    it('comes in once when it stands in the file too, word for word', () => {
      const files = { 'people.md': '# People\n\nAda holds the keys.\n- Ben is on call.\n' };
      expect(itself('- Ada holds the keys.\n* Ben is on call.\n', files)).toBeNull();
      expect(itself('- Ada holds the keys\n- Ada holds the keys. Not Ben.\n', files)).toBe(
        '- Ada holds the keys\n- Ada holds the keys. Not Ben.',
      );
    });
  });

  it('finds the memories in folders below too, and follows no link round in a circle', () => {
    const home = recorded({
      '.claude/settings.json': '{}',
      '.claude/projects/-shop/memory/MEMORY.md': '- [Tests](sub/deep/tests.md)\n',
      '.claude/projects/-shop/memory/sub/deep/tests.md': 'Run make check.\n',
      '.claude/projects/-shop/memory/.trash/old.md': 'Not any more.\n',
      '.claude/agent-memory/reviewer/notes/order.md': 'Tests first.\n',
      '.gemini/settings.json': '{}',
      '.gemini/tmp/shop/memory/ops/deploy.md': 'Deploys need a tag.\n',
      'elsewhere/shared.md': 'Shared by a link.\n',
    });
    if (process.platform !== 'win32') {
      const memory = join(home, '.claude/projects/-shop/memory');
      symlinkSync(memory, join(memory, 'sub/round'));
      symlinkSync(join(home, 'elsewhere'), join(memory, 'linked'));
    }
    const first = (client: ClientName) => read(home, client).map(({ text }) => text.split('\n')[0]);
    expect(first('claude-code').sort()).toEqual([
      'Run make check.',
      ...(process.platform === 'win32' ? [] : ['Shared by a link.']),
      'Tests first.',
    ]);
    expect(first('gemini')).toEqual(['Deploys need a tag.']);
  });

  it('finds the text files of both Codex stores', () => {
    expect(read(recorded(), 'codex').map(({ text }) => text)).toEqual([
      '# Shop\nThe API listens on port 4000.\n\nSource: Codex memory',
      'Moved the cart to its own service.\n\nSource: Codex memory',
      'Prices are kept in cents.\n\nSource: Codex memory',
    ]);
  });

  it("finds Gemini CLI's project memories and only its own section of GEMINI.md", () => {
    expect(read(recorded(), 'gemini').map(({ text }) => text)).toEqual([
      'Deploys need a tag.\n\nSource: Gemini CLI memory',
      '- The user likes short answers.\n- The user works in Lisbon.\n\nSource: Gemini CLI memory',
    ]);
  });

  it('finds nothing in Cursor, in an empty folder and in empty files', () => {
    expect(read(recorded(), 'cursor')).toEqual([]);
    const home = recorded({
      '.claude/projects/-a/memory/empty.md': ' \n',
      '.codex/auth.json': '{}',
      '.gemini/GEMINI.md': '# No memories here\n',
    });
    for (const client of ['claude-code', 'codex', 'gemini'] as const) {
      expect(read(home, client)).toEqual([]);
    }
  });

  it('reads quoted and folded frontmatter, and Windows line ends', () => {
    const home = recorded({
      '.claude/projects/-a/memory/a.md':
        '---\r\nname: "The \\"big\\" one"\r\ndescription: >-\r\n  Two lines\r\n  of it\r\ntype: user\r\n---\r\nBody.\r\n',
    });
    expect(read(home, 'claude-code')[0]?.text).toBe(
      'The "big" one\nTwo lines of it\n\nBody.\n\nSource: Claude Code memory',
    );
  });

  it('keeps a title with no body, and reads a file named GEMINI.md whole outside Gemini CLI', () => {
    const home = recorded({
      '.claude/projects/-a/memory/GEMINI.md': 'Gemini reviews the copy.\n',
      '.claude/projects/-a/memory/title.md': '---\nname: only-a-name\n---\n',
    });
    expect(read(home, 'claude-code').map(({ text }) => text)).toEqual([
      'Gemini reviews the copy.\n\nSource: Claude Code memory',
      'only-a-name\n\nSource: Claude Code memory',
    ]);
  });

  it('cuts a long title without breaking a character', () => {
    const home = recorded({
      '.claude/projects/-a/memory/long.md': `---\nname: ${'x'.repeat(199)}🧠\n---\nBody.\n`,
    });
    expect(read(home, 'claude-code')[0]?.text).toMatch(/^x{199}\nBody\./);
  });

  it("finds the subagents' memory in the projects Claude Code knows, theirs alone", () => {
    const home = recorded({
      '.claude/settings.json': '{}',
      '.claude-b/settings.json': '{}',
      'work/shop/.claude/agent-memory/reviewer/MEMORY.md': 'Shop reviews start with the cart.\n',
      'work/shop/.claude/agent-memory-local/tester/seeds.md': 'Seeds live in one file.\n',
      'work/blog/.claude/agent-memory/writer/MEMORY.md': 'Posts are short.\n',
      'work/other/.claude/agent-memory/x/MEMORY.md': 'Claude Code was never opened here.\n',
    });
    // The default folder's state file is in the home folder, any other one's in the folder itself.
    const state = (...paths: string[]) =>
      JSON.stringify({ projects: Object.fromEntries(paths.map((path) => [path, {}])) });
    put(home, '.claude.json', state(join(home, 'work/shop'), join(home, 'gone'), 'not/absolute'));
    put(home, '.claude-b/.claude.json', state(join(home, 'work/blog')));
    const said = findFolders(home, {}).map((folder) =>
      readHarnessMemories(folder, home).map(({ text }) => text.split('\n')[0]),
    );
    expect(said).toEqual([
      ['Shop reviews start with the cart.', 'Seeds live in one file.'],
      ['Posts are short.'],
    ]);
  });

  it('masks a text before it is cut, so no half of a secret is left at a cut', () => {
    const key = ['sk_live', '4eC39HqLyjWDarjtT1zdp7dc'].join('_');
    const home = recorded({ '.claude/projects/-a/memory/keys.md': `${key} `.repeat(3000) });
    const parts = read(home, 'claude-code');
    expect(parts.length).toBeGreaterThan(1);
    for (const { text } of parts) expect(text).not.toMatch(/sk_live|4eC39|WDarj|zdp7dc/);
  });

  it('keeps the ref of a file that changed, and gives it the new date', () => {
    const home = recorded();
    const file = '.claude/projects/-work-shop/memory/style.md';
    const green = read(home, 'claude-code').find(({ text }) => text.includes('green'));
    put(home, file, 'Buttons are blue.\n', new Date('2026-11-01T00:00:00Z'));
    const blue = read(home, 'claude-code').find(({ text }) => text.includes('blue'));
    expect(blue?.ref).toBe(green?.ref);
    expect(blue?.validFrom).toBe('2026-11-01T00:00:00.000Z');
  });

  it('splits a text over the limit at its headings, and a long section at a line end', () => {
    const line = (word: string) => `${word} ${'x'.repeat(90)}\n`;
    const section = (n: number, lines: number) => `## Part ${n}\n${line(`s${n}`).repeat(lines)}`;
    const body = section(1, 120) + section(2, 120) + section(3, 300);
    const home = recorded({
      '.claude/projects/-a/memory/long.md': topic('Long notes', 'All of it', body),
    });
    const parts = read(home, 'claude-code');
    expect(parts.length).toBeGreaterThan(2);
    for (const { text } of parts) {
      expect(text.length).toBeLessThanOrEqual(20_000);
      expect(text).toMatch(/^Long notes/);
      expect(text).toMatch(/\n\nSource: Claude Code memory$/);
    }
    expect(parts[1]?.text).toMatch(/^Long notes \(part 2\)\n## Part 2\n/);
    // Nothing is lost and nothing is said twice.
    const lines = parts.flatMap(({ text }) => text.split('\n'));
    expect(lines.filter((text) => /^s\d x+$/.test(text))).toHaveLength(540);
    const base = parts[0]?.ref;
    expect(parts.map(({ ref }) => ref)).toEqual(
      parts.map((_, i) => (i === 0 ? base : `${base}#part-${i + 1}`)),
    );
  });

  it('cuts one line longer than the limit without breaking a character', () => {
    const home = recorded({ '.claude/projects/-a/memory/line.md': '🧠'.repeat(25_000) });
    const parts = read(home, 'claude-code');
    const said = parts.map(({ text }) => text.replace('\n\nSource: Claude Code memory', ''));
    expect(said.join('')).toBe('🧠'.repeat(25_000));
    expect(said.some((text) => /\p{Surrogate}/u.test(text))).toBe(false); // half a character
  });

  it.skipIf(windows || process.getuid?.() === 0)(
    'throws for a file it may not read, so that nobody takes it for imported',
    async () => {
      const home = recorded();
      const file = join(home, '.claude/projects/-work-shop/memory/style.md');
      chmodSync(file, 0o000);
      const { api, calls } = server();
      const folders = findFolders(home, {});
      const to = { api, workspace: 'acme', server: 'https://one.test' };
      await expect(bringIn(to, 'claude-code', folders, home)).rejects.toThrow('EACCES');
      expect(calls).toHaveLength(0);
      expect(claudeSetting(home)).toBeUndefined();
    },
  );
});

describe('importHarnessMemories', () => {
  const memory = (n: number, text: string): HarnessMemory => ({
    client: 'codex',
    ref: `harness:codex:${n}`,
    text,
    validFrom: written.toISOString(),
    path: `/${n}.md`,
  });

  it('sends each as a private import, and counts what came in', async () => {
    const { api, sent } = server();
    const memories = [memory(1, 'One.'), memory(2, 'Two.'), memory(1, 'One.')];
    expect(await importHarnessMemories(api, 'acme', memories)).toEqual(counts({ imported: 2 }));
    expect(sent()[0]).toEqual({
      text: 'One.',
      visibility: 'private',
      validFrom: written.toISOString(),
      source: {
        kind: 'import',
        ref: 'harness:codex:1',
        batch: expect.stringMatching(/^[0-9a-f-]{36}$/),
      },
    });
    expect(await importHarnessMemories(api, 'acme', memories)).toEqual(counts({ already: 2 }));
  });

  it('masks a secret before it leaves the machine', async () => {
    const { api, sent } = server();
    const key = ['sk_live', '4eC39HqLyjWDarjtT1zdp7dc'].join('_');
    await importHarnessMemories(api, 'acme', [
      memory(1, `The key is ${key}.`),
      memory(2, 'password: hunter22-Tango'),
    ]);
    expect(JSON.stringify(sent())).not.toContain(key);
    expect(JSON.stringify(sent())).not.toContain('hunter22');
    expect(JSON.stringify(sent())).toContain('[redacted:secret]');
  });

  it('counts a refusal as failed, a guess as left out, and a forgotten one as settled', async () => {
    const answers: Record<string, FakeReply> = {
      'Bad.': refused('invalid_request'),
      'Guess.': guess,
      'Doing it.': refused('invalid_request', 400, { reason: 'task_state' }),
      'Old.': refused('forgotten', 409),
    };
    const { api } = server((text) => answers[text] ?? null);
    const memories = [...Object.keys(answers), 'New.'].map((text, i) => memory(i, text));
    expect(await importHarnessMemories(api, 'acme', memories)).toEqual({
      imported: 1,
      already: 1,
      leftOut: 2,
      failed: 1,
    });
  });

  it.each<[string, () => FakeReply]>([
    [
      'is gone',
      () => {
        throw new TypeError('fetch failed');
      },
    ],
    ['answers 503', () => refused('busy', 503)],
    ['is over its limit', () => refused('too_many_requests', 429)],
  ])('stops waiting on a server that %s', async (_, answer) => {
    vi.useFakeTimers();
    let tries = 0;
    const { api } = fakeApi({
      [`POST ${PATH}`]: () => {
        tries++;
        return answer();
      },
    });
    const memories = Array.from({ length: 100 }, (_, i) => memory(i, `Text ${i}`));
    const done = importHarnessMemories(api, 'acme', memories);
    await vi.advanceTimersByTimeAsync(31_000); // the waits of one request that never gets through
    expect(await done).toEqual(counts({ failed: 100 }));
    expect(tries).toBe(8 * 6); // the eight in flight, six tries each
  });
});

describe('switchOff', () => {
  it('switches off Claude Code and Codex through the ledger, and undo gives back every byte', () => {
    const home = recorded();
    expect(switchOff(folderOf(home, 'claude-code'), home)).toBe('off');
    expect(switchOff(folderOf(home, 'codex'), home)).toBe('off');
    expect(claudeSetting(home)).toBe(false);
    expect(codexConfig(home)).toBe('# mine\n[features]\nmemories = false # on\nother = 1\n');
    expect(undoAll(home).map(({ result }) => result)).toEqual(['restored', 'restored']);
    for (const file of ['.claude/settings.json', '.codex/config.toml']) {
      expect(readFileSync(join(home, file), 'utf8')).toBe(HOME[file]);
    }
  });

  it('makes the settings file when there is none, and undo removes it', () => {
    const home = recorded({ '.claude/.claude.json': '{}', '.codex/auth.json': '{}' });
    switchOff(folderOf(home, 'claude-code'), home);
    switchOff(folderOf(home, 'codex'), home);
    expect(claudeSetting(home)).toBe(false);
    expect(codexConfig(home)).toBe('[features]\nmemories = false\n');
    undoAll(home);
    expect(existsSync(join(home, '.claude/settings.json'))).toBe(false);
    expect(existsSync(join(home, '.codex/config.toml'))).toBe(false);
  });

  it('says so, and writes nothing, for a harness with no such setting', () => {
    const home = recorded();
    expect(switchOff(folderOf(home, 'gemini'), home)).toBe('no_setting');
    expect(switchOff(folderOf(home, 'cursor'), home)).toBe('no_setting');
    expect(readFileSync(join(home, '.gemini/settings.json'), 'utf8')).toBe('{}');
    expect(undoAll(home)).toEqual([]);
  });
});

describe('bringIn', () => {
  it('brings in every harness of a home, all private, and only then switches them off', async () => {
    const home = recorded();
    const { api, sent, calls } = server();
    expect(await connectAll(api, home)).toEqual({
      'claude-code': brought({ imported: 5, off: true }),
      codex: brought({ imported: 3, off: true }),
      cursor: brought({}),
      gemini: brought({ imported: 2 }),
    });
    expect(sent()).toHaveLength(10);
    for (const body of sent()) {
      expect(body.visibility).toBe('private');
      expect(body).not.toHaveProperty('folder');
      expect(body.source.kind).toBe('import');
    }
    expect(claudeSetting(home)).toBe(false);
    expect(codexConfig(home)).toContain('memories = false');
    // The harness's files are all still there.
    for (const [path, text] of Object.entries(HOME)) {
      if (!/settings\.json$|config\.toml$/.test(path)) {
        expect(readFileSync(join(home, path), 'utf8')).toBe(text);
      }
    }

    // A second connect sends nothing, not even to be told so.
    const again = await connectAll(api, home);
    expect(again['claude-code']).toEqual(brought({ already: 5, off: true }));
    expect(again.codex).toEqual(brought({ already: 3, off: true }));
    expect(calls).toHaveLength(10);
  });

  it('leaves a harness on when one of its uploads failed, until a later run gets it in', async () => {
    const home = recorded();
    let down = true;
    const { api, calls } = server((text) =>
      down && text.includes('Buttons') ? refused('invalid_request') : null,
    );
    const first = await connectAll(api, home);
    expect(first['claude-code']).toEqual(brought({ imported: 4, failed: 1 }));
    expect(first.codex.off).toBe(true);
    expect(readFileSync(join(home, '.claude/settings.json'), 'utf8')).toBe(
      HOME['.claude/settings.json'],
    );
    down = false;
    const before = calls.length;
    const second = await connectAll(api, home);
    expect(second['claude-code']).toEqual(brought({ imported: 1, already: 4, off: true }));
    expect(calls.length - before).toBe(1);
    expect(claudeSetting(home)).toBe(false);
  });

  it('imports a file that changed since as new', async () => {
    const home = recorded();
    const { api, sent } = server();
    await connectAll(api, home);
    put(home, '.codex/memories_v2/shop.txt', 'Prices are kept in euros.\n');
    expect((await connectAll(api, home)).codex).toEqual(
      brought({ imported: 1, already: 2, off: true }),
    );
    expect(sent().at(-1)?.text).toContain('euros');
  });

  it('starts over for another server: what one holds says nothing about the next', async () => {
    const home = recorded();
    await connectAll(server().api, home);
    const next = server();
    const there = await connectAll(next.api, home, undefined, 'https://two.test');
    expect(there['claude-code'].imported).toBe(5);
    expect(there.gemini.imported).toBe(2);
  });

  it.skipIf(windows)(
    'reads folders that share their files once, and waits for all of them',
    async () => {
      const home = recorded();
      for (const name of ['.claude-b', '.claude-c']) {
        mkdirSync(join(home, name));
        symlinkSync(join(home, '.claude/projects'), join(home, name, 'projects'));
      }
      symlinkSync(join(home, '.claude/settings.json'), join(home, '.claude-b/settings.json'));
      writeFileSync(join(home, '.claude-c/settings.json'), '{}');
      let down = true;
      const { api, calls } = server((text) =>
        down && text.includes('Hugo') ? refused('invalid_request') : null,
      );
      const first = await connectAll(api, home);
      expect(first['claude-code']).toEqual(brought({ imported: 4, failed: 1 }));
      expect(calls).toHaveLength(10);
      // The memory that failed is in .claude-c's folder too.
      expect(claudeSetting(home, '.claude-c')).toBeUndefined();
      down = false;
      // Each file counts once, however many folders lead to it.
      expect((await connectAll(api, home))['claude-code']).toEqual(
        brought({ imported: 1, already: 4, off: true }),
      );
      expect(claudeSetting(home)).toBe(false);
      expect(claudeSetting(home, '.claude-c')).toBe(false);
    },
  );

  it('keeps importing what is new from Gemini CLI, once a day', async () => {
    const home = recorded();
    const { api, sent } = server();
    const at = (time: string) => connectAll(api, home, new Date(time)).then((all) => all.gemini);
    expect((await at('2026-12-01T09:00:00Z')).imported).toBe(2);
    put(home, '.gemini/tmp/shop/memory/hours.md', 'The shop opens at nine.\n');
    const before = sent().length;
    expect((await at('2026-12-02T08:59:00Z')).imported).toBe(0);
    expect(sent()).toHaveLength(before);
    expect(await at('2026-12-02T09:00:00Z')).toEqual(brought({ imported: 1, already: 2 }));
    expect(sent().slice(before)).toHaveLength(1);
    expect(sent().at(-1)?.text).toContain('nine');
  });

  it('switches a harness off when the server left a guess out, and says how many', async () => {
    const home = recorded();
    const { api, calls } = server((text) => (text.includes('Hugo') ? guess : null));
    const first = await bring(api, home, 'claude-code');
    expect(first).toEqual(brought({ imported: 4, leftOut: 1, off: true }));
    expect(claudeSetting(home)).toBe(false);
    // Settled: it is not sent again, and still counted as left out.
    const again = await bring(api, home, 'claude-code');
    expect(again).toEqual(brought({ already: 4, leftOut: 1, off: true }));
    const file = join(home, '.claude/projects/-work-blog/memory/MEMORY.md');
    for (const { files } of [first, again]) {
      expect(files).toEqual({ leftOut: [file], held: [], refused: [] });
    }
    expect(calls).toHaveLength(5);
  });

  it('remembers what came in before a run was refused', async () => {
    const home = recorded();
    let signedOut = true;
    const { api, calls } = server((text) =>
      signedOut && text.includes('Hugo') ? refused('unauthorized', 401) : null,
    );
    await expect(bring(api, home, 'claude-code')).rejects.toThrow('401');
    expect(claudeSetting(home)).toBeUndefined();
    signedOut = false;
    const before = calls.length;
    const next = await bring(api, home, 'claude-code');
    expect(next).toEqual(brought({ imported: 1, already: 4, off: true }));
    expect(calls.length - before).toBe(1);
  });

  it('does not wait past its time limit, and the next run goes on from there', async () => {
    const home = recorded();
    let room = 3; // an agent key's writes a minute
    const { api, sent } = server(() =>
      room-- > 0
        ? null
        : { ...refused('too_many_requests', 429), headers: { 'retry-after': '40' } },
    );
    const first = await bring(api, home, 'claude-code', { limitMs: 30_000 });
    expect(first).toEqual(brought({ imported: 3, waiting: 2 }));
    expect(claudeSetting(home)).toBeUndefined();
    room = 100;
    const before = sent().length;
    const next = await bring(api, home, 'claude-code', { limitMs: 30_000 });
    expect(next).toEqual(brought({ imported: 2, already: 3, off: true }));
    expect(sent()).toHaveLength(before + 2);
  });

  it('waits as Retry-After says while there is time left', async () => {
    vi.useFakeTimers();
    const home = recorded();
    let full = true;
    const { api } = server(() =>
      full ? { ...refused('too_many_requests', 429), headers: { 'retry-after': '40' } } : null,
    );
    const done = bring(api, home, 'claude-code', { limitMs: 60_000 });
    await vi.advanceTimersByTimeAsync(39_000);
    full = false;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await done).toEqual(brought({ imported: 5, off: true }));
  });

  it('ends a request the server never answers when its time is up', async () => {
    const home = recorded();
    const silent = await serveFake({ [`POST ${PATH}`]: () => new Promise(() => {}) });
    try {
      const api = connect(silent.url, 'test-token', undefined, { retryBusy: false });
      const done = await bring(api, home, 'claude-code', { limitMs: 300 });
      expect(done).toEqual(brought({ waiting: 5 }));
      expect(claudeSetting(home)).toBeUndefined();
    } finally {
      await silent.stop();
    }
  });

  it('switches the other folders off when one settings file cannot be edited, and names it', async () => {
    const commented = '{\n  // mine\n  "model": "opus"\n}';
    const home = recorded({
      ...HOME,
      '.claude-b/settings.json': commented,
      '.claude-c/settings.json': '{}',
      '.codex/config.toml': 'features = { memories = true }\n',
    });
    const all = await connectAll(server().api, home);
    expect(all['claude-code']).toEqual(
      brought({
        imported: 5,
        off: true,
        leftOn: [{ dir: join(home, '.claude-b'), why: expect.stringContaining('not valid JSON') }],
      }),
    );
    expect(claudeSetting(home)).toBe(false);
    expect(claudeSetting(home, '.claude-c')).toBe(false);
    expect(readFileSync(join(home, '.claude-b/settings.json'), 'utf8')).toBe(commented);
    expect(all.codex).toEqual(
      brought({
        imported: 3,
        leftOn: [{ dir: join(home, '.codex'), why: expect.stringContaining('left it alone') }],
      }),
    );
  });

  it('leaves the own memory on in a folder that could not be set up, and brings its memories in', async () => {
    const home = recorded({ ...HOME, '.claude-c/settings.json': '{}' });
    const keepOn = new Set([join(home, '.claude'), join(home, '.codex')]);
    const { api } = server();
    const done = await bring(api, home, 'claude-code', { keepOn });
    expect(done).toEqual(brought({ imported: 5, off: true }));
    expect([claudeSetting(home), claudeSetting(home, '.claude-c')]).toEqual([undefined, false]);
    expect(await bring(api, home, 'codex', { keepOn })).toEqual(brought({ imported: 3 }));
    expect(codexConfig(home)).toBe(HOME['.codex/config.toml']);
  });

  it.skipIf(windows)('names a settings file that many folders link to once', async () => {
    const home = recorded({ ...HOME, '.claude/settings.json': '{ broken' });
    for (const name of ['.claude-b', '.claude-c']) {
      put(home, `${name}/.claude.json`, '{}');
      symlinkSync(join(home, '.claude/settings.json'), join(home, name, 'settings.json'));
    }
    const { leftOn, off } = await bring(server().api, home, 'claude-code');
    expect(leftOn.map(({ dir }) => dir)).toEqual([join(home, '.claude')]);
    expect(off).toBe(false);
  });

  it.each([400, 401, 503])('tries Gemini CLI again after a run that met a %i', async (status) => {
    vi.useFakeTimers();
    const home = recorded();
    let down = true;
    const { api } = server(() => (down ? refused('no', status) : null));
    const at = (time: string) => bring(api, home, 'gemini', { now: new Date(time) });
    const first = at('2026-12-01T09:00:00Z').catch((error: Error) => error.message);
    await vi.advanceTimersByTimeAsync(31_000);
    expect(await first).toEqual(
      status === 401 ? expect.stringContaining('401') : brought({ failed: 2 }),
    );
    down = false;
    expect(await at('2026-12-01T09:05:00Z')).toEqual(brought({ imported: 2 }));
    expect(await at('2026-12-01T09:10:00Z')).toEqual(brought({}));
  });

  it('keeps what each of two processes brought in at the same time', async () => {
    const home = recorded();
    const TURNS = 25;
    const names: ClientName[] = ['claude-code', 'codex'];
    // The first answers wait until both have read the record: from there each could drop the other's.
    const here = new Set<string>();
    let start = () => {};
    const both = new Promise<void>((resolve) => {
      start = resolve;
    });
    let saved = 0;
    const routes: FakeRoutes = {};
    for (let i = 0; i < TURNS; i++) {
      routes[`POST /v1/workspaces/w${i}/memories`] = async (call) => {
        here.add((call.body as Sent).source.ref.split(':')[1] ?? '');
        if (here.size === names.length) start();
        await both;
        return { status: 201, body: { id: `m${++saved}` } };
      };
    }
    const { url, stop } = await serveFake(routes);
    try {
      const racer = fileURLToPath(new URL('./fixtures/memories-racer.ts', import.meta.url));
      const ends = names.map(
        (name) =>
          new Promise((resolve, reject) => {
            const args = [racer, home, name, url, String(TURNS)];
            const child = spawn(process.execPath, args, { windowsHide: true });
            let out = '';
            child.stderr.on('data', (chunk: Buffer) => {
              out += chunk.toString();
            });
            child.on('error', reject);
            child.on('close', (code) => resolve({ code, out: code === 0 ? '' : out }));
          }),
      );
      expect(await Promise.all(ends)).toEqual(names.map(() => ({ code: 0, out: '' })));
      expect(saved).toBe(TURNS * 8);
      // The person moved them all since: anything sent again would come back as a new memory.
      const api = connect(url, 'test-token', undefined, { retryBusy: false });
      for (let i = 0; i < TURNS; i++) {
        for (const name of names) {
          const to = { api, workspace: `w${i}`, server: url };
          const { imported } = await bringIn(to, name, findFolders(home, {}), home);
          expect(imported, `${name} in w${i}`).toBe(0);
        }
      }
      expect(saved).toBe(TURNS * 8);
      expect(readdirSync(join(home, '.config/onebrain')).sort()).toEqual([
        'connect-originals',
        'connect.json',
        'harness-memories.json',
      ]);
    } finally {
      await stop();
    }
  }, 60_000);

  it('keeps its record private and with no text in it', async () => {
    const home = recorded();
    await connectAll(server().api, home);
    const record = readFileSync(join(home, '.config/onebrain/harness-memories.json'), 'utf8');
    expect(record).not.toMatch(/Buttons|Hugo|-work-shop|tests\.md/);
    rmSync(join(home, '.config/onebrain/harness-memories.json'));
    // Without it, the server says what it already has.
    expect((await connectAll(server().api, home))['claude-code'].imported).toBe(5);
  });
});

describe('folders marked with onebrain private', () => {
  /** What each harness holds, by the word that tells it apart in what is sent. */
  const project = (home: string, name: string) =>
    join(home, 'work', name).replace(/[^A-Za-z0-9]/g, '-');
  function marked() {
    const home = realpathSync(
      recorded({ '.claude/settings.json': '{}', '.codex/config.toml': '' }),
    );
    const at = (name: string) => join(home, 'work', name);
    for (const name of ['open', 'own', 'shut/deep', 'shut-not'])
      mkdirSync(at(name), { recursive: true });
    put(
      home,
      '.claude.json',
      JSON.stringify({
        projects: Object.fromEntries(
          ['open', 'own', 'shut/deep', 'shut-not'].map((name) => [at(name), {}]),
        ),
      }),
    );
    for (const [name, text] of [
      ['open', 'claude-open'],
      ['own', 'claude-own'],
      ['shut', 'CLOSED claude'],
      ['shut/deep', 'CLOSED claude below'],
      ['shut-not', 'claude-beside'],
    ] as const) {
      put(home, `.claude/projects/${project(home, name)}/memory/a.md`, text);
    }
    put(home, 'work/shut/deep/.claude/agent-memory/reviewer/a.md', 'CLOSED subagent');
    put(home, '.claude/agent-memory/reviewer/a.md', `CLOSED, it names ~/work/shut/deep/x.ts`);
    put(home, '.codex/memories/rollout_summaries/one.md', `cwd: ${at('open')}\ncodex-open`);
    put(home, '.codex/memories/rollout_summaries/two.md', `cwd: ${at('shut')}/deep\nCLOSED codex`);
    put(home, '.codex/memories/rollout_summaries/six.md', `cwd: ${at('shut-not')}\ncodex-beside`);
    put(home, '.gemini/tmp/open/.project_root', at('open'));
    put(home, '.gemini/tmp/open/memory/a.md', 'gemini-open');
    put(home, '.gemini/tmp/shut/.project_root', at('shut'));
    put(home, '.gemini/tmp/shut/memory/a.md', 'CLOSED gemini');
    put(home, '.gemini/tmp/0f3a/memory/a.md', 'CLOSED, nobody can tell where it was learned');
    return { home, at };
  }
  const words = (sent: Sent[]) =>
    sent.map(({ text }) => /(claude|codex|gemini)-\w+/.exec(text)?.[0] ?? text).sort();

  it('sends nothing about one marked --never, and what is about a private one as private', async () => {
    const { home, at } = marked();
    setMark(home, at('shut'), 'never');
    setMark(home, at('own'), 'private');
    const { api, sent } = server();
    const all = await connectAll(api, home);
    expect(words(sent())).toEqual([
      'claude-beside',
      'claude-open',
      'claude-own',
      'codex-beside',
      'codex-open',
      'gemini-open',
    ]);
    expect(sent().every(({ visibility }) => visibility === 'private')).toBe(true);
    // Said, and no reason to leave two memories on.
    expect(all['claude-code']).toEqual(brought({ imported: 3, held: 4, off: true }));
    expect(all.codex).toEqual(brought({ imported: 2, held: 1, off: true }));
    expect(all.gemini).toEqual(brought({ imported: 1, held: 2 }));
  });

  it('sends nothing of a folder below in the memory of one marked --never either', async () => {
    const { home, at } = marked();
    setMark(home, at('shut'), 'never');
    put(home, `.claude/projects/${project(home, 'shut')}/memory/ops/keys.md`, 'CLOSED claude');
    put(home, '.gemini/tmp/shut/memory/ops/keys.md', 'CLOSED gemini');
    // Nor its own words, where MEMORY.md has them too.
    const open = `.claude/projects/${project(home, 'open')}/memory`;
    put(home, `${open}/MEMORY.md`, '- claude-both\n');
    put(home, `${open}/ops/x.md`, `claude-both\nCLOSED ${at('shut')}\n`);
    const { api, sent } = server();
    await bring(api, home, 'claude-code');
    await bring(api, home, 'gemini');
    expect(words(sent()).filter((word) => word.includes('CLOSED'))).toEqual([]);
    expect(words(sent())).toContain('claude-both');
  });

  it.skipIf(windows)('knows a marked folder by the name of a link to it', async () => {
    const { home, at } = marked();
    setMark(home, at('shut'), 'never');
    symlinkSync(at('shut'), join(home, 'short'));
    put(
      home,
      '.codex/memories/rollout_summaries/two.md',
      `cwd: ${join(home, 'short/deep')}\nCLOSED`,
    );
    const { api, sent } = server();
    await bring(api, home, 'codex');
    expect(words(sent())).toEqual(['codex-beside', 'codex-open']);
  });

  it('keeps here what was written before a --never mark was taken off', async () => {
    const { home, at } = marked();
    setMark(home, at('shut'), 'never');
    setMark(home, at('shut'), null);
    const { api, sent } = server();
    expect((await bring(api, home, 'codex')).held).toBe(1);
    put(
      home,
      '.codex/memories/rollout_summaries/new.md',
      `cwd: ${at('shut')}\ncodex-since`,
      new Date(Date.now() + 60_000),
    );
    await bring(api, home, 'codex');
    expect(words(sent())).toEqual(['codex-beside', 'codex-open', 'codex-since']);
  });

  it('sends nothing while the marks cannot be read', async () => {
    const { home } = marked();
    put(home, '.config/onebrain/private.json', '{ broken');
    const { api, sent } = server();
    await expect(bring(api, home, 'claude-code')).rejects.toThrow(
      'nobody can tell which folders are private',
    );
    expect(sent()).toEqual([]);
    expect(claudeSetting(home)).toBeUndefined();
  });
});
