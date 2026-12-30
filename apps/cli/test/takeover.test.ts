// The switch from the script onebrain-capture (DEV-32571), with its state as the script itself writes it
// (State.put, Run.queue and Run.capture in bin/onebrain-capture): every session goes on where the script
// stopped, none goes twice, and nothing goes that it left out or that is from before its time.
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Client, HOUR, later, machine, stopTeams, team } from './support/team-machine.ts';

const script = vi.hoisted(() => ({ runs: false }));
vi.mock('../src/capture/from-script.ts', async (original) => ({
  ...(await original<typeof import('../src/capture/from-script.ts')>()),
  scriptRuns: () => script.runs, // the one of this machine is not asked
}));

afterAll(stopTeams);
beforeEach(() => {
  script.runs = false;
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now(), shouldAdvanceTime: true });
});
afterEach(() => {
  vi.useRealTimers();
});

const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
const SCHEMA = `
create table if not exists files (
  path text primary key,
  dev integer, ino integer,
  head text,
  tool text, ref text,
  person integer, started text,
  sent integer not null default 0,
  tail text,
  size integer,
  seen_size integer, seen_at real,
  sources integer not null default 0,
  fails integer not null default 0, retry_at real not null default 0,
  updated real
);
create index if not exists files_ref on files (ref);
create table if not exists meta (key text primary key, value text);
`;
const sha1 = (bytes: Uint8Array) => createHash('sha1').update(bytes).digest('hex');

type Team = Awaited<ReturnType<typeof team>>;
type Machine = ReturnType<typeof machine>;

/** The script on a machine, as its installer sets it up. `settings`: more lines of capture.env. */
function scriptOn(m: Machine, { url }: Team, settings: Record<string, string> = {}) {
  const all = { URL: url, SCOPE: 'person', QUIET: '600', ...settings };
  m.put(
    join(m.home, '.config/onebrain-capture/capture.env'),
    Object.entries(all)
      .map(([name, value]) => `ONEBRAIN_CAPTURE_${name}=${value}\n`)
      .join(''),
  );
  m.put(
    join(m.home, '.local/bin/onebrain-capture'),
    '        self.workspace = env.get("ONEBRAIN_CAPTURE_WORKSPACE", "kenso")\n',
  );
  const file = join(m.home, '.local/state/onebrain-capture/state.db');
  mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(SCHEMA);
  const since = db.prepare("insert or ignore into meta (key, value) values ('live_since', ?)");
  since.run(String(Date.now() / 1_000)); // its first run
  /** Sets fields of a file's row, making the row first when there is none. */
  const put = (client: Client, path: string, fields: Record<string, string | number | null>) => {
    const id = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/.exec(
      path.split('/').at(-1) ?? '',
    )?.[0];
    const [tool, name] = client === 'codex' ? ['codex', 'codex'] : ['claude', 'claude-code'];
    const real = realpathSync(path);
    db.prepare('insert or ignore into files (path, tool, ref) values (?, ?, ?)').run(
      ...[real, tool, `${name}:${id}`],
    );
    const set = { ...fields, updated: Date.now() / 1_000 };
    db.prepare(
      `update files set ${Object.keys(set)
        .map((one) => `${one} = ?`)
        .join(', ')} where path = ?`,
    ).run(...Object.values(set), real);
  };
  return {
    end: () => db.close(),
    /** It saw a file that was not quiet yet. */
    saw: (client: Client, path: string) =>
      put(client, path, { seen_size: statSync(path).size, seen_at: Date.now() / 1_000 }),
    /** Nobody drove it, so it is not looked at again. */
    skipped: (client: Client, path: string) =>
      put(client, path, { person: 0, started: new Date().toISOString() }),
    /** A pass over a file: the server took all of it, or `sent` bytes. */
    sent: (client: Client, path: string, sent = statSync(path).size) => {
      const { dev, ino, size } = statSync(path);
      const bytes = readFileSync(path);
      put(client, path, { person: 1, started: new Date().toISOString() });
      put(client, path, {
        dev,
        ino,
        head: sha1(bytes.subarray(0, bytes.indexOf('\n') + 1).subarray(0, 4096)),
        sent,
        tail: sha1(bytes.subarray(Math.max(0, sent - 256), sent)),
        sources: 1,
      });
      if (sent === size) {
        put(client, path, { size, fails: 0, retry_at: 0, seen_size: null, seen_at: null });
      } else put(client, path, { fails: 1, retry_at: Date.now() / 1_000 + 1_200 });
    },
  };
}

/** Both ways to switch. Each answers what it said. */
const SWITCHES: [string, (m: Machine, a: Team) => Promise<string>][] = [
  ['onebrain connect', (m, a) => m.connect(a.link())],
  [
    'onebrain capture on, with a key of the environment',
    (m, a) => {
      a.good.set('ob_env', 'person-1');
      Object.assign(m.env, { ONEBRAIN_URL: a.url, ONEBRAIN_API_KEY: 'ob_env' });
      return m.captureOn();
    },
  ],
];

describe.each(SWITCHES)('the switch from the script with %s', (_how, turnOn) => {
  it('goes on with every session where the script stopped, and with none twice', async () => {
    const [a, m] = [await team(), machine()];
    m.say('claude-code', '9', 'from before its time');
    m.say('codex', '9', 'from before its time, codex');
    later(HOUR);
    const its = scriptOn(m, a);
    // Sent to the end, and one of which the server had refused the rest.
    its.sent('claude-code', m.say('claude-code', '1', 'sent, 1'));
    const { size } = statSync(m.say('claude-code', '2', 'sent, 2'));
    its.sent('claude-code', m.say('claude-code', '2', 'refused, 2'), size);
    // Codex archives one of which an end was not sent.
    const open = m.say('codex', '3', 'sent, 3');
    its.sent('codex', open);
    m.say('codex', '3', 'the end, 3');
    const archived = open.replace(/sessions\/.*\//, 'archived_sessions/');
    mkdirSync(dirname(archived), { recursive: true });
    renameSync(open, archived);
    // Seen while it was not quiet, and not seen at all.
    its.saw('claude-code', m.say('claude-code', '4', 'seen, 4'));
    m.say('claude-code', '5', 'not seen, 5');
    m.say('codex', '5', 'not seen, codex 5');
    // Another account goes on with a copy, and one that nobody goes on with stays there too.
    const first = m.say('claude-code', '6', 'sent, 6');
    its.sent('claude-code', first);
    const second = first.replace('.claude', '.claude-two');
    m.put(join(m.home, '.claude-two/settings.json'), '{}');
    mkdirSync(dirname(second), { recursive: true });
    copyFileSync(first, second);
    writeFileSync(second, m.lineOf('claude-code', 'in the copy, 6'), { flag: 'a' });
    its.end();
    later(HOUR);

    const said = await turnOn(m, a);
    expect(said).toContain('That holds for 2 sessions.\n'); // those from before its time
    expect(said).toContain(
      '7 sessions of the onebrain-capture script go on where it stopped: 6 of them had something left to send, which goes up now.\n',
    );
    await m.send(); // no hook ran yet
    const waited = [
      ...['refused, 2', 'the end, 3', 'seen, 4', 'not seen, 5', 'not seen, codex 5'],
      'in the copy, 6',
    ];
    expect(a.shared().sort()).toEqual(waited.sort());

    a.got.length = 0;
    const next = ['1', '2', '4', '5', '9'].map((name) => ['claude-code', name] as const);
    for (const [client, name] of [...next, ['codex', '5'], ['codex', '9']] as const) {
      await m.tell(client, name, `on, ${client} ${name}`);
    }
    writeFileSync(archived, m.lineOf('codex', 'on, archived'), { flag: 'a' });
    await m.hook('codex', '3', 'SessionEnd', { transcript_path: archived });
    await m.send();
    expect(a.shared().sort()).toEqual(
      [
        ...next.map(([client, name]) => `on, ${client} ${name}`),
        ...['on, codex 5', 'on, codex 9', 'on, archived'],
      ].sort(),
    );
    expect(a.own()).toEqual([]);
  });

  it('leaves out what the script did: by its folder, and what nobody drove', async () => {
    const [a, m] = [await team(), machine()];
    const secret = join(m.home, 'client');
    mkdirSync(secret);
    const its = scriptOn(m, a, { EXCLUDE_DIRS: secret });
    const inSecret = (words: string) =>
      `${JSON.stringify({ type: 'user', cwd: secret, message: { content: `<<${words}>>` } })}\n`;
    m.put(m.pathOf('claude-code', '1'), inSecret('of the client'));
    const run = (words: string) =>
      `${JSON.stringify({ type: 'user', cwd: m.home, entrypoint: 'sdk-cli', message: { content: `<<${words}>>` } })}\n`;
    m.put(m.pathOf('claude-code', '2'), run('a run'));
    its.skipped('claude-code', m.pathOf('claude-code', '2'));
    m.put(m.pathOf('claude-code', '3'), run('a run it had not seen'));
    // One that Codex archived since: the script's own word on it still counts.
    const open = m.say('codex', '4', 'a run, by the script');
    its.skipped('codex', open);
    const archived = open.replace(/sessions\/.*\//, 'archived_sessions/');
    mkdirSync(dirname(archived), { recursive: true });
    renameSync(open, archived);
    its.end();

    const said = await turnOn(m, a);
    expect(said).toContain('That holds for 1 session.\n'); // of the client's
    expect(said).not.toContain('of the onebrain-capture script go');
    await m.hook('claude-code', '1', 'SessionEnd', { cwd: secret });
    for (const name of ['2', '3']) await m.hook('claude-code', name);
    await m.send();
    writeFileSync(m.pathOf('claude-code', '1'), inSecret('and more'), { flag: 'a' });
    await m.hook('claude-code', '1', 'SessionEnd', { cwd: secret });
    await m.send();
    expect(a.got).toEqual([]);
  });

  it.each([
    ['PRIVATE', '1'],
    ['FOLDER', 'pentest'],
  ])('shows no session to more people than the script did: %s=%s', async (name, value) => {
    const [a, m] = [await team(), machine()];
    const its = scriptOn(m, a, { [name]: value });
    its.sent('claude-code', m.say('claude-code', '1', 'sent'));
    m.say('claude-code', '1', 'left');
    m.say('claude-code', '2', 'not seen');
    its.end();
    later(HOUR);
    await turnOn(m, a);
    await m.send();
    await m.tell('claude-code', '1', 'and more');
    expect(a.own().sort()).toEqual(['and more', 'left', 'not seen']);
    expect(a.shared()).toEqual([]);
  });

  it('gives a team nothing that the script sent to another one, and says so', async () => {
    const [a, m] = [await team(), machine()];
    const its = scriptOn(m, a, { WORKSPACE: 'acme' });
    its.sent('claude-code', m.say('claude-code', '1', 'to acme'));
    m.say('claude-code', '1', 'for acme');
    its.end();
    const said = await turnOn(m, a);
    expect(said).toContain('The onebrain-capture script sent to ');
    expect(said).toContain(', workspace acme: nothing from its time goes from here.');
    await m.tell('claude-code', '1', 'on');
    expect(a.all()).toEqual(['on']);
  });

  it('gives a team nothing either when nobody can tell where the script sent', async () => {
    const [a, m] = [await team(), machine()];
    const its = scriptOn(m, a);
    its.sent('claude-code', m.say('claude-code', '1', 'sent'));
    m.say('claude-code', '1', 'left');
    its.end();
    rmSync(join(m.home, '.local/bin/onebrain-capture'));
    expect(await turnOn(m, a)).toContain(
      ', workspace unknown: nothing from its time goes from here.',
    );
    await m.tell('claude-code', '1', 'on');
    expect(a.all()).toEqual(['on']);
  });
});

it('begins only once the script is stopped: what is said until then is still its', async () => {
  const [a, m] = [await team(), machine()];
  m.say('claude-code', '9', 'from before its time');
  later(HOUR);
  const its = scriptOn(m, a);
  script.runs = true;
  expect(await m.connect(a.link())).toContain('Sessions are not captured yet.');
  its.sent('claude-code', m.say('claude-code', '1', 'sent'));
  m.say('claude-code', '1', 'left');
  its.end();
  later(HOUR);
  script.runs = false;
  const said = await m.connect();
  expect(said).toContain('That holds for 1 session.\n');
  expect(said).toContain('1 session of the onebrain-capture script goes on where it stopped');
  await m.send();
  expect(a.shared()).toEqual(['left']);
});

it('takes over once: another connect sends nothing again, but what the script sent since', async () => {
  const [a, m] = [await team(), machine()];
  const its = scriptOn(m, a);
  its.sent('claude-code', m.say('claude-code', '1', 'sent'));
  m.say('claude-code', '2', 'left');
  later(HOUR);
  await m.connect(a.link());
  // By the clock of the test, as the script's rows are.
  const now = Date.now() / 1_000;
  utimesSync(join(m.home, '.config/onebrain/script-adopted.json'), now, now);
  await m.send();
  await m.disconnect();
  m.say('claude-code', '2', 'elsewhere');
  expect(await m.connect(a.link())).not.toContain('of the onebrain-capture script');
  await m.tell('claude-code', '2', 'back');
  expect(a.all()).toEqual(['left', 'back']);

  // It ran once more, as after onebrain capture off.
  await m.disconnect();
  its.sent('claude-code', m.say('claude-code', '3', 'by the script'));
  its.end();
  m.say('claude-code', '3', 'left by it');
  later(HOUR);
  expect(await m.connect(a.link())).toContain('1 session of the onebrain-capture script goes on');
  await m.send();
  await m.tell('claude-code', '3', 'and more');
  expect(a.all()).toEqual(['left', 'back', 'left by it', 'and more']);
});

it('knows a session that rested long: what it says from then on goes, and nothing again', async () => {
  const [a, m] = [await team(), machine()];
  const its = scriptOn(m, a);
  const path = m.say('claude-code', '1', 'sent');
  const old = Date.now() / 1_000 - 60 * 24 * 3_600;
  utimesSync(path, old, old);
  its.sent('claude-code', path);
  its.end();
  await m.connect(a.link());
  await m.tell('claude-code', '1', 'after 60 days');
  expect(a.shared()).toEqual(['after 60 days']);
});
