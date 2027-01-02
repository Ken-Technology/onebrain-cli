import { execFileSync, spawn } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { clients } from '../src/agents/index.ts';
import { setMark, whyPrivate } from '../src/capture/private.ts';
import {
  captureStatus,
  readSessions,
  registerSession,
  type SessionState,
  takeLock,
} from '../src/capture/state.ts';
import { saidSince } from '../src/capture/tail.ts';
import { targetOf } from '../src/capture/target.ts';
import capture, { syncCaptures } from '../src/commands/capture.ts';
import forget from '../src/commands/forget.ts';
import importCommand from '../src/commands/import.ts';
import { handleHook } from '../src/commands/init.ts';
import { bridge } from '../src/commands/mcp.ts';
import memories from '../src/commands/memories.ts';
import privateCommand from '../src/commands/private.ts';
import remember from '../src/commands/remember.ts';
import { type FakeCall, fakeApi, homeVars, serveFake, signedIn, testIo } from './helpers.ts';

const isPrivateFolder = (cwd: string, home: string): boolean => whyPrivate(cwd, home) !== null;

const SOURCES = 'POST /v1/workspaces/kenso/sources';
const ONE = '/v1/workspaces/kenso/memories';
const MEMORIES = `POST ${ONE}`;
const MOVE = 'POST /v1/workspaces/kenso/memories/move';
const windows = process.platform === 'win32';

/** One record of a Claude Code transcript, written in `cwd` and at a time when it gives one. */
const said = (text: string, cwd?: string, timestamp?: string) =>
  `${JSON.stringify({
    type: 'user',
    sessionId: 's',
    ...(cwd ? { cwd } : {}),
    ...(timestamp ? { timestamp } : {}),
    message: { role: 'user', content: text },
  })}\n`;

/** One machine: a home with ~/work/app and ~/work/other, a fake server, hooks that start no process. */
function machine(
  during: (call: FakeCall) => void = () => {},
  routes: Parameters<typeof fakeApi>[0] = {},
) {
  const { api, calls } = fakeApi({
    [SOURCES]: (call) => {
      during(call);
      const own = call.form?.get('visibility') === 'private';
      const folder = own ? null : 'sessions';
      return { status: 201, body: { id: 's', folder, visibility: own ? 'private' : 'workspace' } };
    },
    [MEMORIES]: () => ({ status: 201, body: { id: 'm', status: 'unreviewed', folder: null } }),
    [MOVE]: () => ({ body: { moved: 1, merged: 0, skipped: [] } }),
    ...routes,
  });
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'onebrain-folders-')));
  const t = testIo({ api, home });
  signedIn(home);
  let clock = Date.now();
  const folder = (...names: string[]) => {
    const dir = join(home, ...names);
    mkdirSync(dir, { recursive: true });
    return dir;
  };
  const app = folder('work', 'app');
  const other = folder('work', 'other');
  const pathOf = (id: string) => join(home, `${id}.jsonl`);
  return {
    home,
    app,
    other,
    folder,
    calls,
    pathOf,
    io: t.io,
    stdout: t.stdout,
    stderr: t.stderr,
    marks: join(home, '.config', 'onebrain', 'private.json'),
    /** onebrain private: its exit code, and what it said. */
    private: async (...args: string[]) => {
      const one = testIo({ home });
      let code: number;
      try {
        code = await privateCommand.run(args, one.io);
      } catch (error) {
        return { code: 1, said: (error as Error).message };
      }
      return { code, said: one.stdout() + one.stderr() };
    },
    write: (id: string, text: string) => {
      appendFileSync(pathOf(id), text);
      utimesSync(pathOf(id), clock / 1000, clock / 1000);
    },
    hook: (id: string, cwd: string, input: Record<string, unknown> = {}) =>
      handleHook(
        ['claude-code', '--shared'],
        {
          ...t.io,
          readStdin: async () =>
            JSON.stringify({
              hook_event_name: 'Stop',
              session_id: id,
              transcript_path: pathOf(id),
              cwd,
              ...input,
            }),
        },
        () => {},
      ),
    sync: () =>
      syncCaptures(t.io, {
        now: () => clock,
        sleep: async (ms) => {
          clock += ms;
        },
      }),
    /** The lines of a transcript, each with its end. */
    lines: (id: string) => readFileSync(pathOf(id), 'utf8').split(/(?<=\n)/),
    state: (id: string) => readSessions(home).find((one) => one.sessionId === id),
    /** The text of every part that was sent. */
    texts: async () =>
      (await Promise.all(calls.map(({ form }) => new Response(form?.get('content')).text()))).join(
        '',
      ),
    /** Of each part that was sent: its ref and its visibility. */
    sent: () => calls.map(({ form }) => [form?.get('externalRef'), form?.get('visibility')]),
  };
}
type Machine = ReturnType<typeof machine>;

/** A session as it is taken over from another capture: nobody said which folder it ran in. */
const takeOver = (m: Machine, id: string, more: Partial<SessionState> = {}) =>
  registerSession(m.home, {
    client: 'claude-code',
    sessionId: id,
    path: m.pathOf(id),
    cwd: null,
    target: targetOf(m.io).id,
    private: false,
    ...more,
  });
/** Lets the clock of the disk move on: it tells a file made now from one of a moment ago. */
const tick = () => new Promise((resolve) => setTimeout(resolve, 25));
/** The time now, as a transcript gives it, once the clock moved on. */
const time = async () => {
  await tick();
  const now = new Date().toISOString();
  await tick();
  return now;
};

/** What private.json holds of one private folder: its path, and its device, number and birth. */
const marked = (dir: string) => ({
  folders: { [dir]: 'private' },
  ids: { [dir]: [expect.stringMatching(/^\d+:\d+:\d+$/)] },
});

describe('onebrain private', () => {
  it('marks a folder, lists it and takes the mark off, each in one line', async () => {
    const m = machine();
    const marked = await m.private(m.app);
    expect(marked.code).toBe(0);
    expect(marked.said).toMatch(/^[^\n]+\n$/);
    expect(marked.said).toContain(`${m.app} is private`);
    // A session may be running there: what of it is private, and what is not.
    expect(marked.said).toContain('a session that runs there now');
    expect(marked.said).toContain('What was sent before stays as it was');
    expect(isPrivateFolder(m.app, m.home)).toBe(true);
    expect(isPrivateFolder(m.other, m.home)).toBe(false);

    const never = await m.private('--never', m.other);
    expect(never.said).toContain('The hooks ask One Brain nothing there either');
    expect(await m.private('--list')).toEqual({
      code: 0,
      said: `private  ${m.app}\nnever    ${m.other}\n`,
    });

    for (const dir of [m.app, m.other]) {
      const off = await m.private('--off', dir);
      expect(off.code).toBe(0);
      expect(off.said).toMatch(/^[^\n]+\n$/);
      expect(off.said).toContain(`${dir} is not private any more`);
      expect(whyPrivate(dir, m.home)).toBe(null);
    }
    expect((await m.private('--list')).said).toBe('No folder is marked.\n');
    expect((await m.private('--off', m.app)).said).toBe(`${m.app} is not marked.\n`);
  });

  it('takes the folder it runs in when none is named', async () => {
    const m = machine();
    const one = testIo({ home: m.home });
    expect(await privateCommand.run([], { ...one.io, cwd: m.app })).toBe(0);
    expect(isPrivateFolder(m.app, m.home)).toBe(true);
    const two = testIo({ home: m.home });
    expect(await privateCommand.run(['other'], { ...two.io, cwd: dirname(m.app) })).toBe(0);
    expect(isPrivateFolder(m.other, m.home)).toBe(true);
  });

  it('keeps the marks in the config folder, for this user alone, and nothing in the folder', async () => {
    const m = machine();
    await m.private(m.app);
    expect(JSON.parse(readFileSync(m.marks, 'utf8'))).toEqual(marked(m.app));
    if (!windows) expect(statSync(m.marks).mode & 0o777).toBe(0o600);
    expect(existsSync(join(m.app, '.onebrain.json'))).toBe(false);
  });

  it('refuses a folder that is not there, a file, and flags that do not go together', async () => {
    const m = machine();
    writeFileSync(join(m.app, 'notes.md'), 'x');
    for (const path of [join(m.home, 'wrok'), join(m.app, 'notes.md')]) {
      const typo = await m.private(path);
      expect(typo.code).toBe(1);
      expect(typo.said).toContain(path);
    }
    for (const args of [
      [m.app, m.other],
      ['--off', '--never'],
      ['--list', m.app],
    ]) {
      expect((await m.private(...args)).code, args.join(' ')).toBe(2);
    }
    expect(existsSync(m.marks)).toBe(false);
  });

  it('--never takes a folder that is not there, any more or yet, and says that it is not', async () => {
    const m = machine();
    const gone = join(m.app, 'tree');
    mkdirSync(gone);
    m.write('s1', said('one', gone));
    await m.hook('s1', gone);
    rmSync(gone, { recursive: true });
    const marked = await m.private('--never', gone);
    expect(marked.code).toBe(0);
    expect(marked.said).toContain(`${gone} is marked --never`);
    expect(marked.said).toContain('is not there now');
    await m.sync();
    expect(m.sent()).toEqual([]); // what waited from there stays here
    const later = join(m.home, 'not/yet');
    expect((await m.private('--never', later)).code).toBe(0);
    mkdirSync(later, { recursive: true });
    m.write('s2', said('two', later));
    await m.hook('s2', later);
    await m.sync();
    expect(m.sent()).toEqual([]);
    expect((await m.private('--list')).said.split('\n').filter(Boolean)).toHaveLength(2);
    expect((await m.private('--off', gone)).code).toBe(0);
    writeFileSync(join(m.app, 'notes.md'), 'x');
    expect((await m.private('--never', join(m.app, 'notes.md'))).code).toBe(1);
  });

  it('covers what is below, and says which parent is private when one below is opened', async () => {
    const m = machine();
    const deep = m.folder('work', 'app', 'src', 'deep');
    await m.private(join(m.home, 'work'));
    expect(isPrivateFolder(deep, m.home)).toBe(true);
    expect(isPrivateFolder(`${join(m.home, 'work')}-2`, m.home)).toBe(false); // only starts like it
    const off = await m.private('--off', deep);
    expect(off.code).toBe(1);
    expect(off.said).toContain(`${deep} is still private`);
    expect(off.said).toContain(join(m.home, 'work'));
    expect(isPrivateFolder(deep, m.home)).toBe(true);
    // Its own mark goes, and the parent's still holds.
    await m.private('--never', deep);
    expect(await m.private('--off', deep)).toMatchObject({ code: 0 });
    expect(whyPrivate(deep, m.home)).toEqual({ mark: 'private', by: join(m.home, 'work') });
  });

  it('counts a .onebrain.json that says so, which --off cannot take away', async () => {
    const m = machine();
    const file = join(m.app, '.onebrain.json');
    writeFileSync(file, '{"private":true}');
    expect(isPrivateFolder(m.app, m.home)).toBe(true);
    const off = await m.private('--off', m.app);
    expect(off.code).toBe(1);
    expect(off.said).toContain(file);
  });

  it('--never wins over private, whichever came first and wherever it is above', async () => {
    const m = machine();
    const deep = m.folder('work', 'app', 'src');
    await m.private('--never', m.app);
    expect((await m.private(m.app)).said).toContain('--never');
    expect(whyPrivate(m.app, m.home)?.mark).toBe('never');
    expect((await m.private(deep)).said).toContain(m.app);
    expect(whyPrivate(deep, m.home)).toEqual({ mark: 'never', by: m.app });
    await m.private('--off', m.app);
    expect(whyPrivate(deep, m.home)).toEqual({ mark: 'private', by: deep });
  });

  it('changes the marks one process at a time, and looks at them only then', async () => {
    const m = machine();
    // Another process marked it --never after this one looked.
    setMark(m.home, m.app, 'never');
    expect(setMark(m.home, m.app, 'private')).toBe('never');
    expect(whyPrivate(m.app, m.home)?.mark).toBe('never');
    const before = readFileSync(m.marks, 'utf8');
    const lock = takeLock(`${m.marks}.lock`);
    for (const args of [[m.other], ['--never', m.other], ['--off', m.app]]) {
      const busy = await m.private(...args);
      expect(busy, args.join(' ')).toMatchObject({ code: 1 });
      expect(busy.said).toContain('run it again');
    }
    expect(readFileSync(m.marks, 'utf8')).toBe(before);
    lock?.release();
    expect((await m.private(m.other)).code).toBe(0);
  });

  it('names the clients that are connected to the server without the bridge', async () => {
    const m = machine();
    const bridged = { mcpServers: { onebrain: { command: 'onebrain', args: ['mcp'] } } };
    mkdirSync(join(m.home, '.cursor'));
    writeFileSync(join(m.home, '.cursor', 'mcp.json'), JSON.stringify(bridged));
    expect((await m.private(m.app)).said).toMatch(/^[^\n]+\n$/);
    // A direct connection, as a person or an earlier set-up wrote it.
    const url = 'https://onebrain.test/mcp';
    const json = (key: string) => JSON.stringify({ mcpServers: { onebrain: { [key]: url } } });
    const direct = {
      'claude-code': ['.claude.json', json('url')],
      codex: ['.codex/config.toml', `[mcp_servers.onebrain]\nurl = "${url}"\n`],
      cursor: ['.cursor/mcp.json', json('url')],
      gemini: ['.gemini/settings.json', json('httpUrl')],
    } as const;
    for (const client of Object.values(clients)) {
      expect(client.mcpUrl(m.home), client.name).toBe(null);
      const [file, body] = direct[client.name];
      mkdirSync(dirname(join(m.home, file)), { recursive: true });
      writeFileSync(join(m.home, file), body);
      expect(client.mcpUrl(m.home), client.name).toBe(url);
      const { said } = await m.private('--never', m.app);
      expect(said).toContain('Not connected through onebrain mcp');
      expect(said).toContain(client.label);
    }
  });

  it('can take the mark off a folder that is gone', async () => {
    const m = machine();
    await m.private(m.app);
    rmSync(m.app, { recursive: true });
    expect(isPrivateFolder(m.app, m.home)).toBe(true); // a worktree is, after its session
    expect((await m.private('--off', m.app)).code).toBe(0);
    expect(isPrivateFolder(m.app, m.home)).toBe(false);
  });

  it.skipIf(windows)('follows links, and holds what it cannot resolve for private', async () => {
    const m = machine();
    const link = join(m.home, 'link');
    symlinkSync(m.app, link);
    await m.private(link); // kept by the real path
    expect(JSON.parse(readFileSync(m.marks, 'utf8'))).toEqual(marked(m.app));
    expect(isPrivateFolder(link, m.home)).toBe(true);
    expect(isPrivateFolder(join(link, 'gone', 'since'), m.home)).toBe(true);
    symlinkSync(join(m.home, 'nowhere'), join(m.home, 'dangling'));
    symlinkSync(join(m.home, 'loop'), join(m.home, 'loop'));
    for (const name of ['dangling', 'loop', join('dangling', 'below')]) {
      expect(isPrivateFolder(join(m.home, name), m.home), name).toBe(true);
    }
  });

  it.each(['{"folders":', '[]', '{"folders":{"/work":"secret"}}', '{"folders":{"work":"never"}}'])(
    'with a list that cannot be used (%s) everything is private and nothing is saved',
    async (text) => {
      const m = machine();
      mkdirSync(dirname(m.marks), { recursive: true });
      writeFileSync(m.marks, text);
      expect(isPrivateFolder(m.app, m.home)).toBe(true);
      expect(await remember.run(['x'], { ...m.io, cwd: m.app })).toBe(1);
      expect(m.stderr()).toContain(m.marks);
      for (const args of [[m.app], ['--off', m.app], ['--list']]) {
        expect(await m.private(...args)).toMatchObject({ code: 1 });
      }
      expect(readFileSync(m.marks, 'utf8')).toBe(text); // never replaced: it may name folders
      // A session is noted and waits, so that it is not lost once the file is mended.
      m.write('s1', said('one', m.app));
      await m.hook('s1', m.app);
      await m.sync();
      expect(m.sent()).toEqual([]);
      expect(captureStatus(m.home).waiting).toBe(1);
    },
  );

  it('says so when the desktop app sends the sessions of this machine', async () => {
    const m = machine();
    mkdirSync(dirname(m.marks), { recursive: true });
    const marker = { sessions: true, tools: ['codex'], seenAt: new Date().toISOString() };
    writeFileSync(join(dirname(m.marks), 'desktop.json'), JSON.stringify(marker));
    expect((await m.private('--never', m.app)).said).toContain('desktop app');
  });
});

describe('capture', () => {
  it('sends a session of a private folder as private, and one beside it as before', async () => {
    const m = machine();
    await m.private(m.app);
    m.write('own', said('one', m.app));
    m.write('open', said('two', m.other));
    await m.hook('own', m.app);
    await m.hook('open', m.other);
    await m.sync();
    expect(m.sent().sort()).toEqual([
      ['claude-code:open', null],
      ['claude-code:own', 'private'],
    ]);
  });

  it('makes the rest of a running session private, to its end', async () => {
    const m = machine();
    m.write('s1', said('one', m.app));
    await m.hook('s1', m.app);
    await m.sync();
    await m.private(m.app);
    m.write('s1', said('two', m.app)); // no hook since: the sender sees the mark itself
    await m.sync();
    await m.private('--off', m.app);
    m.write('s1', said('three', m.app));
    await m.hook('s1', m.app);
    await m.sync();
    expect(m.sent()).toEqual([
      ['claude-code:s1', null],
      ['claude-code:s1#part-2', 'private'],
      ['claude-code:s1#part-3', 'private'],
    ]);
  });

  it('--never: a session there does not wait and is not sent', async () => {
    const m = machine();
    await m.private('--never', m.app);
    m.write('s1', said('one', m.app));
    expect(await m.hook('s1', m.folder('work', 'app', 'src'))).toBe(0);
    // Any folder of the window counts, as it does for private.
    m.write('s2', said('two'));
    await m.hook('s2', m.other, { workspace_roots: [m.other, m.app] });
    expect(captureStatus(m.home).waiting).toBe(0);
    await m.sync();
    expect(m.calls).toEqual([]);
    expect(readSessions(m.home).map(({ never, offset }) => [never, offset])).toEqual([
      [true, 0],
      [true, 0],
    ]);
  });

  it('--never: one that waits is dropped at once, and others stay', async () => {
    const m = machine();
    for (const [id, dir] of [
      ['s1', m.app],
      ['s2', m.other],
    ] as const) {
      m.write(id, said('one', dir));
      await m.hook(id, dir);
    }
    expect(captureStatus(m.home).waiting).toBe(2);
    await m.private('--never', m.app);
    expect(captureStatus(m.home).waiting).toBe(1);
    expect(m.state('s1')?.never).toBe(true);
    await m.sync();
    expect(m.sent()).toEqual([['claude-code:s2', null]]);
  });

  it('--never: asked again before each part, also of a session that is on its way', async () => {
    const m: Machine = machine(() => {
      // The mark comes while the first part is sent, from a process of its own.
      writeFileSync(m.marks, JSON.stringify({ folders: { [m.app]: 'never' } }));
    });
    const long = said('x'.repeat(3_000_000), m.app);
    m.write('s1', long + long);
    await m.hook('s1', m.app);
    await m.sync();
    expect(m.sent()).toEqual([['claude-code:s1', null]]);
    expect(m.state('s1')?.never).toBe(true);
    expect(captureStatus(m.home).waiting).toBe(0);
  });

  it('goes by every folder the transcript names, not only the one of the last hook', async () => {
    const m = machine();
    m.write('moved', said('one', m.other) + said('two', join(m.app, 'src')) + said('x', m.other));
    m.write('quoted', said(`a record: ${said('one', m.app)}`, m.other)); // text, not a folder
    const codex = { type: 'session_meta', payload: { id: 'c', cwd: m.app } };
    m.write('codex', `${JSON.stringify(codex)}\n`);
    m.write('parent', said('one', m.other));
    mkdirSync(join(m.home, 'parent', 'subagents'), { recursive: true });
    writeFileSync(join(m.home, 'parent', 'subagents', 'agent-1.jsonl'), said('sub', m.app));
    for (const id of ['moved', 'quoted', 'codex', 'parent']) await m.hook(id, m.other);
    // Marked by hand, so that only the check before the sending sees it.
    writeFileSync(m.marks, JSON.stringify({ folders: { [m.app]: 'never' } }));
    await m.sync();
    expect(m.sent()).toEqual([['claude-code:quoted', null]]);
    const held = readSessions(m.home).filter(({ never }) => never);
    expect(held.map((one) => one.sessionId).sort()).toEqual(['codex', 'moved', 'parent']);
  });

  it('counts every folder a hook named, also one marked after the hook', async () => {
    const m = machine();
    for (const id of ['s1', 's2']) m.write(id, said('one'));
    const third = m.folder('third');
    await m.hook('s1', m.other, { workspace_roots: [m.other, m.app] });
    await m.hook('s2', m.other, { workspace_roots: [m.other, third] });
    await m.private('--never', m.app);
    await m.private(third);
    await m.sync();
    expect(m.sent()).toEqual([['claude-code:s2', 'private']]);
  });

  it('reads the folder of a session nobody named one for from its transcript', async () => {
    const m = machine();
    writeFileSync(join(m.other, '.onebrain.json'), '{"repo":"other-app"}');
    await m.private(m.app);
    const secret = m.folder('secret');
    await m.private('--never', secret);
    for (const [id, dir] of [
      ['own', m.app],
      ['open', m.other],
      ['never', secret],
    ] as const) {
      m.write(id, said('one', dir));
      takeOver(m, id);
    }
    await m.sync();
    expect(m.sent().sort()).toEqual([
      ['claude-code:open', null],
      ['claude-code:own', 'private'],
    ]);
    const open = m.calls.find(({ form }) => form?.get('externalRef') === 'claude-code:open');
    expect(open?.form?.get('repo')).toBe('other-app');
    expect(m.state('never')?.never).toBe(true);
  });

  it('does not send one whose folder nobody can tell while any folder is marked', async () => {
    const m = machine();
    m.write('s1', said('one'));
    takeOver(m, 's1', { private: true });
    await m.private(m.app);
    await m.sync();
    expect(m.sent()).toEqual([]);
    // Nor one whose hook named none: the folder that hook ran in says nothing.
    m.write('s2', said('two'));
    await m.hook('s2', m.other, { cwd: undefined });
    await m.sync();
    expect(m.sent()).toEqual([]);
    expect(m.state('s2')?.lastCode).toBe('folder_unknown');
    // It waits: forgotten, it would go from its start once a hook names its folder.
    expect(m.state('s1')).toMatchObject({ lastCode: 'folder_unknown', offset: 0 });
    // With no mark at all it goes as before: to its person alone.
    const free = machine();
    free.write('s1', said('one'));
    takeOver(free, 's1');
    await free.sync();
    expect(free.sent()).toEqual([['claude-code:s1', 'private']]);
  });

  it('goes by the name of the folder Claude Code keeps it in when nothing else tells', async () => {
    const m = machine();
    const secret = m.folder('secret');
    await m.private('--never', secret);
    const dashed = (dir: string) => dir.replace(/[^A-Za-z0-9]/g, '-');
    const beside = m.folder('secret-2');
    for (const [id, dir, text] of [
      ['in', secret, said('one')],
      ['beside', beside, said('two', beside)], // the name alone could be of either
    ] as const) {
      const path = join(m.folder('projects', dashed(dir)), `${id}.jsonl`);
      writeFileSync(path, text);
      takeOver(m, id, { path, cwd: m.other });
    }
    await m.sync();
    expect(m.sent()).toEqual([['claude-code:beside', null]]);
    expect(m.state('in')?.never).toBe(true);
  });

  it('is private when its transcript names a private folder, also with no folder marked', async () => {
    const m = machine();
    writeFileSync(join(m.app, '.onebrain.json'), '{"private":true}');
    m.write('s1', said('one', m.app) + said('two', m.other));
    await m.hook('s1', m.other, { hook_event_name: 'SessionEnd' }); // it began in app
    expect(m.state('s1')?.private).toBe(false); // a hook does not open the transcript
    await m.sync();
    expect(m.sent()).toEqual([['claude-code:s1', 'private']]);
    expect(m.state('s1')?.private).toBe(true);
  });

  it('is private when its transcript names a folder that is gone and nobody asked before', async () => {
    const m = machine();
    const tree = m.folder('tree');
    for (const id of ['asked', 'late']) {
      m.write(id, said('one', m.other));
      await m.hook(id, m.other);
    }
    m.write('asked', said('two', tree));
    await m.sync();
    rmSync(tree, { recursive: true });
    for (const id of ['asked', 'late']) m.write(id, said('three', tree));
    await m.sync();
    expect(Object.fromEntries(m.sent())).toEqual({
      'claude-code:asked': null,
      'claude-code:asked#part-2': null,
      'claude-code:late': null,
      'claude-code:late#part-2': 'private',
    });
  });

  it('counts a folder a hook named once, also when the next hook does not', async () => {
    const m = machine();
    await m.private('--never', m.app);
    const window = { workspace_roots: [m.other, m.app] };
    // Marked before the first hook, and after both.
    m.write('s1', said('secret'));
    await m.hook('s1', m.other, window);
    await m.hook('s1', m.other);
    const third = m.folder('third');
    m.write('s2', said('secret'));
    await m.hook('s2', m.other, { workspace_roots: [m.other, third] });
    await m.hook('s2', m.other);
    await m.private('--never', third);
    await m.sync();
    expect(m.calls).toEqual([]);
  });

  it('stays private once it was, through --never and --off, and nothing goes twice', async () => {
    const m = machine();
    await m.private(m.app);
    m.write('s1', said('one', m.app, await time()));
    await m.hook('s1', m.app);
    await m.sync();
    await m.private('--never', m.app);
    m.write('s1', said('secret', m.app, await time()));
    await m.hook('s1', m.app);
    await m.sync();
    await m.private('--off', m.app);
    m.write('s1', said('three', m.app, await time()));
    await m.hook('s1', m.app);
    await m.sync();
    expect(m.sent()).toEqual([
      ['claude-code:s1', 'private'],
      ['claude-code:s1#part-2', 'private'],
    ]);
    expect(await m.texts()).toBe(
      m
        .lines('s1')
        .filter((line) => !line.includes('secret'))
        .join(''),
    );
  });

  // Claude Code and Codex give each line a time, Cursor gives none.
  it.each([
    ['with times', true],
    ['without times', false],
  ])('never means never: after --off only what is said from then on goes, %s', async (_, timed) => {
    const m = machine();
    const say = async (id: string, text: string) =>
      m.write(id, said(text, m.app, timed ? await time() : undefined));
    // One was sent before the mark, one was still waiting, and one this machine did not know.
    await say('sent', 'before');
    await m.hook('sent', m.app);
    await m.sync();
    await say('waits', 'waited');
    await m.hook('waits', m.app);
    await say('unknown', 'unseen');
    await m.private('--never', m.app);
    for (const id of ['sent', 'waits', 'unknown']) await say(id, 'secret');
    await m.hook('sent', m.app);
    await m.sync();
    expect((await m.private('--off', m.app)).said).toContain('nothing it said before is sent');
    expect(captureStatus(m.home).waiting).toBe(0);
    for (const id of ['sent', 'waits', 'unknown']) {
      await say(id, `${id} after`);
      await m.hook(id, m.app);
    }
    await m.sync();
    // Without times nobody can tell how much of the unknown one is new: it goes on from here.
    await say('unknown', 'unknown later');
    await m.hook('unknown', m.app);
    await m.sync();
    const texts = await m.texts();
    for (const text of ['secret', 'waited', 'unseen']) expect(texts).not.toContain(text);
    for (const text of ['before', 'sent after', 'waits after', 'unknown later']) {
      expect(texts).toContain(text);
    }
    expect(texts.includes('unknown after')).toBe(timed);
    // What goes on may tell of what was said before: it is only for its person.
    const [first, ...rest] = m.sent();
    expect(first).toEqual(['claude-code:sent', null]);
    expect(new Set(rest.map(([, visibility]) => visibility))).toEqual(new Set(['private']));
  });

  it('never means never: also in a session that copies an older one, or is written anew', async () => {
    const m = machine();
    const secret = said('secret', m.app, await time());
    m.write('s1', secret);
    await m.private('--never', m.app);
    await m.hook('s1', m.app);
    await m.private('--off', m.app);
    m.write('fork', secret + said('fork after', m.app, await time()));
    m.write('s1', said('s1 after', m.app, await time()));
    for (const id of ['fork', 's1']) await m.hook(id, m.app);
    await m.sync();
    // A line in front, as when a client writes the whole file again.
    const old = readFileSync(m.pathOf('s1'), 'utf8');
    rmSync(m.pathOf('s1'));
    m.write('s1', said('compacted', m.app) + old);
    await m.sync();
    // The same without any time in it: it may all be from before.
    m.write('cursor', said('secret'));
    await m.hook('cursor', m.app);
    await m.private('--never', m.app);
    await m.private('--off', m.app);
    m.write('cursor', said('cursor after'));
    await m.sync();
    await tick();
    rmSync(m.pathOf('cursor'));
    m.write('cursor', said('head') + said('secret'));
    await tick();
    m.write('cursor', said('cursor after'));
    await m.sync();
    const texts = await m.texts();
    for (const text of ['fork after', 's1 after', 'cursor after']) expect(texts).toContain(text);
    for (const text of ['secret', 'compacted', 'head']) expect(texts).not.toContain(text);
  });

  it('a session that begins after --off is sent whole, and shared again', async () => {
    const m = machine();
    await m.private('--never', m.app);
    await m.private('--off', m.app);
    await tick();
    const start = `${JSON.stringify({ type: 'file-history-snapshot', messageId: 'm' })}\n`;
    m.write('timed', start + said('one', m.app, await time()));
    m.write('plain', said('two', m.app));
    await tick();
    m.write('plain', said('three', m.app));
    for (const id of ['timed', 'plain']) await m.hook(id, m.app);
    await m.sync();
    expect(m.sent().sort()).toEqual([
      ['claude-code:plain', null],
      ['claude-code:timed', null],
    ]);
    const texts = await m.texts();
    for (const text of ['one', 'two', 'three']) expect(texts).toContain(text);
  });

  it('without the head of a Codex session when that is from before', async () => {
    const m = machine();
    const at = async (type: string, payload: object) =>
      `${JSON.stringify({ timestamp: await time(), type, payload })}\n`;
    const user = (message: string) => at('event_msg', { type: 'user_message', message });
    m.write('c', await at('session_meta', { id: 'c', cwd: m.app, originator: 'secret_cli' }));
    m.write('c', await user('secret'));
    await m.private('--never', m.app);
    await m.private('--off', m.app);
    m.write('c', await user('after'));
    takeOver(m, 'c', { client: 'codex', cwd: m.app });
    await m.sync();
    const texts = await m.texts();
    expect(texts).toContain('after');
    expect(texts).not.toContain('secret');
  });

  it('by hand after --off: only what is from after it, and nothing when that cannot be told', async () => {
    const m = machine();
    m.write('s1', said('secret', m.app, await time()));
    m.write('plain', said('secret', m.app));
    await m.private('--never', m.app);
    await m.private('--off', m.app);
    for (const id of ['s1', 'plain']) {
      await expect(capture.run([m.pathOf(id)], m.io), id).rejects.toThrow(/^Nothing was sent/);
    }
    m.write('s1', said('after', m.app, await time()));
    expect(await capture.run([m.pathOf('s1'), '--folder', 'sessions'], m.io)).toBe(0);
    expect(m.calls.map(({ form }) => form?.get('visibility'))).toEqual(['private']);
    expect(await m.texts()).toBe(m.lines('s1').at(-1));
  });

  it('by hand: private from a private folder, and refused from one that is never sent', async () => {
    const m = machine();
    const secret = m.folder('secret');
    await m.private(m.app);
    await m.private('--never', secret);
    m.write('own', said('one', m.app));
    m.write('never', said('one', secret));
    m.write('unknown', said('one'));
    writeFileSync(join(secret, 'notes.md'), 'x');
    expect(await capture.run([m.pathOf('own'), '--folder', 'sessions'], m.io)).toBe(0);
    expect(m.calls.map(({ form }) => [form?.get('visibility'), form?.get('folder')])).toEqual([
      ['private', null],
    ]);
    for (const args of [
      [m.pathOf('never')],
      [m.pathOf('unknown')],
      [m.pathOf('unknown'), '--cwd', secret],
      [join(secret, 'notes.md'), '--cwd', m.other],
    ]) {
      await expect(capture.run(args, m.io), args.join(' ')).rejects.toThrow(/^Nothing was s/);
    }
    const stdin = { ...m.io, cwd: secret, readStdin: async () => said('one', m.other) };
    await expect(capture.run(['-'], stdin)).rejects.toThrow(secret);
    expect(m.calls).toHaveLength(1);
    expect(await capture.run([m.pathOf('unknown'), '--cwd', m.other], m.io)).toBe(0);
    expect(m.calls).toHaveLength(2);
  });
});

it.skipIf(windows)('a link to a file in a marked folder does not get around the mark', async () => {
  const m = machine();
  const secret = m.folder('secret');
  await m.private(m.app);
  await m.private('--never', secret);
  for (const [name, dir] of [
    ['own.md', m.app],
    ['never.md', secret],
  ] as const) {
    writeFileSync(join(dir, name), 'x');
    symlinkSync(join(dir, name), join(m.other, name));
  }
  const run = (name: string) => capture.run([join(m.other, name), '--cwd', m.other], m.io);
  expect(await run('own.md')).toBe(0);
  expect(m.calls.map(({ form }) => form?.get('visibility'))).toEqual(['private']);
  await expect(run('never.md')).rejects.toThrow(`${secret} is marked --never`);
  const into = [join(m.other, 'never.md'), '--into', 'docs'];
  await expect(importCommand.run(into, m.io)).rejects.toThrow(`${secret} is marked --never`);
  expect(m.calls).toHaveLength(1);
});

it('saidSince: the first later line with no earlier one after it, and in doubt nothing', () => {
  const until = '2026-12-01T00:00:00.000Z';
  const later = Date.parse(until) + 1;
  const old = `${JSON.stringify({ timestamp: '2026-11-30T23:59:59.999Z' })}\n`;
  const same = `${JSON.stringify({ timestamp: until })}\n`;
  const now = `${JSON.stringify({ timestamp: '2026-12-01T00:00:00.001Z' })}\n`;
  const none = '{"text":"\\"timestamp\\":\\"2027-01-01\\""}\n';
  const of = (text: string, made: number | null = null) => {
    const { from, isNew } = saidSince(Buffer.from(text), until, made);
    return [text.slice(from), isNew];
  };
  expect(of(old + none + now + none)).toEqual([now + none, false]);
  expect(of(old + now + old + none)).toEqual(['', false]);
  expect(of(same)).toEqual(['', false]);
  expect(of(old + now, later)).toEqual([now, false]); // a copy made later is still from before
  expect(of(now + now)).toEqual([now + now, true]);
  expect(of(none + now)).toEqual([now, true]);
  expect(of(none + none)).toEqual(['', false]);
  expect(of(none + none, later - 1)).toEqual(['', false]);
  expect(of(none + none, later)).toEqual([none + none, true]);
  expect(of('')).toEqual(['', false]);
  // Gemini CLI's first line gives its time under another name.
  const gemini = `${JSON.stringify({ sessionId: 's', startTime: '2026-12-02T00:00:00.000Z' })}\n`;
  expect(of(gemini + now)).toEqual([gemini + now, true]);
});

describe('saves', () => {
  it('onebrain remember: private in a private folder, without the shared folder it names', async () => {
    const m = machine();
    await m.private(m.app);
    const io = { ...m.io, cwd: m.app };
    expect(await remember.run(['one'], io)).toBe(0);
    expect(await remember.run(['two', '--folder', 'clients/acme', '--kind', 'fact'], io)).toBe(0);
    expect(m.stderr()).toContain('clients/acme');
    expect(await remember.run(['three', '--folder', 'me/notes'], io)).toBe(0);
    expect(await remember.run(['four', '--folder', 'clients/acme'], m.io)).toBe(0);
    expect(m.calls.map((call) => call.body)).toEqual([
      { text: 'one', visibility: 'private' },
      { text: 'two', visibility: 'private', kind: 'fact' },
      { text: 'three', folder: 'me/notes', visibility: 'private' },
      { text: 'four', folder: 'clients/acme' },
    ]);
  });

  it('onebrain remember and import: refused where nothing may leave, with one line', async () => {
    const m = machine();
    await m.private('--never', m.app);
    expect(await remember.run(['one'], { ...m.io, cwd: m.app })).toBe(1);
    expect(m.stderr()).toMatch(/^[^\n]+\n$/);
    expect(m.stderr()).toContain(`${m.app} is marked --never`);
    writeFileSync(join(m.app, 'notes.md'), 'x');
    for (const path of [join(m.app, 'notes.md'), join(m.home, 'work')]) {
      await expect(importCommand.run([path, '--into', 'docs'], m.io)).rejects.toThrow(m.app);
    }
    expect(m.calls).toEqual([]);
  });

  it.each([[[]], [['--never']]])(
    'onebrain memories move: from a marked folder (%j) only into the own folder',
    async (flags) => {
      const m = machine();
      const ids = join(m.home, 'ids.jsonl');
      writeFileSync(ids, 'i\n');
      const move = (cwd: string, to: string) =>
        memories.run(['move', ids, '--to', to], { ...m.io, cwd });
      await m.private(...flags, m.app);
      for (const to of ['sessions', 'mean']) {
        expect(await move(m.app, to)).toBe(1);
      }
      expect(m.stderr()).toMatch(/^(Nothing was moved: [^\n]+\n){2}$/);
      expect(m.stderr()).toContain(m.app);
      expect(m.calls).toEqual([]);
      expect(existsSync(`${ids}.onebrain-progress`)).toBe(false);
      expect(await move(m.app, '/me/notes/')).toBe(0);
      expect(await move(m.other, 'sessions')).toBe(0);
      expect(m.calls.map((call) => call.body)).toEqual([
        { ids: ['i'], to: 'me/notes' },
        { ids: ['i'], to: 'sessions' },
      ]);
    },
  );

  /** A machine whose server holds two memories, one others read and one of this person's own. */
  function correcting() {
    const [shared, own] = ['1', '2'].map((n) => `3f1c2a9e-0000-4000-8000-00000000000${n}`) as [
      string,
      string,
    ];
    const one = (id: string) => ({
      id,
      status: 'unreviewed',
      folder: id === shared ? 'clients/acme' : 'me/notes',
      visibility: id === shared ? 'workspace' : 'private',
    });
    const routes = Object.fromEntries(
      [shared, own].flatMap((id) => [
        [`GET ${ONE}/${id}`, () => ({ body: one(id) })],
        [
          `POST ${ONE}/${id}/forget`,
          ({ body }: FakeCall) => ({
            body: {
              memory: { ...one(id), status: 'retired' },
              replacement: (body as { correction?: string }).correction
                ? { ...one(id), id: 'next' }
                : null,
            },
          }),
        ],
      ]),
    );
    const m = machine(undefined, routes);
    const run = (cwd: string, id: string, correction?: string) =>
      forget.run([id, '--reason', 'r', ...(correction ? ['--correction', correction] : [])], {
        ...m.io,
        cwd,
      });
    /** What changed something on the server, in order. */
    const sent = () =>
      m.calls.filter((call) => call.method === 'POST').map((call) => [call.path, call.body]);
    return { m, run, sent, shared, own };
  }

  it('onebrain forget: from a private folder a correction is private, whoever reads the old memory', async () => {
    const { m, run, sent, shared, own } = correcting();
    await m.private(m.app);
    expect(await run(m.app, shared, 'secret')).toBe(0);
    // Saved first, so a save that is refused retires nothing.
    expect(sent()).toEqual([
      [ONE, { text: 'secret', visibility: 'private' }],
      [`${ONE}/${shared}/forget`, { reason: 'r' }],
    ]);
    expect(m.stdout()).toBe(
      `${shared}\nstatus: retired\nreplaced by: m\nstatus: unreviewed\nfolder: private\n`,
    );
    expect(m.stderr()).toMatch(/^[^\n]+\n$/);
    expect(m.stderr()).toContain(m.app);

    // In the place of a memory of the person's own, and without a correction, it is one call.
    m.calls.length = 0;
    expect(await run(m.app, own, 'secret')).toBe(0);
    expect(await run(m.app, shared)).toBe(0);
    expect(await run(m.other, shared, 'open')).toBe(0);
    expect(sent()).toEqual([
      [`${ONE}/${own}/forget`, { reason: 'r', correction: 'secret' }],
      [`${ONE}/${shared}/forget`, { reason: 'r' }],
      [`${ONE}/${shared}/forget`, { reason: 'r', correction: 'open' }],
    ]);
  });

  it('onebrain forget: refused where nothing may leave, with one line', async () => {
    const { m, run, shared, own } = correcting();
    await m.private('--never', m.app);
    expect(await run(m.app, own, 'secret')).toBe(1);
    expect(m.stderr()).toMatch(/^[^\n]+\n$/);
    expect(m.stderr()).toContain(`${m.app} is marked --never`);
    expect(await run(m.app, shared)).toBe(1); // the reason is saved too
    expect(m.calls).toEqual([]);
  });
});

describe('the MCP bridge', () => {
  /** A bridge started in `cwd`: what the server got of each message, and what the client was told. */
  function start(m: Machine, cwd: string) {
    const stdin = new PassThrough();
    const got: { method: string; params?: Record<string, unknown> }[] = [];
    let out = '';
    let id = 0;
    const done = bridge({
      input: stdin,
      stdout: (text) => {
        out += text;
      },
      stderr: () => {},
      env: {
        ...homeVars(m.home),
        PATH: '',
        ONEBRAIN_URL: 'https://onebrain.test',
        ONEBRAIN_API_KEY: ['ob', 'folders', 'test'].join('_'),
      },
      home: m.home,
      cwd,
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        const message = JSON.parse(await new Request(input, init).text());
        got.push(message);
        return Response.json({ jsonrpc: '2.0', id: message.id, result: { content: [] } });
      }) as typeof fetch,
    });
    const send = (method: string, params?: unknown) =>
      stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params })}\n`);
    return {
      call: (name: string, args?: unknown) => send('tools/call', { name, arguments: args }),
      list: () => send('tools/list'),
      end: async () => {
        stdin.end();
        await done;
        const answers = out
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line))
          .sort((a, b) => a.id - b.id);
        const args = got.map(({ params }) => params?.arguments);
        return { args, methods: got.map((one) => one.method), answers };
      },
    };
  }

  it('makes each save private in a private folder, and drops the shared folder it names', async () => {
    const m = machine();
    const b = start(m, m.app);
    b.call('remember', { text: 'before', folder: 'clients/acme' });
    await new Promise((resolve) => setImmediate(resolve));
    await m.private(m.app); // while the session runs: from here on
    b.call('remember', { text: 'a' });
    b.call('remember', { text: 'b', folder: 'clients/acme', private: false, kind: 'fact' });
    b.call('remember', { text: 'c', folder: 'me/notes' });
    b.call('search', { query: 'q' });
    const { args } = await b.end();
    expect(args).toEqual([
      { text: 'before', folder: 'clients/acme' },
      { text: 'a', private: true },
      { text: 'b', private: true, kind: 'fact' },
      { text: 'c', private: true, folder: 'me/notes' },
      { query: 'q' },
    ]);
  });

  it('refuses the other tools there when they would put text where others read it', async () => {
    const m = machine();
    await m.private(m.app);
    const b = start(m, m.app);
    b.call('write', { path: 'clients/acme/notes.md', body: 'x' });
    b.call('forget', { id: 'i', reason: 'wrong', correction: 'x' });
    b.call('write', { path: 'me/notes.md', body: 'x' });
    b.call('forget', { id: 'i', reason: 'wrong' });
    const { args, answers } = await b.end();
    expect(args).toEqual([
      { path: 'me/notes.md', body: 'x' },
      { id: 'i', reason: 'wrong' },
    ]);
    expect(answers.map(({ result }) => result.isError ?? false)).toEqual([
      true,
      true,
      false,
      false,
    ]);
    expect(answers[0].result.content[0].text).toContain(m.app);
  });

  it.each([[[]], [['--never']]])(
    'moves memories from a marked folder (%j) only into the own folder',
    async (flags) => {
      const m = machine();
      const b = start(m, m.app);
      const ids = ['i'];
      b.call('move_memories', { ids, to: 'sessions' }); // not marked yet
      await new Promise((resolve) => setImmediate(resolve));
      await m.private(...flags, m.app);
      for (const to of ['sessions', 'me', '/me/notes/', 'mean', undefined]) {
        b.call('move_memories', { ids, to });
      }
      const { args, answers } = await b.end();
      expect(args).toEqual([
        { ids, to: 'sessions' },
        { ids, to: 'me' },
        { ids, to: '/me/notes/' },
      ]);
      const refused = answers.filter(({ result }) => result.isError);
      expect(refused.map(({ id }) => id)).toEqual([2, 5, 6]);
      for (const { result } of refused) {
        expect(result.content[0].text).toMatch(/^Nothing was moved: [^\n]+$/);
        expect(result.content[0].text).toContain(m.app);
      }
    },
  );

  // The command itself, in a process of its own: it goes by the folder it was started in.
  it('onebrain mcp goes by the folder it runs in', async () => {
    const m = machine();
    await m.private(m.app);
    const got: unknown[] = [];
    const server = await serveFake({
      'POST /mcp': ({ body }) => {
        const { id, params } = body as { id: number; params: { arguments: unknown } };
        got.push(params.arguments);
        return { body: { jsonrpc: '2.0', id, result: { content: [] } } };
      },
    });
    const cli = fileURLToPath(new URL('../src/index.ts', import.meta.url));
    const run = (cwd: string) =>
      new Promise((resolve) => {
        const child = spawn(process.execPath, ['--no-warnings', cli, 'mcp'], {
          cwd,
          env: {
            ...process.env,
            ...homeVars(m.home),
            ONEBRAIN_URL: server.url,
            ONEBRAIN_API_KEY: ['ob', 'folders', 'test'].join('_'),
          },
          stdio: ['pipe', 'ignore', 'ignore'],
          windowsHide: true,
        });
        child.on('close', resolve);
        const params = { name: 'remember', arguments: { text: cwd, folder: 'sessions' } };
        const call = { jsonrpc: '2.0', id: 1, method: 'tools/call', params };
        child.stdin.end(`${JSON.stringify(call)}\n`);
      });
    try {
      await Promise.all([run(m.app), run(m.other)]);
    } finally {
      await server.stop();
    }
    expect(got).toHaveLength(2);
    expect(got).toContainEqual({ text: m.app, private: true });
    expect(got).toContainEqual({ text: m.other, folder: 'sessions' });
  }, 60_000);

  it('--never: refuses every save and says why, while search and recall go on', async () => {
    const m = machine();
    await m.private('--never', m.app);
    const b = start(m, join(m.app));
    for (const name of ['remember', 'write', 'forget', 'agent_create', 'a_tool_of_next_year']) {
      b.call(name, { text: 'secret' });
    }
    for (const name of ['search', 'read', 'list', 'folder_map', 'agent_list']) b.call(name, {});
    b.list();
    const { methods, answers } = await b.end();
    expect(methods).toEqual([...Array(5).fill('tools/call'), 'tools/list']);
    for (const { result } of answers.slice(0, 5)) {
      expect(result.isError).toBe(true);
      expect(result.content).toHaveLength(1);
      expect(result.content[0].text).toMatch(/^[^\n]+$/);
      expect(result.content[0].text).toContain(`${m.app} is marked --never`);
    }
  });
});

/** Runs git in a folder, as nobody in particular and with no settings of this machine. */
const git = (cwd: string, ...args: string[]) => {
  const none = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };
  const id = [
    '-c',
    'user.name=t',
    '-c',
    'user.email=t@example.test',
    '-c',
    'init.defaultBranch=main',
  ];
  execFileSync('git', [...id, ...args], { cwd, stdio: 'ignore', env: { ...process.env, ...none } });
};

/** A repository in the folder, with one commit that holds clients/acme/a.md. */
function repository(dir: string): string {
  mkdirSync(join(dir, 'clients', 'acme'), { recursive: true });
  writeFileSync(join(dir, 'clients', 'acme', 'a.md'), 'x');
  git(dir, 'init', '-q');
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'one');
  return dir;
}

/** A worktree of it, in a place of its own. */
function worktree(m: Machine, repo: string, name = 'side'): string {
  const dir = join(m.folder('trees'), name);
  git(repo, 'worktree', 'add', '-q', '-b', name, dir);
  return dir;
}

describe('a git worktree counts as its repository, wherever it lies (DEV-34294)', () => {
  it.each([
    ['private', ['private']],
    ['never', []],
  ] as const)('of a repository marked %s', async (mark, visibility) => {
    const m = machine();
    const tree = worktree(m, repository(m.app));
    expect(whyPrivate(tree, m.home)).toBeNull();
    await m.private(...(mark === 'never' ? ['--never', m.app] : [m.app]));
    for (const dir of [tree, join(tree, 'clients', 'acme')]) {
      expect(whyPrivate(dir, m.home)).toEqual({ mark, by: m.app });
    }
    m.write('s1', said('one', tree));
    await m.hook('s1', tree);
    await m.sync();
    expect(m.sent().map(([, seen]) => seen)).toEqual(visibility);
    expect(isPrivateFolder(m.other, m.home)).toBe(false);
  });

  it('by a mark on a folder in the repository or above it, and by its .onebrain.json', async () => {
    const m = machine();
    const tree = worktree(m, repository(m.app));
    await m.private(join(m.app, 'clients', 'acme'));
    expect(isPrivateFolder(join(tree, 'clients', 'acme'), m.home)).toBe(true);
    expect(isPrivateFolder(join(tree, 'clients'), m.home)).toBe(false);
    await m.private('--off', join(m.app, 'clients', 'acme'));
    writeFileSync(join(m.app, '.onebrain.json'), '{"private":true}');
    expect(isPrivateFolder(tree, m.home)).toBe(true);
    rmSync(join(m.app, '.onebrain.json'));
    expect(isPrivateFolder(tree, m.home)).toBe(false);
    await m.private(join(m.home, 'work'));
    expect(isPrivateFolder(tree, m.home)).toBe(true);
  });

  it('of a bare repository, and of a checkout that keeps its git folder elsewhere', async () => {
    const m = machine();
    const bare = join(m.home, 'bare.git');
    git(m.home, 'clone', '-q', '--bare', repository(m.app), bare);
    const ofBare = worktree(m, bare, 'of-bare');
    await m.private(bare);
    expect(whyPrivate(ofBare, m.home)).toEqual({ mark: 'private', by: bare });
    git(m.other, 'init', '-q', `--separate-git-dir=${join(m.home, 'other-git')}`);
    git(m.other, 'commit', '-q', '--allow-empty', '-m', 'one');
    const ofOther = worktree(m, m.other, 'of-other');
    expect(isPrivateFolder(ofOther, m.home)).toBe(false);
    await m.private(m.other);
    expect(whyPrivate(ofOther, m.home)).toEqual({ mark: 'private', by: m.other });
  });

  it('also when the worktree is deleted before its repository is marked', async () => {
    const m = machine();
    const tree = worktree(m, repository(m.app));
    m.write('s1', said('one', tree));
    await m.hook('s1', tree);
    git(m.app, 'worktree', 'remove', tree);
    await m.private('--never', m.app);
    await m.sync();
    expect(m.sent()).toEqual([]);
    expect(m.state('s1')?.never).toBe(true);
  });

  it('what was said there under --never stays after --off, as in the repository', async () => {
    const m = machine();
    const tree = worktree(m, repository(m.app));
    await m.private('--never', m.app);
    m.write('s1', said('before', tree, await time()));
    await m.hook('s1', tree);
    await m.sync();
    await m.private('--off', m.app);
    m.write('s1', said('after', tree, await time()));
    await m.hook('s1', tree);
    await m.sync();
    expect(await m.texts()).toContain('after');
    expect(await m.texts()).not.toContain('before');
  });

  it('a worktree its repository does not know counts as the strictest mark there is', async () => {
    const m = machine();
    const tree = worktree(m, repository(m.app));
    const moved = `${tree}-moved`;
    renameSync(tree, moved);
    expect(whyPrivate(moved, m.home)).toBeNull(); // nothing is marked on this machine
    await m.private(m.other);
    const by = join(moved, '.git');
    expect(whyPrivate(moved, m.home)).toEqual({ mark: 'private', by });
    await m.private('--never', m.app);
    expect(whyPrivate(moved, m.home)).toEqual({ mark: 'never', by });
    expect(await remember.run(['x'], { ...m.io, cwd: moved })).toBe(1);
    expect(m.stderr()).toContain('git worktree repair');
    git(m.app, 'worktree', 'repair', moved);
    expect(whyPrivate(moved, m.home)).toEqual({ mark: 'never', by: m.app });
  });
});

// A `.git` file can come in an archive. It must not tell whether a folder of this machine is marked,
// nor take a mark away: the answer is the same whichever folder it names.
describe.skipIf(windows)("somebody else's repository learns nothing of a mark (DEV-34294)", () => {
  /** What is said of a folder made by `make`, once its target is marked and once another folder is. */
  async function answers(make: (theirs: string, target: string, m: Machine) => string | undefined) {
    const said: unknown[] = [];
    for (const isTarget of [true, false]) {
      const m = machine();
      worktree(m, repository(m.app), 'real');
      const theirs = m.folder('downloads', 'theirs');
      const cwd = make(theirs, m.app, m) ?? theirs;
      await m.private('--never', isTarget ? m.app : m.other);
      const why = whyPrivate(cwd, m.home);
      said.push(why && { ...why, by: why.by.replace(m.home, '~') });
    }
    return said;
  }
  const names = (dir: string, target: string) =>
    writeFileSync(join(dir, '.git'), `gitdir: ${target}\n`);
  const unclear = { mark: 'never', by: '~/downloads/theirs/.git' };

  it.each<[string, Parameters<typeof answers>[0]]>([
    [
      'the git folder of a worktree of ours',
      (dir, target) => {
        names(dir, join(target, '.git', 'worktrees', 'real'));
        return undefined;
      },
    ],
    [
      'one that is not there',
      (dir, target) => {
        names(dir, join(target, '.git', 'worktrees', 'nobody'));
        return undefined;
      },
    ],
    [
      'a git folder of its own that says it is ours',
      (dir, target) => {
        const own = join(dir, 'meta', 'worktrees', 'x');
        mkdirSync(own, { recursive: true });
        names(dir, own);
        writeFileSync(join(own, 'commondir'), join(target, '.git'));
        writeFileSync(join(own, 'gitdir'), join(dir, '.git'));
        return undefined;
      },
    ],
    [
      'the same through a link',
      (dir, target) => {
        const own = join(dir, 'meta', 'worktrees', 'x');
        mkdirSync(own, { recursive: true });
        names(dir, own);
        symlinkSync(join(target, '.git'), join(dir, 'theirs.git'));
        writeFileSync(join(own, 'commondir'), '../../../theirs.git');
        writeFileSync(join(own, 'gitdir'), join(dir, '.git'));
        return undefined;
      },
    ],
    [
      'a link to the .git file of a worktree of ours',
      (dir, _target, m) => {
        symlinkSync(join(m.home, 'trees', 'real', '.git'), join(dir, '.git'));
        return undefined;
      },
    ],
  ])('%s', async (_name, make) => {
    expect(await answers(make)).toEqual([unclear, unclear]);
  });

  it('a whole repository with a link to our folder in the place of one of its own', async () => {
    const make = (dir: string, target: string, m: Machine) => {
      const repo = repository(join(dir, 'repo'));
      const tree = join(dir, 'tree');
      git(repo, 'worktree', 'add', '-q', '-b', 'side', tree);
      rmSync(join(repo, 'clients'), { recursive: true });
      symlinkSync(target, join(repo, 'clients'));
      expect(isPrivateFolder(join(tree, 'clients', 'acme'), m.home)).toBe(false);
      return join(tree, 'clients', 'acme');
    };
    expect(await answers(make)).toEqual([null, null]);
  });

  it('and opens nothing: in a marked folder it is marked, whatever its .git says', async () => {
    const m = machine();
    const open = repository(m.folder('work', 'open'));
    await m.private('--never', m.app);
    const theirs = m.folder('work', 'app', 'vendor');
    names(theirs, join(open, '.git'));
    writeFileSync(join(theirs, '.onebrain.json'), '{"private":false}');
    expect(whyPrivate(theirs, m.home)).toEqual({ mark: 'never', by: m.app });
    writeFileSync(join(theirs, '.git'), 'x'.repeat(300 * 1024));
    expect(whyPrivate(theirs, m.home)?.mark).toBe('never');
  });
});

// One such file, from an archive or a worktree that was moved, holds back every session that was there.
describe('a session held back for a .git file nobody can place is named (DEV-34294)', () => {
  const stray = (m: Machine, name = 'theirs') => {
    const dir = m.folder('downloads', name);
    writeFileSync(join(dir, '.git'), 'gitdir: /gone/.git/worktrees/x\n');
    return dir;
  };
  const says = async (m: Machine) => {
    const one = testIo({ home: m.home });
    await capture.run(['status'], one.io);
    return one.stdout();
  };
  const named = (m: Machine) =>
    captureStatus(m.home)
      .unclear.map(({ session, folder }) => [session.replace('claude-code:', ''), folder])
      .sort();

  it('with the folder and what to do, wherever that is found', async () => {
    const m = machine();
    const dir = stray(m);
    const inside = m.folder('downloads', 'theirs', 'src');
    m.write('waits', said('secret plan', dir));
    await m.hook('waits', dir); // nothing is marked yet
    m.write('sent-late', said('secret plan', dir));
    expect(named(m)).toEqual([]);
    await m.private('--never', m.other); // takes out what waits
    expect(named(m)).toEqual([['waits', dir]]);

    await m.hook('sent-late', dir);
    m.write('through', said('mine', m.app) + said('a look', inside) + said('mine again', m.app));
    await m.hook('through', m.app); // the hook knows of one folder, the transcript of two
    m.write('marked', said('never', m.other));
    await m.hook('marked', m.other);
    m.write('both', said('never', m.other) + said('a look', dir));
    await m.hook('both', m.other);
    await m.hook('both', dir);
    await m.sync();
    expect(m.calls).toEqual([]);
    // Not those that a mark holds back all the same.
    expect(named(m)).toEqual([
      ['sent-late', dir],
      ['through', dir],
      ['waits', dir],
    ]);
    const text = await says(m);
    expect(text).toContain('Not sent: 3 sessions');
    expect(text).toContain(`  - claude-code:through in ${dir}\n`);
    expect(text).toContain('git worktree repair');
    expect(text).not.toContain('claude-code:marked');
    expect(text).not.toContain('claude-code:both');
  });

  it('also when the sender is the first to see it', async () => {
    const m = machine();
    const dir = stray(m);
    m.write('s', said('secret plan', dir));
    await m.hook('s', dir);
    setMark(m.home, m.other, 'never'); // not by the command, which looks at what waits
    await m.sync();
    expect(m.calls).toEqual([]);
    expect(named(m)).toEqual([['s', dir]]);
    expect(readFileSync(join(m.home, '.config/onebrain/capture.log'), 'utf8')).toContain(
      'claude-code:s: not sent, a .git file',
    );
  });

  it('goes up once that is mended and the session goes on, only for its person', async () => {
    const m = machine();
    await m.private('--never', m.other);
    const dir = stray(m);
    const tree = worktree(m, repository(m.app));
    const moved = `${tree}-moved`;
    renameSync(tree, moved);
    const hidden = worktree(m, repository(m.other), 'hidden');
    renameSync(hidden, `${hidden}-moved`);
    const ran = { stray: dir, moved, hidden: `${hidden}-moved` };
    for (const [id, cwd] of Object.entries(ran)) {
      m.write(id, said(`text of ${id}`, cwd));
      await m.hook(id, cwd);
    }
    await m.sync();
    expect(m.calls).toEqual([]);
    expect(named(m).map(([id]) => id)).toEqual(['hidden', 'moved', 'stray']);

    // What the status says to do.
    rmSync(join(dir, '.git'));
    git(m.app, 'worktree', 'repair', moved);
    git(m.other, 'worktree', 'repair', ran.hidden);
    for (const [id, cwd] of Object.entries(ran)) await m.hook(id, cwd);
    expect(named(m)).toEqual([]);
    await m.sync();
    expect(m.sent().sort()).toEqual([
      ['claude-code:moved', 'private'],
      ['claude-code:stray', 'private'],
    ]);
    expect(await m.texts()).not.toContain('text of hidden');
    expect(m.state('hidden')).toMatchObject({ never: true });
    expect(await says(m)).not.toContain('worktree repair');
  });

  it('is not named when it has nothing to send, or its transcript is gone', async () => {
    const m = machine();
    await m.private('--never', m.other);
    const dir = stray(m);
    await m.hook('empty', dir);
    m.write('gone', said('x', dir));
    await m.hook('gone', dir);
    expect(named(m)).toEqual([['gone', dir]]);
    rmSync(m.pathOf('gone'));
    expect(named(m)).toEqual([]);
  });

  it('names the marked folder above it, not the .git file in between', async () => {
    const m = machine();
    await m.private('--never', m.app);
    const inside = m.folder('work', 'app', 'vendor');
    writeFileSync(join(inside, '.git'), 'gitdir: /gone/.git/worktrees/x\n');
    expect(whyPrivate(inside, m.home)).toEqual({ mark: 'never', by: m.app });
  });
});

describe('a marked folder keeps its mark when it is renamed (DEV-34294)', () => {
  /** ~/work/app under a new name, or in a new place. */
  const rename = (m: Machine, ...to: string[]) => {
    const dir = join(m.home, ...to);
    mkdirSync(dirname(dir), { recursive: true });
    renameSync(m.app, dir);
    return dir;
  };

  it.each(['private', 'never'] as const)('%s, renamed or moved', async (mark) => {
    const m = machine();
    await m.private(...(mark === 'never' ? ['--never', m.app] : [m.app]));
    const moved = rename(m, 'elsewhere', 'app-2');
    mkdirSync(join(moved, 'src'));
    for (const dir of [moved, join(moved, 'src')]) {
      expect(whyPrivate(dir, m.home)).toEqual({ mark, by: moved });
    }
    expect(isPrivateFolder(join(m.home, 'elsewhere'), m.home)).toBe(false);
    m.write('s1', said('one', moved));
    await m.hook('s1', moved);
    await m.sync();
    expect(m.sent().map(([, seen]) => seen)).toEqual(mark === 'never' ? [] : ['private']);
  });

  it('and so does another folder that has the old path by now', async () => {
    const m = machine();
    await m.private(m.app);
    const moved = rename(m, 'work', 'app-2');
    mkdirSync(m.app);
    expect(isPrivateFolder(m.app, m.home)).toBe(true);
    expect((await m.private('--off', moved)).code).toBe(0);
    expect(isPrivateFolder(moved, m.home)).toBe(false);
    expect(isPrivateFolder(m.app, m.home)).toBe(true); // it was marked by its path
  });

  it('--off under the new name takes the mark off, and what was said before stays', async () => {
    const m = machine();
    await m.private('--never', m.app);
    m.write('s1', said('before', m.app, await time()));
    await m.hook('s1', m.app);
    const moved = rename(m, 'work', 'app-2');
    m.write('s2', said('before too', moved, await time()));
    await m.hook('s2', moved);
    await m.private('--off', moved);
    expect(whyPrivate(moved, m.home)).toBeNull();
    expect((await m.private('--list')).said).toBe('No folder is marked.\n');
    for (const id of ['s1', 's2']) {
      m.write(id, said('after', moved, await time()));
      await m.hook(id, moved);
    }
    await m.sync();
    expect((await m.texts()).match(/after/g)).toHaveLength(2);
    expect(await m.texts()).not.toContain('before');
  });

  it('a mark from before this was kept learns it from the next hook', async () => {
    const m = machine();
    mkdirSync(dirname(m.marks), { recursive: true });
    writeFileSync(m.marks, JSON.stringify({ folders: { [m.app]: 'never', [m.other]: 'private' } }));
    m.write('s1', said('one', m.other));
    await m.hook('s1', m.other);
    const moved = rename(m, 'work', 'app-2');
    expect(whyPrivate(moved, m.home)).toEqual({ mark: 'never', by: moved });
  });

  it('a new folder is not taken for one that was deleted, whatever number it gets', async () => {
    const m = machine();
    await m.private('--never', m.app);
    const text = readFileSync(m.marks, 'utf8');
    await tick(); // what is above the new folder changes after it was made itself
    const fresh = m.folder('work', 'fresh');
    const touched = m.folder('work', 'touched');
    await tick();
    writeFileSync(join(touched, 'x'), '');
    for (const dir of [fresh, touched]) {
      const { dev, ino, birthtimeNs } = statSync(dir, { bigint: true });
      // As if the deleted folder had had this number, which the file system gives out again.
      const mark = (made: bigint) =>
        writeFileSync(
          m.marks,
          text.replace(/\d+:\d+:\d+/, () => `${dev}:${ino}:${made}`),
        );
      mark(birthtimeNs);
      expect(isPrivateFolder(dir, m.home)).toBe(true);
      mark(birthtimeNs - 1n);
      expect(isPrivateFolder(dir, m.home)).toBe(birthtimeNs === 0n); // no time, so it may be it
    }
  });

  it.each(['{"/work":["1:2"]}', '{"work":["1:2:3"]}', '{"/work":"1:2:3"}', '[1]'])(
    'and an identity that cannot be read (%s) leaves every folder private',
    async (ids) => {
      const m = machine();
      mkdirSync(dirname(m.marks), { recursive: true });
      writeFileSync(m.marks, `{"folders":{"/work":"never"},"ids":${ids}}`);
      expect(whyPrivate(m.app, m.home)?.mark).toBe('unreadable');
    },
  );
});
