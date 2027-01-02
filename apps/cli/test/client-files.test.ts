// Golden files: what each client's adapter writes into a person's own settings, for every operation
// over the settings it can meet. One line a case: what it said, and a hash of each file it changed, so
// that a moved byte shows. The long shell of a message hook counts only by which events it is for.
// Regenerate with vitest's -u, and read the diff.
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { expect, it } from 'vitest';
import {
  type AgentClient,
  type ClientName,
  clients,
  type StdioServer,
} from '../src/agents/index.ts';

const HOOKS_FILE: Record<ClientName, string> = {
  'claude-code': '.claude/settings.json',
  codex: '.codex/hooks.json',
  cursor: '.cursor/hooks.json',
  gemini: '.gemini/settings.json',
};
const MCP_FILE: Record<ClientName, string> = {
  'claude-code': '.claude.json',
  codex: '.codex/config.toml',
  cursor: '.cursor/mcp.json',
  gemini: '.gemini/settings.json',
};

const cli = "'/opt/node' '/opt/onebrain/cli.js'";
const capture = (name: string) => `${cli} init hook ${name}`;
const context = (name: string) => ({
  start: `${cli} context --hook ${name}`,
  prompt: `${cli} recall --hook ${name}`,
});

/** The direct connection a person or an earlier set-up wrote. */
const server = { url: 'https://one.example/mcp' } as const;
const stdio: StdioServer = {
  name: 'onebrain',
  command: '/opt/node',
  args: ['/opt/onebrain/cli.js', 'mcp'],
};

type Run = (client: AgentClient, home: string) => unknown;
const OPERATIONS: Record<string, Run> = {
  installCaptureHooks: (c, home) => c.installCaptureHooks(home, capture(c.name)),
  installContextHooks: (c, home) => c.installContextHooks?.(home, context(c.name)),
  installMessageHooks: (c, home) =>
    c.installMessageHooks?.(home, '/opt/node', '/opt/onebrain/cli.js'),
  removeCaptureHooks: (c, home) => c.removeCaptureHooks(home),
  installedHook: (c, home) => c.installedHook(home),
  registerStdioMcp: (c, home) => c.registerStdioMcp(home, { ...stdio, instead: server.url }),
  mcpUrl: (c, home) => c.mcpUrl(home),
};

/** Settings as a person has them, with a hook, a server and a key of their own. */
function theirs(name: ClientName): Record<string, string> {
  const hook = { command: 'echo theirs', timeout: 3 };
  const own = name === 'cursor' ? hook : { hooks: [{ type: 'command', ...hook }] };
  const events = name === 'cursor' ? ['stop', 'sessionStart'] : ['Stop', 'SessionStart'];
  const files: Record<string, unknown> = {
    [HOOKS_FILE[name]]: { theme: 'x', hooks: Object.fromEntries(events.map((e) => [e, [own]])) },
  };
  if (name !== 'codex') {
    files[MCP_FILE[name]] = {
      ...(files[MCP_FILE[name]] as object | undefined),
      mcpServers: { other: { url: 'https://other.example' }, onebrain: { url: server.url } },
    };
  }
  const text = Object.fromEntries(
    Object.entries(files).map(([path, doc]) => [path, `${JSON.stringify(doc, null, 2)}\n`]),
  );
  if (name === 'codex') {
    text[MCP_FILE[name]] =
      `model = "x"\n\n[mcp_servers.onebrain]\nurl = "${server.url}"\n\n[other]\na = 1\n`;
  }
  return text;
}

/** Entries no client writes: an edit leaves them, or says what it cannot edit. */
function odd(name: ClientName): Record<string, string> {
  const hooks = {
    Stop: null,
    SessionStart: 'x',
    stop: {},
    sessionStart: 1,
    PostToolUse: [null, 1, { hooks: null }],
  };
  return {
    [HOOKS_FILE[name]]: JSON.stringify({ hooks }),
    [MCP_FILE[name]]: name === 'codex' ? '' : JSON.stringify({ hooks }),
  };
}

function write(home: string, files: Record<string, string>) {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(home, path)), { recursive: true });
    writeFileSync(join(home, path), text);
  }
}

/** Every file under the home, the long shell of a message hook cut to the words that say which. */
function read(home: string): Record<string, string> {
  const files = readdirSync(home, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .sort();
  return Object.fromEntries(
    files.map((path) => [
      relative(home, path),
      readFileSync(path, 'utf8').replace(
        /"command": "((?:\\.|[^"\\]){160,})"/g,
        (_, shell: string) => {
          const which = shell.match(/--hook [\w-]+ \w+/g) ?? [];
          return `"command": "<shell ${[...new Set(which)].join(', ')}>"`;
        },
      ),
    ]),
  );
}

const hash = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 12);

function outcome(home: string, run: () => unknown): string {
  try {
    const said = JSON.stringify(run() ?? null).replaceAll(home, '~');
    return said;
  } catch (error) {
    return `threw ${(error as Error).message.replaceAll(home, '~')}`;
  }
}

it.skipIf(process.platform === 'win32').each(Object.keys(clients) as ClientName[])(
  '%s writes what it wrote',
  async (name) => {
    const client = clients[name];
    const older = () => {
      const home = mkdtempSync(join(process.env.HOME as string, 'old-'));
      write(home, theirs(name));
      client.installCaptureHooks(home, `'/old/node' '/old/cli.js' init hook ${name}`);
      client.installContextHooks?.(home, {
        start: `old context --hook ${name}`,
        prompt: `old recall --hook ${name}`,
      });
      client.installMessageHooks?.(home, '/old/node', '/old/cli.js');
      return Object.fromEntries(
        Object.keys({ [HOOKS_FILE[name]]: 0, [MCP_FILE[name]]: 0 })
          .filter((path) => existsSync(join(home, path)))
          .map((path) => [path, readFileSync(join(home, path), 'utf8')]),
      );
    };
    const starts = { none: {}, theirs: theirs(name), older: older(), odd: odd(name) };
    const out: string[] = [];
    for (const [start, files] of Object.entries(starts)) {
      const all = {
        ...OPERATIONS,
        everything: (c: AgentClient, home: string) =>
          Object.values(OPERATIONS).map((op) => outcome(home, () => op(c, home))),
      };
      for (const [operation, run] of Object.entries(all)) {
        const home = mkdtempSync(join(process.env.HOME as string, 'files-'));
        write(home, files);
        const before = read(home);
        const said = outcome(home, () => run(client, home));
        const after = read(home);
        const changed = Object.entries(after)
          .filter(([path, text]) => before[path] !== text)
          .map(([path, text]) => `${path}=${hash(text)}`);
        out.push([`${start} + ${operation}: ${said}`, ...changed].join(' | '));
      }
    }
    await expect(out.join('\n')).toMatchFileSnapshot(`__snapshots__/client-files.${name}.txt`);
  },
);
