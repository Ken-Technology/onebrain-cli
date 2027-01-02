// deploy/selfhost/install.sh is the one command for a machine without Node. Here Node is there
// already, and `npx` writes down what it was asked to run, one argument a line.
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, it } from 'vitest';

const script = fileURLToPath(new URL('../../../deploy/selfhost/install.sh', import.meta.url));

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'onebrain-install-test-'));
  mkdirSync(join(dir, 'bin'));
  for (const [name, body] of [
    ['node', 'exit 0'], // new enough
    ['npx', `printf '%s\\n' "$@" >"${dir}/asked"`],
  ] as const) {
    writeFileSync(join(dir, 'bin', name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(dir, 'bin', name), 0o755);
  }
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function asked(...args: string[]) {
  const { status, stderr } = spawnSync('bash', [script, ...args], {
    encoding: 'utf8',
    env: { PATH: `${join(dir, 'bin')}:${process.env.PATH}`, HOME: dir },
  });
  expect(stderr).toBe('');
  expect(status).toBe(0);
  return readFileSync(join(dir, 'asked'), 'utf8').split('\n').slice(0, -1);
}

it('makes a server with every argument as it was given', () => {
  const up = ['--yes', '@useonebrain/cli', 'server', 'up'];
  expect(asked()).toEqual(up);
  const flags = [
    '--domain',
    'brain.example.com',
    '--email',
    'you@example.com',
    '--team',
    'Our team',
  ];
  expect(asked(...flags)).toEqual([...up, ...flags]);
  // The word is a command only where a command stands.
  expect(asked('--team', 'restore')).toEqual([...up, '--team', 'restore']);
});

it('builds a server again with `restore` first, and passes the rest on', () => {
  const flags = ['--from', '/srv/backups', '--recovery-key', '-', '--to', '2026-12-25 10:15'];
  expect(asked('restore', ...flags)).toEqual([
    '--yes',
    '@useonebrain/cli',
    'server',
    'restore',
    ...flags,
  ]);
});
