import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// The programs of a Linux machine that `server up --with orchestration` asks, for its tests. Each only
// writes down how it was called, in host.log beside it. What one answers is in host.json: by its name
// and its arguments, where the first line that begins like the call wins. With the `among` of
// fake-tailscale.ts each call is also written between those of the fake docker. One that `hangs` says
// so in host.hangs and then gives no answer: for a test that ends the caller there.

type Answer = { out?: string; err?: string; code?: number; hangs?: boolean };
const FAKE = `#!${process.execPath}
const { appendFileSync, existsSync, readFileSync } = require('node:fs');
const { basename } = require('node:path');
const line = [basename(process.argv[1]), ...process.argv.slice(2)].join(' ');
appendFileSync(__dirname + '/host.log', JSON.stringify(line) + '\\n');
const net = __dirname + '/tailscale.json';
if (existsSync(net) && JSON.parse(readFileSync(net, 'utf8'))['#among']) {
  appendFileSync(__dirname + '/calls.jsonl', JSON.stringify({ args: [line], env: [] }) + '\\n');
}
const answers = JSON.parse(readFileSync(__dirname + '/host.json', 'utf8'));
const { out = '', err = '', code = 0, hangs = false } = answers.find(([start]) => line.startsWith(start))?.[1] ?? {};
process.stdout.write(out);
process.stderr.write(err);
process.exitCode = code;
if (hangs) {
  appendFileSync(__dirname + '/host.hangs', line + '\\n');
  setTimeout(() => {}, 60_000);
}
`;
/** What `python3` says of itself and of the machine. */
export const PYTHON = (more = {}): Answer => ({
  out: JSON.stringify({ fits: true, free: true, root: false, python: '/usr/bin/python3', ...more }),
});

/** Puts them in the folder `bin`: a machine where all is well, but for what `answers` says. */
export function onHost(bin: string, ...answers: [string, Answer][]): void {
  const well = [
    ['python3', PYTHON()],
    ['systemctl --user is-active', { out: 'active\n' }],
  ];
  writeFileSync(join(bin, 'host.json'), JSON.stringify([...answers, ...well]));
  for (const name of ['python3', 'systemctl', 'loginctl', 'journalctl']) {
    writeFileSync(join(bin, name), FAKE);
    chmodSync(join(bin, name), 0o755);
  }
}

/** Every call since the last look, but for the scripts that `python3` got and the looks at the unit. */
export function hostCalls(bin: string): string[] {
  const path = join(bin, 'host.log');
  if (!existsSync(path)) return [];
  const lines = readFileSync(path, 'utf8').trim().split('\n');
  rmSync(path);
  return lines
    .map((line) => JSON.parse(line) as string)
    .filter((line) => !/^python3|is-active|--user show/.test(line));
}
