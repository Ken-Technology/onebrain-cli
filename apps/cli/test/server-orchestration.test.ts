import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { openBundle, privateKeyOf } from '../src/server/bundle.ts';
import { isName } from '../src/server/orchestration.ts';
import { type Answer, PULSE_KEYS } from './support/fake-docker.ts';
import { hostCalls, onHost, PYTHON } from './support/fake-host.ts';
import {
  BOX,
  leads,
  NAMED,
  noted,
  onNet,
  SERVED,
  tailscaleCalls,
} from './support/fake-tailscale.ts';
import {
  answers,
  around,
  bin,
  calls,
  command,
  contents,
  dir,
  env,
  err,
  from,
  give,
  home,
  out,
  run,
  sealed,
} from './support/restore-bench.ts';

// `onebrain server up --with orchestration`: the optional part that runs beside the server as a unit of
// this user. The programs it asks are fakes that write down how they were called.

// One recovery key for them all: a new one takes seconds.
vi.mock('node:crypto', async (importOriginal) => {
  const crypto = await importOriginal<typeof import('node:crypto')>();
  let made: unknown;
  const make = crypto.generateKeyPairSync as (...args: unknown[]) => unknown;
  const generateKeyPairSync = (...args: unknown[]) => {
    made ??= make(...args);
    return made;
  };
  return { ...crypto, generateKeyPairSync };
});

const ME = ['--email', 'Boss@acme.test', '--team', 'Acme Inc'];
const WITH = [...ME, '--domain', BOX, '--with', 'orchestration'];
const APP = 'onebrain-orchestration.service';
const SOCKET = 'onebrain-orchestration.socket';
const COLLECT = 'onebrain-orchestration-collect.service';
const TIMER = 'onebrain-orchestration-collect.timer';
const SHARE = 'onebrain-orchestration-share.service';
const SHARE_SOCKET = 'onebrain-orchestration-share.socket';
const TERM = 'onebrain-orchestration-term.service';
const TERM_SOCKET = 'onebrain-orchestration-term.socket';
const COPY = 'onebrain-orchestration-copy.service';
const NIGHTLY = 'onebrain-orchestration-copy.timer';
/** What starts with the machine, as systemd is told of it. */
const STARTS = `${TIMER} ${NIGHTLY} ${SHARE_SOCKET} ${SHARE} ${SOCKET} ${APP}`;
const STOPS = [
  `systemctl --user disable --now ${STARTS}`,
  `systemctl --user stop ${COLLECT} ${COPY}`,
];
const part = (...path: string[]) => join(home, '.onebrain-orchestration', ...path);
const unit = (name = APP) => join(home, '.config/systemd/user', name);
const text = (path: string) => readFileSync(path, 'utf8');
const settings = () => JSON.parse(contents()['settings.json'] as string);
const VERSION = JSON.parse(text(join(import.meta.dirname, '../package.json'))).version;
const KEYS = 'brain-keys.json';
/** How the script that gives the part its place in the memory was called. */
const setups = () => calls().flatMap((call) => call.match(/orchestration-setup\.ts.*/) ?? []);
const WHO = '--workspace=acme-inc --principal=admin-id';
const HAVE = '--have=llllllllllll,pppppppppppp';
/**
 * From here on the image has a board that signs people in itself: its files come with the one that
 * `server up` looks for. The `docker` of these tests copies nothing out of an image.
 */
function signsIn() {
  const theirs = join(bin, 'docker-of-these-tests');
  renameSync(join(bin, 'docker'), theirs);
  // By their whole paths: these tests have no other program in reach.
  const copies = `#!/bin/sh
if [ "$1" = cp ]; then /bin/mkdir "$3/pulse" && : > "$3/pulse/signin.py" || exit 1; fi
exec '${theirs}' "$@"
`;
  writeFileSync(join(bin, 'docker'), copies, { mode: 0o755 });
}

describe.skipIf(process.platform === 'win32')('the orchestration part', () => {
  beforeEach(() => {
    onHost(bin);
    onNet(bin);
    answers(['^create ', { out: 'made-id\n' }]);
  });

  it('runs beside the server as a unit of this user, and is open on the tailnet alone', async () => {
    expect(await command('up', ...WITH), err).toBe(0);
    expect(hostCalls(bin)).toEqual([
      'loginctl enable-linger',
      'systemctl --user daemon-reload',
      `systemctl --user enable ${STARTS}`,
      `systemctl --user stop ${TIMER} ${NIGHTLY} ${COLLECT} ${COPY}`,
      `systemctl --user restart ${SHARE}`,
      `systemctl --user restart ${APP}`,
      `systemctl --user restart ${TIMER} ${NIGHTLY}`,
    ]);
    expect(tailscaleCalls(bin).filter((call) => call.startsWith('serve --'))).toEqual([
      'serve --bg --https=443 http://127.0.0.1:8787',
      'serve --bg --https=8446 http://127.0.0.1:8766',
      'serve --bg --https=8448 http://127.0.0.1:8766',
    ]);
    const [code = ''] = readdirSync(part('code'));
    expect(calls().filter((call) => /^(create|cp|rm) /.test(call))).toEqual([
      `create ghcr.io/ken-technology/onebrain-orchestration:${VERSION} none`,
      `cp made-id:/orchestration/. ${part('code', code)}`,
      'rm made-id',
    ]);
    const lines = text(unit()).split('\n');
    expect(lines).toContain(`WorkingDirectory=${part('code', code)}`);
    // Said, and not left to the app: a wider address would be open to the network without Tailscale.
    expect(lines).toContain(
      'ExecStart="/usr/bin/python3" -m pulse serve --host 127.0.0.1 --port 8766',
    );
    for (const line of [
      `PULSE_DATA_DIR=${part('data')}`,
      `PULSE_BRAIN_DIR=${part('brain')}`,
      `PULSE_BRAIN_URL=https://${BOX}`,
      `PULSE_SETTINGS=${part('settings.toml')}`,
      'PULSE_SIGN_IN=tailscale', // this image's files have no sign-in of the board's own
      'PULSE_LOGINS=boss@acme.test',
      'PULSE_TAILNET_LOGINS=boss@acme.test',
      `PULSE_ORIGINS=https://${BOX}:8446`,
      `PULSE_PAGES_SITE=https://${BOX}:8448`,
      'PULSE_CODING_LOCAL=box',
      `PULSE_COLLECT_UNIT=${COLLECT}`,
    ]) {
      expect(lines, line).toContain(`Environment="${line}"`);
    }
    // systemd has the port, with no limit after which it lets go of it, and the app runs on that alone.
    for (const line of [`Requires=${SOCKET}`, `After=${SOCKET}`]) expect(lines).toContain(line);
    const socket = text(unit(SOCKET)).split('\n');
    expect(socket.filter((line) => line.startsWith('Listen'))).toEqual([
      'ListenStream=127.0.0.1:8766',
    ]);
    for (const line of ['StartLimitIntervalSec=0', 'TriggerLimitIntervalSec=0']) {
      expect(socket).toContain(line);
    }
    expect(text(unit(COLLECT))).toContain('-m pulse collect\n');
    expect(text(unit(TIMER))).toContain('OnUnitInactiveSec=10min\n');
    for (const name of readdirSync(join(unit(), '..'))) {
      expect(text(unit(name)), name).not.toMatch(/kenso|ken\.so|getken|useonebrain\.com/i);
    }
    // The app does not start when the file that it is told of is missing.
    expect(text(part('settings.toml'))).toContain(
      `\n[addresses]\ntailnet = "https://${BOX}:8446"\n`,
    );
    // And the first run's file has no client: the tailnet is the only way in, also for a board that
    // goes by that file.
    expect(text(part('settings.toml'))).not.toMatch(/sign_in|client/);
    expect(settings().orchestration).toEqual({ owner: 'boss@acme.test', at: BOX });
    expect(out).toContain(`The orchestration part is at https://${BOX}:8446, for boss@acme.test`);
  });

  it('stays on without the flag, takes another owner, and goes with --without', async () => {
    onNet(bin, {}, { keeps: true });
    expect(await command('up', ...WITH, '--recovery-key-file', 'mine.pem'), err).toBe(0);
    const [first] = readdirSync(part('code'));
    writeFileSync(part('settings.toml'), 'owner = "mine"');
    onHost(bin, ['python3', PYTHON({ taken: [8766, 8765] })]); // it has its ports itself
    expect(await command('up', '--owner', 'Ana@github'), err).toBe(0);
    expect(text(unit())).toContain('Environment="PULSE_LOGINS=ana@github"\n');
    expect(readdirSync(part('code'))).toHaveLength(1);
    expect(readdirSync(part('code'))).not.toContain(first);
    // A run that stops while it takes it off leaves the next one what it needs to do so.
    onHost(bin, ['systemctl --user disable', { code: 1, err: 'no answer' }]);
    calls();
    expect(await command('up', '--without', 'orchestration')).toBe(1);
    expect(err).toContain('this step failed: Taking the orchestration part off this machine');
    expect(settings().orchestration).toEqual({ owner: 'ana@github', at: BOX });
    // It still runs, so it keeps its keys.
    expect(setups()).toEqual([]);
    expect(existsSync(part(KEYS))).toBe(true);
    onHost(bin);
    // One of its two addresses is on the tailnet again, as the run that put it there wrote down.
    const one = { 8446: 'http://127.0.0.1:8766' };
    leads(bin, one);
    noted(dir(), one);
    hostCalls(bin);
    tailscaleCalls(bin);
    expect(await command('up', '--without', 'orchestration'), err).toBe(0);
    expect(hostCalls(bin)).toEqual([...STOPS, 'systemctl --user daemon-reload']);
    expect(tailscaleCalls(bin).filter((call) => call.endsWith(' off'))).toEqual([
      'serve --https=8446 --set-path=/ off', // the other one is not there, so nothing is taken for it
    ]);
    expect(existsSync(unit())).toBe(false);
    // Its keys ended, and the file that had them is gone.
    expect(readdirSync(part()).sort()).toEqual(['brain', 'data', 'settings.toml']);
    expect(text(part('settings.toml'))).toBe('owner = "mine"');
    expect(settings().orchestration).toBeUndefined();
    // A restore must not bring it back.
    const key = privateKeyOf(text(join(home, 'mine.pem')));
    expect(openBundle(sealed(), key, 'a test').saved.orchestration).toBeUndefined();
    expect(setups()).toEqual([`orchestration-setup.ts ${WHO} --off`]);
    expect(out).not.toContain('did not make'); // no key of its agent is left
    expect(await command('up'), err).toBe(0);
    expect(hostCalls(bin)).toEqual([]);
    expect(await command('up', '--without', 'orchestration'), err).toBe(0);
    expect(setups()).toEqual([]); // nothing of it is left to end
  });

  it('names no way in for a board that signs people in itself, and the tailnet for one before it', async () => {
    const ways = () =>
      text(unit())
        .split('\n')
        .filter((line) => line.startsWith('Environment="PULSE_'));
    onNet(bin, {}, { keeps: true });
    expect(await command('up', ...WITH), err).toBe(0);
    // A board from before would read no word as the tailnet and Cloudflare Access, and then give
    // the pages of the agents out on the tailnet no more.
    const before = ways();
    expect(before).toContain('Environment="PULSE_SIGN_IN=tailscale"');
    signsIn();
    onHost(bin, ['python3', PYTHON({ taken: [8766, 8765] })]); // it has its ports itself
    expect(await command('up'), err).toBe(0);
    const [code = ''] = readdirSync(part('code'));
    expect(existsSync(part('code', code, 'pulse/signin.py'))).toBe(true);
    // Nothing else of the unit changes with it: the owner alone acts, and a change comes from a page
    // of the tailnet's address alone.
    expect(ways()).toEqual(before.filter((line) => !line.includes('PULSE_SIGN_IN')));
    for (const line of [
      'PULSE_LOGINS=boss@acme.test',
      'PULSE_TAILNET_LOGINS=boss@acme.test',
      `PULSE_ORIGINS=https://${BOX}:8446`,
    ]) {
      expect(ways(), line).toContain(`Environment="${line}"`);
    }
    for (const name of readdirSync(join(unit(), '..'))) {
      expect(text(unit(name)), name).not.toContain('PULSE_SIGN_IN');
    }
    // And the settings file, where the owner opens another way in, has none from any run.
    expect(text(part('settings.toml'))).not.toMatch(/sign_in|client/);
  });

  it("leaves the owner's own lines of the unit, and a sign-in in their settings, as they are", async () => {
    onNet(bin, {}, { keeps: true });
    signsIn();
    expect(await command('up', ...WITH), err).toBe(0);
    // Lines of their own, where `systemctl --user edit` puts them: the public address beside the
    // tailnet's, and the tailnet as the only way in for good. `server up` takes out the line it
    // wrote itself for a board from before, and never this one: with it nothing of the settings
    // file below opens (orchestration/tests/test_self_hosting_page.py).
    const own = join(`${unit()}.d`, 'override.conf');
    const lines = `[Service]\nEnvironment=PULSE_ORIGINS=https://${BOX}:8446,https://board.acme.test\nEnvironment=PULSE_SIGN_IN=tailscale\n`;
    mkdirSync(join(own, '..'));
    writeFileSync(own, lines);
    // And a way in with GitHub, in the file that is theirs: its first table goes on with `apps`.
    const mine = `${text(part('settings.toml'))}apps = ["https://board.acme.test"]

[sign_in]
approved = true

[sign_in.github]
client_id = "Ov23acme"
secret_file = "~/.config/one-brain/github-sign-in"
`;
    expect(mine).toContain(`tailnet = "https://${BOX}:8446"\nshare = `);
    writeFileSync(part('settings.toml'), mine);
    onHost(bin, ['python3', PYTHON({ taken: [8766, 8765] })]); // it has its ports itself
    expect(await command('up'), err).toBe(0);
    expect(text(own)).toBe(lines);
    expect(text(part('settings.toml'))).toBe(mine);
    expect(out).not.toContain('settings.toml');
    // The unit is written again as for the tailnet alone: what opens the other way in is theirs.
    expect(text(unit())).toContain(`Environment="PULSE_ORIGINS=https://${BOX}:8446"\n`);
    expect(text(unit())).toContain('Environment="PULSE_LOGINS=boss@acme.test"\n');
    expect(text(unit())).toContain('Environment="PULSE_TAILNET_LOGINS=boss@acme.test"\n');
    expect(text(unit())).not.toMatch(/PULSE_SIGN_IN|board\.acme\.test/);
    // Taken off, the unit goes, and both stay for the day it comes back.
    expect(await command('up', '--without', 'orchestration'), err).toBe(0);
    expect(existsSync(unit())).toBe(false);
    expect(text(own)).toBe(lines);
    expect(text(part('settings.toml'))).toBe(mine);
  });

  it('gets its own place in the memory, and keeps the keys as long as they work', async () => {
    // A line of the server's log may stand before its answer, as after a wait for the database.
    const waited = '{"level":"warn","message":"Waited for a database connection"}';
    answers(
      ['orchestration-setup\\.ts.*--have', { out: '{"made":false}\n' }],
      ['orchestration-setup', { out: `${waited}\n${JSON.stringify(PULSE_KEYS)}\n` }],
      ['^create ', { out: 'made-id\n' }],
    );
    expect(await command('up', ...WITH), err).toBe(0);
    // What every program was asked, as it was written down: no argument has a key.
    const asked = ['calls.jsonl', 'host.log', 'tailscale.log'].map((log) => text(join(bin, log)));
    for (const said of asked) expect(said).not.toContain('ssssssss');
    expect(setups()).toEqual([
      `orchestration-setup.ts ${WHO}`,
      `orchestration-setup.ts ${WHO} ${HAVE}`, // the older ones end now
    ]);
    const { workspace, keys } = PULSE_KEYS;
    expect(JSON.parse(text(part(KEYS)))).toEqual({ workspace, keys });
    expect(statSync(part(KEYS)).mode & 0o777).toBe(0o600);
    expect(text(unit())).toContain(`Environment="PULSE_BRAIN_KEYS=${part(KEYS)}"\n`);
    const secrets = () => [out, err, ...Object.values(contents()), text(join(bin, 'answers.json'))];
    expect(secrets().at(-1)).toContain('ssssssss'); // the fake has it, and nothing else does
    for (const name of readdirSync(join(unit(), '..')))
      expect(text(unit(name))).not.toContain('sss');
    for (const said of secrets().slice(0, -1)) expect(said).not.toContain('ssssssss');
    expect(out).toContain(
      `own.\nIts tickets and pages are saved in the folders linear and pages of your memory.\n`,
    );
    const before = statSync(part(KEYS)).mtimeMs;
    expect(await command('up'), err).toBe(0);
    expect(setups()).toEqual([`orchestration-setup.ts ${WHO} ${HAVE}`]);
    expect(statSync(part(KEYS)).mtimeMs).toBe(before);
    expect(out).not.toContain('Its tickets and pages');
  });

  it('makes new keys when the file is gone, broken or of another team', async () => {
    expect(await command('up', ...WITH), err).toBe(0);
    const other = { workspace: 'other', keys: PULSE_KEYS.keys };
    for (const broken of [null, 'not json', '{"keys":7}', JSON.stringify(other)]) {
      if (broken === null) rmSync(part(KEYS));
      else writeFileSync(part(KEYS), broken);
      calls();
      expect(await command('up'), err).toBe(0);
      expect(setups()).toEqual([
        `orchestration-setup.ts ${WHO}`,
        `orchestration-setup.ts ${WHO} ${HAVE}`,
      ]);
      expect(JSON.parse(text(part(KEYS))).workspace).toBe('acme-inc');
      expect(statSync(part(KEYS)).mode & 0o777).toBe(0o600);
      expect(existsSync(part(`${KEYS}.new`))).toBe(false);
    }
    // Only the id of a key in One Brain's shape is ever an argument: of any other text, nothing.
    const odd = { linear: 'ssssssss_ssssssss_ssssssss', pages: PULSE_KEYS.keys.pages };
    writeFileSync(part(KEYS), JSON.stringify({ workspace: 'acme-inc', keys: odd }));
    calls();
    expect(await command('up'), err).toBe(0);
    expect(setups()).toEqual([`orchestration-setup.ts ${WHO} --have=pppppppppppp`]);
  });

  it('says why when One Brain does not let it write, and shows no key whatever fails', async () => {
    const says = 'One Brain would refuse what the orchestration part saves in linear/.';
    const create: [string, Answer] = ['^create ', { out: 'made-id\n' }];
    const made = JSON.stringify(PULSE_KEYS);
    answers(['orchestration-setup', { code: 1, err: `${says}\n`, out: made }], create);
    expect(await command('up', ...WITH)).toBe(1);
    expect(err).toContain(
      `this step failed: Giving the orchestration part its folders in the memory\n${says}\n\nOne Brain itself is up at https://${BOX}.`,
    );
    expect(existsSync(part(KEYS))).toBe(false);
    expect(existsSync(unit())).toBe(false); // it does not start without its keys
    expect(out + err).not.toContain('sss');
    // An answer that is no JSON is not shown either: a key may be in it.
    answers(['orchestration-setup', { out: `${made}\nWarning` }], create);
    expect(await command('up')).toBe(1);
    expect(err).toContain('The server did not say what the orchestration part has in the memory.');
    expect(out + err).not.toContain('sss');
    answers(['orchestration-setup', { out: 'null' }], create);
    expect(await command('up')).toBe(1);
    expect(err).toContain('The server did not say what the orchestration part has in the memory.');
    // Nor when the call that ends the older keys fails, after the new file is in its place.
    answers(
      ['orchestration-setup\\.ts.*--have', { code: 1, err: 'no connection\n', out: made }],
      create,
    );
    expect(await command('up')).toBe(1);
    expect(err).toContain('no connection');
    expect(out + err).not.toContain('sss');
    expect(statSync(part(KEYS)).mode & 0o777).toBe(0o600);
    expect(existsSync(unit())).toBe(false);
    // The same for the call that ends them.
    answers(create);
    expect(await command('up'), err).toBe(0);
    answers([
      'orchestration-setup',
      { code: 1, err: 'Only a workspace admin can do this\n', out: made },
    ]);
    expect(await command('up', '--without', 'orchestration')).toBe(1);
    expect(err).toContain(
      `this step failed: Ending the keys of the orchestration part to the memory\nOnly a workspace admin can do this\n\nOne Brain itself is up at https://${BOX}. Once that is mended, this ends them: npx @useonebrain/cli server up --without orchestration\n`,
    );
    expect(out + err).not.toContain('sss');
    expect(existsSync(unit())).toBe(false);
    expect(existsSync(part(KEYS))).toBe(true);
    // The next run finds the file, though the settings do not name the part any more.
    answers();
    calls();
    expect(await command('up', '--without', 'orchestration'), err).toBe(0);
    expect(setups()).toEqual([`orchestration-setup.ts ${WHO} --off`]);
    expect(existsSync(part(KEYS))).toBe(false);
  });

  it('takes the answer of the script only when it is whole, and writes no file else', async () => {
    const create: [string, Answer] = ['^create ', { out: 'made-id\n' }];
    const UNSAID = 'The server did not say what the orchestration part has in the memory.';
    const { workspace, keys } = PULSE_KEYS;
    const made = JSON.stringify(PULSE_KEYS);
    const line = (answer: unknown) => `${JSON.stringify(answer)}\n`;
    const longer = { ...keys, pages: `${keys.pages}s` };
    const bad: [string, string][] = [
      ['that they were made, and no key', line({ made: true })],
      ['a field more', line({ ...PULSE_KEYS, more: 1 })],
      ['another team', line({ ...PULSE_KEYS, workspace: 'other' })],
      ['keys that are a text', line({ made: true, workspace, keys: made })],
      ['one key of the two', line({ made: true, workspace, keys: { linear: keys.linear } })],
      ['a third key', line({ made: true, workspace, keys: { ...keys, more: keys.pages } })],
      ['a key that is a number', line({ made: true, workspace, keys: { ...keys, pages: 7 } })],
      ['a key in another shape', line({ made: true, workspace, keys: longer })],
      ['no word of whether they were made', line({ workspace, keys })],
      ['a word there that is no yes or no', line({ ...PULSE_KEYS, made: 'yes' })],
      ['the answer to the call that ends them', line({ made: false, left: 0 })],
      ['a list', line([PULSE_KEYS])],
      // The folders it took are its own two, each named once, and it says so only when it took one.
      ['a folder taken that is not its own', line({ ...PULSE_KEYS, took: ['linear', 'notes'] })],
      ['a folder taken twice', line({ ...PULSE_KEYS, took: ['pages', 'pages'] })],
      ['folders taken that are a text', line({ ...PULSE_KEYS, took: 'linear' })],
      ['no folder taken, said all the same', line({ ...PULSE_KEYS, took: [] })],
      ['a folder taken that is a number', line({ ...PULSE_KEYS, took: [7] })],
      // A later line that says none were made would drop the new keys without a word.
      ['two answers', `${made}\n${line({ made: false })}`],
      ['the same answer twice', `${made}\n${made}\n`],
      // A line that was cut off, with a key in it: not shown, and neither is the error that quotes it.
      ['a last line that is no JSON', `${made}\n${made.slice(0, -20)}`],
      ['nothing', ''],
    ];
    for (const [what, said] of bad) {
      answers(['orchestration-setup', { out: said }], create);
      expect(await command('up', ...WITH), what).toBe(1);
      expect(err, what).toContain(
        `this step failed: Giving the orchestration part its folders in the memory\n${UNSAID}\n`,
      );
      expect(out + err, what).not.toContain('sss');
      expect(existsSync(part()), what).toBe(false); // no file of its keys, and none beside it
      expect(existsSync(unit()), what).toBe(false);
    }
    // New keys in answer to the call that ends the older ones have no place on this machine.
    answers(['orchestration-setup', { out: made }], create);
    expect(await command('up')).toBe(1);
    expect(err).toContain(
      'The keys of the orchestration part to the memory changed while they were put in place on this machine. Run this again: it makes new ones and ends the others.',
    );
    expect(out + err).not.toContain('sss');
    expect(existsSync(unit())).toBe(false);
    // The call that ends them says how many are left, and nothing else.
    answers(create);
    expect(await command('up'), err).toBe(0);
    for (const said of [{ made: false }, { made: false, left: -1 }, { made: false, left: '2' }]) {
      answers(['orchestration-setup', { out: line(said) }]);
      expect(await command('up', '--without', 'orchestration'), line(said)).toBe(1);
      expect(err).toContain(
        `this step failed: Ending the keys of the orchestration part to the memory\n${UNSAID}\n`,
      );
      expect(existsSync(part(KEYS))).toBe(true);
    }
  });

  it('says how many keys of its agent are left that it did not make', async () => {
    const left = (count: number): [string, Answer] => [
      'orchestration-setup\\.ts.*--off',
      { out: `${JSON.stringify({ made: false, left: count })}\n` },
    ];
    const create: [string, Answer] = ['^create ', { out: 'made-id\n' }];
    const how =
      '`onebrain admin keys list pulse` shows them, and `onebrain admin keys revoke pulse <key id>` ends one.\n';
    expect(await command('up', ...WITH), err).toBe(0);
    answers(left(5));
    expect(await command('up', '--without', 'orchestration'), err).toBe(0);
    expect(out).toContain(
      `  5 keys of its agent pulse that this command did not make still work: ${how}`,
    );
    answers(create);
    expect(await command('up', '--with', 'orchestration'), err).toBe(0);
    answers(left(1));
    expect(await command('up', '--without', 'orchestration'), err).toBe(0);
    expect(out).toContain(
      `  1 key of its agent pulse that this command did not make still works: ${how.replace('them', 'it')}`,
    );
  });

  it('acts as the admin who has been on the team longest when the first is none any more', async () => {
    const create: [string, Answer] = ['^create ', { out: 'made-id\n' }];
    const [ANA, BEN] = [
      '11111111-2222-4333-8444-555555555555',
      '66666666-7777-4888-9999-000000000000',
    ];
    const SCRIPT = 'orchestration-setup.ts --workspace=acme-inc';
    // How the script ends for a first admin who was made an editor, and for one taken off the team.
    const none = (id: string): [string, Answer] => [
      `orchestration-setup\\.ts.*--principal=${id}`,
      { code: 3, err: 'The person this was asked as is no admin of the team any more.\n' },
    ];
    const now = (admin: string, email: string): [string, Answer] => [
      'orchestration-setup\\.ts.*--admin',
      { out: `${JSON.stringify({ admin, email })}\n` },
    ];
    const says = (email: string) =>
      `  The first admin of this server is no admin of the team any more: this command now acts as ${email}, the admin who has been on the team longest, and the audit log names them for what it changes.\n`;
    answers(none('admin-id'), now(ANA, 'ana@acme.test'), create);
    expect(await command('up', ...WITH), err).toBe(0);
    const all = calls();
    expect(all.flatMap((call) => call.match(/orchestration-setup\.ts.*/) ?? [])).toEqual([
      `${SCRIPT} --principal=admin-id`,
      `${SCRIPT} --admin`,
      `${SCRIPT} --principal=${ANA}`,
      `${SCRIPT} --principal=${ANA} ${HAVE}`,
    ]);
    // Who the admins are, the API's own connection does not see: the migrate service is asked.
    expect(all).toContain(
      `run --rm --no-deps --no-TTY --workdir /app/packages migrate node domain/src/${SCRIPT} --admin`,
    );
    expect(settings().admin).toBe(ANA);
    expect(out).toContain(says('ana@acme.test'));
    expect(existsSync(part(KEYS))).toBe(true);
    // The next run asks as them, and has nothing to say.
    answers(create);
    expect(await command('up'), err).toBe(0);
    expect(setups()).toEqual([`${SCRIPT} --principal=${ANA} ${HAVE}`]);
    expect(out).not.toContain('no admin of the team');
    // The same for the call that ends the keys.
    answers(none(ANA), now(BEN, 'ben@acme.test'));
    expect(await command('up', '--without', 'orchestration'), err).toBe(0);
    expect(setups()).toEqual([
      `${SCRIPT} --principal=${ANA} --off`,
      `${SCRIPT} --admin`,
      `${SCRIPT} --principal=${BEN} --off`,
    ]);
    expect(settings().admin).toBe(BEN);
    expect(out).toContain(says('ben@acme.test'));
    expect(existsSync(part(KEYS))).toBe(false);
    // A team without any admin: the run stops with the script's sentence, and nothing is changed.
    const nobody =
      'This team has no admin, and only an admin gives the orchestration part its place in the memory or takes it back: nothing was changed.';
    answers(
      none(BEN),
      ['orchestration-setup\\.ts.*--admin', { code: 1, err: `${nobody}\n` }],
      create,
    );
    expect(await command('up', '--with', 'orchestration')).toBe(1);
    expect(err).toContain(
      `this step failed: Giving the orchestration part its folders in the memory\n${nobody}\n`,
    );
    expect(settings().admin).toBe(BEN);
    expect(existsSync(part(KEYS))).toBe(false);
    expect(existsSync(unit())).toBe(false);
    // An answer that names no person in the shape of an id and an email is not asked as.
    for (const said of [
      { admin: 'x --off', email: 'eve@acme.test' },
      { admin: ANA, email: 'eve' },
      { admin: ANA },
      { admin: ANA, email: 'eve@acme.test', more: 1 },
    ]) {
      answers(
        none(BEN),
        ['orchestration-setup\\.ts.*--admin', { out: JSON.stringify(said) }],
        create,
      );
      expect(await command('up')).toBe(1);
      expect(err).toContain('The server did not say who is an admin of the team now.');
      expect(settings().admin).toBe(BEN);
      expect(setups().at(-1)).toBe(`${SCRIPT} --admin`);
    }
  });

  it('asks who the admin is today at the monthly cap too, which is set before the part', async () => {
    const create: [string, Answer] = ['^create ', { out: 'made-id\n' }];
    const ANA = '11111111-2222-4333-8444-555555555555';
    const scripts = () =>
      calls().flatMap((call) => call.match(/(loop|orchestration)-setup\.ts.*/)?.[0] ?? []);
    // How loop-setup.ts ends for a person who is no admin of the team, and for no other failure.
    const NOBODY = 'The person this was asked as is no admin of the team any more.';
    const refused: Answer = { code: 3, err: `${NOBODY}\n` };
    const today = (admin: string, email: string): [string, Answer] => [
      'orchestration-setup\\.ts.*--admin',
      { out: `${JSON.stringify({ admin, email })}\n` },
    ];
    const now = today(ANA, 'ana@acme.test');
    const says = 'The first admin of this server is no admin of the team any more';
    // A server with a model and no cap that a person chose: every run sets the cap that it works out.
    give({ stdin: 'made-up' });
    expect(await command('up', ...WITH, '--model', 'openai', '--model-key', '-'), err).toBe(0);
    answers(['loop-setup\\.ts.*--principal=admin-id', refused], now, create);
    calls();
    expect(await command('up'), err).toBe(0);
    const asked = scripts();
    expect(asked).toHaveLength(4);
    expect(asked[0]).toMatch(/^loop-setup\.ts --workspace=acme-inc --principal=admin-id /);
    expect(asked[1]).toBe('orchestration-setup.ts --workspace=acme-inc --admin');
    expect(asked[2]).toBe((asked[0] as string).replace('admin-id', ANA));
    expect(asked[3]).toBe(`orchestration-setup.ts --workspace=acme-inc --principal=${ANA} ${HAVE}`);
    expect(settings().admin).toBe(ANA);
    expect(out.split(says)).toHaveLength(2); // said once
    expect(out).toContain('this command now acts as ana@acme.test,');
    // A cap that fails for another reason is told as it is: the admin is the one that is saved.
    answers(['loop-setup', { code: 1, err: 'no connection\n' }], now, create);
    expect(await command('up')).toBe(1);
    expect(err).toContain('this step failed: Setting the monthly cap\nno connection\n');
    expect(out).not.toContain(says);
    // Also when the admin who has been on the team longest is another one: nobody is asked who that
    // is, nothing is said of it, and the saved admin stays. The same for a refusal in other words.
    const ben = today('66666666-7777-4888-9999-000000000000', 'ben@acme.test');
    for (const said of ['no connection', 'Only a workspace admin can do this']) {
      answers(['loop-setup', { code: 1, err: `${said}\n` }], ben, create);
      calls();
      expect(await command('up')).toBe(1);
      expect(err).toContain(`this step failed: Setting the monthly cap\n${said}\n`);
      expect(scripts()).toEqual([expect.stringMatching(/^loop-setup\.ts .*--principal=\S+ /)]);
      expect(out).not.toContain(says);
      expect(settings().admin).toBe(ANA);
    }
    // So is the refusal itself when nobody can say who the admin is.
    answers(
      ['loop-setup', refused],
      ['orchestration-setup\\.ts.*--admin', { code: 1, err: 'This team has no admin\n' }],
      create,
    );
    expect(await command('up')).toBe(1);
    expect(err).toContain(`this step failed: Setting the monthly cap\n${NOBODY}\n`);
    expect(settings().admin).toBe(ANA);
  });

  it('ends and deletes the keys of its own server alone', async () => {
    expect(await command('up', ...WITH), err).toBe(0);
    const before = text(part(KEYS));
    // Another server of this machine, in a folder of its own, which never had the part.
    const other = ['--dir', join(home, 'other')];
    expect(await command('up', ...other, ...ME), err).toBe(0);
    calls();
    expect(await command('up', ...other, '--without', 'orchestration'), err).toBe(0);
    expect(setups()).toEqual([]); // no key of the first server ends
    expect(text(part(KEYS))).toBe(before);
    expect(readdirSync(part()).filter((name) => name.startsWith('brain-keys'))).toEqual([KEYS]);
    // The first server's next run finds its keys, and makes none.
    answers(['^create ', { out: 'made-id\n' }]);
    expect(await command('up'), err).toBe(0);
    expect(setups()).toEqual([`orchestration-setup.ts ${WHO} ${HAVE}`]);
    expect(text(part(KEYS))).toBe(before);
    expect(text(unit())).toContain(`Environment="PULSE_BRAIN_KEYS=${part(KEYS)}"\n`);
  });

  it('takes no keys file that is a link, of another account, or that others can read', async () => {
    expect(await command('up', ...WITH), err).toBe(0);
    const made = [`orchestration-setup.ts ${WHO}`, `orchestration-setup.ts ${WHO} ${HAVE}`];
    /** The run after it: it has no keys file to go by, makes new keys and puts its own file there. */
    const makesNew = async (what: string) => {
      calls();
      expect(await command('up'), err).toBe(0);
      expect(setups(), what).toEqual(made);
      const file = lstatSync(part(KEYS));
      expect([file.isFile(), file.mode & 0o777, file.uid], what).toEqual([
        true,
        0o600,
        process.getuid?.(),
      ]);
      expect(JSON.parse(text(part(KEYS))).workspace, what).toBe('acme-inc');
    };
    // A link, whoever owns what it leads to: here a file of this user's own, with keys that work.
    const elsewhere = join(home, 'elsewhere.json');
    renameSync(part(KEYS), elsewhere);
    const before = text(elsewhere);
    symlinkSync(elsewhere, part(KEYS));
    await makesNew('a link');
    expect(text(elsewhere)).toBe(before); // the file is put in the link's place, and not written through it
    chmodSync(part(KEYS), 0o640);
    await makesNew('a file that the group can read');
    chmodSync(part(KEYS), 0o604);
    await makesNew('a file that everyone can read');
    const me = process.getuid?.() ?? 0;
    const asked = vi.spyOn(process, 'getuid').mockReturnValueOnce(me + 1);
    await makesNew('a file of another account');
    asked.mockRestore();
    // One as the run left it is gone by, as before.
    calls();
    expect(await command('up'), err).toBe(0);
    expect(setups()).toEqual([`orchestration-setup.ts ${WHO} ${HAVE}`]);
  });

  it('does not wait at a keys file that is no file, and takes it for no keys', async () => {
    expect(await command('up', ...WITH), err).toBe(0);
    // A named pipe of this user's own, which nobody else reads: opening it waits for a writer.
    rmSync(part(KEYS));
    expect(spawnSync('mkfifo', ['-m', '600', part(KEYS)]).status).toBe(0);
    calls();
    // In a process of its own, and ended after two minutes: a run that waits there never comes back.
    const entry = fileURLToPath(new URL('./support/onebrain-up.ts', import.meta.url));
    const ran = spawnSync(process.execPath, [entry], {
      env,
      encoding: 'utf8',
      timeout: 120_000,
      killSignal: 'SIGKILL',
    });
    expect([ran.signal, ran.status], ran.stderr).toEqual([null, 0]);
    // It has no keys to go by, makes new ones and puts its own file in the pipe's place.
    expect(setups()).toEqual([
      `orchestration-setup.ts ${WHO}`,
      `orchestration-setup.ts ${WHO} ${HAVE}`,
    ]);
    const file = lstatSync(part(KEYS));
    expect([file.isFile(), file.mode & 0o777]).toEqual([true, 0o600]);
    expect(JSON.parse(text(part(KEYS))).workspace).toBe('acme-inc');
  }, 300_000);

  it('says which empty folders of the memory it took for its own, each once', async () => {
    const create: [string, Answer] = ['^create ', { out: 'made-id\n' }];
    const line = (answer: unknown) => ({ out: `${JSON.stringify(answer)}\n` });
    const took = (folder: string) =>
      `  The empty folder ${folder} was in the memory already. It is the orchestration part's from now on.\n`;
    answers(
      ['orchestration-setup\\.ts.*--have', line({ made: false })],
      ['orchestration-setup', line({ ...PULSE_KEYS, took: ['linear'] })],
      create,
    );
    expect(await command('up', ...WITH), err).toBe(0);
    expect(out).toContain(
      `Giving the orchestration part its folders in the memory\n${took('linear')}Putting the orchestration part in place\n`,
    );
    expect(out).not.toContain('folder pages was in the memory');
    expect(JSON.parse(text(part(KEYS)))).toEqual({ workspace: 'acme-inc', keys: PULSE_KEYS.keys });
    // In a run that makes no key too, and both of them.
    const before = text(part(KEYS));
    answers(['orchestration-setup', line({ made: false, took: ['linear', 'pages'] })], create);
    expect(await command('up'), err).toBe(0);
    expect(out).toContain(`${took('linear')}${took('pages')}Putting`);
    expect(text(part(KEYS))).toBe(before);
    // A server that took none says nothing of it, as every server before this one.
    answers(create);
    expect(await command('up'), err).toBe(0);
    expect(out).not.toContain('was in the memory already');
    // Said also when the keys are then not put in place: the folder is taken all the same.
    rmSync(part(KEYS));
    answers(
      ['orchestration-setup\\.ts.*--have', { code: 1, err: 'no connection\n' }],
      ['orchestration-setup', line({ ...PULSE_KEYS, took: ['pages'] })],
      create,
    );
    expect(await command('up')).toBe(1);
    expect(out).toContain(took('pages'));
    expect(out + err).not.toContain('sss');
  });

  it('tells the server of the board again when --without could not take the part off', async () => {
    const env = () => contents()['server.env'] as string;
    const BOARD = `BOARD_URL='https://${BOX}:8446'\n`;
    /** Each start of the API in a run. */
    const starts = () => calls().filter((call) => /^up .*--force-recreate.* api\b/.test(call));
    const ONCE = ['up --detach --no-deps --remove-orphans --force-recreate api worker'];
    expect(await command('up', ...WITH), err).toBe(0);
    expect(env()).toContain(BOARD);
    // It cannot be taken off, so it still runs on the tailnet: people sign in to One Brain from it,
    // which the server only lets them do from the board that it knows.
    onHost(bin, ['systemctl --user disable', { code: 1, err: 'no answer' }]);
    calls();
    expect(await command('up', '--without', 'orchestration')).toBe(1);
    expect(err).toContain('this step failed: Taking the orchestration part off this machine');
    expect(err).toContain(
      `One Brain itself is up at https://${BOX}. Once that is mended, this takes the orchestration part off this machine: npx @useonebrain/cli server up --without orchestration`,
    );
    expect(env()).toContain(BOARD);
    expect(settings().orchestration).toEqual({ owner: 'boss@acme.test', at: BOX });
    expect(starts()).toEqual(ONCE); // the API starts once, as in every run, and with the address
    // It can: the server is not told of it any more, and the API starts as often as before.
    onHost(bin);
    expect(await command('up', '--without', 'orchestration'), err).toBe(0);
    expect(env()).not.toContain('BOARD_URL');
    expect(settings().orchestration).toBeUndefined();
    expect(starts()).toEqual(ONCE);
  });

  it('takes no name that no address can have', () => {
    // `xn--` before what is no encoding of a name: an address refuses it, and so does the API.
    for (const name of ['xn--a.example.net', 'box.xn--zz.ts.net', 'xn--.example.net']) {
      expect(isName(name), name).toBe(false);
    }
    for (const name of ['xn--bcher-kva.example.net', 'ab--c.example.net', 'Box.Example.ts.net']) {
      expect(isName(name), name).toBe(true);
    }
  });

  it('takes no name whose last part is a number', () => {
    for (const name of ['1.2.3.999', '1.2.3.4', 'box.example-net.ts.7', 'box.0x1f', '999']) {
      expect(isName(name), name).toBe(false);
    }
    for (const name of [BOX, 'brain.acme.test', '1.2.3.net', '7box.example-net.ts.net']) {
      expect(isName(name), name).toBe(true);
    }
  });

  it('tells the server where the board is, and takes that back', async () => {
    const env = () => contents()['server.env'] as string;
    const BOARD = `BOARD_URL='https://${BOX}:8446'\n`;
    const again = 'up --detach --no-deps --force-recreate api';
    // A run that adds the part and ends before the part has a place: the next one knows the address
    // only at the end, and starts the API once more with it, before the part gets its keys.
    answers(['pull --quiet', { code: 1, err: 'no route to host' }]);
    expect(await command('up', ...WITH)).toBe(1);
    const create: [string, Answer] = ['^create ', { out: 'made-id\n' }];
    // The API starts again for it: when that fails, the run does not say that One Brain is up.
    answers([`${again}$`, { code: 1, err: 'no space left on device' }], create);
    expect(await command('up')).toBe(1);
    expect(err).toContain(
      `this step failed: Telling One Brain that the orchestration part is at https://${BOX}:8446\nno space left on device\n\nOne Brain may not answer until that is mended.`,
    );
    expect(err).not.toContain('One Brain itself is up');
    answers(create);
    calls();
    expect(await command('up'), err).toBe(0);
    expect(env()).toContain(BOARD);
    const made = calls();
    expect(made.indexOf(again)).toBeGreaterThan(-1);
    expect(made.indexOf(again)).toBeLessThan(
      made.findIndex((call) => call.includes('orchestration-setup.ts')),
    );
    // From then on the API is started with it, once.
    expect(await command('up'), err).toBe(0);
    expect(env()).toContain(BOARD);
    expect(calls()).not.toContain(again);
    expect(await command('up', '--without', 'orchestration'), err).toBe(0);
    expect(env()).not.toContain('BOARD_URL');
    expect(await command('up', '--with', 'orchestration'), err).toBe(0);
    expect(env()).toContain(BOARD);
    expect(calls()).not.toContain(again);
    // What a hand wrote into settings.json as its name, and is none, never gets into server.env: not
    // at the first write of a run either, which is all that a run leaves that ends before the part has
    // its place. Nor a name that an address reads as a number, which the API refuses to start with.
    for (const name of ["x'\nPUBLIC_URL='https://other.example", '1.2.3.999']) {
      const mine = settings();
      mine.orchestration.at = name;
      writeFileSync(join(dir(), 'settings.json'), `${JSON.stringify(mine, null, 2)}\n`);
      onHost(bin, ['python3', PYTHON({ fits: false })]);
      expect(await command('up')).toBe(1);
      expect(err).toContain('this step failed: Looking at what the orchestration part needs\n');
      expect(env(), name).not.toContain('BOARD_URL');
      expect(env(), name).not.toContain('other.example');
      expect(env(), name).not.toContain('999');
      onHost(bin);
      expect(await command('up'), err).toBe(0);
      expect(env()).not.toContain('other.example');
      expect(env()).toContain(BOARD);
    }
  });

  it('asks nothing of a machine whose server never had it', async () => {
    expect(await command('up', ...ME), err).toBe(0);
    answers(['ps --all --format json', { out: '[]' }], ['cat .*/backup\\.json', { out: '{}' }]);
    expect(await command('status'), err).toBe(1); // nothing runs
    expect(out).not.toContain('orchestration');
    expect(await command('down'), err).toBe(0);
    expect(existsSync(join(bin, 'host.log'))).toBe(false);
    expect(tailscaleCalls(bin)).toEqual([]);
    expect(existsSync(part())).toBe(false);
  });

  it('stops before anything is made when this machine cannot run it', async () => {
    const refused = async (says: RegExp, ...args: string[]) => {
      expect(await command('up', ...(args.length ? args : WITH))).toBe(1);
      expect(err).toMatch(says);
      expect(out).not.toContain('PRIVATE KEY');
      expect(existsSync(join(dir(), 'secrets.json'))).toBe(false);
    };
    await refused(/Give the server a domain/, ...ME, '--with', 'orchestration');
    await refused(/Give the server another one with --port/, ...WITH, '--port', '8766');
    onHost(bin, ['python3', PYTHON({ fits: false })]);
    await refused(/Python 3\.12 or newer/);
    onHost(bin, ['python3', PYTHON({ root: true })]);
    await refused(/not as root/);
    onHost(bin, [
      'systemctl --user show-environment',
      { code: 1, err: 'Failed to connect to bus' },
    ]);
    await refused(/Failed to connect to bus[\s\S]*with ssh/);
    const idle: [string, { out: string }] = ['systemctl --user is-active', { out: 'inactive\n' }];
    for (const port of [8766, 8765]) {
      onHost(bin, ['python3', PYTHON({ taken: [port] })], idle);
      await refused(new RegExp(`Another program has port ${port}`));
    }
    onHost(bin);
    onNet(bin, { 'serve status --json': { out: SERVED('http://127.0.0.1:3000', 8448) } });
    await refused(/Port 8448 of .* leads to http:\/\/127\.0\.0\.1:3000 already/);
    // Also when it leads to the port that this one will have: another program put it there.
    onNet(bin, { 'serve status --json': { out: SERVED('http://127.0.0.1:8766', 8446) } });
    await refused(/Port 8446 of .* leads to http:\/\/127\.0\.0\.1:8766 already/);
    onNet(bin, { 'debug prefs': { out: '{"WantRunning":true}' } });
    await refused(/sudo tailscale set --operator=\$USER/);
    around.platform = 'darwin';
    onNet(bin);
    await refused(/runs on Linux only/);
    expect(hostCalls(bin)).toEqual([]);
    expect(existsSync(part())).toBe(false);
  });

  it('refuses flags that do not fit together', async () => {
    const wrong = async (says: string, ...args: string[]) => {
      expect(await command('up', ...ME, ...args), args.join(' ')).toBe(2);
      expect(err).toContain(says);
    };
    await wrong('take one word: orchestration', '--with', 'more');
    await wrong('not both', '--with', 'orchestration', '--without', 'orchestration');
    await wrong('need --with orchestration', '--owner', 'ana@acme.test');
    await wrong('--owner is one login', '--with', 'orchestration', '--owner', 'a@b.test,c@d.test');
  });

  it('is for the first admin, also when their email was wrong in a run that failed', async () => {
    answers(['pull --quiet', { code: 1, err: 'no route to host' }]);
    expect(await command('up', ...WITH, '--email', 'typo@acme.test')).toBe(1);
    expect(settings().orchestration.owner).toBe('typo@acme.test');
    answers(['^create ', { out: 'made-id\n' }]);
    expect(await command('up', '--email', 'boss@acme.test'), err).toBe(0);
    expect(text(unit())).toContain('Environment="PULSE_LOGINS=boss@acme.test"\n');
    expect(text(unit())).not.toContain('typo');
  });

  it('goes back to the one that ran when the new one does not answer', async () => {
    const well = around.answers;
    const broken = async (url: string) => !url.endsWith(':8766/');
    onHost(bin, ['journalctl', { out: 'its last words\n' }]);
    // The first one of all has nothing to go back to, also not on the next try.
    around.answers = broken;
    for (const args of [WITH, []]) {
      hostCalls(bin);
      expect(await command('up', ...args)).toBe(1);
      expect(err).toContain('It does not answer. Its last lines:\nits last words');
      expect(hostCalls(bin).at(-1)).toBe(STOPS[0]);
    }
    around.answers = well;
    expect(await command('up'), err).toBe(0);
    const units = () =>
      [APP, ...readdirSync(join(unit(), '..')).sort()].map((one) => text(unit(one)));
    const before = units();
    const [code = ''] = readdirSync(part('code'));
    hostCalls(bin);
    around.answers = async (url) => (await broken(url)) || text(unit()) === before[0];
    expect(await command('up')).toBe(1);
    expect(err).toContain(
      'The one that ran before is started again. Its last lines:\nits last words',
    );
    expect(units()).toEqual(before);
    expect(existsSync(part('code', code))).toBe(true);
    expect(hostCalls(bin).slice(-4)).toEqual([
      'systemctl --user daemon-reload',
      `systemctl --user restart ${SHARE}`,
      `systemctl --user restart ${APP}`,
      `systemctl --user restart ${TIMER} ${NIGHTLY}`,
    ]);
    // systemd may refuse the new one while the old one goes on: that is not the new one's answer.
    around.answers = well;
    const refuses = { code: 1, err: 'it has a bad unit file setting.\n' };
    onHost(bin, [`systemctl --user restart ${APP}`, refuses], ['journalctl', { out: 'its words' }]);
    expect(await command('up', '--owner', 'ana@acme.test')).toBe(1);
    expect(err).toContain(
      'The one that ran before does not answer either. Its last lines:\nit has a bad unit file setting.\nits words',
    );
    expect(units()).toEqual(before);
  });

  it('does not keep One Brain from starting, whatever is wrong with it', async () => {
    const PUBLIC = [...ME, '--domain', 'brain.acme.test'];
    const net = (answers = {}) => onNet(bin, answers, { keeps: true });
    const ON = { 8446: 'http://127.0.0.1:8766', 8448: 'http://127.0.0.1:8766' };
    const create: [string, Answer] = ['^create ', { out: 'made-id\n' }];
    net();
    expect(await command('up', ...PUBLIC), err).toBe(0);
    calls();
    expect(await command('up'), err).toBe(0);
    const alone = calls(); // the steps of a server that has no such part
    expect(await command('up', '--with', 'orchestration'), err).toBe(0);
    expect(leads(bin)).toEqual(ON);
    const stopped = { out: JSON.stringify({ BackendState: 'Stopped' }) };
    const wrong: [string, () => void, RegExp][] = [
      [
        'Looking at what the orchestration part needs',
        () => net({ 'status --json': stopped }),
        /Tailscale does not run on this machine/,
      ],
      [
        'Looking at what the orchestration part needs',
        () => onHost(bin, ['systemctl', { code: 1, err: 'Failed to connect to bus' }]),
        /systemd does not answer this user: Failed to connect to bus/,
      ],
      [
        `Getting ghcr.io/ken-technology/onebrain-orchestration:${VERSION}`,
        () =>
          answers(
            create,
            ['^image inspect .*orchestration', { code: 1 }],
            ['^pull .*orchestration', { code: 1, err: 'manifest unknown' }],
          ),
        /There are no images of version/,
      ],
      [
        'Starting the orchestration part',
        () => onHost(bin, [`systemctl --user is-active ${APP}`, { out: 'failed\n', code: 3 }]),
        /It does not answer\./,
      ],
    ];
    for (const [step, breaks, says] of wrong) {
      expect(await command('down'), err).toBe(0);
      breaks();
      calls();
      expect(await command('up'), step).toBe(1);
      expect(calls().slice(0, alone.length), step).toEqual(alone);
      expect(out).toContain(`One Brain ${VERSION} runs at https://brain.acme.test.`);
      expect(err).toContain(`this step failed: ${step}\n`);
      expect(err).toMatch(says);
      expect(err).toContain(
        'One Brain itself is up at https://brain.acme.test. Once that is mended, this tries the orchestration part again: npx @useonebrain/cli server up\n',
      );
      expect(err).toContain(`\nhttps://${BOX}:8446 is not on your tailnet until then.`);
      expect(leads(bin), step).toEqual({});
      net();
      onHost(bin);
      answers(create);
      expect(await command('up'), err).toBe(0);
      expect(leads(bin), step).toEqual(ON);
    }
    // The same while the version before still runs and answers: its address stays with it.
    net({ 'status --json': stopped });
    expect(await command('up')).toBe(1);
    expect(out).toContain('runs at https://brain.acme.test.');
    expect(err).toContain(`\nhttps://${BOX}:8446 leads to the orchestration part on your tailnet.`);
    expect(leads(bin)).toEqual(ON);
    // What the flags say does not fit together: neither could run, so nothing changes.
    net();
    calls();
    expect(await command('up', '--domain', BOX, '--port', '8766')).toBe(1);
    expect(err).toContain('Give the server another one with --port.');
    expect(calls().filter((call) => /^(up|down|stop) /.test(call))).toEqual([]);
    // Nor as a server of this machine alone, whose API would have that port itself.
    expect(await command('up', '--domain', '', '--port', '8766')).toBe(1);
    expect(err).toContain('Give the server another one with --port.');
    expect(calls().filter((call) => /^(up|down|stop|run) /.test(call))).toEqual([]);
    expect(settings().domain).toBe('brain.acme.test');
  }, 600_000); // some twenty commands, on a machine that may be busy

  it('adds nothing to a server that has no image of it, and changes nothing then', async () => {
    const image = `ghcr.io/ken-technology/onebrain-orchestration:${VERSION}`;
    const create: [string, Answer] = ['^create ', { out: 'made-id\n' }];
    const none: [string, Answer] = ['^image inspect .*orchestration', { code: 1 }];
    const adds = ['--domain', BOX, '--with', 'orchestration'];
    onNet(bin, {}, { keeps: true });
    expect(await command('up', ...ME), err).toBe(0);
    const before = contents();
    /** What a run asked Docker to change or to start. Its looks, and the pull of the image, are none. */
    const changed = () =>
      calls().filter((call) => /^(up|down|stop|restart|run|exec|create|cp|rm) /.test(call));
    for (const [says, why] of [
      [
        'manifest unknown', // a server from before it
        `There are no images of version ${VERSION}. \`npm view @useonebrain/cli versions\` lists the versions there are. The images of a new one follow it within the hour.`,
      ],
      [
        'no route to host', // the registry does not answer
        'no route to host\nThe images did not arrive. This machine has to reach ghcr.io and pkg-containers.githubusercontent.com over HTTPS: check its network, its DNS and any proxy, then run this again.',
      ],
      [
        'denied', // its image is private, unlike the server's
        'The image of the board is private, and GitHub refused it. Sign in with a GitHub user who may read it and a token with read:packages, then run this again:\n  docker login ghcr.io --username <github user> --password-stdin < token.txt',
      ],
    ]) {
      answers(none, ['^pull .*orchestration', { code: 1, err: `${says}\n` }]);
      calls();
      expect(await command('up', ...adds), says).toBe(1);
      expect(err).toBe(
        `error: this step failed: Getting ${image}\n${why}\n\nNothing was changed. When this server's version is from before the orchestration part, add --version <x.y.z> with a newer one: the same run then updates the server.\n`,
      );
      expect(out).not.toContain('Writing the server');
      expect(changed(), says).toEqual([]);
      expect(contents(), says).toEqual(before);
      expect(hostCalls(bin), says).toEqual([]);
      expect(existsSync(part()), says).toBe(false);
      expect(leads(bin), says).toEqual({});
    }
    // An image of their own registry has its name, whatever the version: no other one helps.
    answers(['^image inspect .*board', { code: 1 }], ['^pull .*board', { code: 1, err: 'gone\n' }]);
    const own = ['--orchestration-image', 'registry.acme.test/board:1'];
    expect(await command('up', ...adds, ...own)).toBe(1);
    expect(err).toMatch(/^error: this step failed: Getting registry\.acme\.test\/board:1\n/);
    expect(err).toMatch(/\n\nNothing was changed\.\n$/);
    expect(contents()).toEqual(before);
    // What the run took off the tailnet before it looked is a change, and it does not say otherwise.
    const left = { 8446: 'http://127.0.0.1:8766' };
    leads(bin, left);
    noted(dir(), left);
    answers(none, ['^pull .*orchestration', { code: 1, err: 'manifest unknown\n' }]);
    expect(await command('up', ...adds)).toBe(1);
    expect(out).toContain(`  Took https://${BOX}:8446 off it.\n`);
    expect(err).toContain('\n\nNothing else was changed. When this server');
    expect(leads(bin)).toEqual({});
    // A note of an address that the tailnet no longer has: the run takes nothing off it, and the note
    // goes. That is a change of this run too, which says so, and not that it changed nothing.
    const note = join(dir(), 'tailnet.json');
    noted(dir(), left);
    expect(await command('up', ...adds)).toBe(1);
    expect(out).not.toContain('Took ');
    expect(existsSync(note)).toBe(false);
    expect(out).toContain(
      `  What ${note} said of addresses that your tailnet has no more is deleted.\n`,
    );
    expect(err).toContain('\n\nNothing else was changed. When this server');
    // The next run finds no note, deletes nothing, and says that nothing was changed.
    expect(await command('up', ...adds)).toBe(1);
    expect(out).not.toContain(' is deleted.');
    expect(err).toContain('\n\nNothing was changed. When this server');
    // The server is as it was: a later run ends well, and knows of no part.
    answers();
    expect(await command('up'), err).toBe(0);
    expect(out).not.toContain('orchestration');
    expect(settings().orchestration).toBeUndefined();
    // With the image there, the run that adds the part gets it before it writes anything, and once.
    answers(create, ['^image inspect .*orchestration', { code: 1, once: true }]);
    calls();
    expect(await command('up', ...adds), err).toBe(0);
    const steps = out.split('\n');
    const places = [
      'Looking at what the orchestration part needs',
      `Getting ${image}`,
      `Writing the server's files to ${dir()}`,
    ].map((line) => steps.indexOf(line));
    expect(places, out).not.toContain(-1);
    expect(places).toEqual([...places].sort((a, b) => a - b));
    expect(steps.filter((line) => line === `Getting ${image}`)).toHaveLength(1);
    const made = calls();
    expect(made.indexOf(`pull --quiet ${image}`)).toBeGreaterThan(-1);
    expect(made.indexOf(`pull --quiet ${image}`)).toBeLessThan(
      made.indexOf('pull --quiet --policy missing'),
    );
    expect(leads(bin)).toMatchObject({ 8446: 'http://127.0.0.1:8766' });
    // A server that has the part gets the image in the part's own turn, as before: after the server.
    expect(await command('up'), err).toBe(0);
    const later = out.split('\n');
    expect(later.indexOf(`Getting ${image}`)).toBeGreaterThan(
      later.indexOf(`One Brain ${VERSION} runs at https://${BOX}.`),
    );
  }, 600_000);

  it('gives the admin their links before it says that the part does not answer', async () => {
    const well = around.answers;
    around.answers = async (url) => !url.endsWith(':8766/');
    expect(await command('up', ...WITH)).toBe(1);
    const places = [
      `One Brain ${VERSION} runs at https://${BOX}.`,
      `Backups go to ${join(dir(), 'backups')}`,
      'Connect your own machine.',
      'Open the admin page, once',
      'Starting the orchestration part',
    ].map((line) => out.indexOf(line));
    expect(places, out).not.toContain(-1);
    expect(places).toEqual([...places].sort((a, b) => a - b));
    expect(err).toContain('this step failed: Starting the orchestration part\nIt does not answer.');
    expect(settings().ready).toBe(true);
    around.answers = well;
    expect(await command('up'), err).toBe(0);
    expect(out).toContain(`The orchestration part is at https://${BOX}:8446, for boss@acme.test`);
  });

  it('has its settings follow the name of the machine, and names an address that it left', async () => {
    const NEW = 'desk.example-net.ts.net';
    const renamed = { 'status --json': NAMED(NEW) };
    onNet(bin, {}, { keeps: true });
    expect(
      await command('up', ...ME, '--domain', 'brain.acme.test', '--with', 'orchestration'),
    ).toBe(0);
    // The file is its owner's: what they wrote there stays, around the one address.
    const mine = `${text(part('settings.toml'))}\n[people]\nana = "ana@acme.test"\n`;
    writeFileSync(part('settings.toml'), mine);
    onNet(bin, renamed, { keeps: true });
    expect(await command('up'), err).toBe(0);
    expect(text(unit())).toContain(`Environment="PULSE_ORIGINS=https://${NEW}:8446"\n`);
    expect(mine).toContain(`tailnet = "https://${BOX}:8446"\n`);
    expect(text(part('settings.toml'))).toBe(mine.replace(BOX, NEW));
    expect(out).not.toContain('settings.toml');
    expect(readdirSync(part()).sort()).toEqual([
      'brain',
      'brain-keys.json',
      'code',
      'data',
      'settings.toml',
    ]);
    // An address under a name that no run gave it is not changed, and the run says where it is.
    const theirs = mine.replace(BOX, 'lab.example-net.ts.net');
    writeFileSync(part('settings.toml'), theirs);
    expect(await command('up'), err).toBe(0);
    expect(text(part('settings.toml'))).toBe(theirs);
    expect(out).toContain(
      `${part('settings.toml')} names https://lab.example-net.ts.net:8446, and the orchestration part is at https://${NEW}:8446 now. The file is yours: change the address there, then run: systemctl --user restart ${APP}\n`,
    );
    // Nor the address of its pages, which no run writes: one that a person wrote under the old name is
    // named too, with where the pages are now. One under today's name is as it should be.
    const pages = `${mine.replace(BOX, NEW)}pages = "https://${BOX}:8448"\nmore = "https://${NEW}:8448"\n`;
    writeFileSync(part('settings.toml'), pages);
    expect(await command('up'), err).toBe(0);
    expect(text(part('settings.toml'))).toBe(pages);
    expect(out).toContain(
      `${part('settings.toml')} names https://${BOX}:8448, and the orchestration part is at https://${NEW}:8446 now, with its pages at https://${NEW}:8448. The file is yours: change the address there, then run: systemctl --user restart ${APP}\n`,
    );
  });

  it.each([
    ['the end of a line', 'box\nExecStartPre=/bin/false\n.example-net.ts.net'],
    ['a quote', 'bo"x.example-net.ts.net'],
    ['what stands for a match in a text put in its place', 'bo$&x.example-net.ts.net'],
    ['a backslash', 'bo\\x.example-net.ts.net'],
    ['what systemd reads as its own', 'bo%hx.example-net.ts.net'],
  ])(
    'refuses a name of this machine that is no DNS name, before anything is written: %s',
    async (_, name) => {
      onNet(bin, { 'status --json': NAMED(name) });
      const PUBLIC = [...ME, '--domain', 'brain.acme.test', '--with', 'orchestration'];
      expect(await command('up', ...PUBLIC)).toBe(1);
      expect(err).toContain(
        `Tailscale gives this machine the name ${JSON.stringify(name)} on your tailnet, which is no DNS name: the orchestration part is not set up under it.`,
      );
      expect(hostCalls(bin)).toEqual([]);
      expect(tailscaleCalls(bin).filter((call) => call.startsWith('serve --'))).toEqual([]);
      expect(existsSync(part())).toBe(false);
      expect(existsSync(unit())).toBe(false);
      expect(existsSync(join(dir(), 'secrets.json'))).toBe(false);
      // Nor for a server that has the part already, whose machine is given such a name later.
      onNet(bin);
      expect(await command('up', ...PUBLIC), err).toBe(0);
      const before = [text(unit()), text(part('settings.toml'))];
      onNet(bin, { 'status --json': NAMED(name) });
      hostCalls(bin);
      expect(await command('up')).toBe(1);
      expect(err).toContain('which is no DNS name: the orchestration part is not set up under it.');
      expect(hostCalls(bin)).toEqual([]);
      expect([text(unit()), text(part('settings.toml'))]).toEqual(before);
    },
  );

  it('keeps its port also from a server whose settings forgot it', async () => {
    expect(await command('up', ...WITH), err).toBe(0);
    // A hand in settings.json: the server does not name the part, and its units are on this machine.
    const { orchestration: _, ...others } = settings();
    const forgot = `${JSON.stringify(others, null, 2)}\n`;
    const refused = async () => {
      writeFileSync(join(dir(), 'settings.json'), forgot);
      calls();
      expect(await command('up', '--port', '8766')).toBe(1);
      expect(err).toContain(
        'error: The orchestration part is on this machine, though the settings of this server do not name it, and has port 8766 of this machine. Give the server another one with --port. Or take the part off in the same run: --without orchestration\n',
      );
      expect(calls().filter((call) => /^(up|down|stop|run|pull) /.test(call))).toEqual([]);
      expect(text(join(dir(), 'settings.json'))).toBe(forgot);
    };
    await refused();
    // The same with its socket alone, and with no file of it while systemd still has its port.
    rmSync(unit());
    await refused();
    // The command that the sentence names takes off what is left of it: systemd lets go of the port,
    // by the socket's name as its unit has no file, and only then is the server given it.
    onNet(bin, {}, { among: true });
    const MIGRATE = 'run --rm --no-deps --no-TTY migrate';
    const takesOff = async (...more: string[]) => {
      writeFileSync(join(dir(), 'settings.json'), forgot);
      calls();
      expect(await command('up', '--without', 'orchestration', ...more), err).toBe(0);
      const made = calls();
      // The web terminal's too, which systemd alone knows of here.
      const all = STARTS.replace(` ${SOCKET}`, ` ${TERM_SOCKET} ${TERM} ${SOCKET}`);
      const names = all.split(' ').map((name) => `stop ${name}`);
      const stops = [...names, 'daemon-reload'].map((call) => `systemctl --user ${call}`);
      expect(made.filter((call) => /^systemctl --user (stop|disable|daemon)/.test(call))).toEqual(
        stops,
      );
      expect(existsSync(unit(SOCKET))).toBe(false);
      return made.indexOf(stops[0] as string) - made.indexOf(MIGRATE);
    };
    expect(await takesOff('--port', '8766')).toBeLessThan(0);
    expect(settings().port).toBe(8766);
    rmSync(join(home, '.config'), { recursive: true });
    await refused();
    // Also in a run that gives the server no other port: systemd does not go on having this one.
    await takesOff();
    await refused();
    // Nothing of it is here: the port is the server's to take.
    onHost(bin, ['systemctl --user is-active', { out: 'inactive\n', code: 3 }]);
    writeFileSync(join(dir(), 'settings.json'), forgot);
    expect(await command('up', '--port', '8766'), err).toBe(0);
    expect(settings().port).toBe(8766);
  });

  it('is in what status says, and down stops it', async () => {
    onNet(bin, {}, { keeps: true }); // status names its address while the tailnet serves it
    expect(await command('up', ...WITH), err).toBe(0);
    hostCalls(bin);
    const services = ['postgres', 'api', 'worker', 'backup', 'caddy'];
    const well = services.map((Service) => ({ Service, State: 'running' }));
    answers(
      ['ps --all --format json', { out: JSON.stringify(well) }],
      ['cat .*/backup\\.json', { out: '{}' }],
    );
    expect(await command('status'), out).toBe(0);
    expect(out).toContain(`  orchestration  running at https://${BOX}:8446\n`);
    onHost(bin, ['systemctl --user is-active', { out: 'failed\n', code: 3 }]);
    expect(await command('status')).toBe(1);
    expect(out).toContain('  orchestration  stopped');
    onHost(bin, ['systemctl --user is-active', { code: 1, err: 'No medium found' }]);
    expect(await command('status')).toBe(1);
    expect(out).toContain('  orchestration  not known: systemd does not answer this user');
    // Also when the settings do not know of it, as after `restore --back` to a server from before it.
    const { orchestration: _, ...others } = settings();
    writeFileSync(join(dir(), 'settings.json'), JSON.stringify(others));
    onHost(bin);
    expect(await command('status'), out).toBe(0);
    expect(out).toContain('  orchestration  running\n');
    expect(await command('down'), err).toBe(0);
    expect(hostCalls(bin)).toEqual(STOPS);
    expect(await command('up', '--without', 'orchestration'), err).toBe(0);
    expect(hostCalls(bin)).toEqual([...STOPS, 'systemctl --user daemon-reload']);
    expect(existsSync(unit())).toBe(false);
  });

  it('is started by hand after a restore, which says so', async () => {
    const old = ['--dir', join(home, 'old'), '--recovery-key-file', 'old.pem'];
    expect(await command('up', ...WITH, ...old), err).toBe(0);
    // A server in a folder of its own has its keys in a file of its own, which the unit names.
    const [keys, ...more] = readdirSync(part()).filter((name) => name.startsWith('brain-keys'));
    expect(keys).toMatch(/^brain-keys-[0-9a-f]{16}\.json$/);
    expect(more).toEqual([]);
    expect(statSync(part(keys as string)).mode & 0o777).toBe(0o600);
    expect(text(unit())).toContain(`Environment="PULSE_BRAIN_KEYS=${part(keys as string)}"\n`);
    writeFileSync(join(from, 'onebrain-recovery.json'), sealed());
    give({ key: join(home, 'old.pem') });
    expect(await run(), err).toBe(0);
    expect(out).toContain('The orchestration part is not in the backups.');
  });
});
