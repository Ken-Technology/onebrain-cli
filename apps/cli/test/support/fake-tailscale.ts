import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// A `tailscale` for the tests of `onebrain server` that only writes down how it was called, in
// tailscale.log beside it. What it answers is in tailscale.json: by the arguments, joined by a space.
//
// With `keeps` it also remembers what it was told to serve, in tailscale.serve.json, and answers
// `serve status --json` from that, as the real one does: the tests of what a run leaves behind. With
// `among` each call is also written between those of the fake docker, for the order of the two.
// It keeps each entry under the name that the machine had then, and listens at a port for as long as
// that has an entry of today's name: what `tailscale serve` does when a machine gets a new name.
// An answer with `from` is given from that call of its line on, counted since the last `tailscaleCalls`.

type Answer = { out?: string; err?: string; code?: number; hangs?: boolean; from?: number };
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
const { web, open } = existsSync(state) ? JSON.parse(readFileSync(state, 'utf8')) : { web: {}, open: [] };
const asked = readFileSync(__dirname + '/tailscale.log', 'utf8').split('\\n').filter((one) => one === line).length;
const given = (answers[line]?.from ?? 1) <= asked ? answers[line] : undefined;
let { out = '', err = '', code = 0, hangs = false } = given ?? {};
if (keeps && code === 0) {
  const port = (/--https=(\\d+)/.exec(line) ?? [])[1];
  const at = (JSON.parse(answers['status --json'].out).Self?.DNSName ?? '').slice(0, -1) + ':' + port;
  if (line === 'serve status --json' && !given) {
    const root = (to) => ({ Handlers: { '/': to.startsWith('text:') ? { Text: to.slice(5) } : { Proxy: to } } });
    const entries = Object.entries(web).map(([at, to]) => [at, root(to)]);
    const tcp = open.map((port) => [port, { HTTPS: true }]);
    out = JSON.stringify({ ...(tcp.length && { TCP: Object.fromEntries(tcp) }), ...(entries.length && { Web: Object.fromEntries(entries) }) });
  } else if (args[0] === 'serve' && port) {
    const off = args.at(-1) === 'off';
    if (off && !web[at]) {
      err = 'error: failed to remove web serve: handler does not exist\\n';
      code = 1;
    } else if (off) delete web[at];
    else web[at] = args.at(-1);
    const others = open.filter((one) => one !== port);
    writeFileSync(state, JSON.stringify({ web, open: off ? (code ? open : others) : [...others, port] }));
  }
}
process.stdout.write(out);
process.stderr.write(err);
process.exitCode = code;
if (hangs) {
  // Only now: a test that ends the caller here finds everything above done.
  appendFileSync(__dirname + '/tailscale.hangs', line + '\\n');
  setTimeout(() => {}, 60_000);
}
`;

/** What `serve status --json` prints when the root of `port` leads to `proxy`. */
export const SERVED = (proxy: string, port = 443): string =>
  JSON.stringify({
    TCP: { [port]: { HTTPS: true } },
    Web: { [`${BOX}:${port}`]: { Handlers: { '/': { Proxy: proxy } } } },
  });

/** What `status --json` prints on a machine of this name that is on its tailnet. */
export const NAMED = (name: string): Answer => ({
  out: JSON.stringify({
    BackendState: 'Running',
    Self: { DNSName: `${name}.` },
    CertDomains: [name],
  }),
});

/** Puts it in the folder `bin`: a machine that is on its tailnet, but for what `answers` says. */
export function onNet(
  bin: string,
  answers: Record<string, Answer> = {},
  { keeps = false, among = false } = {},
): void {
  const well = {
    'status --json': NAMED(BOX),
    ...(keeps ? {} : { 'serve status --json': { out: '{}' } }),
  };
  const how = { '#keeps': keeps ? BOX : '', '#among': among };
  writeFileSync(join(bin, 'tailscale.json'), JSON.stringify({ ...well, ...answers, ...how }));
  writeFileSync(join(bin, 'tailscale'), FAKE);
  chmodSync(join(bin, 'tailscale'), 0o755);
}

/**
 * Where each https port of the tailnet leads, as a `tailscale` that `keeps` has it: by the port, and with
 * its name before it when that is not BOX. `to`: from now on.
 */
export function leads(bin: string, to?: Record<string, string>): Record<string, string> {
  const path = join(bin, 'tailscale.serve.json');
  if (to) {
    const web = Object.entries(to).map(([at, proxy]) => [
      at.includes(':') ? at : `${BOX}:${at}`,
      proxy,
    ]);
    const open = Object.keys(to).map((at) => at.split(':').at(-1));
    writeFileSync(path, JSON.stringify({ web: Object.fromEntries(web), open }));
  }
  if (!existsSync(path)) return {};
  const { web, open } = JSON.parse(readFileSync(path, 'utf8')) as {
    web: Record<string, string>;
    open: string[];
  };
  const live = Object.entries(web).filter(([at]) => open.includes(at.split(':')[1] as string));
  return Object.fromEntries(live.map(([at, proxy]) => [at.replace(`${BOX}:`, ''), proxy]));
}

/**
 * Writes into a server's folder what its command would have: that it told Tailscale of these entries,
 * given as for `leads`. An entry that a test sets by hand without this is another program's.
 */
export function noted(folder: string, to: Record<string, string>): void {
  const entries = Object.entries(to).map(([at, proxy]) => {
    const [port, domain = BOX] = at.split(':').reverse();
    return { domain, port: Number(port), to: proxy };
  });
  // The server's own address is the file's first, and the rest comes after it.
  const [first, ...also] = entries.sort((a, b) => Number(b.port === 443) - Number(a.port === 443));
  const all = also.length ? { ...first, also } : first;
  writeFileSync(join(folder, 'tailnet.json'), `${JSON.stringify(all)}\n`);
}

/** Every call since the last look. */
export function tailscaleCalls(bin: string): string[] {
  const path = join(bin, 'tailscale.log');
  if (!existsSync(path)) return [];
  const lines = readFileSync(path, 'utf8').trim().split('\n');
  rmSync(path);
  return lines;
}
