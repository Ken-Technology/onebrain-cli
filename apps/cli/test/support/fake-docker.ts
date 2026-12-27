// A `docker` for the tests of `onebrain server` that only writes down how it was called. Volumes it does
// keep, in `volumes`: the lock's (server/lock.ts) as a file with its label, and the data's as a folder,
// in which the scripts of server/servers.ts really run. None of that is written down.

export const GB = 1024 ** 3;
export const PAGE = 'http://localhost:8787/admin/enter/page-secret';
export const CONNECT = 'http://localhost:8787/join#connect-secret';

// What it answers is in answers.json: a list of [pattern of the arguments, answer], first match wins.
// A script in the volume that is to fail does nothing then, unless it is `late`: Docker did it and
// failed to say so.
// `silent` is whether the server's Postgres would send nothing to the backup at that moment.
//
// One that hangs ends with whoever started it, when the test's folder is gone, and after 5 minutes: a
// test run that is killed takes nothing with it. Its parent is asked for first of all: a test kills it
// as soon as the call is written down.
export const FAKE = `#!${process.execPath}
const parent = process.ppid;
const { spawnSync } = require('node:child_process');
const { appendFileSync, existsSync, linkSync, mkdirSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const args = process.argv.slice(2);
const line = args.join(' ');
const answers = JSON.parse(readFileSync(__dirname + '/answers.json', 'utf8'));
const found = answers.find(([pattern]) => new RegExp(pattern).test(line));
const [, answer = {}] = found ?? [];
let spent = !answer.once;
const spend = () => {
  if (spent) return;
  spent = true;
  writeFileSync(__dirname + '/answers.json', JSON.stringify(answers.filter((one) => one !== found)));
};
const say = ({ out = '', err = '', code = 0 }) => {
  spend();
  process.stdout.write(out);
  process.stderr.write(err);
  process.exitCode = code;
};
const DATA = __dirname + '/volumes/onebrain_pgdata';
const name = args.at(-1);
const own = args[0] === 'volume' && /^onebrain_(run|pgdata)/.test(name);
if (answer.code && !answer.late && (own || args.includes('--network') || args[0] === 'image')) say(answer);
else if (own) {
  const volume = __dirname + '/volumes/' + name;
  const file = name === 'onebrain_pgdata' ? volume + '.label' : volume;
  mkdirSync(__dirname + '/volumes', { recursive: true });
  try {
    if (args[1] === 'inspect') process.stdout.write(readFileSync(file, 'utf8'));
    if (args[1] === 'rm') {
      rmSync(file);
      if (file !== volume) rmSync(volume, { recursive: true });
    }
    if (args[1] === 'create') {
      const whole = volume + '.' + process.pid;
      writeFileSync(whole, args[args.lastIndexOf('--label') + 1].replace(/^[^=]+=/, ''));
      if (file !== volume) mkdirSync(volume, { recursive: true });
      try {
        linkSync(whole, file); // the first one has the name, and the others get no error
      } catch {}
      rmSync(whole);
    }
  } catch {
    say({ err: 'Error response from daemon: get ' + name + ': no such volume\\n', code: 1 });
  }
} else if (args[0] === 'image') {
  // every image is here
} else if (args[0] === 'run' && args.includes('--network')) {
  const [script, ...rest] = args.slice(args.indexOf('-euc') + 1);
  const { status, stdout, stderr } = spawnSync('/bin/sh', ['-euc', script.replace(/^cd .*/, 'cd ' + DATA), ...rest], {
    encoding: 'utf8',
    env: { PATH: __dirname + '/tools:/usr/bin:/bin' },
  });
  say(answer.late ? answer : { out: stdout, err: stderr, code: status });
} else {
  const env = Object.keys(process.env).filter((name) => /^(COMPOSE_|ONEBRAIN_)/.test(name));
  const file = args[args.indexOf('--file') + 1];
  const silent = args.includes('--file') && /archive_command=false$/m.test(readFileSync(file, 'utf8'));
  spend(); // first: a test that waits for this call then puts other answers there
  appendFileSync(__dirname + '/calls.jsonl', JSON.stringify({ args, env, silent, pid: process.pid }) + '\\n');
  // What pgBackRest leaves in the volume, and Postgres once it has read the stream and stopped.
  const data = args.some((one) => one.startsWith('--set=')) && DATA + '/' + args[args.indexOf('-euc') + 2];
  if (data) {
    const given = (flag) => args.filter((one) => one.startsWith(flag)).map((one) => one.slice(flag.length));
    mkdirSync(data, { recursive: true });
    writeFileSync(data + '/PG_VERSION', '17');
    writeFileSync(data + '/control', "Database system identifier:           7\\nLatest checkpoint's TimeLineID:       2\\nTime of latest checkpoint:            Fri Dec 25 11:30:00 2026\\n");
    writeFileSync(data + '/postgresql.auto.conf', [
      ...given('--target=').map((time) => "recovery_target_time = '" + time + "'"),
      ...given('--target-action=').map((what) => "recovery_target_action = '" + what + "'"),
      ...given('--target-timeline=').map((line) => "recovery_target_timeline = '" + line + "'"),
      '',
    ].join('\\n'));
  }
  say(answer);
  if (answer.hangs) {
    const end = Date.now() + 300_000;
    const over = () => process.ppid !== parent || !existsSync(__filename) || Date.now() > end;
    setInterval(() => over() && process.exit(), 100);
  }
}
`;
/**
 * The `pg_controldata` of the Postgres image, for data that a test made: it prints the file `control`.
 */
export const CONTROL = '#!/bin/sh\ncat "$1/control"\n';
export type Answer = {
  out?: string;
  err?: string;
  code?: number;
  once?: true;
  late?: true;
  hangs?: boolean;
};
export const cap = (enabled: boolean, monthlyCapCents: number, capChosen = false): Answer => ({
  out: `${JSON.stringify({ enabled, monthlyCapCents, capChosen })}\n`,
});
export const WELL: [string, Answer][] = [
  ['^compose version', { out: '2.40.0\n' }],
  ['^info', { out: `${8 * GB} /var/lib/docker\n` }],
  ['bootstrap\\.ts', { out: '{"ownerPrincipalId":"admin-id"}\n' }],
  ['loop-setup\\.ts.*--on', cap(true, 500)],
  ['loop-setup\\.ts', cap(false, 500)],
  ['--kind=connect', { out: `${CONNECT}\n` }],
  ['--kind=page', { out: `${PAGE}\n` }],
];
