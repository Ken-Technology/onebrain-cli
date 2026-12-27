// DEV-32571: `onebrain init` gives a client one hook that sends sessions, and that runs at their end. So the
// hooks that print the brief and what One Brain knows note where a session starts, for a sign-in that has not
// begun on this machine. Through the packed command and its entry: package.test.ts.
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { noteEarly } from '../src/capture/early.ts';
import { targetOf } from '../src/capture/target.ts';
import init from '../src/commands/init.ts';
import privateCommand from '../src/commands/private.ts';
import { readDevice, saveDevice } from '../src/device.ts';
import { CLIENTS, type Client, ID, machine, stopTeams, team } from './support/team-machine.ts';

afterAll(stopTeams);
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now(), shouldAdvanceTime: true });
});
afterEach(() => {
  vi.useRealTimers();
});

/** A machine set up with no key, that has one now. */
const setUp = async () => {
  const [a, m] = [await team(), machine()];
  m.env.ONEBRAIN_URL = a.url;
  await m.run(init, '--share-captures');
  a.good.set('ob_key', 'person-1');
  m.env.ONEBRAIN_API_KEY = 'ob_key';
  /** The hook that prints, at the start of a session, or at a prompt when it does not say how it starts. */
  const early = (
    client: Client,
    name: string,
    more: object = { source: 'startup' },
    command = 'context',
  ) => {
    const input = {
      session_id: ID[client](name),
      transcript_path: m.pathOf(client, name),
      cwd: m.home,
      ...more,
    };
    noteEarly([command, '--hook', client], JSON.stringify(input), m.io(), targetOf(m.io()));
  };
  const isNoted = () => existsSync(join(m.home, '.config/onebrain/capture-starts'));
  return { a, m, early, isNoted };
};

describe('a session that starts before its machine has sent anything for a key', () => {
  it('goes up whole, and of one that goes on what is said from then on, for every client', async () => {
    const { a, m, early } = await setUp();
    for (const client of CLIENTS) {
      m.say(client, '2', `${client} before`);
      m.say(client, '3', `${client} long before`);
      early(client, '1');
      early(client, '2', { source: 'resume' });
      m.say(client, '1', `${client} one`);
      m.say(client, '2', `${client} two`);
      early(client, '1', {}); // a prompt: it is noted already
    }
    for (const client of CLIENTS) await m.tell(client, '1', `${client} three`);
    for (const client of CLIENTS) await m.tell(client, '2', `${client} four`);
    const words = ['one', 'two', 'three', 'four'];
    const all = words.flatMap((one) => CLIENTS.map((client) => `${client} ${one}`));
    expect(a.all().sort()).toEqual(all.sort());
  });

  it('goes up whole too with a key file, whose person the server says before anything is sent', async () => {
    const { a, m, early } = await setUp();
    delete m.env.ONEBRAIN_API_KEY;
    saveDevice(m.home, { url: a.url, workspace: 'kenso', key: 'ob_key', agentId: 'a1' });
    m.say('claude-code', '2', 'before');
    early('claude-code', '1');
    early('claude-code', '2', { source: 'resume' });
    await m.tell('claude-code', '1', 'one');
    await m.tell('claude-code', '2', 'two');
    expect(readDevice(m.home)?.person).toBe('person-1');
    expect(a.all()).toEqual(['one', 'two']);
  });

  it('goes up whole too where a prompt is its first hook and it has no file yet, but for Claude Code', async () => {
    const { a, m, early } = await setUp();
    for (const client of CLIENTS) early(client, '1', {}, 'recall');
    // Claude Code writes what a session was forked from with its first prompt: all that is there then stays.
    for (const client of CLIENTS) await m.tell(client, '1', `${client} one`);
    for (const client of CLIENTS) await m.tell(client, '1', `${client} two`);
    const others = CLIENTS.filter((client) => client !== 'claude-code');
    const all = [...others.map((client) => `${client} one`), ...CLIENTS.map((one) => `${one} two`)];
    expect(a.all().sort()).toEqual(all.sort());
  });

  it('gives nothing of the session it was forked from', async () => {
    const { a, m, early } = await setUp();
    early('claude-code', '1', { source: 'fork' });
    early('claude-code', '2', { source: 'resume' }); // its file is another one than before
    for (const name of ['1', '2']) {
      m.say('claude-code', name, 'said in the other one');
      await m.hook('claude-code', name);
    }
    await m.send();
    for (const name of ['1', '2']) await m.tell('claude-code', name, `${name} here`);
    expect(a.all()).toEqual(['1 here', '2 here']);
  });
});

describe('nothing is noted', () => {
  type Setup = Awaited<ReturnType<typeof setUp>>;
  const config = (m: Setup['m'], name: string, text: string) =>
    writeFileSync(join(m.home, '.config/onebrain', name), text);
  it.each<[string, (m: Setup['m']) => unknown, object?]>([
    ['with capture off', (m) => config(m, 'capture.off', '')],
    ['in a private folder', (m) => m.run(privateCommand, m.home)],
    ['in a folder nothing is sent from', (m) => m.run(privateCommand, m.home, '--never')],
    [
      'in a folder whose own file says private',
      (m) => m.put(join(m.home, '.onebrain.json'), '{"private":true}'),
    ],
    [
      'for sessions the desktop app sends',
      (m) =>
        config(
          m,
          'desktop.json',
          JSON.stringify({ sessions: true, seenAt: new Date().toISOString(), pid: process.pid }),
        ),
    ],
    ['where no hook sends sessions', (m) => m.put(join(m.home, '.claude/settings.json'), '{}')],
    ['with nobody signed in', (m) => delete m.env.ONEBRAIN_API_KEY],
    ['for Claude Code inside Cursor', () => {}, { cursor_version: '3.0' }],
  ])('%s', async (_what, change, more) => {
    const { m, early, isNoted } = await setUp();
    mkdirSync(join(m.home, 'work'));
    await change(m);
    early('claude-code', '1', { source: 'startup', ...more });
    expect(isNoted()).toBe(false);
  });

  it('once the connection has begun', async () => {
    const { a, m, early, isNoted } = await setUp();
    early('claude-code', '1');
    expect(isNoted()).toBe(true);
    await m.tell('claude-code', '1', 'one');
    expect(isNoted()).toBe(false);
    early('claude-code', '2');
    expect(isNoted()).toBe(false);
    await m.tell('claude-code', '2', 'two');
    expect(a.all()).toEqual(['one', 'two']);
  });
});

describe('onebrain init', () => {
  const LINE = /^No key and no sign-in here yet: sessions are saved from the first one after .*$/gm;
  const said = async (m: ReturnType<typeof machine>) => (await m.init()).out.match(LINE) ?? [];

  it('says in one line from when on sessions are saved, when nobody is signed in', async () => {
    const [a, m] = [await team(), machine()];
    m.env.ONEBRAIN_URL = a.url;
    expect(await said(m)).toHaveLength(1);
    m.put(join(m.home, '.config/onebrain/capture.off'), '');
    expect(await said(m)).toEqual([]); // it says that capture stays off
  });

  it('does not say it with a key, nor with a login that has no workspace yet', async () => {
    const [a, keyed, login] = [await team(), machine(), machine()];
    a.good.set('ob_key', 'person-1');
    Object.assign(keyed.env, { ONEBRAIN_URL: a.url, ONEBRAIN_API_KEY: 'ob_key' });
    expect(await said(keyed)).toEqual([]);
    a.invite();
    await login.login(a.url);
    expect(await said(login)).toEqual([]);
  });
});
