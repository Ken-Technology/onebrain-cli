// `onebrain server up` in a process of its own, for a test that kills it at a step. As the real one, but
// that whatever it asks over http answers at once, and that no wait is longer than a tenth of a second:
// the tests' machine has no server, and the part that the fakes stand for answers nowhere.
import { homedir } from 'node:os';
import type { Io } from '../../src/client.ts';
import server from '../../src/commands/server.ts';
import { main } from '../../src/main.ts';
import { thisMachine, up } from '../../src/server/up.ts';

const GB = 1024 ** 3;
const here = thisMachine(null);
const around = {
  ...here,
  freeMemory: () => 5 * GB,
  freeDisk: () => 50 * GB,
  answers: async () => true,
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
const run = (all: string[], to: Io) => up(all.slice(1), to, around);
process.exitCode = await main(['server', 'up', ...process.argv.slice(2)], io, [{ ...server, run }]);
