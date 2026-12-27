import { existsSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';
import { parseArgs } from 'node:util';
import { CliError, type Command, type Io } from '../client.ts';
import { composeIn, docker, must } from '../server/docker.ts';
import { mustBeAlone, takeLock } from '../server/lock.ts';
import { restore } from '../server/restore.ts';
import { commandFor, findServer, stopRestoring, unfinishedHere } from '../server/servers.ts';
import { type Ask, readSettings } from '../server/settings.ts';
import { addressOf, makeLink, servicesOf, thisMachine, up } from '../server/up.ts';

const USAGE = `Run your team's own One Brain server on this machine, with Docker

Usage: onebrain server up [flags]     make the server, or change what the flags say and restart it
       onebrain server status         each service, and how the backup goes
       onebrain server link           a new link to the admin page (--email <admin> when there are several)
       onebrain server down           stop it. The data stays
       onebrain server restore        build it again from its backups and its recovery key

The first up asks for what it does not know. Without a terminal it needs --email and --team.
  --email <you>  --team <name>        the first admin and the team
  --domain <name>                     a team needs one, pointed at this machine. Without: this machine only
  --port <number>                     without a domain: the port on this machine (8787)
  --backup <folder | s3://bucket>     default: a folder beside the server's files
  --s3-endpoint, --s3-region, --s3-key-id, --s3-secret <file | ->   default: AWS_* of this shell
  --model <openai | anthropic | melious | https URL>   learn from sessions with it. Default: none
  --model-key <file | ->              the key for it
  --model-name, --model-price <input/output>   for a URL: dollars per million tokens, like 0.10/0.40
  --cap <dollars a month>             the most the model may cost. Default: 1 a person, at least 5,
                                      worked out again each time up runs with a model
  --embeddings <openai | melious | https URL>   a hosted model for search by meaning, which gets the
                                      text of every memory and search. The server then needs 4 GB of
                                      memory, not 6. Default: local, a model on this machine
  --embeddings-key <file | ->         the key for it. For a URL, --embeddings-model <name> too
  --recovery-key-file <path>          write the recovery key there, do not show it
  --version <x.y.z>                   update to this version
  --server-image, --postgres-image    images of your own registry
  --dir <folder>                      the server's folder (~/.onebrain-server), for every command
Restore, on a machine with Docker. It also takes the --s3-* and image flags above:
  --from <folder | s3://bucket>       where the backups are. They go on there
  --recovery-key <file | ->           the key the first up showed
  --to <time>                         as it was at that moment, like "2026-12-25 10:15" (UTC)
  --line <number>                     that line of changes, when a restore says there are more
  --replace                           run it in the place of the server that is here, which stays whole
  --back                              alone: run the server again that was here before the last restore
No flag takes a key itself: others on the machine could read it. - reads it from standard input.`;

/** Asks on stderr, so that standard output holds only what a script may want. */
const askPerson: Ask = (question, { secret = false } = {}) =>
  new Promise((resolve, reject) => {
    process.stderr.write(`${question} `);
    // A key does not show as it is typed or pasted.
    const output = secret
      ? new Writable({ write: (_part, _code, done) => done() })
      : process.stderr;
    const lines = createInterface({ input: process.stdin, output, terminal: true });
    let answered = false;
    lines.once('line', (line) => {
      answered = true;
      lines.close();
      if (secret) process.stderr.write('\n');
      resolve(line.trim());
    });
    lines.once('close', () => {
      if (!answered) reject(new CliError('Stopped. Nothing was started.'));
    });
  });

/** The server that this machine runs, for the commands that need one to be there. */
async function open(args: string[], io: Io) {
  const { values } = parseArgs({
    args,
    options: { dir: { type: 'string' }, email: { type: 'string' } },
  });
  const run = docker(io.env);
  const { dir, left } = await findServer(run, io.home, values.dir);
  const command = (name: string) => commandFor(name, dir, io.home);
  const saved = readSettings(dir);
  if (!saved || !existsSync(dir)) {
    if (left.length) await mustBeAlone(run); // it may be at work, and make one
    const some = left.length ? ` ${unfinishedHere(left)}` : '';
    throw new CliError(`There is no One Brain server in ${dir}.${some} Make one: ${command('up')}`);
  }
  return { saved, run, dir, left, command, compose: composeIn(dir, run), email: values.email };
}

type Service = { Service: string; State: string; Status?: string };
/** Newer versions of Compose print one JSON object a line, older ones a list. */
const readServices = (text: string): Service[] =>
  text.trim().startsWith('[')
    ? (JSON.parse(text) as Service[])
    : text
        .split('\n')
        .filter((line) => line.trim())
        .map((line) => JSON.parse(line) as Service);

async function status(args: string[], io: Io): Promise<number> {
  const { saved, run, left, command, compose } = await open(args, io);
  const found = readServices(await must(compose('ps', '--all', '--format', 'json')));
  io.stdout(`One Brain ${saved.version} at ${addressOf(saved)}\n`);
  let well = true;
  let runs = true;
  for (const name of servicesOf(saved)) {
    const service = found.find((one) => one.Service === name);
    runs &&= service?.State === 'running';
    well &&= runs && !service?.Status?.includes('unhealthy');
    io.stdout(`  ${name.padEnd(10)}${service ? service.Status || service.State : 'not there'}\n`);
  }
  // A backup that fails leaves its service running.
  const file = '/var/lib/onebrain-status/backup.json';
  const backup = await compose('exec', '--no-TTY', 'backup', 'cat', file);
  if (backup.code === 0) {
    const { failing, since, lastFullAt, searchIndex } = JSON.parse(backup.stdout) as Record<
      string,
      string
    >;
    if (failing || searchIndex) well = false;
    io.stdout(
      failing
        ? `The backup is failing since ${since}: ${failing}. Its log: docker logs onebrain-backup-1\n`
        : `The last full backup: ${lastFullAt ?? 'none yet'}\n`,
    );
    // Only when something is missing: the server builds and renews that index by itself.
    if (searchIndex) io.stdout(`${searchIndex}\n`);
  }
  if (well) return 0;
  await mustBeAlone(run); // a restore has it stopped for a while
  if (left.length) io.stdout(`${unfinishedHere(left)}\n`);
  if (!runs) io.stdout(`Start it: ${command('up')}\n`);
  return 1;
}

export default {
  name: 'server',
  describe: USAGE,
  run: async ([action, ...args], io) => {
    if (action === 'up' || action === 'restore') {
      const terminal = process.stdin.isTTY && process.stderr.isTTY;
      return (action === 'up' ? up : restore)(args, io, thisMachine(terminal ? askPerson : null));
    }
    if (action === 'status') return status(args, io);
    if (action === 'link') {
      const { saved, run, compose, email, command } = await open(args, io);
      if (!(await must(compose('ps', '--quiet', '--status', 'running', 'postgres'))).trim()) {
        await mustBeAlone(run); // a restore has it stopped for a while
        throw new CliError(`One Brain is not running. Start it: ${command('up')}`);
      }
      io.stdout(`${await makeLink(compose, { workspace: saved.workspace, email }, 'page')}\n`);
      const whose = email ? ` for ${email}` : '';
      io.stderr(`It opens the admin page${whose}, once, within 15 minutes.\n`);
      return 0;
    }
    if (action === 'down') {
      const { run, dir, compose, command } = await open(args, io);
      const lock = await takeLock(run, dir); // not under the hands of a restore
      try {
        if (lock.cutOff) await stopRestoring(run);
        await must(compose('down'));
      } finally {
        await lock.release();
      }
      io.stdout(`One Brain is stopped. Its data stays. Start it again: ${command('up')}\n`);
      return 0;
    }
    io.stderr(`${USAGE}\n`);
    return 2;
  },
} satisfies Command;
