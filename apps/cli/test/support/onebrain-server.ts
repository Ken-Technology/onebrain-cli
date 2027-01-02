// `onebrain server` in a process of its own, for a test that stops or kills it. As the real one, but for
// the 150 seconds in which a restore looks for another server: it waits a tenth of a second at most. Its
// memory and disk are always enough, however little this machine has free.
import { homedir } from 'node:os';
import type { Io } from '../../src/client.ts';
import server from '../../src/commands/server.ts';
import { main } from '../../src/main.ts';
import { restore } from '../../src/server/restore.ts';
import { thisMachine } from '../../src/server/up.ts';

const here = thisMachine(null);
const around = {
  ...here,
  freeMemory: () => 5 * 1024 ** 3,
  freeDisk: () => 50 * 1024 ** 3,
  sleep: (ms: number, stop?: AbortSignal) => here.sleep(Math.min(ms, 100), stop),
};
const io: Io = {
  stdout: (text) => void process.stdout.write(text),
  stderr: (text) => void process.stderr.write(text),
  readStdin: async () => null,
  env: process.env,
  home: homedir(),
  cwd: process.cwd(),
  client: () => Promise.reject(new Error('the server command calls no API')),
};
const run = ([action = '', ...args]: string[], to: Io) =>
  action === 'restore' ? restore(args, to, around) : server.run([action, ...args], to);
process.exitCode = await main(['server', ...process.argv.slice(2)], io, [{ ...server, run }]);
