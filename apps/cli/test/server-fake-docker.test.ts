import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { type Answer, CONTROL, FAKE } from './support/fake-docker.ts';

// The docker of the tests of `onebrain server` (support/fake-docker.ts) is a Perl script that is given
// patterns as JavaScript writes them and answers as JSON.stringify writes them (DEV-35565). Where the two
// languages read a thing differently, the script has to read it as JavaScript does: that is said here
// once, so that a test of the command never fails for it.

let bin: string;
const answers = (...all: [string, Answer][]) =>
  writeFileSync(join(bin, 'answers.json'), JSON.stringify(all));
const docker = (...args: string[]) => {
  const env = { PATH: bin, COMPOSE_FILE: 'x', ONEBRAIN_KEK: 'k', OTHER: '1' };
  const { status, stdout, stderr } = spawnSync('docker', args, { env, encoding: 'utf8' });
  return { code: status, out: stdout, err: stderr };
};
const calls = () =>
  readFileSync(join(bin, 'calls.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as Record<string, unknown>);

beforeEach(() => {
  bin = join(mkdtempSync(join(tmpdir(), 'onebrain-fake-')), 'bin');
  mkdirSync(join(bin, 'tools'), { recursive: true });
  writeFileSync(join(bin, 'docker'), FAKE);
  chmodSync(join(bin, 'docker'), 0o755);
  writeFileSync(join(bin, 'tools', 'pg_controldata'), CONTROL);
  chmodSync(join(bin, 'tools', 'pg_controldata'), 0o755);
});

describe.skipIf(process.platform === 'win32')('the docker of the tests', () => {
  it('answers by the first pattern that matches, and $ is the end of the arguments alone', () => {
    answers(
      ['info$', { out: 'at the end\n' }],
      ['a\\$b', { out: 'a dollar\n' }],
      ['^(up|down) --(wait|[$x])$', { out: 'one of them\n' }],
      ['', { out: 'any\n', err: 'other\n', code: 7 }],
    );
    expect(docker('compose', 'run', 'info')).toEqual({ code: 0, out: 'at the end\n', err: '' });
    // Perl's own $ is also the place before a last line's end.
    expect(docker('compose', 'run', 'info\n')).toEqual({ code: 7, out: 'any\n', err: 'other\n' });
    expect(docker('info', 'more').out).toBe('any\n');
    expect(docker('x', 'a$b').out).toBe('a dollar\n');
    expect(docker('down', '--$').out).toBe('one of them\n');
    expect(docker('down', '--wait', 'now').out).toBe('any\n');
  });

  it('writes a call down as JSON, whatever its arguments hold', () => {
    answers();
    const args = [
      'exec',
      'psql',
      '-c',
      'select \'ü — 日本 "q" \\ \t \u0001 \r\n\'',
      '{\n  "a": 1\n}',
      '',
    ];
    expect(docker(...args)).toEqual({ code: 0, out: '', err: '' });
    expect(calls()).toEqual([
      { args, env: ['COMPOSE_FILE', 'ONEBRAIN_KEK'], silent: false, pid: expect.any(Number) },
    ]);
  });

  it('spends an answer that is given once, and leaves the others as they were', () => {
    const kept: Answer = {
      out: 'ü \\ " \n\t\u001b[1m',
      err: '',
      code: 0,
      late: true,
      hangs: false,
    };
    answers(['pull', { code: 1, err: 'not now\n', once: true }], ['pull', kept]);
    expect(docker('compose', 'pull')).toEqual({ code: 1, out: '', err: 'not now\n' });
    expect(JSON.parse(readFileSync(join(bin, 'answers.json'), 'utf8'))).toEqual([['pull', kept]]);
    expect(docker('compose', 'pull')).toEqual({ code: 0, out: kept.out, err: '' });
  });

  it('keeps a volume with its label, and runs a script in the volume of the data', () => {
    answers();
    const missing = 'Error response from daemon: get onebrain_pgdata: no such volume\n';
    expect(docker('volume', 'inspect', 'onebrain_pgdata')).toEqual({
      code: 1,
      out: '',
      err: missing,
    });
    const label = 'onebrain.image=sha256:1=2';
    expect(
      docker('volume', 'create', '--label', 'a=b', '--label', label, 'onebrain_pgdata').code,
    ).toBe(0);
    expect(docker('volume', 'inspect', 'onebrain_pgdata').out).toBe('sha256:1=2');
    const run = ['run', '--rm', '--network', 'none', 'an-image', '-euc'];
    const script =
      'cd /var/lib/postgresql/data\nmkdir "$1" && echo made "$1" && echo aloud >&2; exit 3';
    expect(docker(...run, script, 'sh', 'pgdata')).toEqual({
      code: 3,
      out: 'made pgdata\n',
      err: 'aloud\n',
    });
    expect(existsSync(join(bin, 'volumes', 'onebrain_pgdata', 'pgdata'))).toBe(true);
    // None of that is written down.
    expect(existsSync(join(bin, 'calls.jsonl'))).toBe(false);
    expect(docker('volume', 'rm', 'onebrain_pgdata').code).toBe(0);
    expect(existsSync(join(bin, 'volumes', 'onebrain_pgdata'))).toBe(false);
  });
});
