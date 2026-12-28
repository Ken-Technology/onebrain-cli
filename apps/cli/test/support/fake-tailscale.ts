import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// A `tailscale` for the tests of `onebrain server` that only writes down how it was called, in
// tailscale.log beside it. What it answers is in tailscale.json: by the arguments, joined by a space.
//
// With `keeps` it also remembers what it was told to serve, in tailscale.serve.json, and answers
// `serve status --json` from that, as the real one does: the tests of what a run leaves behind. With
// `among` each call is also written between those of the fake docker, for the order of the two.

type Answer = { out?: string; err?: string; code?: number; hangs?: boolean };
/** This machine's name on the tailnet. */
export const BOX = 'box.example-net.ts.net';
const FAKE = `#!${process.execPath}
const { appendFileSync, existsSync, readFileSync, writeFileSync } = require('node:fs');
const args = process.argv.slice(2);
const line = args.join(' ');
appendFileSync(__dirname + '/tailscale.log', line + '\\n');
const { '#keeps': keeps, '#among': among, ...answers } = JSON.parse(readFileSync(__dirname + '/tailscale.json', 'utf8'));
if (among) appendFileSync(__dirname + '/calls.jsonl', JSON.stringify({ args: ['tailscale', ...args], env: [] }) + '\\n');
const state = __dirname + '/tailscale.serve.json';
const served = existsSync(state) ? JSON.parse(readFileSync(state, 'utf8')) : {};
let { out = '', err = '', code = 0, hangs = false } = answers[line] ?? {};
if (keeps && code === 0) {
  const port = (/--https=(\\d+)/.exec(line) ?? [])[1];
  if (line === 'serve status --json' && !answers[line]) {
    const web = Object.entries(served).map(([at, proxy]) => [keeps + ':' + at, { Handlers: { '/': { Proxy: proxy } } }]);
    const tcp = Object.keys(served).map((at) => [at, { HTTPS: true }]);
    out = web.length ? JSON.stringify({ TCP: Object.fromEntries(tcp), Web: Object.fromEntries(web) }) : '{}';
  } else if (args[0] === 'serve' && port) {
    if (args.at(-1) === 'off') delete served[port];
    else served[port] = args.at(-1);
    writeFileSync(state, JSON.stringify(served));
  }
}
process.stdout.write(out);
process.stderr.write(err);
process.exitCode = code;
if (hangs) setTimeout(() => {}, 60_000);
`;

/** What `serve status --json` prints when the root of `port` leads to `proxy`. */
export const SERVED = (proxy: string, port = 443): string =>
  JSON.stringify({
    TCP: { [port]: { HTTPS: true } },
    Web: { [`${BOX}:${port}`]: { Handlers: { '/': { Proxy: proxy } } } },
  });

/** Puts it in the folder `bin`: a machine that is on its tailnet, but for what `answers` says. */
export function onNet(
  bin: string,
  answers: Record<string, Answer> = {},
  { keeps = false, among = false } = {},
): void {
  const self = { BackendState: 'Running', Self: { DNSName: `${BOX}.` }, CertDomains: [BOX] };
  const well = {
    'status --json': { out: JSON.stringify(self) },
    ...(keeps ? {} : { 'serve status --json': { out: '{}' } }),
  };
  const how = { '#keeps': keeps ? BOX : '', '#among': among };
  writeFileSync(join(bin, 'tailscale.json'), JSON.stringify({ ...well, ...answers, ...how }));
  writeFileSync(join(bin, 'tailscale'), FAKE);
  chmodSync(join(bin, 'tailscale'), 0o755);
}

/** Where each https port of the tailnet leads, as a `tailscale` that `keeps` has it. `to`: from now on. */
export function leads(bin: string, to?: Record<string, string>): Record<string, string> {
  const path = join(bin, 'tailscale.serve.json');
  if (to) writeFileSync(path, JSON.stringify(to));
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {};
}

/** Every call since the last look. */
export function tailscaleCalls(bin: string): string[] {
  const path = join(bin, 'tailscale.log');
  if (!existsSync(path)) return [];
  const lines = readFileSync(path, 'utf8').trim().split('\n');
  rmSync(path);
  return lines;
}
