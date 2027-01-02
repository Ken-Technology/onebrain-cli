import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';
import { parseArgs } from 'node:util';
import { CliError, type Command, type Io } from '../client.ts';
import { SELF } from '../server/dir.ts';
import { composeIn, docker, lastLines, must, type Run } from '../server/docker.ts';
import { type Found, lastLook } from '../server/last-look.ts';
import { mustBeAlone, takeLock } from '../server/lock.ts';
import { isObject, orchestration, orchestrationAddress } from '../server/orchestration.ts';
import { restore } from '../server/restore.ts';
import { commandFor, findServer, stopRestoring, unfinishedHere } from '../server/servers.ts';
import { type Ask, readSettings, type Saved } from '../server/settings.ts';
import { leaveTailnet, serverOffByHand } from '../server/tailnet.ts';
import { postgresMemory } from '../server/templates.ts';
import { addressOf, makeLink, servicesOf, thisMachine, up } from '../server/up.ts';

const USAGE = `Run your team's own One Brain server on this machine, with Docker

Usage: onebrain server up [flags]     make the server, or change what the flags say and restart it
       onebrain server status         each service, and how the backup goes
       onebrain server link           a new link to the admin page (--email <admin> when there are several)
       onebrain server link --connect a link that connects another machine (--email <member>)
       onebrain server down           stop it. The data stays
       onebrain server restore        build it again from its backups and its recovery key

The first up asks for what it does not know. Without a terminal it needs --email and --team.
  --email <you>  --team <name>        the first admin and the team
  --domain <name>                     a team needs one, pointed at this machine. Without: this machine only.
                                      This machine's full name on your tailnet: that tailnet only
  --port <number>                     without a domain or on a tailnet: the port on this machine (8787)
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
  --with orchestration                the board where your agents ask and you answer, on your tailnet.
                                      Linux only, with Tailscale. --without orchestration takes it off
  --owner <login>                     who it acts for: a login on your tailnet. Default: the admin's email
  --orchestration-image <name>        its image in your own registry
  --dir <folder>                      the server's folder (~/.onebrain-server), for every command
Restore, on a machine with Docker. It also takes --s3-*, --server-image and --postgres-image:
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

/**
 * The server that this machine runs, for the commands that need one to be there. `found` hears which
 * one it is: the command's last look goes by the same answer. `more`: the flags of one command alone.
 */
async function open(
  args: string[],
  io: Io,
  found: Found,
  more: { connect?: { type: 'boolean' } } = {},
) {
  const { values } = parseArgs({
    args,
    options: { dir: { type: 'string' }, email: { type: 'string' }, ...more },
  });
  const run = docker(io.env);
  const { dir, left } = await findServer(run, io.home, values.dir);
  found.dir = dir;
  const command = (name: string) => commandFor(name, dir, io.home);
  const saved = readSettings(dir);
  if (!saved || !existsSync(dir)) {
    if (left.length) await mustBeAlone(run); // it may be at work, and make one
    const some = left.length ? ` ${unfinishedHere(left)}` : '';
    throw new CliError(`There is no One Brain server in ${dir}.${some} Make one: ${command('up')}`);
  }
  const { email, connect } = values;
  return { saved, run, dir, left, command, compose: composeIn(dir, run), email, connect };
}

/**
 * Another program's words for a terminal: control, format and separator characters but space are
 * written out as numbers, except those in `stay`.
 */
const written = (said: unknown, stay = ' ') =>
  String(said).replace(/[\p{C}\p{Z}]/gu, (one) => {
    if (stay.includes(one)) return one;
    const code = (one.codePointAt(0) as number).toString(16);
    return code.length > 4 ? `\\u{${code}}` : `\\u${code.padStart(4, '0')}`;
  });

/**
 * An answer that is to be JSON: an object, or with `list` a list of them. One that is not is told in a
 * sentence, with its last lines, written out as above. Only tabs stay, and the ends of the lines.
 */
function fromJson<T>(text: string, whose: string, list = false): T {
  try {
    const said: unknown = JSON.parse(text);
    const all = list ? said : [said];
    if (Array.isArray(all) && all.every(isObject)) return said as T;
  } catch {} // told below, as JSON of another kind is
  const last = written(lastLines(text, 3), ' \t\n');
  const how = last ? `:\n${last}` : ': it is empty.';
  throw new CliError(`${whose} is not one that this command can read${how}`);
}

type Service = { Service: string; State: string; Status?: string };
const SERVICES = "Docker's answer about the services";
/** Newer versions of Compose print one JSON object a line, older ones a list. */
const readServices = (text: string): Service[] =>
  text.trim().startsWith('[')
    ? fromJson<Service[]>(text, SERVICES, true)
    : text
        .split('\n')
        .filter((line) => line.trim())
        .map((line) => fromJson<Service>(line, SERVICES));

/** What a person can do for the search index, by what the server says that it lacks. */
async function forIndex(
  lacks: string,
  saved: Saved,
  run: Run,
  dir: string,
  command: (name: string) => string,
): Promise<string> {
  const now = 'docker exec -u postgres onebrain-backup-1 onebrain-backup --index-now';
  if (/ of free disk /.test(lacks)) {
    return `Make room on the disk where Docker keeps its volumes. The server then builds it within a day, or at once with: ${now}`;
  }
  if (!/ of memory /.test(lacks)) return 'Its log: docker logs onebrain-backup-1';
  // 0 when a person wrote it another way: `server up` puts it right.
  const has = Number(
    /^ {2}postgres:\n(?: {4}.*\n)*? {4}mem_limit: (\d+)m$/m.exec(
      readFileSync(join(dir, 'compose.yml'), 'utf8'),
    )?.[1] ?? 0,
  );
  const { stdout } = await run('info', '--format', '{{.MemTotal}}');
  const could = postgresMemory(Number.parseInt(stdout, 10) || 0, saved.embeddings !== undefined);
  const inGB = (mb: number) => `${(mb / 1024).toFixed(1)} GB`;
  return could > has
    ? `This machine has room for it: ${command('up')} gives Postgres ${inGB(could)}${has ? ` in place of ${inGB(has)}` : ''}, and the server then builds it.`
    : `Postgres has all that this machine can spare, ${inGB(has)}. Give the machine more memory (8 GB is enough up to 9 million memories), then run ${command('up')}: it gives Postgres its share, and the server builds the index.`;
}

/**
 * How `up` ends what it says of a port that something else holds (`mustBeFree`, tailnet.ts): what a
 * person does first, and the command that does it or shows it.
 */
const ENDINGS = [
  /(Free it), then run this again(: tailscale serve [\w=/ -]+ off)$/,
  /(Move what needs that to another port), then run this again(\. This shows it: tailscale funnel status)$/,
  /(End it), then run this again()\.$/,
];

async function status(args: string[], io: Io, forLook: Found): Promise<number> {
  const { saved, run, dir, left, command, compose } = await open(args, io, forLook);
  const found = readServices(await must(compose('ps', '--all', '--format', 'json')));
  io.stdout(`One Brain ${saved.version} at ${addressOf(saved)}\n`);
  let well = true;
  let runs = true;
  for (const name of servicesOf(saved)) {
    const service = found.find((one) => one.Service === name);
    runs &&= service?.State === 'running';
    well &&= runs && !service?.Status?.includes('unhealthy');
    const says = service ? written(service.Status || service.State) : 'not there';
    io.stdout(`  ${name.padEnd(10)}${says}\n`);
  }
  const part = orchestration(run, io, thisMachine(null), () => [dir]);
  if (saved.orchestration || part.isHere()) {
    const state = await part.state();
    const up = state === 'active';
    // A server without it is well when the part is here and stopped, as after a restore.
    if (saved.orchestration) well &&= up;
    if (saved.orchestration && state) runs &&= up;
    const at = saved.orchestration?.at;
    // What the tailnet serves under that name is Tailscale's to say, in one answer for the three lines.
    const there = at ? part.tailnetSays(at) : null;
    /**
     * The address shows only while the tailnet leads there; else what holds its port (Tailscale's
     * words, written out).
     */
    const running = async (port?: number): Promise<string> => {
      const how = (await there?.(port)) ?? null;
      if (how === null || !at) return 'running';
      if (how === 'served') {
        return `running at ${port ? `https://${at}:${port}` : orchestrationAddress(at)}`;
      }
      if (how === 'unasked') return 'running. Tailscale does not say whether it is on your tailnet';
      if (how === 'free') {
        return `running, but not on your tailnet. This puts it there: ${command('up')}`;
      }
      // `up` ends there with "run this again". Here that would be `status`: so it names `up`.
      const held = ENDINGS.reduce(
        (said, ending) =>
          said.replace(
            ending,
            (_, first, by) => `${first}${by} (and this then puts it there: ${command('up')})`,
          ),
        written(how.held),
      );
      return `running, but not on your tailnet: ${held}`;
    };
    const how = up
      ? await running()
      : state
        ? 'stopped'
        : 'not known: systemd does not answer this user';
    io.stdout(`  orchestration  ${how}\n`);
    // Of a board that runs. Neither stops it, so neither changes how this ends, as for `server up`.
    for (const one of up ? await part.beside() : []) {
      const where = one.runs ? await running(one.port) : `stopped. This says why: ${one.why}`;
      io.stdout(`    ${one.name.padEnd(13)}${where}\n`);
    }
  }
  // A backup that fails leaves its service running.
  const file = '/var/lib/onebrain-status/backup.json';
  const backup = await compose('exec', '--no-TTY', 'backup', 'cat', file);
  if (backup.code === 0) {
    const { failing, since, lastFullAt, searchIndex } = fromJson<Record<string, string>>(
      backup.stdout,
      "The backup's word on how it goes",
    );
    if (failing || searchIndex) well = false;
    io.stdout(
      failing
        ? `The backup is failing since ${written(since)}: ${written(failing)}. Its log: docker logs onebrain-backup-1\n`
        : `The last full backup: ${written(lastFullAt ?? 'none yet')}\n`,
    );
    // Only when something is missing: the server builds and renews that index by itself.
    if (searchIndex)
      io.stdout(
        `${written(searchIndex)}\n${await forIndex(searchIndex, saved, run, dir, command)}\n`,
      );
  }
  if (well) return 0;
  await mustBeAlone(run); // a restore has it stopped for a while
  if (left.length) io.stdout(`${unfinishedHere(left)}\n`);
  if (!runs) io.stdout(`Start it: ${command('up')}\n`);
  return 1;
}

/** What the server says when a connect link is for nobody on the team (domain/src/invite-link.ts). */
const NO_MEMBER = /^No member of that workspace has this email$/m;

/** Every command but `up` and `restore`, which bring what stands in for this machine with them. */
async function other(
  action: string | undefined,
  args: string[],
  io: Io,
  found: Found,
): Promise<number> {
  if (action === 'status') return status(args, io, found);
  if (action === 'link') {
    const { saved, run, compose, email, connect, command } = await open(args, io, found, {
      connect: { type: 'boolean' },
    });
    if (connect && email?.trim() === '') {
      throw new CliError(
        "--email is empty. Name the member the link is for, or leave it out: then it is for the server's first admin.",
        2,
      );
    }
    if (!(await must(compose('ps', '--quiet', '--status', 'running', 'postgres'))).trim()) {
      await mustBeAlone(run); // a restore has it stopped for a while
      throw new CliError(`One Brain is not running. Start it: ${command('up')}`);
    }
    // Without an email the server picks its one admin for a page link. A connect link names its person.
    const who = connect ? (email?.trim() ?? saved.email) : email;
    const whose = who ? ` for ${who}` : '';
    const kind = connect ? 'connect' : 'page';
    const link = await makeLink(compose, { workspace: saved.workspace, email: who }, kind).catch(
      (error) => {
        // That admin may have left the team since, and whoever asks named nobody. Any other failure
        // is not about them.
        const isAboutWho = error instanceof CliError && NO_MEMBER.test(error.message);
        if (connect && email === undefined && isAboutWho) {
          error.message += `\nThe link was to be for ${who}, the server's first admin. --email names another member.`;
        }
        throw error;
      },
    );
    io.stdout(`${link}\n`);
    io.stderr(
      connect
        ? `Run this on the machine to connect,${whose}, once, within 7 days:\n  ${SELF} connect '${link}'\n`
        : `It opens the admin page${whose}, once, within 15 minutes.\n`,
    );
    return 0;
  }
  if (action === 'down') {
    const { saved, run, dir, compose, command } = await open(args, io, found);
    const lock = await takeLock(run, dir); // not under the hands of a restore
    let off: string | null = null;
    // What the server and the part have on the tailnet is the folder's to say, also after a change
    // that was cut off.
    const left = (line: string) => io.stderr(`${line}\n`);
    const part = orchestration(run, io, thisMachine(null), () => [dir], undefined, left);
    let stopped: { here: boolean; off: string[] } = { here: false, off: [] };
    let problem: Error | null = null;
    /** The server's own address may still be on the tailnet: the command does not end well then. */
    let stays = false;
    try {
      if (lock.cutOff) await stopRestoring(run);
      // Before the server that it asks. When it cannot leave the tailnet, only the server stops.
      stopped = await part.stop().catch((error: Error) => {
        problem = error;
        return stopped;
      });
      // First: once Caddy has stopped, the address would lead to whatever takes its port next.
      off = await leaveTailnet(io.env, dir, left).catch((error: Error) => {
        stays = true;
        io.stderr(
          `The server's address may still be on your tailnet, and nothing answers there now:\n${error.message}${serverOffByHand(error)}\n`,
        );
        return null;
      });
      await must(compose('down'));
    } finally {
      await lock.release();
    }
    // `up` puts it back only when the settings still name it: a change that was cut off may not.
    const gone = off
      ? ` https://${off} is off your tailnet${off === saved.domain ? ' until then' : ''}.`
      : '';
    const { here, off: its } = stopped;
    const too = here
      ? ' The orchestration part is stopped too, and off your tailnet.'
      : its.length
        ? ` ${its.join(' and ')}, of the orchestration part, ${its.length > 1 ? 'are' : 'is'} off your tailnet too.`
        : '';
    io.stdout(
      `One Brain is stopped. Its data stays.${gone}${too} Start it again: ${command('up')}\n`,
    );
    // The server is stopped all the same. Whoever goes on after this must not take it for all done.
    if (!problem) return stays ? 1 : 0;
    throw new CliError(
      `The orchestration part was not stopped: ${(problem as Error).message}${await part.where('.').catch(() => '')}\nOnce that is mended, run this again: ${command('down')}`,
    );
  }
  io.stderr(`${USAGE}\n`);
  return 2;
}

export default {
  name: 'server',
  describe: USAGE,
  run: async ([action, ...args], io) => {
    if (action === 'up' || action === 'restore') {
      const terminal = process.stdin.isTTY && process.stderr.isTTY;
      return (action === 'up' ? up : restore)(args, io, thisMachine(terminal ? askPerson : null));
    }
    // Wherever one of them ends: what it leaves on the tailnet with nothing behind it is said last.
    const work = (found: Found) => other(action, args, io, found);
    return lastLook(args, io, thisMachine(null), work, action === 'status');
  },
} satisfies Command;
