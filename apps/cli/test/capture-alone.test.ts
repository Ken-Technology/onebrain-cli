// onebrain capture on, off and status (DEV-34294): the capture of sessions without the rest of
// onebrain connect, in a made-up home.
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { findFolders } from '../src/agents/folders.ts';
import { clients } from '../src/agents/index.ts';
import { type Adopted, ScriptStateUnreadable } from '../src/capture/from-script.ts';
import { readMarks } from '../src/capture/private.ts';
import { captureStatus, readSessions } from '../src/capture/state.ts';
import { EACH_LOOK } from '../src/capture/sync.ts';
import { CliError, SignedOut } from '../src/client.ts';
import capture, { syncCaptures } from '../src/commands/capture.ts';
import { disconnect } from '../src/commands/disconnect.ts';
import { handleHook } from '../src/commands/init.ts';
import { readDevice, saveDevice } from '../src/device.ts';
import { type FakeCall, type FakeReply, fakeApi, testIo } from './helpers.ts';

/** The Python script of this machine, as the tests of from-script.ts cover it. */
const script = vi.hoisted(() => ({
  runs: (): boolean => false,
  excluded: (): string[] => [],
  isPrivate: (): boolean => false,
  adopt: (_home: string): Partial<Adopted> | null => null,
}));
vi.mock('../src/capture/from-script.ts', async (original) => ({
  ...(await original<typeof import('../src/capture/from-script.ts')>()),
  scriptRuns: () => script.runs(),
  scriptExcludedDirs: () => script.excluded(),
  scriptKeptPrivate: () => script.isPrivate(),
  adoptScriptState: (home: string) => script.adopt(home),
}));

const CONFIG = 'GET /v1/workspaces/kenso/capture/config';
/** A person's own files, and hooks of other tools and of One Brain's own that print. */
const FILES: Record<string, string> = {
  '.claude.json': '{\n  "projects": {}\n}\n',
  '.claude/settings.json': `${JSON.stringify(
    {
      model: 'opus',
      hooks: {
        Stop: [{ hooks: [{ type: 'command', command: 'say done' }] }],
        SessionStart: [
          { hooks: [{ type: 'command', command: '"node" "cli" context --hook claude-code' }] },
        ],
      },
    },
    null,
    2,
  )}\n`,
  '.claude-work/settings.json': '{\n  "env": {\n    "A": "1"\n  }\n}\n',
  '.codex/config.toml': 'model = "gpt"\n',
  '.cursor/mcp.json': '{"mcpServers":{"onebrain":{"command":"x"}}}',
  '.gemini/settings.json': '{\n  "ui": {}\n}\n',
};
const HOOK_FILES = [
  ['.claude/settings.json', 'claude-code'],
  ['.claude-work/settings.json', 'claude-code'],
  ['.codex/hooks.json', 'codex'],
  ['.cursor/hooks.json', 'cursor'],
  ['.gemini/settings.json', 'gemini'],
] as const;

let home = '';
let calls: FakeCall[] = [];
let captureFolder: string | null = 'sessions';
let config: () => FakeReply;

const put = (path: string, text: string) => {
  mkdirSync(dirname(join(home, path)), { recursive: true });
  writeFileSync(join(home, path), text);
};
const read = (path: string) => readFileSync(join(home, path), 'utf8');
const snapshot = () =>
  Object.fromEntries(
    readdirSync(home, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name).slice(home.length + 1))
      .filter((path) => !path.replaceAll('\\', '/').startsWith('.config/onebrain/'))
      .sort()
      .map((path) => [path, read(path)]),
  );
/** The last words of every hook of ours in a file. */
const hooksIn = (path: string): string[] =>
  existsSync(join(home, path))
    ? [...read(path).matchAll(/"command": ?"((?:[^"\\]|\\.)*)"/g)]
        .map(([, text]) => JSON.parse(`"${text}"`) as string)
        .filter((text) => / (--hook|init hook) /.test(text))
        .map((text) => text.replace(/^.*?["'] (?=init|context|recall)/, ''))
    : [];

function machine(env: Record<string, string> = { ONEBRAIN_API_KEY: 'ob_env_key' }) {
  const { api, calls: seen } = fakeApi({
    [CONFIG]: () => config(),
    'GET /v1/me': () => ({ body: { actsFor: { id: 'person-1' } } }),
    'POST /v1/workspaces/kenso/sources': () => ({
      status: 201,
      body: { id: 's', folder: 'sessions', visibility: 'workspace' },
    }),
  });
  calls = seen;
  const t = testIo({ api, home, env });
  return {
    ...t,
    run: async (...args: string[]) => {
      const one = testIo({ api, home, env });
      try {
        const code = await capture.run(args, one.io);
        return { code, said: one.stdout() + one.stderr() };
      } catch (error) {
        if (!(error instanceof CliError)) throw error;
        return { code: error.exitCode, said: error.message };
      }
    },
    hook: (id: string) =>
      handleHook(
        ['claude-code', '--shared'],
        {
          ...t.io,
          readStdin: async () =>
            JSON.stringify({
              hook_event_name: 'SessionEnd',
              session_id: id,
              transcript_path: join(home, `${id}.jsonl`),
              cwd: home,
            }),
        },
        // A real sender would go by the HOME and the key of whoever runs the tests.
        () => {},
      ),
  };
}

beforeEach(() => {
  home = realpathSync.native(mkdtempSync(join(tmpdir(), 'onebrain-alone-')));
  for (const [path, text] of Object.entries(FILES)) put(path, text);
  const none = { runs: () => false, excluded: () => [], isPrivate: () => false, adopt: () => null };
  Object.assign(script, none);
  captureFolder = 'sessions';
  config = () => ({
    body: {
      captureFolder,
      sourceMaxBytes: 8_000_000,
      transcription: false,
      captureSessions: 'person',
      captureQuietMinutes: 10,
    },
  });
});

describe('onebrain capture on', () => {
  it('puts the capture hooks in every config folder, and nothing else anywhere', async () => {
    const before = snapshot();
    const { code, said } = await machine().run('on');
    expect(code).toBe(0);
    for (const [file, client] of HOOK_FILES) {
      const words = hooksIn(file).filter((text) => !text.startsWith('context '));
      expect(words, file).toEqual(Array(3).fill(`init hook ${client} --shared`));
    }
    // The hooks that print are those that were there, and no server was added.
    expect(hooksIn('.claude/settings.json').filter((text) => text.startsWith('context '))).toEqual([
      'context --hook claude-code',
    ]);
    const after = snapshot();
    const changed = Object.keys(after)
      .filter((path) => after[path] !== before[path])
      .filter((path) => !path.endsWith('.onebrain-backup'));
    expect(changed.sort()).toEqual(HOOK_FILES.map(([file]) => join(file)).sort());
    expect(
      Object.values(after)
        .join('')
        .match(/mcpServers/g),
    ).toHaveLength(1);
    expect(calls).toEqual([]); // no memories went in
    expect(said).toContain(
      'Session capture is on: Claude Code (2 folders), Codex, Cursor, Gemini CLI.',
    );
    expect(said).toContain('shared with your team, in sessions');
    expect(said).toContain('open /hooks once');
    expect(said).toContain('The key comes from ONEBRAIN_API_KEY');
    // Again changes nothing.
    expect((await machine().run('on')).code).toBe(0);
    expect(snapshot()).toEqual(after);
  });

  it('goes on where the script stopped, and marks what it left out before any hook is there', async () => {
    const shut = join(home, 'work/client');
    mkdirSync(shut, { recursive: true });
    const seen: unknown[] = [];
    Object.assign(script, {
      excluded: () => [shut],
      adopt: (at: string) => {
        seen.push([readMarks(at)?.folders.get(shut), hooksIn('.codex/hooks.json').length]);
        return { sessions: 7, waiting: 2 };
      },
    });
    const { code, said } = await machine().run('on');
    expect([code, seen]).toEqual([0, [['never', 0]]]);
    expect(said).toContain(
      '7 sessions of the onebrain-capture script go on where it stopped: 2 of them had something left to send, which goes up now.',
    );
    expect(said).toContain('Nothing is sent from ~');
  });

  it('keeps sessions private where they were, unless the person says otherwise', async () => {
    script.isPrivate = () => true;
    expect((await machine().run('on')).said).toContain('Sessions stay private to you.');
    expect(hooksIn('.codex/hooks.json')[0]).toBe('init hook codex --private');
    expect((await machine().run('on', '--share-captures')).said).toContain('shared with your team');
    expect(hooksIn('.codex/hooks.json')[0]).toBe('init hook codex --shared');
    await machine().run('on', '--no-share-captures');
    expect(hooksIn('.codex/hooks.json')[0]).toBe('init hook codex --private');
    script.isPrivate = () => false;
    await machine().run('on'); // the hook that is there says so
    expect(hooksIn('.codex/hooks.json')[0]).toBe('init hook codex --private');
  });

  it('changes nothing without a key that works', async () => {
    const before = snapshot();
    const m = machine({});
    m.io.client = async () => {
      throw new SignedOut('Not signed in.');
    };
    await expect(capture.run(['on'], m.io)).rejects.toThrow('Nothing was changed. Not signed in.');
    config = () => ({ status: 401, body: { error: { code: 'unauthorized', message: 'No' } } });
    expect(await machine().run('on')).toMatchObject({ code: 1 });
    expect(snapshot()).toEqual(before);
    expect(readMarks(home)?.folders.size).toBe(0);
  });

  it('waits while the script runs, or what it sent cannot be read', async () => {
    const before = snapshot();
    script.runs = () => true;
    const runs = await machine().run('on');
    expect(runs).toMatchObject({
      code: 1,
      said: expect.stringContaining('would send each one twice'),
    });
    expect(runs.said).toContain('Then run onebrain capture on again.');
    script.runs = () => false;
    script.adopt = () => {
      throw new ScriptStateUnreadable(new Error('busy'));
    };
    expect((await machine().run('on')).said).toContain('cannot be read now');
    expect(snapshot()).toEqual(before);
  });

  it('names a settings file it cannot change, and sets the others up', async () => {
    put('.gemini/settings.json', '{ not json');
    const { code, said } = await machine().run('on');
    expect(code).toBe(1);
    expect(said).toContain(join('~', '.gemini/settings.json'));
    expect(read('.gemini/settings.json')).toBe('{ not json');
    expect(hooksIn('.codex/hooks.json')).toHaveLength(3);
  });

  it('says so when the team has no folder this key may write', async () => {
    captureFolder = null;
    const { said } = await machine().run('on');
    expect(said).toContain(
      'Your sessions stay your own for now. Once there is a folder for them that you may write in, they are shared with your team. To keep a folder to yourself, run onebrain private in it. Those of a team agent are not taken until there is one.',
    );
    expect(said).not.toContain('What your sessions teach is shared');
  });
});

describe('onebrain capture on, with a key whose sessions the server refuses', () => {
  /** What it says when the server says this of the key. */
  const saidFor = async (key: object, ...flags: string[]) => saidWith(undefined, key, ...flags);
  /** The same, with this in ONEBRAIN_CAPTURE_FOLDER. */
  const saidWith = async (named: string | undefined, key: object, ...flags: string[]) => {
    const { body } = config() as { body: object };
    config = () => ({ body: { ...body, ...key } });
    const env = {
      ONEBRAIN_API_KEY: 'ob_env_key',
      ...(named && { ONEBRAIN_CAPTURE_FOLDER: named }),
    };
    const { code, said } = await machine(env).run('on', ...flags);
    expect(code).toBe(0);
    expect(said).toContain('Session capture is on');
    return said;
  };
  const OTHER_KEY = 'Use a key that may send them';

  it('says so of a key that may not save, shared or not', async () => {
    const why = 'refuses every session sent with this key: it may not save memories and sessions.';
    const said = await saidFor({ takesSessions: false, onlyIn: null });
    expect(said).toContain(why);
    expect(said).toContain(OTHER_KEY);
    expect(said).toContain('or resumes one that is paused');
    expect(said).not.toContain('shared with your team');
    const own = await saidFor({ takesSessions: false, onlyIn: null }, '--no-share-captures');
    expect(own).toContain('the server refuses those sent with this key: it may not save');
    expect(own).not.toContain('stay private to you');
  });

  it('says so of a key limited to another folder, and not that they stay your own', async () => {
    const said = await saidFor({ takesSessions: true, onlyIn: 'notes', captureFolder: null });
    expect(said).toContain('it is limited to notes, where there is no folder for shared sessions');
    expect(said).toContain(OTHER_KEY);
    expect(said).not.toContain('stay your own');
  });

  it('shares the sessions of a key limited to the folder they go to, and says that private ones are refused', async () => {
    const limits = { takesSessions: true, onlyIn: 'team', captureFolder: 'team/sessions' };
    const shared = await saidFor(limits);
    expect(shared).toContain('shared with your team, in team/sessions');
    expect(shared).not.toContain(OTHER_KEY);
    const own = await saidFor(limits, '--no-share-captures');
    expect(own).toContain('it is limited to team, and private sessions have no place there');
    expect(own).toContain(OTHER_KEY);
  });

  it('goes by the folder of ONEBRAIN_CAPTURE_FOLDER for the shared ones', async () => {
    const limits = { takesSessions: true, onlyIn: 'bots', captureFolder: null };
    for (const named of ['bots', '/bots/release/']) {
      const said = await saidWith(named, limits);
      expect(said).toContain(`is shared in ${named.replace(/^\/|\/$/g, '')}, the folder that`);
      expect(said).toContain('Set ONEBRAIN_CAPTURE_FOLDER where your AI clients start, too.');
      expect(said).not.toContain('refuses');
      expect(said).not.toContain(OTHER_KEY);
      expect(said).not.toContain('stay your own');
    }
    const outside = await saidWith('bots-2', limits);
    expect(outside).toContain('limited to bots, and ONEBRAIN_CAPTURE_FOLDER names bots-2.');
    expect(outside).toContain(OTHER_KEY);
    // Private sessions never go to it.
    const own = await saidWith('bots', limits, '--no-share-captures');
    expect(own).toContain('it is limited to bots, and private sessions have no place there');
    expect(own).not.toContain('ONEBRAIN_CAPTURE_FOLDER');
    const reads = await saidWith('bots', { ...limits, takesSessions: false });
    expect(reads).toContain('it may not save memories and sessions');
  });
});

describe('onebrain capture off', () => {
  const words = (id: string) => put(`${id}.jsonl`, `{"type":"user","uuid":"${id}"}\n`);

  it('takes out its own hooks alone, and no open session or sender goes on', async () => {
    const before = snapshot();
    const m = machine();
    await m.run('on');
    words('a');
    await m.hook('a');
    expect(readSessions(home)).toHaveLength(1);
    const { code, said } = await m.run('off');
    expect([code, said]).toEqual([0, expect.stringContaining('Session capture is off here')]);
    const after = snapshot();
    // Files that were made for the hooks stay, empty of them.
    for (const [path, text] of Object.entries(before)) {
      if (path.startsWith('.cursor') || !path.endsWith('.json')) expect(after[path]).toBe(text);
      else expect(JSON.parse(after[path] ?? ''), path).toMatchObject(JSON.parse(text));
    }
    expect(HOOK_FILES.flatMap(([file]) => hooksIn(file))).toEqual(['context --hook claude-code']);

    words('b');
    await m.hook('b'); // of a session that was open: it still has the hook
    expect(readSessions(home)).toHaveLength(1);
    expect(await syncCaptures(m.io, { sleep: async () => {} })).toBe(0);
    expect(calls).toEqual([]);
    expect(captureStatus(home)).toMatchObject({ off: true, waiting: 1 });

    await m.run('on');
    await syncCaptures(m.io, {
      sleep: async () => {
        if (calls.length > 0) throw new Error('that is all');
      },
    });
    expect(calls.map(({ form }) => form?.get('externalRef'))).toEqual(['claude-code:a']);
  });

  // `onebrain connect` puts them there where messages between agents are on (DEV-33588).
  it('leaves the hooks of messages where they are, and so does capture on', async () => {
    for (const { client, dir, env } of findFolders(home, {})) {
      clients[client].installMessageHooks?.(home, process.execPath, join(dir, 'cli.js'), env);
    }
    const messages = () =>
      HOOK_FILES.map(([file]) => read(file).split('/onebrain/mail/').length - 1);
    const before = messages();
    expect(before.every((count) => count > 0)).toBe(true);
    const m = machine();
    await m.run('on');
    const on = snapshot();
    expect(messages()).toEqual(before);
    await m.run('off');
    expect(messages()).toEqual(before);
    expect(HOOK_FILES.filter(([file]) => read(file).includes(' init hook '))).toEqual([]);
    await m.run('on');
    expect(snapshot()).toEqual(on);
  });

  it('ends the sender that runs', async () => {
    const m = machine();
    await m.run('on');
    words('a');
    await m.hook('a');
    let looks = 0;
    put('a.jsonl', ''); // nothing to send yet
    await syncCaptures(m.io, {
      sleep: async () => {
        looks += 1;
        if (looks > 1) throw new Error('it goes on');
        await m.run('off');
        words('a');
      },
    });
    expect([looks, calls]).toEqual([1, []]);
  });

  it('refuses what does not go together, and still takes a transcript of that name', async () => {
    const m = machine();
    for (const args of [
      ['off', '--share-captures'],
      ['status', '--no-share-captures'],
      ['on', '--private'],
      ['on', 'off'],
    ]) {
      const one = await m.run(...args).catch((error: Error) => ({ code: 0, said: error.message }));
      if (args[1] !== '--private') expect(one.code, args.join(' ')).toBe(2);
      else expect(one.said).toContain('ENOENT'); // a file called so, that is not there
    }
    expect(HOOK_FILES.flatMap(([file]) => hooksIn(file))).toEqual(['context --hook claude-code']);
  });
});

describe('onebrain capture status', () => {
  it('says what is captured, what the team chose, and what is left out by name', async () => {
    const m = machine();
    expect((await m.run('status')).said).toContain('No AI client here captures its sessions');
    await m.run('on');
    put('a.jsonl', '{"type":"user","uuid":"a","entrypoint":"sdk-cli"}\n');
    await m.hook('a');
    await syncCaptures(m.io, {
      now: (() => {
        let clock = Date.now();
        return () => (clock += 20_000);
      })(),
      sleep: async () => {},
    });
    const { code, said } = await m.run('status');
    expect(code).toBe(0);
    expect(said).toContain('Session capture is on: Claude Code (2 folders), Codex');
    expect(said).toContain('only sessions that a person drove, sent after 10 minutes of quiet');
    expect(said).toContain('Not sent: 1 automated run.');
    await m.run('off');
    expect((await m.run('status')).said).toContain('Session capture is off here.');
  });
});

describe('onebrain disconnect after capture on alone', () => {
  it.each(['device.json', 'ONEBRAIN_API_KEY'])(
    'leaves what capture off leaves, with a key placed by hand in %s',
    async (place) => {
      const byHand = place === 'device.json';
      const env: Record<string, string> = byHand ? {} : { ONEBRAIN_API_KEY: 'ob_env_key' };
      if (byHand) {
        saveDevice(home, { url: 'https://x.test', workspace: 'kenso', key: 'k', agentId: 'a' });
      }
      const m = machine(env);
      await m.run('on');
      // Somebody goes on with the file: a setting, and a hook in the group that holds ours.
      const doc = JSON.parse(read('.claude/settings.json'));
      const mine = { type: 'command', command: 'say bye' };
      doc.model = 'sonnet';
      doc.hooks.SessionEnd[0].hooks.push(mine);
      put('.claude/settings.json', JSON.stringify(doc));
      // And asked the sender to look at every session each time (EACH_LOOK in capture/sync.ts).
      put(`.config/onebrain/${EACH_LOOK}`, '');
      const during = snapshot();
      await m.run('off');
      const off = snapshot();
      await m.run('on');
      for (const [path, text] of Object.entries(during)) put(path, text);

      const { io, stdout, stderr } = testIo({ home, env });
      expect([await disconnect(io), stderr()]).toEqual([0, '']);
      expect(snapshot()).toEqual(off);
      expect(HOOK_FILES.flatMap(([file]) => hooksIn(file))).toEqual(['context --hook claude-code']);
      expect(JSON.parse(read('.claude/settings.json'))).toMatchObject({
        model: 'sonnet',
        hooks: { SessionEnd: [{ hooks: [mine] }] },
      });
      const said = stdout();
      expect(said).toMatch(/^Codex: our part was taken out of ~.\.codex.hooks\.json\.$/m);
      expect(said).toContain('Restart the sessions that are open');
      expect(said).toContain('This machine is disconnected.');
      // It is not switched off: a connect captures again.
      expect([readDevice(home), captureStatus(home).off]).toEqual([null, false]);
      expect(existsSync(join(home, '.config/onebrain', EACH_LOOK))).toBe(true);
      const again = testIo({ home, env });
      expect([await disconnect(again.io), again.stdout()]).toEqual([
        0,
        'This machine is not connected.\n',
      ]);
    },
  );
});
