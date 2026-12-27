// The ledger of settings files and its exact undo (DEV-32588): `onebrain disconnect` puts every
// settings file back as it was.
import { spawn } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { setJsonKey, setTomlKey } from '../src/agents/files.ts';
import { type ClientName, clients, type Env } from '../src/agents/index.ts';
import {
  dropCopies,
  hasLedger,
  type UndoResult,
  undoAll,
  useLedger,
} from '../src/agents/ledger.ts';
import { testIo } from './helpers.ts';

const CLI = '"/usr/bin/node" "/opt/onebrain/apps/cli/src/index.ts"';
const server = {
  name: 'onebrain' as const,
  url: 'https://brain.test/mcp',
  keyEnv: 'ONEBRAIN_API_KEY',
};
const sessionEnd = (client: string, flag = '--private') => `${CLI} init hook ${client} ${flag}`;
const contextHooks = (client: string) => ({
  start: `${CLI} context --hook ${client}`,
  prompt: `${CLI} recall --hook ${client}`,
});

/** What onebrain connect will do for a client: its MCP server and all its hooks. */
function setUp(home: string, client: ClientName, env?: Env, flag?: string) {
  const agent = clients[client];
  agent.registerMcp(home, server, env);
  agent.installHook(home, sessionEnd(client, flag), env);
  agent.installContextHooks?.(home, contextHooks(client), env);
  agent.installMessageHooks?.(home, '/usr/bin/node', '/opt/onebrain/apps/cli/src/index.ts', env);
}

const posix = process.platform !== 'win32';
const root = process.getuid?.() === 0;
const ledgerFile = (home: string) => join(home, '.config/onebrain/connect.json');
const originals = (home: string) => join(home, '.config/onebrain/connect-originals');
const text = (path: string) => readFileSync(path, 'utf8');
const json = (path: string) => JSON.parse(text(path));
const put = (path: string, content: string, mode = 0o644) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  chmodSync(path, mode);
};
const results = (list: UndoResult[]) =>
  Object.fromEntries(list.map(({ path, result }) => [path, result]));

// Odd formatting on purpose: trailing spaces and tabs, no final newline, CRLF, a secret.
const FILES = {
  'claude-code': {
    '.claude.json': '{\n\t"theme":   "dark" ,\n  "mcpServers": {"other": {"url": "x"}}   \n}  \t',
    '.claude/settings.json':
      '{ "env": {"TOKEN": "s3cret"},\t"hooks": {"SessionEnd": [ {"hooks": [{"type":"command","command":"echo bye"}]} ]}}\n\n  ',
  },
  codex: {
    '.codex/config.toml': 'model = "gpt-5"   \n\n[mcp_servers.other]\ncommand = "x"\t\t',
    '.codex/hooks.json': '{"hooks":{}}\t',
  },
  cursor: {
    '.cursor/mcp.json': '{"mcpServers":{}}',
    '.cursor/hooks.json': '{"version":1,"hooks":{"stop":[{"command":"x"}]}}   ',
  },
  gemini: { '.gemini/settings.json': '{\r\n  "theme": "x"\r\n}' },
} satisfies Record<ClientName, Record<string, string>>;

describe('undoAll after set-up', () => {
  for (const client of Object.keys(FILES) as ClientName[]) {
    it(`gives ${client}'s files back byte for byte, with their modes`, () => {
      const { home } = testIo();
      const files = Object.entries(FILES[client]).map(([name, content], i) => {
        const path = join(home, name);
        put(path, content, i === 0 ? 0o600 : 0o640);
        return { path, content, mode: statSync(path).mode & 0o777 };
      });
      useLedger(home);
      setUp(home, client);
      for (const { path, content, mode } of files) {
        expect(text(path), path).not.toBe(content);
        // Kept while connected too: a 0600 file with a secret in it must not open up.
        if (posix) expect(statSync(path).mode & 0o777, path).toBe(mode);
        expect(existsSync(`${path}.onebrain-backup`), path).toBe(false);
      }
      expect(hasLedger(home)).toBe(true);
      if (posix) expect(statSync(ledgerFile(home)).mode & 0o777).toBe(0o600);

      expect(results(undoAll(home))).toEqual(
        Object.fromEntries(files.map(({ path }) => [realpathSync(path), 'restored'])),
      );
      for (const { path, content, mode } of files) {
        expect(text(path), path).toBe(content);
        if (posix) expect(statSync(path).mode & 0o777, path).toBe(mode);
      }
      // Nothing beside them: no backup, no temporary file.
      for (const folder of new Set(files.map(({ path }) => dirname(path)))) {
        expect(readdirSync(folder).filter((name) => name.includes('onebrain'))).toEqual([]);
      }
      expect(hasLedger(home)).toBe(false);
    });
  }
});

describe('a file it created', () => {
  it('is deleted, with the folders made for it, and a folder that was there stays', () => {
    const { home } = testIo();
    mkdirSync(join(home, '.codex'));
    const work = join(home, 'work', 'claude');
    useLedger(home);
    setUp(home, 'claude-code');
    setUp(home, 'claude-code', { CLAUDE_CONFIG_DIR: work });
    setUp(home, 'codex');
    expect(existsSync(join(work, 'settings.json'))).toBe(true);

    const undone = undoAll(home);
    expect(undone).toHaveLength(6);
    expect(new Set(undone.map(({ result }) => result))).toEqual(new Set(['deleted']));
    for (const gone of ['.claude', '.claude.json', 'work']) {
      expect(existsSync(join(home, gone)), gone).toBe(false);
    }
    expect(readdirSync(join(home, '.codex'))).toEqual([]);
    expect(hasLedger(home)).toBe(false);
  });

  it('keeps a folder it made when the person put something of their own in it', () => {
    const { home } = testIo();
    useLedger(home);
    setUp(home, 'gemini');
    writeFileSync(join(home, '.gemini/notes.md'), 'mine');
    const real = realpathSync(join(home, '.gemini/settings.json'));
    expect(results(undoAll(home))).toEqual({ [real]: 'deleted' });
    expect(readdirSync(join(home, '.gemini'))).toEqual(['notes.md']);
  });
});

describe('connecting twice', () => {
  it('keeps the first original', () => {
    const { home } = testIo();
    const path = join(home, '.claude/settings.json');
    const original = '{ "theme": "dark" }  ';
    put(path, original);
    useLedger(home);
    setUp(home, 'claude-code');
    setUp(home, 'claude-code', undefined, '--share-captures');
    expect(text(path)).toContain('--share-captures');
    const real = realpathSync(path);
    expect(results(undoAll(home))).toEqual({
      [real]: 'restored',
      [join(dirname(dirname(real)), '.claude.json')]: 'deleted',
    });
    expect(text(path)).toBe(original);
  });

  it('never puts back whole a file changed between the two, only takes ours out', () => {
    const { home } = testIo();
    const path = join(home, '.claude/settings.json');
    put(path, '{ "theme": "dark" }');
    useLedger(home);
    setUp(home, 'claude-code');
    writeFileSync(path, JSON.stringify({ ...json(path), model: 'opus' }));
    setUp(home, 'claude-code', undefined, '--share-captures');
    expect(results(undoAll(home))[realpathSync(path)]).toBe('edited');
    expect(json(path)).toEqual({ theme: 'dark', model: 'opus' });
  });
});

describe('a file changed since set-up', () => {
  it('keeps the hooks the person added, takes ours out and says edited', () => {
    const { home } = testIo();
    const settings = join(home, '.claude/settings.json');
    put(settings, FILES['claude-code']['.claude/settings.json']);
    const cursorHooks = join(home, '.cursor/hooks.json');
    put(cursorHooks, FILES.cursor['.cursor/hooks.json']);
    useLedger(home);
    setUp(home, 'claude-code');
    setUp(home, 'cursor');

    const doc = json(settings);
    doc.hooks.SessionStart.push({ hooks: [{ type: 'command', command: 'echo hi' }] });
    doc.hooks.UserPromptSubmit[0].hooks.push({ type: 'command', command: 'echo prompt' });
    writeFileSync(settings, JSON.stringify(doc, null, 4));
    const flat = json(cursorHooks);
    flat.hooks.sessionStart.push({ command: 'echo mine' });
    writeFileSync(cursorHooks, JSON.stringify(flat));

    const undone = results(undoAll(home));
    expect(undone[realpathSync(settings)]).toBe('edited');
    expect(undone[realpathSync(cursorHooks)]).toBe('edited');
    expect(json(settings)).toEqual({
      env: { TOKEN: 's3cret' },
      hooks: {
        SessionEnd: [{ hooks: [{ type: 'command', command: 'echo bye' }] }],
        SessionStart: [{ hooks: [{ type: 'command', command: 'echo hi' }] }],
        UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'echo prompt' }] }],
      },
    });
    expect(json(cursorHooks)).toEqual({
      version: 1,
      hooks: { stop: [{ command: 'x' }], sessionStart: [{ command: 'echo mine' }] },
    });
  });

  it('keeps a hook the person put beside our message hooks, and leaves no empty list', () => {
    const { home } = testIo();
    const settings = join(home, '.claude/settings.json');
    put(settings, '{"theme": "dark"}');
    useLedger(home);
    setUp(home, 'claude-code');
    const doc = json(settings);
    expect(Object.keys(doc.hooks).sort()).toEqual([
      'PostToolUse',
      'PostToolUseFailure',
      'PreToolUse',
      'SessionEnd',
      'SessionStart',
      'Stop',
      'SubagentStart',
      'SubagentStop',
      'UserPromptSubmit',
    ]);
    const own = { type: 'command', command: 'echo mine' };
    doc.hooks.Stop[0].hooks.push(own); // in the group of ours
    doc.hooks.Stop.push({ hooks: [own] });
    writeFileSync(settings, JSON.stringify(doc));
    expect(results(undoAll(home))[realpathSync(settings)]).toBe('edited');
    expect(json(settings)).toEqual({
      theme: 'dark',
      hooks: { Stop: [{ hooks: [own] }, { hooks: [own] }] },
    });
  });

  it.runIf(posix).each([
    ['codex', '.codex/hooks.json', 'Stop'],
    ['cursor', '.cursor/hooks.json', 'stop'],
    ['gemini', '.gemini/settings.json', 'AfterTool'],
  ] as const)('keeps what the person put beside our message hooks of %s', (client, file, event) => {
    const { home } = testIo();
    const path = join(home, file);
    put(path, '{"theme": "dark", "hooks": {"Mine": []}}');
    useLedger(home);
    setUp(home, client);
    const mark = `/onebrain/mail/${client}/`;
    expect(text(path)).toContain(mark);
    const own = { type: 'command', command: 'echo mine' };
    const doc = json(path);
    const ours = doc.hooks[event].find((entry: object) => JSON.stringify(entry).includes(mark));
    const beside = { ...ours, hooks: [own] };
    if (client === 'cursor') doc.hooks[event].push(own);
    else ours.hooks.push(own); // in the group of ours, which stays with it
    writeFileSync(path, JSON.stringify(doc));
    expect(results(undoAll(home))[realpathSync(path)]).toBe('edited');
    const left = client === 'cursor' ? { version: 1 } : {};
    expect(json(path)).toEqual({
      theme: 'dark',
      ...left,
      hooks: { Mine: [], [event]: [client === 'cursor' ? own : beside] },
    });
  });

  it('takes our MCP server out of a ~/.claude.json that Claude Code rewrote', () => {
    const { home } = testIo();
    const path = join(home, '.claude.json');
    put(path, FILES['claude-code']['.claude.json']);
    const created = join(home, '.cursor/mcp.json');
    useLedger(home);
    clients['claude-code'].registerMcp(home, server);
    clients.cursor.registerMcp(home, server);
    writeFileSync(path, JSON.stringify({ ...json(path), numStartups: 7 }, null, 2));
    writeFileSync(created, JSON.stringify({ ...json(created), theme: 'mine' }));

    const undone = results(undoAll(home));
    expect(undone[realpathSync(path)]).toBe('edited');
    expect(json(path)).toEqual({
      theme: 'dark',
      mcpServers: { other: { url: 'x' } },
      numStartups: 7,
    });
    // A file it created, which now holds the person's own settings too, stays with theirs.
    expect(undone[realpathSync(created)]).toBe('edited');
    expect(json(created)).toEqual({ theme: 'mine' });
  });

  it('cuts our TOML block out and keeps the lines the person added', () => {
    const { home } = testIo();
    const path = join(home, '.codex/config.toml');
    const original = FILES.codex['.codex/config.toml'];
    put(path, original);
    useLedger(home);
    clients.codex.registerMcp(home, server);
    writeFileSync(path, `approval = "never"\n${text(path)}`);
    expect(results(undoAll(home))[realpathSync(path)]).toBe('edited');
    expect(text(path)).toBe(`approval = "never"\n${original}`);
  });

  // `codex mcp add` and `codex features enable` (0.180.0) write their new tables before our end line.
  const CODEX_WROTE = [
    '# the one for work',
    '[mcp_servers.mine]',
    'command = "echo"',
    'args = [',
    '  "hi",',
    ']',
    '',
    '[features]',
    'web_search_request = true',
    '',
  ].join('\n');
  const codexWrites = (path: string) =>
    writeFileSync(path, text(path).replace('# <<< onebrain', `\n${CODEX_WROTE}# <<< onebrain`));

  it('keeps the tables Codex itself wrote between our markers', () => {
    const { home } = testIo();
    const path = join(home, '.codex/config.toml');
    const original = FILES.codex['.codex/config.toml'];
    put(path, original);
    useLedger(home);
    clients.codex.registerMcp(home, server);
    // A tool the person allowed: a table under our server, so ours.
    const tool = '\n[mcp_servers.onebrain.tools.search]\napproval_mode = "approve"\n';
    writeFileSync(path, text(path).replace('# <<< onebrain', `${tool}# <<< onebrain`));
    codexWrites(path);
    expect(results(undoAll(home))).toEqual({ [realpathSync(path)]: 'edited' });
    expect(text(path)).toBe(`${original.trimEnd()}\n\n${CODEX_WROTE}`);
  });

  it('keeps them when connected again, and in a file it created', () => {
    const { home } = testIo();
    const path = join(home, '.codex/config.toml');
    useLedger(home);
    clients.codex.registerMcp(home, server);
    codexWrites(path);
    clients.codex.registerMcp(home, { ...server, url: 'https://other.test/mcp' });
    expect(text(path)).toMatch(/^# the one for work\n\[mcp_servers\.mine\]\n/);
    expect(text(path).match(/\[mcp_servers\.onebrain\]/g)).toHaveLength(1);
    expect(text(path)).toContain('https://other.test/mcp');
    expect(results(undoAll(home))).toEqual({ [realpathSync(path)]: 'edited' });
    expect(text(path).trimEnd()).toBe(CODEX_WROTE.trimEnd());
  });

  it('takes out the end line that `codex mcp remove onebrain` leaves behind', () => {
    const { home } = testIo();
    const path = join(home, '.codex/config.toml');
    put(path, 'model = "gpt-5"\n');
    useLedger(home);
    clients.codex.registerMcp(home, server);
    // Codex takes the table out with the comment above it, our start line.
    writeFileSync(path, 'model = "gpt-5"\n# <<< onebrain <<<\n');
    expect(results(undoAll(home))).toEqual({ [realpathSync(path)]: 'restored' });
    expect(text(path)).toBe('model = "gpt-5"\n');
  });

  it('ends the file as the person did when they added lines at its end', () => {
    const { home } = testIo();
    const path = join(home, '.codex/config.toml');
    const original = FILES.codex['.codex/config.toml'];
    put(path, original);
    useLedger(home);
    clients.codex.registerMcp(home, server);
    writeFileSync(path, `${text(path)}[profiles.x]\nmodel = "o3"\n`);
    undoAll(home);
    expect(text(path)).toBe(`${original.trimEnd()}\n\n[profiles.x]\nmodel = "o3"\n`);
  });

  it('leaves no empty event list where an earlier onebrain init had the only hook', () => {
    const { home } = testIo();
    const path = join(home, '.claude/settings.json');
    const init = { hooks: [{ type: 'command', command: sessionEnd('claude-code') }] };
    put(path, JSON.stringify({ hooks: { SessionEnd: [init], Stop: [] } }));
    useLedger(home);
    setUp(home, 'claude-code');
    writeFileSync(path, JSON.stringify({ ...json(path), model: 'opus' }));
    undoAll(home);
    // An empty list that was there before us stays.
    expect(json(path)).toEqual({ hooks: { Stop: [] }, model: 'opus' });

    put(path, JSON.stringify({ hooks: { SessionEnd: [init] } }));
    setUp(home, 'claude-code');
    writeFileSync(path, JSON.stringify({ ...json(path), model: 'opus' }));
    undoAll(home);
    expect(json(path)).toEqual({ model: 'opus' });
  });

  it('says missing for a file that is gone, and keeps the entry of one it cannot read', () => {
    const { home } = testIo();
    const gone = join(home, '.cursor/mcp.json');
    const broken = join(home, '.gemini/settings.json');
    put(broken, '{}');
    useLedger(home);
    clients.cursor.registerMcp(home, server);
    setUp(home, 'gemini');
    const real = realpathSync(broken);
    const goneReal = realpathSync(gone);
    const ours = json(broken);
    rmSync(gone);
    writeFileSync(broken, '{ "theme": "x", "TOKEN": "s3cret" ');

    const first = undoAll(home);
    expect(results(first)).toEqual({ [goneReal]: 'missing', [real]: 'failed' });
    const failed = first.find(({ path }) => path === real);
    expect(failed?.reason).toBe('it is no longer a JSON object');
    expect(JSON.stringify(first)).not.toContain('s3cret');
    expect(Object.keys(json(ledgerFile(home)).files)).toEqual([real]);

    // Fixed by hand: the next undo finishes it.
    writeFileSync(broken, JSON.stringify({ ...ours, theme: 'x' }));
    expect(undoAll(home)).toEqual([{ path: real, result: 'edited' }]);
    expect(json(broken)).toEqual({ theme: 'x' });
    expect(hasLedger(home)).toBe(false);
  });
});

describe('setJsonKey', () => {
  const start = (content: string | null) => {
    const { home } = testIo();
    const path = join(home, '.claude/settings.json');
    if (content !== null) put(path, content);
    useLedger(home);
    setJsonKey(path, ['autoMemoryEnabled'], false);
    expect(json(path).autoMemoryEnabled).toBe(false);
    return { home, path };
  };
  /** The person changes something else, so undo has to clean rather than put the bytes back. */
  const touch = (path: string, change: Record<string, unknown> = { model: 'opus' }) =>
    writeFileSync(path, JSON.stringify({ ...json(path), ...change }));

  it('gives back the value a key had, and takes out one that was not there', () => {
    const over = start('{"autoMemoryEnabled": true,  "theme":"dark"}');
    touch(over.path);
    expect(undoAll(over.home).map(({ result }) => result)).toEqual(['edited']);
    expect(json(over.path)).toEqual({ autoMemoryEnabled: true, theme: 'dark', model: 'opus' });

    const fresh = start('{"theme":"dark"}');
    touch(fresh.path);
    undoAll(fresh.home);
    expect(json(fresh.path)).toEqual({ theme: 'dark', model: 'opus' });

    const exact = start('{"autoMemoryEnabled": true}	');
    expect(undoAll(exact.home).map(({ result }) => result)).toEqual(['restored']);
    expect(text(exact.path)).toBe('{"autoMemoryEnabled": true}	');
  });

  it("keeps the person's own value when they changed the key since", () => {
    const { home, path } = start('{"autoMemoryEnabled": true}');
    touch(path, { autoMemoryEnabled: 'ask' });
    undoAll(home);
    expect(json(path)).toEqual({ autoMemoryEnabled: 'ask' });
  });

  it('takes out the objects it made for a nested key', () => {
    const { home } = testIo();
    const path = join(home, '.gemini/settings.json');
    put(path, '{"theme": "x"}');
    useLedger(home);
    setJsonKey(path, ['memory', 'enabled'], false);
    touch(path);
    undoAll(home);
    expect(json(path)).toEqual({ theme: 'x', model: 'opus' });
  });

  it('keeps the first earlier value when set twice', () => {
    const { home, path } = start('{"autoMemoryEnabled": true}');
    touch(path);
    setJsonKey(path, ['autoMemoryEnabled'], 'off');
    undoAll(home);
    expect(json(path)).toEqual({ autoMemoryEnabled: true, model: 'opus' });
  });

  it('leaves a file alone where the key would replace something that is not an object', () => {
    const { home } = testIo();
    const path = join(home, '.gemini/settings.json');
    put(path, '{"memory": 5}');
    useLedger(home);
    expect(() => setJsonKey(path, ['memory', 'enabled'], false)).toThrow(/left it alone/);
    expect(text(path)).toBe('{"memory": 5}');
    expect(hasLedger(home)).toBe(false);
  });
});

describe('setTomlKey', () => {
  const ORIGINAL = [
    '# my config',
    'model = "gpt-5"',
    '',
    '[features]',
    '# keep this',
    'web_search = true  # mine',
    'memories = true # on',
    '',
    '[profiles.x]',
    'model = "o3"',
    '',
  ].join('\n');
  const start = (content: string | null) => {
    const { home } = testIo();
    const path = join(home, '.codex/config.toml');
    if (content !== null) put(path, content);
    useLedger(home);
    setTomlKey(path, 'features', 'memories', 'false');
    return { home, path };
  };
  const touch = (path: string) => writeFileSync(path, text(path).replace('gpt-5', 'gpt-6'));

  it('edits the key in its [features] table in place, keeping comments and other keys', () => {
    const { home, path } = start(ORIGINAL);
    expect(text(path)).toBe(ORIGINAL.replace('memories = true # on', 'memories = false # on'));
    expect(undoAll(home).map(({ result }) => result)).toEqual(['restored']);
    expect(text(path)).toBe(ORIGINAL);

    const changed = start(ORIGINAL);
    touch(changed.path);
    expect(undoAll(changed.home).map(({ result }) => result)).toEqual(['edited']);
    expect(text(changed.path)).toBe(ORIGINAL.replace('gpt-5', 'gpt-6'));
  });

  it('adds the key to the table, or the table at the end, and takes them out again', () => {
    const inTable = ORIGINAL.replace('memories = true # on\n', '');
    const { home, path } = start(inTable);
    expect(text(path)).toBe(inTable.replace('# mine\n', '# mine\nmemories = false\n'));
    touch(path);
    undoAll(home);
    expect(text(path)).toBe(inTable.replace('gpt-5', 'gpt-6'));

    const noTable = 'model = "gpt-5"\t';
    const added = start(noTable);
    expect(text(added.path)).toBe('model = "gpt-5"\t\n\n[features]\nmemories = false\n');
    touch(added.path);
    undoAll(added.home);
    expect(text(added.path)).toBe('model = "gpt-6"\t');

    const none = start(null);
    expect(text(none.path)).toBe('[features]\nmemories = false\n');
    expect(undoAll(none.home).map(({ result }) => result)).toEqual(['deleted']);
    expect(existsSync(join(none.home, '.codex'))).toBe(false);
  });

  it('takes out a table it added for two keys', () => {
    const { home, path } = start('model = "gpt-5"\n');
    setTomlKey(path, 'features', 'web_search', 'false');
    touch(path);
    expect(undoAll(home).map(({ result }) => result)).toEqual(['edited']);
    expect(text(path)).toBe('model = "gpt-6"\n');

    const created = start(null);
    setTomlKey(created.path, 'features', 'web_search', 'false');
    writeFileSync(created.path, `\n${text(created.path)}`);
    expect(undoAll(created.home).map(({ result }) => result)).toEqual(['deleted']);
  });

  it('does not take a line inside a value for a table or a key', () => {
    const nested = '[features]\nlist = [\n  [1, 2],\n  # [x]\n  ["]"],\n]\n';
    const { home, path } = start(`${nested}\n[x]\ny = 1\n`);
    expect(text(path)).toBe(`${nested}memories = false\n\n[x]\ny = 1\n`);
    writeFileSync(path, `# mine\n${text(path)}`);
    undoAll(home);
    expect(text(path)).toBe(`# mine\n${nested}\n[x]\ny = 1\n`);

    const quoted = "note = '''\n[features]\nmemories = true\n'''\n";
    expect(text(start(quoted).path)).toBe(`${quoted}\n[features]\nmemories = false\n`);
  });

  it('edits a table whose name is in quotes, and adds no second one', () => {
    for (const header of ['["features"]', "[ 'features' ]"]) {
      const { path } = start(`${header}\nweb_search = true\n`);
      expect(text(path)).toBe(`${header}\nweb_search = true\nmemories = false\n`);
    }
  });

  it('gives back the exact bytes with our MCP block in the same file', () => {
    const { home } = testIo();
    const path = join(home, '.codex/config.toml');
    const original = '[features]\r\nweb_search = true\r\n\r\n[mcp_servers.other]\r\ncommand = "x"';
    put(path, original);
    useLedger(home);
    clients.codex.registerMcp(home, server);
    setTomlKey(path, 'features', 'memories', 'false');
    expect(text(path)).toContain('web_search = true\r\nmemories = false\r\n');
    undoAll(home);
    expect(text(path)).toBe(original);
  });

  it('leaves alone a table set another way, and a value over several lines', () => {
    const { home } = testIo();
    const path = join(home, '.codex/config.toml');
    useLedger(home);
    for (const content of [
      'features = { web_search = true }\n',
      'features.web_search = true\n',
      '[[features]]\nx = 1\n',
      '[features]\nmemories = """\nmulti\n"""\n',
      '"features" = { web_search = true }\n',
      'list = [\n  [1],\n]\nfeatures = { web_search = true }\n',
      '[["features"]]\nx = 1\n',
      '[features]\nmemories.x = true\n',
      '[features.memories]\nx = true\n',
      '[features]\nlist = [\n',
    ]) {
      put(path, content);
      expect(() => setTomlKey(path, 'features', 'memories', 'false'), content).toThrow(
        /left it alone/,
      );
      expect(text(path)).toBe(content);
    }
    expect(hasLedger(home)).toBe(false);
  });
});

describe('a symlinked settings file', () => {
  it.skipIf(!posix)('stays a link, and two links to one file make one entry', () => {
    const { home } = testIo();
    const shared = join(home, 'shared/settings.json');
    const original = '{"theme": "dark"}\n\t';
    put(shared, original);
    const links = ['.claude-a', '.claude-b'].map((name) => join(home, name, 'settings.json'));
    for (const link of links) {
      mkdirSync(dirname(link));
      symlinkSync(shared, link);
    }
    useLedger(home);
    for (const link of links) {
      const env = { CLAUDE_CONFIG_DIR: dirname(link) };
      clients['claude-code'].installHook(home, sessionEnd('claude-code'), env);
      clients['claude-code'].installContextHooks?.(home, contextHooks('claude-code'), env);
    }
    for (const link of links) expect(lstatSync(link).isSymbolicLink(), link).toBe(true);
    expect(text(shared)).toContain('init hook claude-code');
    expect(Object.keys(json(ledgerFile(home)).files)).toEqual([realpathSync(shared)]);

    expect(undoAll(home)).toEqual([{ path: realpathSync(shared), result: 'restored' }]);
    for (const link of links) expect(lstatSync(link).isSymbolicLink(), link).toBe(true);
    expect(text(shared)).toBe(original);
  });
});

describe('a write that fails after the ledger entry', () => {
  it.skipIf(!posix || root)('keeps the original in the ledger, and undo still works', () => {
    const { home } = testIo();
    const folder = join(home, '.claude');
    const path = join(folder, 'settings.json');
    const original = '{ "theme": "dark" }   ';
    put(path, original);
    const failOnce = () => {
      chmodSync(folder, 0o555);
      try {
        expect(() => clients['claude-code'].installHook(home, sessionEnd('claude-code'))).toThrow();
      } finally {
        chmodSync(folder, 0o755);
      }
      const entry = json(ledgerFile(home)).files[realpathSync(path)];
      expect(text(join(originals(home), entry.original))).toBe(original);
      expect(readdirSync(folder)).toEqual(['settings.json']);
      expect(text(path)).toBe(original);
    };

    useLedger(home);
    failOnce();
    expect(undoAll(home)).toEqual([{ path: realpathSync(path), result: 'restored' }]);
    expect(text(path)).toBe(original);
    expect(hasLedger(home)).toBe(false);

    // Run again after the failure: the original is still the one undo gives back, byte for byte.
    failOnce();
    clients['claude-code'].installHook(home, sessionEnd('claude-code'));
    expect(text(path)).toContain('init hook claude-code');
    expect(undoAll(home).map(({ result }) => result)).toEqual(['restored']);
    expect(text(path)).toBe(original);
  });
});

describe('a set-up stopped between the ledger and the file', () => {
  /** As a kill just before the last rename leaves it: the ledger knows the write, the file has the one before. */
  const stopped = (home: string, path: string) => {
    clients['claude-code'].installHook(home, sessionEnd('claude-code'));
    const landed = readFileSync(path);
    clients['claude-code'].installContextHooks?.(home, contextHooks('claude-code'));
    expect(readFileSync(path).equals(landed)).toBe(false);
    writeFileSync(path, landed);
  };
  const original = '{ "theme": "dark" }   ';

  it('still gives the original bytes back, at once or after another set-up', () => {
    for (const again of [false, true]) {
      const { home } = testIo();
      const path = join(home, '.claude/settings.json');
      put(path, original);
      useLedger(home);
      stopped(home, path);
      if (again) {
        clients['claude-code'].installHook(home, sessionEnd('claude-code', '--share-captures'));
        clients['claude-code'].installContextHooks?.(home, contextHooks('claude-code'));
      }
      expect(undoAll(home), `again: ${again}`).toEqual([
        { path: realpathSync(path), result: 'restored' },
      ]);
      expect(text(path)).toBe(original);
    }
  });

  it('still deletes a file it created', () => {
    const { home } = testIo();
    const path = join(home, '.claude/settings.json');
    useLedger(home);
    stopped(home, path);
    expect(undoAll(home).map(({ result }) => result)).toEqual(['deleted']);
    expect(existsSync(dirname(path))).toBe(false);
  });

  it('removes the temporary copies a killed write left', () => {
    const { home } = testIo();
    const path = join(home, '.claude/settings.json');
    useLedger(home);
    setUp(home, 'claude-code');
    const left = join(home, '.claude/.settings.json.123-0a1b2c3d.onebrain-tmp');
    const ledgerLeft = join(home, '.config/onebrain/.connect.json.123-0a1b2c3d.onebrain-tmp');
    const other = join(home, '.claude.json.onebrain-tmp');
    for (const file of [left, ledgerLeft, other]) put(file, '{"TOKEN": "s3cret"}');
    undoAll(home);
    for (const file of [left, ledgerLeft, dirname(path)]) expect(existsSync(file)).toBe(false);
    expect(existsSync(other)).toBe(true);
  });
});

describe('dropCopies', () => {
  it('deletes no copy while a ledger is there, and without one only what is a copy of ours', () => {
    const { home } = testIo();
    const path = join(home, '.claude/settings.json');
    put(path, '{ "theme": "dark" }   ');
    expect(dropCopies(home)).toBe(false);
    useLedger(home);
    setUp(home, 'claude-code');
    const kept = readdirSync(originals(home));
    expect(kept).toHaveLength(1);
    const ledger = text(ledgerFile(home));
    for (const now of [ledger, '{ "files": ', '']) {
      writeFileSync(ledgerFile(home), now);
      expect(dropCopies(home), now).toBe(false);
      expect(readdirSync(originals(home))).toEqual(kept);
    }
    rmSync(ledgerFile(home));
    const half = `.${kept[0]}.123-0a1b2c3d.onebrain-tmp`;
    for (const name of [half, 'notes.txt']) put(join(originals(home), name), '{}');
    expect(dropCopies(home)).toBe(true);
    expect(readdirSync(originals(home))).toEqual(['notes.txt']);
    expect(dropCopies(home)).toBe(false);
  });
});

describe('several set-ups at once', () => {
  const racer = fileURLToPath(new URL('./fixtures/ledger-racer.ts', import.meta.url));

  it('keeps the entry of every file each of them changed', async () => {
    const { home } = testIo();
    const TURNS = 25;
    const names = ['a', 'b', 'c'];
    const files = names.flatMap((name) =>
      Array.from({ length: TURNS }, (_, i) => join(home, name, `${i}.json`)),
    );
    for (const path of files) put(path, '{ }');
    const ends = names.map(
      (name) =>
        new Promise((resolve, reject) => {
          const args = [racer, home, name, String(TURNS)];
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
    const undone = undoAll(home);
    expect(undone.filter(({ result }) => result === 'restored')).toHaveLength(files.length);
    for (const path of files) expect(text(path), path).toBe('{ }');
    expect(readdirSync(dirname(ledgerFile(home)))).toEqual([]);
  }, 120_000);

  it('takes over the lock of a process that died', () => {
    const { home } = testIo();
    const lock = join(home, '.config/onebrain/connect.lock');
    put(lock, JSON.stringify({ pid: 1, at: new Date(Date.now() - 60_000).toISOString() }));
    useLedger(home);
    setUp(home, 'gemini');
    undoAll(home);
    expect(readdirSync(dirname(lock))).toEqual([]);
  });
});

describe('without useLedger', () => {
  it('makes the .onebrain-backup copy as onebrain init always did, and no ledger', async () => {
    vi.resetModules();
    const fresh = await import('../src/agents/index.ts');
    const { home } = testIo();
    const path = join(home, '.claude/settings.json');
    const original = '{ "theme": "dark" }';
    put(path, original);
    fresh.clients['claude-code'].installHook(home, sessionEnd('claude-code'));
    expect(text(`${path}.onebrain-backup`)).toBe(original);
    expect(text(path)).toContain('init hook claude-code');
    expect(existsSync(ledgerFile(home))).toBe(false);
  });
});
