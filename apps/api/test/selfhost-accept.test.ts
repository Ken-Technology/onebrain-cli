// scripts/selfhost-accept.sh installs a server on another machine and kills it there, so what it must
// never do is touch a machine that holds something, or delete anything on one. Here `ssh` runs the
// command on this machine in a folder of the target's own, with a `docker` that only answers what the
// target holds, and both write down every call. The whole way, with real machines, is the script's
// own --local.
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const script = fileURLToPath(new URL('../../../scripts/selfhost-accept.sh', import.meta.url));
const repo = fileURLToPath(new URL('../../../', import.meta.url));
/** What a server prints and gives, which open it for whoever has them. */
const LINK = 'http://localhost:8787/join#SecretOfTheLink42';
const KEYS =
  '{"alice":"ob_Alice001_SecretOfAlice42abc","carol":"obw_SecretOfCarol42abcdefghijklmnop"}';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'onebrain-accept-test-'));
  mkdirSync(join(dir, 'bin'));
  command(
    'bin/ssh',
    `while [ "$1" != -- ]; do shift; done
target=$2
printf '%s\\0' "$target: $3" >>"${dir}/said"
export HOME="${dir}/$target" PATH="${dir}/$target/bin:$PATH"
[ -d "$HOME" ] || exit 255
exec bash -c "$3"`,
  );
  // This machine's own Docker, which only builds the images: it fails, so no run goes further.
  command('bin/docker', `echo "here: $*" >>"${dir}/calls"; exit 1`);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function command(path: string, body: string) {
  writeFileSync(join(dir, path), `#!/bin/sh\n${body}\n`);
  chmodSync(join(dir, path), 0o755);
}
type Holds = { hostname?: string; container?: string; volume?: string; folder?: string };
function machine(target: string, holds: Holds = {}) {
  mkdirSync(join(dir, target, 'bin'), { recursive: true });
  command(`${target}/bin/hostname`, `echo ${holds.hostname ?? target}`);
  const say = (kind: string, name?: string) => (name ? `echo "holds the ${kind} ${name}"` : ':');
  command(
    `${target}/bin/docker`,
    `echo "${target}: $1 $2" >>"${dir}/calls"
case "$1" in
  ps) ${say('container', holds.container)} ;;
  volume) ${say('volume', holds.volume)} ;;
  *) exit 1 ;;
esac`,
  );
  if (holds.folder) mkdirSync(join(dir, target, holds.folder));
}
/** An empty machine on which every step passes. What a server leaves there is a file or two. */
function wellMachine(target: string) {
  machine(target);
  const server = join(dir, target, '.onebrain-server');
  const sent = join(dir, target, 'onebrain-accept');
  command(
    `${target}/bin/docker`,
    `echo "${target}: $*" >>"${dir}/calls"
case "$1" in
  ps) case "$*" in *--quiet*) echo c1; echo c2 ;; esac ;;
  load) cat >/dev/null ;;
  run) exec tar -C "${server}/backups" -c . ;;
esac`,
  );
  command(
    `${target}/bin/npx`,
    `echo "${target}: npx $*" >>"${dir}/calls"
while [ "$1" != server ]; do shift; done
case "$2" in
  up) mkdir -p "${server}/backups"; echo saved >"${server}/backups/copy"
    echo the-key >"${sent}/recovery.pem"; echo ${LINK} ;;
  link) echo http://localhost:8787/admin/enter/abc ;;
  restore) mkdir "${server}"; cat >"${server}/key"; cp -R "${sent}/backups" "${server}/" ;;
esac`,
  );
  answering(target, { answers: 'echo same', newest: 'expr "$(date +%s)" - 20' });
  command(`${target}/bin/curl`, `echo '{"status":"ok"}'`);
}
/**
 * For the installer `node` is new enough, and for the script it is the questions: what each answers.
 * Only one machine joins the team, and gets the keys as a server would give them. It reads what it is
 * sent first, as the real one does: gone before that came, on a busy machine, it broke the script's pipe.
 */
function answering(target: string, { answers, newest }: { answers: string; newest: string }) {
  command(
    `${target}/bin/node`,
    `case "$2" in join) cat >/dev/null; echo '${KEYS}' ;; answers) ${answers} ;; newest) ${newest} ;; esac`,
  );
}
/** Two of them, and this machine's own Docker and pnpm, which only pretend. */
function wellMachines() {
  wellMachine('one');
  wellMachine('two');
  command('bin/docker', `echo "here: $*" >>"${dir}/calls"; echo images`);
  command(
    'bin/pnpm',
    `echo "here: pnpm $1 in $PWD" >>"${dir}/calls"
case "$1" in pack) while [ "$1" != --out ]; do shift; done; echo package >"$2" ;; esac`,
  );
}
const WELL = ['one', 'two', '--yes', 'one', '--yes', 'two', '--images', 's', 'p'];
/** What was run on the targets over SSH, in its order. */
const said = () => readFileSync(join(dir, 'said'), 'utf8').split('\0').slice(0, -1);
/** Runs the script, or `text` in its place: then it is still where the script is, for what it reads. */
function run(args: string[], env: Record<string, string> = {}, text?: string) {
  const program = text === undefined ? [script] : ['-c', text, script];
  const { status, stdout, stderr } = spawnSync('bash', [...program, ...args], {
    encoding: 'utf8',
    env: { PATH: `${join(dir, 'bin')}:${process.env.PATH}`, HOME: dir, TMPDIR: dir, ...env },
  });
  const calls = existsSync(join(dir, 'calls')) ? readFileSync(join(dir, 'calls'), 'utf8') : '';
  return { status, stdout, stderr, calls: calls.split('\n').filter(Boolean) };
}
/** Ended before it changed anything: it only listed, and built nothing here. */
function expectRefused(result: ReturnType<typeof run>, why: RegExp) {
  expect(result.stderr).toMatch(why);
  expect(result.stderr).toContain('Nothing was changed');
  expect(result.status).toBe(1);
  expect(result.calls.filter((call) => !/: (ps --all|volume ls)$/.test(call))).toEqual([]);
}

describe('scripts/selfhost-accept.sh refuses', () => {
  it.each<[string, Holds, RegExp]>([
    ['a container', { container: 'shop-db-1' }, /not empty: it holds the container shop-db-1/],
    ['a volume', { volume: 'shop_pgdata' }, /not empty: it holds the volume shop_pgdata/],
    [
      "a server's folder",
      { folder: '.onebrain-server' },
      /not empty: it holds .*\.onebrain-server/,
    ],
    ['the folder of a run before', { folder: 'onebrain-accept' }, /not empty: it holds .*accept/],
  ])('a machine with %s', (_what, holds, why) => {
    machine('vm', holds);
    machine('two');
    const had = readdirSync(join(dir, 'vm'));
    expectRefused(run(['vm', 'two', '--yes', 'vm', '--yes', 'two']), why);
    expect(readdirSync(join(dir, 'vm'))).toEqual(had);
  });

  it('a machine whose name was not typed, or typed wrong, and does not say the name', () => {
    machine('vm', { hostname: 'scratch-7' });
    machine('two');
    for (const typed of [[], ['--yes', 'vm'], ['--yes', 'scratch-*']]) {
      const result = run(['vm', 'two', '--yes', 'two', ...typed]);
      expectRefused(result, /--yes has to give the name that hostname says on vm/);
      expect(result.stderr).not.toContain('scratch-7');
    }
  });

  it('a machine that ONEBRAIN_ACCEPT_NEVER names, also with its name typed', () => {
    machine('vm', { hostname: 'live-7' });
    machine('two');
    const never = { ONEBRAIN_ACCEPT_NEVER: 'db1 live-*' };
    const typed = ['--yes', 'live-7', '--yes', 'two'];
    expectRefused(run(['vm', 'two', ...typed], never), /ONEBRAIN_ACCEPT_NEVER names/);
  });

  it('both machines when the second is not empty, or was not typed', () => {
    machine('one');
    machine('two', { container: 'shop-db-1' });
    const typed = ['--yes', 'one', '--yes', 'two'];
    expectRefused(run(['one', 'two', ...typed]), /two is not empty/);
    machine('two');
    expectRefused(run(['one', 'two', '--yes', 'one']), /hostname says on two/);
  });

  it('one target for both, and says that the restore needs a machine of its own', () => {
    machine('vm');
    const why = /restore needs an empty machine of its own, as nothing is deleted on the first/;
    const alone = run(['vm', '--yes', 'vm']);
    expectRefused(alone, why);
    expect(alone.calls).toEqual([]);
    expectRefused(run(['vm', 'vm', '--yes', 'vm']), why);
    // The same machine by another name for SSH.
    machine('alias', { hostname: 'vm' });
    expectRefused(run(['vm', 'alias', '--yes', 'vm']), /vm and alias are one machine/);
  });

  it('a machine that does not answer, or whose Docker does not', () => {
    machine('vm');
    const typed = ['--yes', 'vm', '--yes', 'nowhere'];
    expectRefused(run(['vm', 'nowhere', ...typed]), /nowhere does not answer/);
    command('vm/bin/docker', 'exit 1');
    expectRefused(run(['vm', 'nowhere', ...typed]), /Docker does not answer there/);
  });

  it('to start without a target, with three, or with one beside --local', () => {
    for (const args of [[], ['a', 'b', 'c'], ['--local', 'vm'], ['a', 'b', '--yes']]) {
      const { status, stderr, calls } = run(args);
      expect([status, calls]).toEqual([2, []]);
      expect(stderr).toContain('--yes <hostname>');
    }
  });
});

it('goes on with empty machines whose names were typed, and stops at the first step that fails', () => {
  machine('vm', { hostname: 'scratch-7' });
  machine('two');
  const { status, stdout, calls } = run(['vm', 'two', '--yes', 'scratch-7', '--yes', 'two']);
  expect(stdout).toMatch(/^FAIL +\d+ s {2}the images are built from this commit\n$/);
  expect(status).toBe(1);
  // Only what it made itself is taken away again, and nothing on a target changed.
  expect(calls.filter((call) => !call.startsWith('here:'))).toEqual([
    'vm: ps --all',
    'vm: volume ls',
    'two: ps --all',
    'two: volume ls',
  ]);
  expect(
    calls.filter((call) => call.startsWith('here:')).map((call) => call.split(' ')[1]),
  ).toEqual(['build', 'image']);
  expect(readdirSync(dir).filter((name) => name.startsWith('tmp.'))).toEqual([]);
});

it('deletes nothing on a target, from the first look to the last answer', () => {
  wellMachines();
  const { status, stdout, stderr, calls } = run(WELL);
  expect(stderr).toBe('');
  expect(status).toBe(0);
  expect(stdout).toContain(
    'Both machines still hold a server: the killed one on one, the restored',
  );
  expect(stdout).toContain('They are yours to destroy.');

  // What was sent there to run, what reached Docker and npx, and the questions, which call Docker too.
  const questions = readFileSync(join(dir, 'one/onebrain-accept/accept.mjs'), 'utf8');
  for (const command of [...said(), ...calls, questions]) {
    expect(command).not.toMatch(/\b(rm|rmi|rmdir|unlink|prune|down)\b|-delete\b|--replace\b/);
  }
  // Both hold what they held: the first its server, its backups and what was sent there.
  expect(readdirSync(join(dir, 'one/.onebrain-server/backups'))).toEqual(['copy']);
  expect(readdirSync(join(dir, 'one/onebrain-accept'))).toContain('recovery.pem');
  expect(readFileSync(join(dir, 'two/.onebrain-server/key'), 'utf8')).toBe('the-key\n');
  expect(readdirSync(join(dir, 'two/.onebrain-server/backups'))).toEqual(['copy']);

  // Every container of the server at once. After it the first machine gives its backups, and no more.
  const killed = calls.indexOf('one: kill c1 c2');
  expect(killed).toBeGreaterThan(0);
  expect(calls.slice(killed + 1).filter((call) => call.startsWith('one:'))).toEqual([
    expect.stringMatching(/^one: run --entrypoint tar --volume \S+\/backups:\/from:ro p /),
  ]);
  const after = said().slice(said().findIndex((command) => command.includes('docker kill')) + 1);
  expect(after.filter((command) => command.startsWith('one:'))).toHaveLength(1);

  // The installer is the one people get, but for where the packages come from.
  const packages =
    '--package "$HOME/onebrain-accept/sdk.tgz" --package "$HOME/onebrain-accept/cli.tgz" onebrain';
  expect(
    readFileSync(join(dir, 'one/onebrain-accept/install.sh'), 'utf8').replace(
      packages,
      '@useonebrain/cli',
    ),
  ).toBe(committed('deploy/selfhost/install.sh'));
});

/** A file as the commit that is checked out holds it, whatever the folder holds now. */
function committed(path: string) {
  const { stdout } = spawnSync('git', ['-C', repo, 'show', `HEAD:${path}`], { encoding: 'utf8' });
  return stdout;
}

it('packs the command from the commit, as the images are, and not from the folder', () => {
  wellMachines();
  const { status, calls } = run(WELL);
  expect(status).toBe(0);
  // In a copy of the commit in its own scratch folder, where a change that is not committed is not.
  const packed = calls.filter((call) => call.startsWith('here: pnpm'));
  const copy = /^here: pnpm install in (\S+)$/.exec(packed[0] ?? '')?.[1] ?? '';
  expect(copy.startsWith(join(dir, 'tmp.'))).toBe(true);
  expect(packed).toEqual([
    `here: pnpm install in ${copy}`,
    `here: pnpm pack in ${copy}/packages/sdk`,
    `here: pnpm pack in ${copy}/apps/cli`,
  ]);
  expect(packed.join('\n')).not.toContain(repo);
});

describe('scripts/selfhost-accept.sh fails, and goes no further', () => {
  /** The last step it printed failed, and its output hides what opens the server. */
  function expectFailed(result: ReturnType<typeof run>, line: RegExp) {
    expect(result.stdout.split('\n').at(-2)).toMatch(line);
    expect(result.stdout).not.toContain('All of it passed');
    expect(result.status).toBe(1);
    expect(result.stderr).not.toContain('SecretOf');
  }

  it('a first start over its 10 minutes, and hides the link it printed', () => {
    wellMachines();
    const text = readFileSync(script, 'utf8');
    // Ten minutes cannot pass in a test, so the limit is below none: any time at all is over it.
    const sooner = text.replace('FIRST_START=600 ', 'FIRST_START=-1 ');
    expect(sooner).not.toBe(text);
    const result = run(WELL, {}, sooner);
    expectFailed(
      result,
      /^FAIL +\d+ s {2}an empty machine becomes a server: \d+ s of the -1 it may/,
    );
    expect(result.stderr).toContain('http://localhost:8787/join#...');
  });

  it.each([
    ['the first', 'one'],
    ['the restored', 'two'],
  ])('/healthz on %s machine without {"status":"ok"}', (_which, target) => {
    wellMachines();
    command(`${target}/bin/curl`, `echo '{"status":"starting"}'`);
    const result = run(WELL);
    expectFailed(result, /^FAIL +\d+ s {2}\/healthz answers: \{"status":"starting"\}$/);
    expect(result.stdout.match(/\/healthz answers/g)).toHaveLength(target === 'one' ? 1 : 2);
  });

  it('other answers after the restore', () => {
    wellMachines();
    answering('two', { answers: 'echo other', newest: 'date +%s' });
    expectFailed(run(WELL), /^FAIL +\d+ s {2}the same questions get the same answers, for Bob/);
  });

  it('more than 5 minutes of saves lost', () => {
    wellMachines();
    // Saved 400 s before this answer, which comes a moment after the kill.
    answering('two', { answers: 'echo same', newest: 'expr "$(date +%s)" - 400' });
    expectFailed(
      run(WELL),
      /^FAIL +\d+ s {2}what was saved last is there: the last \d+ s are lost, of the 300 that may be$/,
    );
  });

  it('a question that prints the keys it was given, and hides them', () => {
    wellMachines();
    // As Node does when what it reads is not JSON: it says what it read.
    answering('two', { answers: 'cat >&2; exit 1', newest: 'date +%s' });
    const result = run(WELL);
    expectFailed(result, /^FAIL +\d+ s {2}the same questions get the same answers, for Bob/);
    expect(result.stderr).toContain('{"alice":"ob_...","carol":"obw_..."}');
  });
});

it('--local stops the containers it started itself, by their names, and removes nothing else', () => {
  // The second does not start, as when another container has its name.
  command(
    'bin/docker',
    `echo "here: $*" >>"${dir}/calls"
case "$1" in
  build) cat >/dev/null ;;
  run) [ ! -e "${dir}/ran" ] || exit 1
    : >"${dir}/ran"
    while [ "$1" != --cidfile ]; do shift; done
    echo id >"$2" ;;
esac`,
  );
  const { status, stdout, calls } = run(['--local']);
  expect(stdout).toMatch(/^FAIL +\d+ s {2}two empty machines are made\n$/);
  expect(status).toBe(1);
  const here = calls.filter((call) => call.startsWith('here:'));
  expect(here.map((call) => call.split(' ')[1])).toEqual(['build', 'run', 'run', 'stop']);
  const first = /--name (\S+-1) /.exec(here[1] ?? '')?.[1];
  expect(here[1]).toContain(' --rm ');
  expect(here[3]).toBe(`here: stop ${first}`);
});
