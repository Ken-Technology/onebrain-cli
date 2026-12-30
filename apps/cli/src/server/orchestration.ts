import { createHash } from 'node:crypto';
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { userInfo } from 'node:os';
import { basename, join } from 'node:path';
import { CliError, type Io } from '../client.ts';
import { giveAgents, takeFromAgents } from './agent-files.ts';
import { serverDir } from './dir.ts';
import { lastLines, must, type Result, type Run } from './docker.ts';
import { program } from './program.ts';
import { folderOf } from './servers.ts';
import type { Saved } from './settings.ts';
import {
  mayPublishPart,
  offByHand,
  type Part,
  partMayBeOnTailnet,
  partRoots,
  publishPart,
  tailnetName,
  takeOffPart,
  wroteDownAt,
} from './tailnet.ts';
import { onTailnet } from './templates.ts';
import { type Around, addressOf, type Step } from './up.ts';

// The optional orchestration part (`server up --with orchestration`): the board where agents ask and a
// person answers. It runs beside the server's containers as a systemd unit of this user, and not in a
// container: it asks the kernel which account opened a connection, which is how it knows Tailscale from
// any other program, and behind a port that Docker publishes every caller looks the same. It also works
// with this user's own tmux sessions, ssh keys and agents.

/** On this machine. Tailscale hands both addresses on to it. */
const PORT = 8766;
const HERE = `http://127.0.0.1:${PORT}`;
/** The server of the pages agents write, on this machine alone: the app asks it for them. */
const SHARE_PORT = 8765;
/** Its https ports on the tailnet: the app, and the pages agents write, which get no sign-in. */
const APP = 8446;
const PAGES = 8448;
/** The web terminal: its gate, on this machine alone, and its https port on the tailnet. */
const GATE_PORT = 7682;
const TERMINAL = 8447;
/** All three, for what looks at the tailnet without it (last-look.ts). */
export const PART_PORTS = [APP, PAGES, TERMINAL];
/**
 * How long a command waits for Tailscale when it only looks at what the tailnet serves, in ms: the
 * last look of every command, and `status`. One that gets no answer says so, and ends.
 */
export const LOOK_WAIT = 10_000;
/**
 * What the tailnet does with one of its addresses, by Tailscale's own word: it leads to the part,
 * `up` would put it there (`free`), `up` would not, in the words that it would say (`held`), or
 * Tailscale did not say.
 */
export type There = 'served' | 'free' | 'unasked' | { held: string };
/** Why the agents have no command while systemd does not have the port that it sends to. */
const TO_ANYONE =
  'and what agents write with the command would go to whatever program takes that port';
/** How `where` ends the line of an address that is off the tailnet, before what puts it back. */
export const NOT_THERE = 'is not on your tailnet';
const UNIT = 'onebrain-orchestration.service';
/** Has the port, and hands it to the app: so nobody else can take it while the app starts again. */
const SOCKET = 'onebrain-orchestration.socket';
const COLLECT = 'onebrain-orchestration-collect.service';
const TIMER = 'onebrain-orchestration-collect.timer';
const SHARE = 'onebrain-orchestration-share.service';
/** Has the port of the pages in the same way: the app sends its secret for a person's answer there. */
const SHARE_SOCKET = 'onebrain-orchestration-share.socket';
/** Only where `ttyd` is. Whoever has its port gets what a browser sends to the terminal's address. */
const TERM = 'onebrain-orchestration-term.service';
const TERM_SOCKET = 'onebrain-orchestration-term.socket';
/**
 * In the app's unit: systemd starts the app only while it has the port of the pages itself, and stops
 * it when it has that port no more. The app sends its secret and a person's sign-in to that port,
 * which is any program's once systemd lets go of it.
 */
const BOUND = `BindsTo=${SHARE_SOCKET}\nAfter=${SHARE_SOCKET}\n`;
/**
 * In the unit of an app that runs without the pages: where it asks for them. No program can have
 * port 0, so the kernel refuses the connection before a byte is sent, as for a server that is stopped.
 */
const NOBODY = `Environment="PULSE_SHARE_API=http://127.0.0.1:0/_comments/api/"\n`;
/** The app's unit as one that asks nobody for the pages, and that runs without their socket. */
const apart = (unit: string) =>
  (unit.includes(NOBODY) ? unit : unit.replace('\n[Service]\n', `\n[Service]\n${NOBODY}`)).replace(
    BOUND,
    '',
  );
/** What says why the pages or the terminal do not run: the socket why it cannot listen, its server the rest. */
const WHY_NO_PAGES = `journalctl --user --unit ${SHARE_SOCKET} --unit ${SHARE}`;
const WHY_NO_TERMINAL = `journalctl --user --unit ${TERM_SOCKET} --unit ${TERM}`;
const COPY = 'onebrain-orchestration-copy.service';
const NIGHTLY = 'onebrain-orchestration-copy.timer';
const TIMERS = [TIMER, NIGHTLY];
/** What starts with the machine. A socket goes before its service: that way both stop as one. */
const STARTS = [...TIMERS, SHARE_SOCKET, SHARE, TERM_SOCKET, TERM, SOCKET, UNIT];
/** What a timer starts. */
const RUNS = [COLLECT, COPY];
/** In the folder of code that answered: the units it ran from, for an update that has to go back. */
const KEPT_FILE = 'units.json';
/**
 * The file with a company's people, teams and repositories, which is theirs to edit. The app does not
 * start when the file it is told of is missing, so the first run makes one that names nobody yet.
 */
const SETTINGS = {
  variable: 'PULSE_SETTINGS',
  file: 'settings.toml',
  first: (at: string) => `# Your people, teams and repositories. After a change:
#   systemctl --user restart ${UNIT}

[addresses]
tailnet = "${orchestrationAddress(at)}"
share = "http://127.0.0.1:${SHARE_PORT}/share/"
`,
};

/**
 * Its keys to the memory: `PULSE_BRAIN_KEYS`. The app reads the file at each save. Each server of this
 * machine has a file of its own, so that a run writes and deletes the keys of its own server alone:
 * for the server in the folder that `--dir` leaves out it is this file, and for one in another folder
 * `brain-keys-<16 hex digits of the SHA-256 of that folder's path>.json` beside it. The unit names the
 * file of the server that it runs beside. `dir`: where the files of the server are, which after a
 * restore is a folder in the server's own.
 */
const KEYS_FILE = 'brain-keys.json';
function keysFileOf(home: string, folder: string, dir: string | undefined): string {
  const server = dir ? folderOf(dir) : serverDir(home);
  if (server === serverDir(home)) return join(folder, KEYS_FILE);
  const tag = createHash('sha256').update(server).digest('hex').slice(0, 16);
  return join(folder, `brain-keys-${tag}.json`);
}
/**
 * A key as One Brain makes it: its id of 12 letters and digits, which is no secret, stands before the
 * secret of 32.
 */
const KEY = /^ob_([0-9A-Za-z]{12})_[0-9A-Za-z]{32}$/;

/**
 * Runs the script orchestration-setup.ts of the server image, as an admin of the team. Its standard
 * output has the keys, so it comes back as it is and is never shown: not through `must`, which
 * prints what a command that failed said there.
 */
export type Setup = (...args: string[]) => Promise<Result>;

/**
 * The ids of the keys in the file, when they are for this team. Nothing else of a key leaves it. Only
 * a file as `remember` puts it there counts: this user's own, which nobody else reads, and no link,
 * whoever owns what that leads to. Asked of the file that is open, so it is the one that is read.
 * Opened without a wait: a named pipe there would hold the open until somebody writes to it, and the
 * command with it. What is no file has no keys, as a link has none.
 */
function keyIds(file: string, workspace: string): string[] {
  let open: number | null = null;
  try {
    open = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const its = fstatSync(open);
    if (!its.isFile() || its.uid !== process.getuid?.() || its.mode & 0o077) return [];
    const found = JSON.parse(readFileSync(open, 'utf8')) as {
      workspace: string;
      keys: Record<string, string>;
    };
    if (found.workspace !== workspace) return [];
    return Object.values(found.keys).flatMap((key) => KEY.exec(key)?.[1] ?? []);
  } catch {
    return []; // not there, a link, no file, or broken: there will be new ones
  } finally {
    if (open !== null) closeSync(open);
  }
}

type Keys = { workspace: string; keys: { linear: string; pages: string } };
/**
 * What the script may answer: to a call for the keys, and to the one that ends them. `took`: the
 * empty folders of the memory that it took as the part's own, which a person has to hear of.
 */
type Answer = (({ made: false } | ({ made: true } & Keys)) & { took: string[] }) | Ended;
type Ended = { made: false; left: number };
const FOLDERS = ['linear', 'pages'];

const isObject = (one: unknown): one is Record<string, unknown> =>
  typeof one === 'object' && one !== null && !Array.isArray(one);
/** A line of the script's output as an object, when it is one. Never its text. */
function objectOf(line: string): Record<string, unknown> | null {
  try {
    const one: unknown = JSON.parse(line);
    return isObject(one) ? one : null;
  } catch {
    return null; // not the text, and not the error that quotes it: it may hold a key
  }
}
/** Whether it has those fields and no other. */
const hasOnly = (one: Record<string, unknown>, ...fields: string[]) =>
  Object.keys(one).sort().join() === fields.sort().join();

/** The answer, when the line is one in every field: as the script prints it for this team. */
function answerIn(all: Record<string, unknown>, workspace: string, off: boolean): Answer | null {
  if (off) {
    const { made, left } = all;
    const counted = typeof left === 'number' && Number.isSafeInteger(left) && left >= 0;
    return hasOnly(all, 'made', 'left') && made === false && counted ? { made, left } : null;
  }
  // A server of an earlier release does not say it, and this one only when it took one: each of its
  // two folders once at most, and by its name.
  const { took = [], ...one } = all;
  if (!Array.isArray(took) || !took.every((folder) => FOLDERS.includes(folder))) return null;
  if (new Set(took).size !== took.length || ('took' in all && !took.length)) return null;
  if (hasOnly(one, 'made')) return one.made === false ? { made: false, took } : null;
  const { keys } = one;
  if (!hasOnly(one, 'made', 'workspace', 'keys') || one.made !== true) return null;
  if (one.workspace !== workspace || !isObject(keys) || !hasOnly(keys, 'linear', 'pages')) {
    return null;
  }
  const { linear, pages } = keys;
  if (typeof linear !== 'string' || typeof pages !== 'string') return null;
  if (!KEY.test(linear) || !KEY.test(pages)) return null;
  return { made: true, workspace, keys: { linear, pages }, took };
}

/** How the script ends when the person it was asked as is no admin of the team any more. */
export const NO_ADMIN = 3;
/**
 * Who the script named as the team's admin of today, asked with `--admin`: their id, which the next
 * call is asked as, and their email, which is said. Null for anything else.
 */
export function adminIn(stdout: string): { admin: string; email: string } | null {
  const one = objectOf(stdout.trimEnd().split('\n').at(-1) ?? '');
  if (!one || !hasOnly(one, 'admin', 'email')) return null;
  const { admin, email } = one;
  if (typeof admin !== 'string' || typeof email !== 'string') return null;
  const id = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
  return id.test(admin) && /^[^\s@]+@[^\s@]+$/.test(email) ? { admin, email } : null;
}

/**
 * What the script answered. Of one that failed only its standard error is told, which has no key. Its
 * answer is the last line of its standard output, the one line there that says `made`, and has the
 * fields that the script prints, each in its shape: of anything else nothing is taken, and nothing of
 * it is shown. A line of the server's log may stand before it, as after a wait for the database.
 */
async function answerOf(setup: Setup, workspace: string, ...args: string[]): Promise<Answer> {
  const { code, stdout, stderr } = await setup(...args);
  if (code !== 0) throw new CliError(lastLines(stderr) || `Docker ended with ${code}.`);
  const lines = stdout.trimEnd().split('\n').map(objectOf);
  // Not a line of the log that has such a field too: an answer says yes or no there.
  const said = lines.filter((one) => typeof one?.made === 'boolean');
  const last = lines.at(-1);
  const answer =
    said.length === 1 && last && said[0] === last
      ? answerIn(last, workspace, args.includes('--off'))
      : null;
  if (answer) return answer;
  throw new CliError('The server did not say what the orchestration part has in the memory.');
}

const LOOK = `import json, os, shutil, socket, sys
def taken(port):
    with socket.socket() as one:
        one.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        try:
            one.bind(("127.0.0.1", port))
        except OSError:
            return True
print(json.dumps({"fits": sys.version_info >= (3, 12), "taken": [port for port in map(int, sys.argv[1:]) if taken(port)], "root": os.getuid() == 0, "python": sys.executable, "ttyd": shutil.which("ttyd")}))`;

/**
 * Ends well when the process has the port at 127.0.0.1, by the kernel's word. An answer there says less:
 * while its own start fails again and again, any program of this machine can take the port and answer.
 */
export const HOLDS = `import os, socket, sys
port, pid = int(sys.argv[1]), sys.argv[2]
at = "%08X:%04X" % (int.from_bytes(socket.inet_aton("127.0.0.1"), sys.byteorder), port)
rows = [line.split() for line in open("/proc/net/tcp")][1:]
listens = {"socket:[%s]" % row[9] for row in rows if row[1] == at and row[3] == "0A"}
def leads(file):
    try:
        return os.readlink(file)
    except OSError:
        return None # closed in between
files = "/proc/%s/fd/" % pid
sys.exit(not any(leads(files + one) in listens for one in os.listdir(files)))`;

/**
 * Starts the terminal's gate, the program in the first argument, at the port that systemd has and hands
 * over. The gate takes a port itself, which would be anyone's each time it starts again. It goes on only
 * with the one socket that systemd handed to this very process, and only when that is what the gate
 * asks for: a socket that listens at the gate's own address, which only a TCP socket does there, as
 * the server of the pages has it (orchestration/share/server.py). Started any other way, descriptor 3
 * is whatever stands there: a file, a socket of another kind or at another address. The variables go
 * first, so that `ttyd`, which the gate starts after it has its port, does not read them as its own.
 */
export const GATE = `import os, runpy, socket, socketserver, sys
pid, count, _ = (os.environ.pop(name, None) for name in ("LISTEN_PID", "LISTEN_FDS", "LISTEN_FDNAMES"))
def refuse():
    sys.exit("systemd did not hand this process the port of the web terminal. It starts as its unit alone: systemctl --user restart ${TERM}")
if (pid, count) != (str(os.getpid()), "1"):
    refuse()
def held(server):
    try:
        port = socket.socket(fileno=3)
        fits = port.getsockname() == server.server_address and port.getsockopt(socket.SOL_SOCKET, socket.SO_ACCEPTCONN)
    except OSError:
        fits = False
    if not fits:
        refuse()
    server.socket.close()
    server.socket = port
socketserver.TCPServer.server_bind = held
del sys.argv[0]
runpy.run_path(sys.argv[0], run_name="__main__")`;

/**
 * Has the address in that file follow this machine's name on the tailnet, as the units do: the one
 * that a run put there under the name `was`. The rest of the file is its owner's, and so is an address
 * of the part under any other name: those are answered, for the person to change.
 */
function follow(file: string, was: string | null, at: string): string[] {
  const text = readFileSync(file, 'utf8');
  const now = orchestrationAddress(at);
  // By a function: in a text put there, `$&` and its like would stand for what was found.
  const next = was ? text.replaceAll(`"${orchestrationAddress(was)}"`, () => `"${now}"`) : text;
  if (next !== text) {
    // In one move: a run that is cut off here leaves the file as it was, or as it is to be.
    writeFileSync(`${file}.new`, next, { mode: statSync(file).mode & 0o777 });
    renameSync(`${file}.new`, file);
  }
  // Also the address of its pages: no run writes that one, so a person did, under a name of then.
  const named = next.match(new RegExp(`https://[^\\s"'/:]+:(?:${APP}|${PAGES})(?!\\d)`, 'g')) ?? [];
  return [...new Set(named)].filter((one) => one !== now && one !== `https://${at}:${PAGES}`);
}

/** What a program printed as JSON, or null when it is something else. */
function read<T extends object>({ code, stdout }: Result): T | null {
  try {
    return code === 0 ? (JSON.parse(stdout) as T | null) : null;
  } catch {
    return null;
  }
}

/**
 * Where it runs: this machine's name on the tailnet, the Python that starts it, and `ttyd` where the
 * web terminal can run too.
 */
export type Place = { at: string; python: string; ttyd: string | null };
type Units = Record<string, string>;

export const orchestrationImage = ({ version, orchestration }: Saved) =>
  orchestration?.image ?? `ghcr.io/ken-technology/onebrain-orchestration:${version}`;
export const orchestrationAddress = (at: string) => `https://${at}:${APP}`;

/**
 * A machine's full name as DNS has it: letters, digits and hyphens between dots. Tailscale gives no
 * other. The name goes into the units, into the settings of the part and into what Tailscale is told,
 * where a line's end, a quote, a `%` or a `$` would say something else than a name.
 */
const DNS_NAME =
  /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/i;

/**
 * Whether it is one. What a hand wrote into the settings of a server as the part's name may be none.
 * Nor is a name whose last part is a number, as four numbers between dots are: an address reads it
 * as one of the internet's. Nor one that no address can have, as `xn--` before what is no encoding
 * of a name: the API refuses the file that names it. So an address has to take it, and give it back.
 */
export function isName(at: string): boolean {
  if (!DNS_NAME.test(at) || /(^|\.)(\d+|0x[0-9a-f]*)$/i.test(at)) return false;
  return URL.parse(orchestrationAddress(at))?.hostname === at.toLowerCase();
}

/** systemd ends a line at each of the two, and the rest would be a setting of its own. */
const inOneLine = (text: string) => text.replaceAll('\n', '\\n').replaceAll('\r', '\\r');
/** A line of a unit. systemd reads % and quotes in it. */
const quoted = (text: string) =>
  inOneLine(`"${text.replace(/[\\"]/g, (one) => `\\${one}`).replaceAll('%', '%%')}"`);
/** An argument of a command there, where systemd also puts in what a `$` names. */
const argument = (text: string) => quoted(text).replaceAll('$', () => '$$');

/**
 * The units, by file name. `code` is the folder of its code, `folder` the one of all it keeps, and
 * `keys` the file with the keys of the server it runs beside.
 */
export function renderUnits(
  saved: Saved,
  { at, python, ttyd }: Place,
  folder: string,
  code: string,
  keys = join(folder, KEYS_FILE),
): Units {
  const { owner } = saved.orchestration as NonNullable<Saved['orchestration']>;
  const env = {
    PULSE_DATA_DIR: join(folder, 'data'),
    PULSE_BRAIN_DIR: join(folder, 'brain'),
    PULSE_BRAIN_URL: addressOf(saved),
    PULSE_BRAIN_KEYS: keys,
    [SETTINGS.variable]: join(folder, SETTINGS.file),
    PULSE_SIGN_IN: 'tailscale',
    PULSE_LOGINS: owner,
    PULSE_TAILNET_LOGINS: owner,
    PULSE_ORIGINS: orchestrationAddress(at),
    PULSE_PAGES_SITE: `https://${at}:${PAGES}`,
    ...(ttyd && { PULSE_TERMINAL: `https://${at}:${TERMINAL}/?arg=` }),
    PULSE_CODING_LOCAL: at.split('.')[0] as string,
    PULSE_TZ: Intl.DateTimeFormat().resolvedOptions().timeZone,
    PULSE_UI: 'new',
    PULSE_LOOK: '2',
    PULSE_RANKING_OWN_RUN: '1', // collect then leaves the public ranking out
    PULSE_COLLECT_UNIT: COLLECT, // a retry in the app waits for this one, and reads nothing twice
  };
  // Its folder stands without quotes, and there systemd reads no `\n`: one with a line end in its name is
  // then not found, and nothing starts.
  const inCode = (values: Record<string, string>) =>
    `WorkingDirectory=${inOneLine(code.replaceAll('%', '%%'))}\n${Object.entries(values)
      .map(([name, value]) => `Environment=${quoted(`${name}=${value}`)}\n`)
      .join('')}ExecStart=${quoted(python)}`;
  const service = `${inCode(env)} -m pulse`;
  const share = inCode({
    // What a page's link starts with, and who may show a page in a frame: the board alone.
    SHARE_COMMENTS_URL: `${orchestrationAddress(at)}/pages/${env.PULSE_CODING_LOCAL}/`,
    SHARE_FRAME_ANCESTORS: orchestrationAddress(at),
  });
  const head = `# Made by onebrain server up, which writes it again each time. Your own lines go into a drop-in:
#   systemctl --user edit ${UNIT}
[Unit]
`;
  // systemd closes a socket whose limit is reached, and its port is then anyone's: so it has none.
  const socket = (
    what: string,
    port: number,
  ) => `${head}Description=One Brain orchestration: ${what}
StartLimitIntervalSec=0

[Socket]
ListenStream=127.0.0.1:${port}
TriggerLimitIntervalSec=0

[Install]
WantedBy=sockets.target
`;
  // ttyd has no sign-in, so it listens where only this account comes, and the gate is the way to it: that
  // one asks Tailscale at each request who is there. The app looks for the page in this very folder.
  const run = '%t/ttyd-pulse';
  const terminal: Units = ttyd
    ? {
        [TERM_SOCKET]: socket(
          'the port of the web terminal, held while its gate starts again',
          GATE_PORT,
        ),
        [TERM]: `${head}Description=One Brain orchestration: the web terminal (127.0.0.1:${GATE_PORT}, behind tailscale serve)
Requires=${TERM_SOCKET}
After=${TERM_SOCKET}
StartLimitIntervalSec=0

[Service]
RuntimeDirectory=ttyd-pulse
RuntimeDirectoryMode=0700
ExecStartPre=${quoted(python)} deploy/term-page.py ${argument(ttyd)} ${run}/index.html
${inCode({
  // Which machines a terminal may be on: the app's settings and its database say it.
  PULSE_DATA_DIR: env.PULSE_DATA_DIR,
  [SETTINGS.variable]: join(folder, SETTINGS.file),
})} -c ${argument(GATE)} deploy/ttyd-gate --listen 127.0.0.1:${GATE_PORT} --upstream ${run}/ttyd.sock --port ${TERMINAL} ${argument(`--login=${owner}`)} --frame-ancestors ${orchestrationAddress(at)} -- ${argument(ttyd)} --interface ${run}/ttyd.sock --index ${run}/index.html --writable --url-arg ${argument(join(code, 'deploy/term-attach.sh'))}
Restart=always
RestartSec=5

[Install]
WantedBy=default.target
`,
      }
    : {};
  return {
    ...terminal,
    [SOCKET]: socket('its port, held while the app starts again', PORT),
    [SHARE_SOCKET]: socket(
      'the port of the pages, held while their server starts again',
      SHARE_PORT,
    ),
    [SHARE]: `${head}Description=One Brain orchestration: the pages agents write (127.0.0.1:${SHARE_PORT})
Requires=${SHARE_SOCKET}
After=${SHARE_SOCKET}
StartLimitIntervalSec=0

[Service]
${share} share/server.py --bind 127.0.0.1 --port ${SHARE_PORT}
Restart=on-failure
RestartSec=2

[Install]
WantedBy=default.target
`,
    [COPY]: `${head}Description=One Brain orchestration: a copy of its data

[Service]
Type=oneshot
${service} copy
Nice=19
CPUSchedulingPolicy=idle
IOSchedulingClass=idle
TimeoutStartSec=1h
`,
    [NIGHTLY]: `${head}Description=One Brain orchestration: a copy of its data every night

[Timer]
OnCalendar=daily
RandomizedDelaySec=1h
Persistent=true

[Install]
WantedBy=timers.target
`,
    [COLLECT]: `${head}Description=One Brain orchestration: reads GitHub, Linear and the agents' sessions

[Service]
Type=oneshot
${service} collect
Nice=19
CPUSchedulingPolicy=idle
IOSchedulingClass=idle
TimeoutStartSec=1h
`,
    [TIMER]: `${head}Description=One Brain orchestration: reads again every 10 minutes

[Timer]
OnBootSec=2min
OnActiveSec=1min
OnUnitInactiveSec=10min

[Install]
WantedBy=timers.target
`,
    // Last: `isHere` looks for this one, and what stops it needs the others.
    [UNIT]: `${head}Description=One Brain orchestration (127.0.0.1:${PORT}, behind tailscale serve)
Requires=${SOCKET}
After=${SOCKET}
${BOUND}StartLimitIntervalSec=0

[Service]
${service} serve --host 127.0.0.1 --port ${PORT}
Restart=on-failure
RestartSec=2

[Install]
WantedBy=default.target
`,
  };
}

/**
 * `folders`: the folders of the servers here whose commands may have put it on the tailnet. What they
 * told Tailscale is written down there (tailnet.ts), and the first is the server it runs beside now.
 * `published`: where the settings of that server say that this machine had it on the tailnet. `left`
 * hears of what stays as it is and a person has to know: on the tailnet, where it may be its own, and
 * in its settings, which are theirs. And of a folder of the memory that it took for its own.
 */
export function orchestration(
  run: Run,
  io: Io,
  around: Around,
  folders: () => (string | null | undefined)[] = () => [],
  published?: string,
  left?: (line: string) => void,
) {
  const folder = join(io.home, '.onebrain-orchestration');
  const codes = join(folder, 'code');
  const units = join(io.home, '.config/systemd/user');
  const tailscale = program('tailscale', io.env);
  const python3 = program('python3', io.env);
  // A stop takes as long as the program does. After 90 seconds systemd kills it, and waits as long
  // again: only then has systemctl given no answer. The rest of what is asked here ends at once.
  const systemctl = program('systemctl', io.env, 5 * 60_000);
  const user: Run = (...args) => systemctl('--user', ...args);
  /** What systemd says of it, like `active`. Nothing when systemd does not answer this user. */
  const state = async (unit = UNIT) => (await user('is-active', unit)).stdout.trim();
  /** Whether systemd has its port for it, also while the app itself does not run. */
  const kept = async (socket = SOCKET) => (await state(socket)) === 'active';
  /**
   * The same for one of its addresses on the tailnet, by its port there: the terminal's goes by the
   * terminal's socket, the board's by its own. The pages come through the board from their server, so
   * their address needs both of those.
   */
  const keeps = async (port: number) =>
    port === TERMINAL
      ? kept(TERM_SOCKET)
      : (await kept()) && (port !== PAGES || (await kept(SHARE_SOCKET)));
  /** Whether it is on this machine, also when the settings of the server here do not know of it. */
  const isHere = () => existsSync(join(units, UNIT));
  /** The name on the tailnet that its unit was made for. */
  const madeFor = () =>
    isHere()
      ? /PULSE_ORIGINS=https:\/\/([^:"]+):/.exec(readFileSync(join(units, UNIT), 'utf8'))?.[1]
      : undefined;
  /** The name it has or is to have on the tailnet, which this machine may not have any more. */
  let known = madeFor() ?? published ?? null;
  const dirs = () => [...new Set(folders().filter((one): one is string => !!one))];
  /** Whether its units or its socket are on this machine, whatever the settings of a server say. */
  const isAround = async () => isHere() || existsSync(join(units, SOCKET)) || (await kept());
  /** Whether a command of these folders wrote down that it put it on the tailnet. Asks nobody. */
  const noted = () => dirs().some((dir) => wroteDownAt(dir, PART_PORTS));
  /** What the tailnet may have of it. Whose an entry there is, the folders say, and not its port. */
  const its = (): Part => ({ ports: [APP, PAGES], to: PORT, names: [madeFor(), published, known] });
  /** The same of the terminal. Where there is none, only what a command wrote down counts as its own. */
  const itsTerminal = (): Part => ({
    ports: [TERMINAL],
    to: GATE_PORT,
    names: here([TERM]).length ? its().names : [],
  });
  /** False: it never was on the tailnet, and Tailscale is not asked. */
  const mayBeThere = (one: Part) => dirs().some((dir) => partMayBeOnTailnet(dir, one));
  /** Whether it runs on the port that systemd has for it, at 127.0.0.1 and nowhere else. */
  async function holds(): Promise<boolean> {
    if (!(await kept()) || (await state()) !== 'active') return false;
    const pid = (await user('show', '--property', 'MainPID', '--value', UNIT)).stdout.trim();
    return (await python3('-c', HOLDS, String(PORT), pid)).code === 0;
  }
  const answers = async () => (await holds()) && (await around.answers(`${HERE}/`));
  /**
   * Whether the app shows the pages: its unit is bound to their socket, systemd has that socket, and
   * their server runs.
   */
  async function shows(): Promise<boolean> {
    if (!isHere() || !readFileSync(join(units, UNIT), 'utf8').includes(BOUND)) return false;
    return (await kept(SHARE_SOCKET)) && (await state(SHARE)) === 'active';
  }

  /**
   * Takes its addresses off the tailnet, where they would lead to whatever takes its port next. Answers
   * the ones it took off.
   */
  async function leave(all = [its(), itsTerminal()]): Promise<string[]> {
    const off: string[] = [];
    for (const dir of dirs()) {
      for (const one of all) off.push(...(await takeOffPart(tailscale, dir, one, left)));
    }
    return off;
  }
  /** How far `stop` got with its units in this run. */
  let halted: 'no' | 'partly' | 'yes' = 'no';
  /** Whether systemd started the terminal of the units that are here. An older one may still run. */
  let started = false;
  const terminalIsUp = async () => (await kept(TERM_SOCKET)) && (await state(TERM)) === 'active';
  const terminalRuns = async () => started && (await terminalIsUp());
  /**
   * For `status`, under the line of a board that runs: the pages and the web terminal, where their
   * units are on this machine. Whether each runs, its port on the tailnet, and what says why it does
   * not run.
   */
  const beside = async () => {
    const line = (name: string, runs: boolean, port: number, why: string) => ({
      name,
      runs,
      port,
      why,
    });
    return [
      ...(here([SHARE]).length ? [line('pages', await shows(), PAGES, WHY_NO_PAGES)] : []),
      ...(here([TERM]).length
        ? [line('terminal', await terminalIsUp(), TERMINAL, WHY_NO_TERMINAL)]
        : []),
    ];
  };
  /**
   * For `status`: what the tailnet does with each of its addresses under the name `at`, by the port
   * there. Tailscale says it, and not what a run wrote down: a hand may have put an address there, or
   * taken one off, and the note of it may be gone. Asked once for all of them, when the first is
   * asked for, and read as every command reads it (tailnet.ts). An address that leads to the part's
   * port of this machine is served, whoever put it there. Without a port: the board's own address.
   */
  function tailnetSays(at: string): (port?: number) => Promise<There> {
    const quick = program('tailscale', io.env, LOOK_WAIT);
    const said = new Map<string, Promise<Result>>();
    const ask: Run = (...args) => {
      const asked = args.join(' ');
      if (!said.has(asked)) said.set(asked, quick(...args));
      return said.get(asked) as Promise<Result>;
    };
    /** Null where Tailscale gave no answer that says it. */
    const told = async <T>(read: () => Promise<T>): Promise<T | null> => {
      try {
        const answer = await read();
        // A machine without Tailscale reads as one that serves nothing: it did not say so.
        const all = await Promise.all(said.values());
        return all.some(({ code }) => code === 127) ? null : answer;
      } catch (error) {
        if (error instanceof CliError) return null;
        throw error;
      }
    };
    return async (port = APP) => {
      const [dir] = dirs();
      if (!dir) return 'unasked';
      const to = port === TERMINAL ? GATE_PORT : PORT;
      const one: Part = { ports: [port], to, names: [at] };
      const roots = await told(() => partRoots(ask, dir, one));
      if (!roots) return 'unasked';
      const leads = `http://127.0.0.1:${to}`;
      if (roots.some((root) => root.domain === at && root.to === leads)) return 'served';
      // Whether `up` would put it there, by its own look at the same answer: so what throws here is
      // what it would say of the port, and nothing about Tailscale.
      return mayPublishPart(ask, dir, one, at).then(
        (): There => 'free',
        (error: unknown): There => {
          if (error instanceof CliError) return { held: error.message };
          throw error;
        },
      );
    };
  }
  /**
   * Has the tailnet lead to it, last of all: only while it has its port itself and answers there. The
   * address of the pages only while it shows them, and the terminal's only while that runs: neither
   * keeps the board from the tailnet.
   */
  async function arrive(at: string): Promise<void> {
    if (!(await answers())) throw new CliError('It does not answer any more.');
    const dir = dirs()[0] as string;
    const ports = (await shows()) ? [APP, PAGES] : [APP];
    await publishPart(tailscale, dir, { ...its(), ports }, at);
    if (!(await terminalRuns())) return;
    await publishPart(tailscale, dir, itsTerminal(), at).catch((error: Error) =>
      left?.(`The web terminal is not on your tailnet: ${error.message}`),
    );
  }
  /** Before the server changes: an address that leads to a port it lost goes. Else all stay. */
  async function tidy(): Promise<void> {
    if (mayBeThere(its()) && !(await holds())) await leave([its()]);
    if (mayBeThere(itsTerminal()) && !(await kept(TERM_SOCKET))) await leave([itsTerminal()]);
  }
  /**
   * Where its addresses stand after a failure, for a person. `off` ends the line of one that is off.
   * What is not `well` leaves the tailnet first.
   */
  async function where(off: string, isWell = holds): Promise<string> {
    let said = '';
    for (const part of [its(), itsTerminal()]) {
      if (!mayBeThere(part)) continue;
      const well = await (part.to === PORT ? isWell() : kept(TERM_SOCKET));
      if (!well) await leave([part]).catch(() => {}); // the line below then says that it is still there
      const all = await Promise.all(dirs().map((dir) => partRoots(tailscale, dir, part)));
      const own = all
        .flat()
        .filter((one) => one.whose === 'ours' && one.to === `http://127.0.0.1:${part.to}`);
      for (const port of part.ports) {
        const at = own.filter((one) => one.port === port);
        const leads = at.find((one) => one.domain === known) ?? at[0];
        if (!leads && known === null) continue;
        said += `\nhttps://${leads?.domain ?? known}:${port} `;
        if (!leads) said += `${NOT_THERE}${off}`;
        else if (well) said += 'leads to the orchestration part on your tailnet.';
        else
          said += `still leads to port ${part.to} of this machine, where the orchestration part does not answer. ${await offByHand(tailscale, leads)}`;
      }
    }
    return said;
  }
  /** Of these units, the ones that are here: a version from before one of them has fewer. */
  const here = (names: string[]) => names.filter((name) => existsSync(join(units, name)));
  /** Has systemd know these units, and no other of ours. */
  async function put(files: Units): Promise<Result> {
    const gone = here([...STARTS, ...RUNS]).filter((name) => !(name in files));
    if (gone.length) await user('disable', '--now', ...gone);
    for (const name of gone) rmSync(join(units, name));
    for (const [name, content] of Object.entries(files)) {
      // An app that is not bound to the socket of the pages, as a version from before them: it asks
      // nobody for them. So no unit from here starts an app that asks a port which may not be ours.
      const asks = name !== UNIT || content.includes(BOUND);
      writeFileSync(join(units, name), asks ? content : apart(content));
    }
    return user('daemon-reload');
  }
  /**
   * Starts the server of the pages, before the app, so that the app finds them. The app may ask it
   * only while systemd has its port: else the app's unit is written again as one that asks nobody,
   * and the app starts without the pages. What `shows` then answers, `start` says.
   */
  async function pages(files: Units): Promise<void> {
    if (!(SHARE_SOCKET in files)) return;
    await user('restart', SHARE); // its socket starts with it, and stays through this
    if (await kept(SHARE_SOCKET)) return;
    writeFileSync(join(units, UNIT), apart(files[UNIT] as string));
    await must(user('daemon-reload'));
  }

  /**
   * Whether the server would have a port of this machine that the part has: Caddy has the server's
   * there on a tailnet, and the API itself on a machine alone.
   */
  const takesPort = ({ domain, port }: Saved) =>
    [PORT, SHARE_PORT, GATE_PORT].includes(port) && (domain === null || onTailnet(domain));
  /**
   * Throws when the server would take such a port. Then neither of the two can run. `forgotten`: the
   * settings of the server do not name the part, and it is on this machine all the same.
   */
  function mustBeApart(saved: Saved, forgotten = false): void {
    if (takesPort(saved)) {
      throw new CliError(
        `The orchestration part ${forgotten ? 'is on this machine, though the settings of this server do not name it, and has' : 'needs'} port ${saved.port} of this machine. Give the server another one with --port.${forgotten ? ' Or take the part off in the same run: --without orchestration' : ''}`,
      );
    }
  }

  /** All that would stop it, before anything of it is made. */
  async function check(saved: Saved): Promise<Place> {
    if (around.platform !== 'linux') {
      throw new CliError(
        'The orchestration part runs on Linux only. One Brain itself runs here without it.',
      );
    }
    if (saved.domain === null) {
      throw new CliError(
        "People sign in to One Brain from the orchestration part, which must not travel over plain http. Give the server a domain with --domain: this machine's full name on your tailnet, or a public one.",
      );
    }
    const looked = await python3('-c', LOOK, ...[PORT, SHARE_PORT, GATE_PORT].map(String));
    const {
      fits,
      taken = [],
      root,
      python,
      ttyd,
    } = read<{
      fits?: boolean;
      taken?: number[];
      root?: boolean;
      python?: string;
      ttyd?: string | null;
    }>(looked) ?? {};
    if (!fits || !python) {
      throw new CliError(
        'The orchestration part needs Python 3.12 or newer as python3 on this machine. Ubuntu has it from 24.04 on.',
      );
    }
    if (root) {
      throw new CliError(
        'Run this as the user whose agents work on this machine, not as root: the orchestration part takes what root sends for Tailscale.',
      );
    }
    const bus = await user('show-environment');
    if (bus.code !== 0) {
      throw new CliError(
        `systemd does not answer this user: ${bus.stderr.trim() || 'it is not here'}\nThe orchestration part runs as a unit of yours. Sign in to this machine as this user (with ssh, not through sudo or su), then run this again.`,
      );
    }
    for (const port of taken) {
      if (port === GATE_PORT || (await kept(port === PORT ? SOCKET : SHARE_SOCKET))) continue;
      throw new CliError(
        `Another program has port ${port} of this machine, which the orchestration part needs.`,
      );
    }
    const at = await tailnetName(tailscale, 'The orchestration part is opened on your tailnet');
    if (!isName(at)) {
      throw new CliError(
        `Tailscale gives this machine the name ${JSON.stringify(at)} on your tailnet, which is no DNS name: the orchestration part is not set up under it.`,
      );
    }
    await mayPublishPart(tailscale, dirs()[0] as string, its(), at);
    // Publishing is the last step. Without this answer it says by itself what is missing.
    const prefs = read<{ OperatorUser?: string }>(await tailscale('debug', 'prefs'));
    if (prefs && prefs.OperatorUser !== userInfo().username) {
      throw new CliError(
        'This user may not change what Tailscale serves. Allow it once, then run this again: sudo tailscale set --operator=$USER',
      );
    }
    return { at, python, ttyd: await forTerminal(at, ttyd, taken.includes(GATE_PORT)) };
  }

  /** `ttyd`, when the web terminal can run here. Else null, and a line says why: all else works without. */
  async function forTerminal(at: string, ttyd: string | null | undefined, taken: boolean) {
    let why = 'Install ttyd, a package of most systems, and run this again.';
    if (ttyd) {
      try {
        if (taken && !(await kept(TERM_SOCKET))) {
          throw new CliError(`Another program has port ${GATE_PORT} of this machine.`);
        }
        await mayPublishPart(tailscale, dirs()[0] as string, itsTerminal(), at);
        return ttyd;
      } catch (error) {
        if (!(error instanceof CliError)) throw error;
        why = error.message;
      }
    }
    // Who runs the part without one knows it: only the first run says that there could be one.
    if (ttyd || here([TERM]).length || !isHere()) left?.(`There is no web terminal. ${why}`);
    return null;
  }

  /**
   * Starts what the units say. Null once it answers, else what systemd said to it, if anything. The
   * first start of a version may change its database before it answers: it has as long as the API.
   */
  async function restart(files: Units): Promise<string | null> {
    await pages(files);
    // Before the app too, as the pages. When it does not start the app does, and `start` says it.
    started = here([TERM]).length > 0 && (await user('restart', TERM)).code === 0;
    const { code, stderr } = await user('restart', UNIT);
    if (code !== 0) return stderr; // the one from before may still run, and answer
    for (const end = around.now() + 3 * 60_000; around.now() < end; ) {
      if (await answers()) {
        await must(user('restart', ...here(TIMERS)));
        return null;
      }
      await around.sleep(1000);
    }
    return '';
  }

  /**
   * Takes the agents' command and its guide away for now (agent-files.ts): the command sends what
   * agents write to the port of the pages, and shows them what answers there as a person's words. So
   * they have it only while systemd has that port, and a later run gives both back. One line says so:
   * `why` the port is not systemd's, and `back`, what gives them back. Where nothing of the part's was
   * there, nothing is taken and nothing said: false.
   */
  function takeAgents(why: string, back: string): boolean {
    const stay: string[] = [];
    const took = takeFromAgents(io.home, (line) => stay.push(line), true);
    if (!took && !stay.length) return false;
    const but = stay.length ? `, but for what could not be: ${stay.join('; ')}` : '';
    left?.(
      `Your agents have no command share-comments and no guide to it from this part now: ${why}, ${TO_ANYONE}. What an earlier run gave them is taken away${but}. ${back}`,
    );
    return true;
  }
  /**
   * The same in a run that finds the port lost. That run gives them neither, so it says so also where
   * there was nothing to take. `next`: the run that gives them both, as the start of a sentence.
   */
  function giveNone(next: string): void {
    const why = `systemd does not have port ${SHARE_PORT} of this machine`;
    if (takeAgents(why, `${next} gives them back.`)) return;
    left?.(
      `Your agents get no command share-comments and no guide to it from this run: ${why}, ${TO_ANYONE}. ${next} gives them both, where you have none of your own.`,
    );
  }

  /** Brings it to this version and these settings, and waits until it answers. */
  async function start(step: Step, saved: Saved, place: Place): Promise<void> {
    let before: Units | null = null;
    let now: Units = {};
    let code = '';
    await step('Putting the orchestration part in place', [], async () => {
      await must(program('loginctl', io.env)('enable-linger')); // it runs with nobody signed in
      for (const one of ['code', 'data', 'brain']) {
        mkdirSync(join(folder, one), { recursive: true, mode: 0o700 });
      }
      const kept = readdirSync(codes).map((one) => join(codes, one, KEPT_FILE));
      const good = kept.find((file) => existsSync(file));
      if (good) before = JSON.parse(readFileSync(good, 'utf8')) as Units;
      code = mkdtempSync(join(codes, `${saved.version}-`));
      // Its image holds files alone, so it never runs: a container is made to copy them out.
      const made = (await must(run('create', orchestrationImage(saved), 'none'))).trim();
      try {
        await must(run('cp', `${made}:/orchestration/.`, code));
      } finally {
        await run('rm', made);
      }
      const own = join(folder, SETTINGS.file);
      if (!existsSync(own)) writeFileSync(own, SETTINGS.first(place.at));
      const others = follow(own, known, place.at);
      if (others.length) {
        const pages = others.some((one) => one.endsWith(`:${PAGES}`))
          ? `, with its pages at https://${place.at}:${PAGES}`
          : '';
        left?.(
          `${own} names ${others.join(' and ')}, and the orchestration part is at ${orchestrationAddress(place.at)} now${pages}. The file is yours: change the address there, then run: systemctl --user restart ${UNIT}`,
        );
      }
      mkdirSync(units, { recursive: true });
      // From here on a start of the machine starts a version that never answered.
      await leave();
      known = place.at;
      now = renderUnits(saved, place, folder, code, keysFile());
      writeFileSync(join(code, `${KEPT_FILE}.new`), JSON.stringify(now));
      await must(put(now));
      await must(user('enable', ...here(STARTS)));
    });
    await step('Starting the orchestration part', [], async () => {
      await user('stop', ...TIMERS, ...RUNS); // nothing reads with one version while the other one starts
      const refused = await restart(now);
      if (refused === null) return;
      const other =
        !(await holds()) && (await around.answers(`${HERE}/`))
          ? ` Another program answers at port ${PORT} of this machine.`
          : '';
      const journal = program('journalctl', io.env);
      const both = ['--unit', SOCKET, '--unit', UNIT];
      const log = await journal('--user', ...both, '--lines', '20', '--output', 'cat');
      // Back to the code and the settings that answered before, which are still here.
      let back = '';
      if (before) {
        await put(before);
        back = ' The one that ran before does not answer either.';
        if ((await restart(before)) === null) {
          back = ' The one that ran before is started again.';
          // Not one that was made for another name. What comes of it, `where` says below.
          if (madeFor() === place.at) await arrive(place.at).catch(() => {});
        }
      } else await user('disable', '--now', ...here(STARTS));
      // What the agents have from an earlier run would send to a port that is anyone's now.
      if (!(await kept(SHARE_SOCKET))) {
        giveNone('The next run that starts the part with that port');
      }
      throw new CliError(
        `It does not answer.${other}${back} Its last lines:\n${`${refused}${log.stdout}`.trimEnd()}`,
      );
    });
    renameSync(join(code, `${KEPT_FILE}.new`), join(code, KEPT_FILE)); // it answered: a good one
    // Nothing of this keeps the board from the tailnet. Its socket says why it cannot listen, its server the rest.
    if (!(await shows())) {
      left?.(
        `The server of the pages does not run, so the orchestration part runs without them, and https://${place.at}:${PAGES} is not on your tailnet. This says why: ${WHY_NO_PAGES}\n  Once that is mended, run this again.`,
      );
    }
    if (here([TERM]).length && !(await terminalRuns())) {
      left?.(
        `The web terminal does not run, and is not on your tailnet. This says why: ${WHY_NO_TERMINAL}`,
      );
    }
    // Only while systemd has the port of the pages: the command sends what agents write to that port,
    // and shows them what answers there as a person's words. A run that finds the port lost takes the
    // command and its guide away, also where an earlier run gave them, and says so in one line.
    if (await kept(SHARE_SOCKET)) giveAgents(io.home, place.python, code, (line) => left?.(line));
    else giveNone('Once systemd has the port again, run this again: it');
    for (const one of readdirSync(codes)) {
      if (one !== basename(code)) rmSync(join(codes, one), { recursive: true });
    }
    await step(`Publishing ${orchestrationAddress(place.at)} on your tailnet`, [], () =>
      arrive(place.at),
    );
  }

  /**
   * Takes it off the tailnet and then stops it, also for the next start of the machine. When Tailscale
   * refuses it runs on: a person who opens its address then still comes to it, and to no other program.
   * Answers whether it was here, and the addresses it took off. The agents' command goes first, for
   * now: systemd lets go of the port that it sends to. `forGood`: the caller takes the part off this
   * machine, so only what could not be taken away is said, and nothing of a run that gives it back.
   */
  async function stop(forGood = false): Promise<{ here: boolean; off: string[] }> {
    const off = await leave();
    if (!isHere()) return { here: false, off };
    if (forGood) takeFromAgents(io.home, (line) => left?.(line), true);
    else {
      takeAgents(
        `systemd lets go of port ${SHARE_PORT} of this machine as the part stops`,
        'The run that starts the part again gives them back.',
      );
    }
    halted = 'partly';
    await must(user('disable', '--now', ...here(STARTS)));
    await must(user('stop', ...here(RUNS))); // a timer started them, and does not stop them
    halted = 'yes';
    return { here: true, off };
  }
  /**
   * For a person, after a run that stopped it and then could not go on: how its units stand, and
   * `again`, the command that has it run. Nothing when this run did not get to them. Where its addresses
   * stand, `where` says. No such run may say that nothing was changed.
   */
  const stoppedBy = (again: string): string => {
    if (halted === 'no') return '';
    if (!isHere()) return `The orchestration part is off this machine. This puts it back: ${again}`;
    const how =
      halted === 'yes'
        ? 'is stopped, and does not start with this machine any more'
        : 'was being stopped when systemd failed, and may run in part';
    return `The orchestration part ${how}. This starts it again: ${again}`;
  };

  /** Takes it off this machine, but for its data, its settings and the sign-ins: they are in `folder`. */
  async function remove(): Promise<void> {
    const stopped = await stop(true);
    // A hand took its unit's file, and systemd may still have its port, or it may still run. `disable`
    // knows no unit without its file, so what is left of it is stopped by its name.
    for (const one of stopped.here ? [] : STARTS) {
      if ((await state(one)) === 'active') await must(user('stop', one));
    }
    for (const name of [...STARTS, ...RUNS]) rmSync(join(units, name), { force: true });
    takeFromAgents(io.home, (line) => left?.(line));
    rmSync(codes, { recursive: true, force: true });
    await user('daemon-reload');
  }

  /** The keys of the server that this run is for, and of no other server of this machine. */
  const keysFile = () => keysFileOf(io.home, folder, dirs()[0]);
  /** Whether its keys are on this machine, also when the settings of the server forgot the part. */
  const hasKeys = () => existsSync(keysFile());

  /**
   * Its folders, its agent and its keys in the memory: what is missing of them. A second run changes
   * nothing while the keys in the file work. Answers whether this machine had no keys of it before.
   */
  async function remember(setup: Setup, { workspace }: Saved): Promise<boolean> {
    const file = keysFile();
    const first = !hasKeys();
    const have = keyIds(file, workspace);
    const answer = await answerOf(
      setup,
      workspace,
      ...(have.length ? [`--have=${have.join(',')}`] : []),
    );
    // Said at once: it is true whatever becomes of the keys below.
    for (const folder of 'took' in answer ? answer.took : []) {
      left?.(
        `The empty folder ${folder} was in the memory already. It is the orchestration part's from now on.`,
      );
    }
    if (!answer.made) return first;
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    // Written beside it and then put in its place: the app may read it at any moment. Made with its
    // mode, so that nobody else can read it, from its first byte on.
    const draft = `${file}.new`;
    rmSync(draft, { force: true });
    const { keys } = answer;
    writeFileSync(draft, `${JSON.stringify({ workspace, keys })}\n`, { mode: 0o600, flag: 'wx' });
    renameSync(draft, file);
    // The older ones end now. Keys that this call makes have no place on this machine: it says so,
    // and the next run ends them.
    const ended = await answerOf(setup, workspace, `--have=${keyIds(file, workspace).join(',')}`);
    if (ended.made) {
      throw new CliError(
        'The keys of the orchestration part to the memory changed while they were put in place on this machine. Run this again: it makes new ones and ends the others.',
      );
    }
    return first;
  }

  /**
   * Ends its keys, and then deletes the file. Its agent, its folders and what it saved stay. Answers
   * how many keys of its agent still work: the ones that a person made, which no run ends.
   */
  async function forget(setup: Setup, { workspace }: Saved): Promise<number> {
    const answer = await answerOf(setup, workspace, '--off');
    const file = keysFile();
    for (const one of [file, `${file}.new`]) rmSync(one, { force: true });
    return 'left' in answer ? answer.left : 0;
  }

  return {
    folder,
    hasKeys,
    remember,
    forget,
    takesPort,
    mustBeApart,
    check,
    start,
    stop,
    remove,
    state,
    beside,
    tailnetSays,
    stoppedBy,
    leave,
    noted,
    kept: keeps,
    isAround,
    isHere,
    answers,
    tidy,
    where,
  };
}
