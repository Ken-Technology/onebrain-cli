// The CLI on Windows (DEV-18922): what it decides from Windows' own spellings, tested on every
// system with those spellings.
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { clients } from '../src/agents/index.ts';
import { isEntry } from '../src/args.ts';
import { hookCommand } from '../src/commands/init.ts';
import { homeOf } from '../src/config.ts';
import { icaclsArgs, keepToUser, sidOf } from '../src/private.ts';
import { dockerFile } from '../src/server/docker.ts';
import { testIo } from './helpers.ts';

describe('the entry guard', () => {
  const as = (map: Record<string, string>) => (path: string) => {
    const real = map[path];
    if (real === undefined) throw new Error(`ENOENT: ${path}`);
    return real;
  };
  const SRC = 'C:\\Users\\Dana Smith\\cli\\src\\index.ts';
  const URL_ = 'file:///C:/Users/Dana%20Smith/cli/src/index.ts';

  it('runs for a C:\\ path and the file:///C:/ URL of the same file, whatever the spelling', () => {
    const spellings = {
      [SRC]: SRC,
      'c:\\users\\dana smith\\cli\\src\\index.ts': SRC.toLowerCase(), // a typed drive letter
      'C:\\Users\\DANASM~1\\cli\\src\\index.ts': SRC, // a short name, as %TEMP% often holds
      'C:\\link\\index.ts': SRC, // through a junction
    };
    const realpath = as(spellings);
    for (const argv1 of Object.keys(spellings)) {
      expect(isEntry(argv1, URL_, { platform: 'win32', realpath }), argv1).toBe(true);
    }
  });

  it('does not run for another file, a path that does not resolve, or no path', () => {
    const realpath = as({ [SRC]: SRC, 'C:\\other\\index.ts': 'C:\\other\\index.ts' });
    expect(isEntry('C:\\other\\index.ts', URL_, { platform: 'win32', realpath })).toBe(false);
    expect(isEntry('C:\\gone\\index.ts', URL_, { platform: 'win32', realpath })).toBe(false);
    expect(isEntry(undefined, URL_, { platform: 'win32', realpath })).toBe(false);
  });

  it('compares case on a Mac and on Linux, as their files do', () => {
    const realpath = (path: string) => path;
    const url = 'file:///home/dana/cli/src/index.ts';
    expect(isEntry('/home/dana/cli/src/index.ts', url, { platform: 'linux', realpath })).toBe(true);
    expect(isEntry('/home/Dana/cli/src/index.ts', url, { platform: 'linux', realpath })).toBe(
      false,
    );
  });
});

describe('the home folder', () => {
  it('is USERPROFILE on Windows, whatever HOME Git Bash or SSH set, and HOME elsewhere', () => {
    const env = { HOME: '/c/Users/dana', USERPROFILE: 'C:\\Users\\dana' };
    expect(homeOf(env, 'win32')).toBe('C:\\Users\\dana');
    expect(homeOf(env, 'linux')).toBe('/c/Users/dana');
    expect(homeOf(env, 'darwin')).toBe('/c/Users/dana');
  });
});

describe('the hook command', () => {
  const NODE = 'C:\\Program Files\\nodejs\\node.exe';
  const CLI =
    "C:\\Users\\Dana O'Brien\\AppData\\Roaming\\npm\\node_modules\\@useonebrain\\cli\\dist\\index.js";

  it('calls this Node and this CLI with & in PowerShell on Windows, every character as it is', () => {
    for (const client of ['claude-code', 'codex', 'cursor'] as const) {
      expect(hookCommand(client, `init hook ${client} --private`, 'win32', NODE, CLI)).toBe(
        `& 'C:\\Program Files\\nodejs\\node.exe' 'C:\\Users\\Dana O''Brien\\AppData\\Roaming\\npm\\node_modules\\@useonebrain\\cli\\dist\\index.js' init hook ${client} --private`,
      );
    }
    // PowerShell reads a curly quote as a quote too.
    expect(hookCommand('codex', 'x', 'win32', 'C:\\a\u2019b\\node.exe', 'C:\\c.js')).toBe(
      "& 'C:\\a\u2019\u2019b\\node.exe' 'C:\\c.js' x",
    );
    // Letters beyond ASCII and PowerShell's own signs stay as they are inside single quotes.
    expect(
      hookCommand(
        'cursor',
        'x',
        'win32',
        'C:\\Zoë Ñúñez\\node.exe',
        "C:\\Zoë O'Brien $env `x\\c.js",
      ),
    ).toBe("& 'C:\\Zoë Ñúñez\\node.exe' 'C:\\Zoë O''Brien $env `x\\c.js' x");
  });

  // The real PowerShell, on a Windows machine: the command init writes starts the file it names, from a
  // folder with spaces, a straight and a curly quote, PowerShell's signs and letters beyond ASCII.
  it.runIf(process.platform === 'win32')(
    'starts the CLI it names in Windows PowerShell, whatever the path holds',
    () => {
      const dir = mkdtempSync(join(tmpdir(), "hook Zoë O'Brien \u2019 $x `y "));
      try {
        const script = join(dir, 'echo.mjs');
        writeFileSync(
          script,
          "import { writeFileSync } from 'node:fs';\nwriteFileSync(process.env.ECHO_OUT, JSON.stringify(process.argv.slice(1)));\n",
        );
        const command = hookCommand(
          'codex',
          'init hook codex --private',
          'win32',
          process.execPath,
          script,
        );
        const out = join(dir, 'argv.json');
        const ran = spawnSync(
          'powershell.exe',
          ['-NoProfile', '-NonInteractive', '-Command', command],
          {
            encoding: 'utf8',
            env: { ...process.env, ECHO_OUT: out },
            windowsHide: true,
          },
        );
        expect(ran.status, `${ran.stdout}${ran.stderr}`).toBe(0);
        expect(JSON.parse(readFileSync(out, 'utf8'))).toEqual([
          script,
          'init',
          'hook',
          'codex',
          '--private',
        ]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it('keeps double quotes for sh and for a client not checked on Windows', () => {
    expect(hookCommand('codex', 'x', 'darwin', '/usr/bin/node', '/opt/cli/index.js')).toBe(
      '"/usr/bin/node" "/opt/cli/index.js" x',
    );
    expect(hookCommand('gemini', 'x', 'win32', NODE, 'C:\\cli\\index.js')).toBe(
      '"C:\\Program Files\\nodejs\\node.exe" "C:\\cli\\index.js" x',
    );
  });

  it("makes Claude Code run PowerShell's form in PowerShell, and leaves sh's alone", () => {
    const { home } = testIo();
    mkdirSync(join(home, '.claude'));
    const ps = (words: string) => hookCommand('claude-code', words, 'win32', NODE, CLI);
    const client = clients['claude-code'];
    client.installCaptureHooks(home, ps('init hook claude-code --private'));
    client.installContextHooks?.(home, {
      start: ps('context --hook claude-code'),
      prompt: ps('recall --hook claude-code'),
    });
    const settings = JSON.parse(readFileSync(join(home, '.claude/settings.json'), 'utf8')) as {
      hooks: Record<string, { hooks: Record<string, unknown>[] }[]>;
    };
    for (const event of ['SessionEnd', 'SessionStart', 'UserPromptSubmit']) {
      const [hook] = settings.hooks[event]?.[0]?.hooks ?? [];
      expect(hook?.shell, event).toBe('powershell');
      expect(String(hook?.command), event).toMatch(/^& 'C:\\Program Files\\nodejs\\node\.exe' /);
    }

    const other = testIo().home;
    mkdirSync(join(other, '.claude'));
    client.installCaptureHooks(
      other,
      '"/usr/bin/node" "/opt/cli/index.js" init hook claude-code --private',
    );
    const [plain] =
      (
        JSON.parse(readFileSync(join(other, '.claude/settings.json'), 'utf8')) as {
          hooks: Record<string, { hooks: Record<string, unknown>[] }[]>;
        }
      ).hooks.SessionEnd?.[0]?.hooks ?? [];
    expect(plain).toEqual({
      type: 'command',
      command: '"/usr/bin/node" "/opt/cli/index.js" init hook claude-code --private',
      timeout: 3,
    });
  });
});

describe('the login kept to the user on Windows', () => {
  it('reads the SID whoami prints, and nothing else', () => {
    expect(sidOf('"laptop-7\\dana smith","S-1-5-21-3623811015-3361044348-30300820-1013"\r\n')).toBe(
      'S-1-5-21-3623811015-3361044348-30300820-1013',
    );
    for (const bad of ['', '"pc\\x",""', '"pc\\x","S-1-"', '"pc\\x","S-1-5-x"', 'S-1-5--1']) {
      expect(sidOf(bad), bad).toBeNull();
    }
  });

  it('drops what was inherited and grants the user alone, the folder passing it on', () => {
    expect(icaclsArgs('C:\\Users\\Dana Smith\\.config\\onebrain', 'S-1-5-21-9', 'folder')).toEqual([
      'C:\\Users\\Dana Smith\\.config\\onebrain',
      '/inheritance:r',
      '/grant:r',
      '*S-1-5-21-9:(OI)(CI)(F)',
      '/q',
    ]);
    expect(icaclsArgs('C:\\x\\credentials.json', 'S-1-5-21-9', 'file')[3]).toBe('*S-1-5-21-9:(F)');
  });

  it('runs nothing off Windows', () => {
    const run = () => {
      throw new Error('ran');
    };
    const said: string[] = [];
    keepToUser('/home/dana/.config/onebrain', 'folder', {
      platform: 'linux',
      run,
      warn: (line) => said.push(line),
    });
    expect(said).toEqual([]);
  });
});

describe('docker on Windows', () => {
  const at = 'C:\\Program Files\\Docker\\docker.exe';
  const find = (Path: string, there = [at]) =>
    dockerFile({ Path }, 'win32', (file) => there.includes(file));

  it('is the one on PATH, by its full path', () => {
    expect(find('C:\\Windows;C:\\Program Files\\Docker')).toBe(at);
    expect(find('"C:\\Program Files\\Docker\\";C:\\Windows')).toBe(at);
  });

  it('is never one of the folder the command is started in', () => {
    const planted = ['docker.exe', '.\\docker.exe', 'bin\\docker.exe', 'C:docker.exe'];
    expect(find(';.;bin;C:', planted)).toBeNull();
    expect(find('.;C:\\Program Files\\Docker', [...planted, at])).toBe(at);
    expect(dockerFile({}, 'win32', () => true)).toBeNull();
  });

  it('is found by the system elsewhere', () => {
    expect(dockerFile({ PATH: '/usr/bin' }, 'linux', () => false)).toBe('docker');
  });
});
