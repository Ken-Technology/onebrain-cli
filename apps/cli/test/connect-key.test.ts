// `onebrain connect` on a machine that has only a key, in ONEBRAIN_API_KEY: no link and no browser, as
// for a team's agent (DEV-39793). What `onebrain init` set up there before.
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clients } from '../src/agents/index.ts';
import connect from '../src/commands/connect.ts';
import { oldInit } from './support/old-init.ts';
import { CLIENTS, machine, stopTeams, team } from './support/team-machine.ts';

afterAll(stopTeams);
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now(), shouldAdvanceTime: true });
  // No systemd of the account that runs the tests, so no capture script of its is seen.
  vi.stubEnv('XDG_RUNTIME_DIR', join(tmpdir(), 'no-systemd'));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

const FILES = [
  '.claude.json',
  '.claude/settings.json',
  '.codex/config.toml',
  '.codex/hooks.json',
  '.cursor/mcp.json',
  '.cursor/hooks.json',
  '.gemini/settings.json',
];

const WHICH =
  /^Taking the key in ONEBRAIN_API_KEY\. .*--no-share-captures\. To sign in as a person instead.*unset that variable.*\n/;

const keyed = async () => {
  const [a, m] = [await team(), machine()];
  a.good.set('ob_key', 'person-1');
  Object.assign(m.env, { ONEBRAIN_URL: a.url, ONEBRAIN_API_KEY: 'ob_key' });
  const read = (file: string) =>
    existsSync(join(m.home, file)) ? readFileSync(join(m.home, file), 'utf8') : null;
  /** The commands of one event in Claude Code's settings. */
  const commands = (event: string): string[] =>
    JSON.parse(read('.claude/settings.json') ?? '{}').hooks[event].flatMap(
      (group: { hooks: { command: string }[] }) => group.hooks.map(({ command }) => command),
    );
  return { a, m, read, commands };
};

describe('connect on a machine with only a key', () => {
  it('sets up the tools, the brief, the recall and the capture for every client, by that key', async () => {
    const { a, m, read, commands } = await keyed();
    const said = await m.run(connect);
    expect(said.out).toContain('The One Brain tools, the brief and the recall are set up');
    expect(said.out).toContain('Session capture is on: Claude Code, Codex, Cursor, Gemini CLI.');
    expect(said.out + said.err).not.toContain('confirm the code');
    expect(a.calls.filter(({ path }) => path === '/code' || path === '/v1/join')).toEqual([]);
    // The key is the environment's: none is made for the machine, and no file holds it.
    expect(read('.config/onebrain/device.json')).toBeNull();
    for (const file of FILES) expect(read(file), file).not.toContain('ob_key');
    for (const name of CLIENTS) {
      expect(clients[name].mcpUrl(m.home), name).toBe(`${a.url}/mcp`);
    }
    expect(read('.claude.json')).toContain(`Bearer \${ONEBRAIN_API_KEY}`);
    expect(read('.codex/config.toml')).toContain('bearer_token_env_var = "ONEBRAIN_API_KEY"');
    expect(commands('SessionStart').join()).toContain(' context --hook claude-code');
    expect(commands('UserPromptSubmit').join()).toContain(' recall --hook claude-code');
    for (const event of ['Stop', 'SessionStart', 'SessionEnd']) {
      expect(commands(event).join(), event).toContain(' init hook claude-code --shared');
    }
    expect(read('.cursor/hooks.json')).toContain(' context --hook cursor');
    expect(read('.gemini/settings.json')).toContain(' recall --hook gemini');

    await m.tell('claude-code', '1', 'said on a keyed machine');
    expect(a.shared()).toEqual(['said on a keyed machine']);

    // Again changes nothing, and disconnect puts every file back.
    const once = FILES.map(read);
    await m.run(connect);
    expect(FILES.map(read)).toEqual(once);
    const gone = await m.disconnect();
    expect(gone.code, gone.err).toBe(0);
    for (const file of ['.claude.json', '.codex/config.toml', '.cursor/mcp.json']) {
      expect(read(file), file).not.toContain('onebrain');
    }
    expect(read('.claude/settings.json')).toBe('{}');
    expect(read('.gemini/settings.json')).toBe('{}');
  });

  it('keeps private what a machine that onebrain init set up kept private', async () => {
    const { m, commands } = await keyed();
    await oldInit(m.io(), CLIENTS);
    await m.run(connect, '--no-share-captures');
    await m.run(connect);
    expect(commands('SessionEnd')).toHaveLength(1);
    expect(commands('SessionEnd')[0]).toMatch(/ init hook claude-code --private$/);
    expect(commands('SessionStart').filter((one) => one.includes(' context '))).toHaveLength(1);
  });

  it('leaves capture off where it was switched off, and says so', async () => {
    const { m } = await keyed();
    m.put(join(m.home, '.config/onebrain/capture.off'), '');
    const { out } = await m.run(connect);
    expect(out).toContain('Session capture stays off here, as you switched it off');
    expect(existsSync(join(m.home, '.config/onebrain/capture.off'))).toBe(true);
  });

  it('names the file it could not change, once, and does not say that all is set up', async () => {
    const { m } = await keyed();
    m.put(join(m.home, '.claude.json'), 'not json');
    m.put(join(m.home, '.gemini/settings.json'), 'not json');
    const said: string[] = [];
    const io = { ...m.io(), stdout: (text: string) => void said.push(text) };
    expect(await connect.run(['--update'], io)).toBe(1);
    const out = said.join('');
    expect(out).toContain('could not be set up everywhere');
    expect(out).toContain('  - ~/.claude.json: ');
    expect(out).not.toContain('  - ~/.claude/settings.json: ');
    expect(out.match(/ {2}- ~\/\.gemini\/settings\.json: /g)).toHaveLength(1);
  });

  it('says that --update does nothing by a key', async () => {
    const { m } = await keyed();
    expect((await m.run(connect, '--update')).err).toContain('--update does nothing here');
    expect((await m.run(connect, '--no-update')).err).toBe('');
  });

  it('keeps what the key set up when a browser sign-in fails after it', async () => {
    const { a, m, read, commands } = await keyed();
    await m.run(connect);
    delete m.env.ONEBRAIN_API_KEY;
    a.invite('kenso');
    // A step near the end fails: what is kept up cannot be written.
    mkdirSync(join(m.home, '.config/onebrain/upkeep.json'), { recursive: true });
    await expect(connect.run([], m.io())).rejects.toThrow();
    expect(commands('SessionStart').filter((one) => one.includes(' context '))).toHaveLength(1);
    expect(commands('SessionEnd')).toHaveLength(1);
    expect(read('.claude.json')).toContain('onebrain');
    expect(read('.config/onebrain/device.json')).toBeNull();
  });

  it('names --share-captures where the key may share sessions and hold no private ones', async () => {
    const { a, m } = await keyed();
    a.instead.config = { body: { captureFolder: 'team/sessions', onlyIn: 'team' } };
    const { out } = await m.run(connect, '--no-share-captures');
    expect(out).toContain(
      'private sessions have no place there. To share them with your team: onebrain connect --share-captures',
    );
    expect((await m.run(connect, '--share-captures')).out).toContain(
      'is shared with your team, in team/sessions',
    );
  });

  it('sets everything up on a second run, once a client is there', async () => {
    const { a, m, read, commands } = await keyed();
    for (const name of ['.claude', '.claude.json', '.codex', '.cursor', '.gemini']) {
      rmSync(join(m.home, name), { recursive: true, force: true });
    }
    await expect(connect.run([], m.io())).rejects.toThrow('No AI client is here yet.');

    m.put(join(m.home, '.claude/settings.json'), '{}');
    const { out } = await m.run(connect);
    expect(out).toContain('Session capture is on: Claude Code.');
    expect(commands('SessionStart').filter((one) => one.includes(' context '))).toHaveLength(1);
    await m.tell('claude-code', '1', 'said after the second run');
    expect(a.shared()).toEqual(['said after the second run']);
    const gone = await m.disconnect();
    expect(gone.code, gone.err).toBe(0);
    expect(read('.claude/settings.json')).toBe('{}');
  });

  it('says which key it takes, and a person who unsets it signs in by browser', async () => {
    const { a, m, read, commands } = await keyed();
    expect((await m.run(connect)).out).toMatch(WHICH);

    delete m.env.ONEBRAIN_API_KEY;
    a.invite('kenso');
    const { err } = await m.run(connect);
    expect(err).toContain('confirm the code');
    expect(JSON.parse(read('.config/onebrain/device.json') ?? '{}')).toMatchObject({
      key: 'ob_key_1',
    });
    // Nothing goes by the variable any more, and each hook is there once.
    for (const file of FILES) expect(read(file), file).not.toContain('ONEBRAIN_API_KEY');
    expect(commands('SessionStart').filter((one) => one.includes(' context '))).toHaveLength(1);
    expect(commands('SessionEnd')).toHaveLength(1);
    await m.tell('claude-code', '1', 'said after the sign-in');
    expect(a.shared()).toEqual(['said after the sign-in']);
  });

  it('changes nothing with a key the server does not take, and still says how to sign in', async () => {
    const { m, read } = await keyed();
    m.env.ONEBRAIN_API_KEY = 'ob_wrong';
    const before = FILES.map(read);
    const said: string[] = [];
    const io = { ...m.io(), stdout: (text: string) => void said.push(text) };
    await expect(connect.run([], io)).rejects.toThrow(/^Nothing was changed\./);
    expect(said.join('')).toMatch(WHICH);
    expect(FILES.map(read)).toEqual(before);
  });
});
