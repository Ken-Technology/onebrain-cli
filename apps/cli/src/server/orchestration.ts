import {
  existsSync,
  mkdirSync,
  mkdtempSync,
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
import { must, type Result, type Run } from './docker.ts';
import { program } from './program.ts';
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
/** Its https ports on the tailnet: the app, and the pages agents write, which get no sign-in. */
const APP = 8446;
const PAGES = 8448;
/** Both, for what looks at the tailnet without it (last-look.ts). */
export const PART_PORTS = [APP, PAGES];
/** How `where` ends the line of an address that is off the tailnet, before what puts it back. */
export const NOT_THERE = 'is not on your tailnet';
const UNIT = 'onebrain-orchestration.service';
/** Has the port, and hands it to the app: so nobody else can take it while the app starts again. */
const SOCKET = 'onebrain-orchestration.socket';
const COLLECT = 'onebrain-orchestration-collect.service';
const TIMER = 'onebrain-orchestration-collect.timer';
/** What starts with the machine. The socket goes before the app: that way both stop as one. */
const STARTS = [TIMER, SOCKET, UNIT];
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
`,
};

const LOOK = `import json, os, socket, sys
one = socket.socket()
one.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
try:
    one.bind(("127.0.0.1", int(sys.argv[1])))
    free = True
except OSError:
    free = False
print(json.dumps({"fits": sys.version_info >= (3, 12), "free": free, "root": os.getuid() == 0, "python": sys.executable}))`;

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

/** Where it runs: this machine's name on the tailnet, and the Python that starts it. */
export type Place = { at: string; python: string };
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

/** A line of a unit. systemd reads % and quotes in it. */
const quoted = (text: string) =>
  `"${text.replace(/[\\"]/g, (one) => `\\${one}`).replaceAll('%', '%%')}"`;

/** The units, by file name. `code` is the folder of its code, `folder` the one of all it keeps. */
export function renderUnits(
  saved: Saved,
  { at, python }: Place,
  folder: string,
  code: string,
): Units {
  const { owner } = saved.orchestration as NonNullable<Saved['orchestration']>;
  const env = {
    PULSE_DATA_DIR: join(folder, 'data'),
    PULSE_BRAIN_DIR: join(folder, 'brain'),
    PULSE_BRAIN_URL: addressOf(saved),
    [SETTINGS.variable]: join(folder, SETTINGS.file),
    PULSE_SIGN_IN: 'tailscale',
    PULSE_LOGINS: owner,
    PULSE_TAILNET_LOGINS: owner,
    PULSE_ORIGINS: orchestrationAddress(at),
    PULSE_PAGES_SITE: `https://${at}:${PAGES}`,
    PULSE_CODING_LOCAL: at.split('.')[0] as string,
    PULSE_TZ: Intl.DateTimeFormat().resolvedOptions().timeZone,
    PULSE_UI: 'new',
    PULSE_LOOK: '2',
    PULSE_RANKING_OWN_RUN: '1', // collect then leaves the public ranking out
    PULSE_COLLECT_UNIT: COLLECT, // a retry in the app waits for this one, and reads nothing twice
  };
  const service = `WorkingDirectory=${code.replaceAll('%', '%%')}
${Object.entries(env)
  .map(([name, value]) => `Environment=${quoted(`${name}=${value}`)}\n`)
  .join('')}ExecStart=${quoted(python)} -m pulse`;
  const head = `# Made by onebrain server up, which writes it again each time. Your own lines go into a drop-in:
#   systemctl --user edit ${UNIT}
[Unit]
`;
  return {
    // systemd closes a socket whose limit is reached, and its port is then anyone's: so it has none.
    [SOCKET]: `${head}Description=One Brain orchestration: its port, held while the app starts again
StartLimitIntervalSec=0

[Socket]
ListenStream=127.0.0.1:${PORT}
TriggerLimitIntervalSec=0

[Install]
WantedBy=sockets.target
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
StartLimitIntervalSec=0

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
 * in its settings, which are theirs.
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
  const kept = async () => (await state(SOCKET)) === 'active';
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
  /** False: it never was on the tailnet, and Tailscale is not asked. */
  const mayBeThere = () => dirs().some((dir) => partMayBeOnTailnet(dir, its()));
  /** Whether it runs on the port that systemd has for it, at 127.0.0.1 and nowhere else. */
  async function holds(): Promise<boolean> {
    if (!(await kept()) || (await state()) !== 'active') return false;
    const pid = (await user('show', '--property', 'MainPID', '--value', UNIT)).stdout.trim();
    return (await python3('-c', HOLDS, String(PORT), pid)).code === 0;
  }
  const answers = async () => (await holds()) && (await around.answers(`${HERE}/`));

  /**
   * Takes its addresses off the tailnet, where they would lead to whatever takes its port next. Answers
   * the ones it took off.
   */
  async function leave(): Promise<string[]> {
    const off: string[] = [];
    for (const dir of dirs()) off.push(...(await takeOffPart(tailscale, dir, its(), left)));
    return off;
  }
  /** How far `stop` got with its units in this run. */
  let halted: 'no' | 'partly' | 'yes' = 'no';
  /** Has the tailnet lead to it, last of all: only while it has its port itself and answers there. */
  async function arrive(at: string): Promise<void> {
    if (!(await answers())) throw new CliError('It does not answer any more.');
    await publishPart(tailscale, dirs()[0] as string, its(), at);
  }
  /** Before the server changes: an address that leads to a port it lost goes. Else both stay. */
  async function tidy(): Promise<void> {
    if (mayBeThere() && !(await holds())) await leave();
  }
  /**
   * Where its addresses stand after a failure, for a person. `off` ends the line of one that is off.
   * What is not `well` leaves the tailnet first.
   */
  async function where(off: string, isWell = holds): Promise<string> {
    if (!mayBeThere()) return '';
    const well = await isWell();
    if (!well) await leave().catch(() => {}); // the line below then says that it is still there
    const all = await Promise.all(dirs().map((dir) => partRoots(tailscale, dir, its())));
    const own = all.flat().filter((one) => one.whose === 'ours' && one.to === HERE);
    let said = '';
    for (const port of [APP, PAGES]) {
      const at = own.filter((one) => one.port === port);
      const leads = at.find((one) => one.domain === known) ?? at[0];
      if (!leads && known === null) continue;
      said += `\nhttps://${leads?.domain ?? known}:${port} `;
      if (!leads) said += `${NOT_THERE}${off}`;
      else if (well) said += 'leads to the orchestration part on your tailnet.';
      else
        said += `still leads to port ${PORT} of this machine, where the orchestration part does not answer. ${await offByHand(tailscale, leads)}`;
    }
    return said;
  }
  const write = (files: Units) => {
    for (const [name, content] of Object.entries(files)) writeFileSync(join(units, name), content);
  };

  /**
   * Whether the server would have its port of this machine: Caddy has the server's there on a tailnet,
   * and the API itself on a machine alone.
   */
  const takesPort = ({ domain, port }: Saved) =>
    port === PORT && (domain === null || onTailnet(domain));
  /**
   * Throws when the server would take its port. Then neither of the two can run. `forgotten`: the
   * settings of the server do not name the part, and it is on this machine all the same.
   */
  function mustBeApart(saved: Saved, forgotten = false): void {
    if (takesPort(saved)) {
      throw new CliError(
        `The orchestration part ${forgotten ? 'is on this machine, though the settings of this server do not name it, and has' : 'needs'} port ${PORT} of this machine. Give the server another one with --port.${forgotten ? ' Or take the part off in the same run: --without orchestration' : ''}`,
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
    const { fits, free, root, python } =
      read<{ fits?: boolean; free?: boolean; root?: boolean; python?: string }>(
        await python3('-c', LOOK, String(PORT)),
      ) ?? {};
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
    if (!free && !(await kept())) {
      throw new CliError(
        `Another program has port ${PORT} of this machine, which the orchestration part needs.`,
      );
    }
    const at = await tailnetName(tailscale, 'The orchestration part is opened on your tailnet');
    if (!DNS_NAME.test(at)) {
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
    return { at, python };
  }

  /**
   * Starts what the units say. Null once it answers, else what systemd said to it, if anything. The
   * first start of a version may change its database before it answers: it has as long as the API.
   */
  async function restart(): Promise<string | null> {
    const { code, stderr } = await user('restart', UNIT);
    if (code !== 0) return stderr; // the one from before may still run, and answer
    for (const end = around.now() + 3 * 60_000; around.now() < end; ) {
      if (await answers()) {
        await must(user('restart', TIMER));
        return null;
      }
      await around.sleep(1000);
    }
    return '';
  }

  /** Brings it to this version and these settings, and waits until it answers. */
  async function start(step: Step, saved: Saved, place: Place): Promise<void> {
    let before: Units | null = null;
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
      const now = renderUnits(saved, place, folder, code);
      writeFileSync(join(code, `${KEPT_FILE}.new`), JSON.stringify(now));
      write(now);
      await must(user('daemon-reload'));
      await must(user('enable', ...STARTS));
    });
    await step('Starting the orchestration part', [], async () => {
      await user('stop', TIMER, COLLECT); // nothing reads with one version while the other one starts
      const refused = await restart();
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
        write(before);
        await user('daemon-reload');
        back = ' The one that ran before does not answer either.';
        if ((await restart()) === null) {
          back = ' The one that ran before is started again.';
          // Not one that was made for another name. What comes of it, `where` says below.
          if (madeFor() === place.at) await arrive(place.at).catch(() => {});
        }
      } else await user('disable', '--now', ...STARTS);
      throw new CliError(
        `It does not answer.${other}${back} Its last lines:\n${`${refused}${log.stdout}`.trimEnd()}`,
      );
    });
    renameSync(join(code, `${KEPT_FILE}.new`), join(code, KEPT_FILE)); // it answered: a good one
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
   * Answers whether it was here, and the addresses it took off.
   */
  async function stop(): Promise<{ here: boolean; off: string[] }> {
    const off = await leave();
    if (!isHere()) return { here: false, off };
    halted = 'partly';
    await must(user('disable', '--now', ...STARTS));
    await must(user('stop', COLLECT)); // the timer started it, and does not stop it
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
    const { here } = await stop();
    // A hand took its unit's file, and systemd may still have its port, or it may still run. `disable`
    // knows no unit without its file, so what is left of it is stopped by its name.
    for (const one of here ? [] : [SOCKET, UNIT]) {
      if ((await state(one)) === 'active') await must(user('stop', one));
    }
    for (const name of [UNIT, SOCKET, COLLECT, TIMER]) rmSync(join(units, name), { force: true });
    rmSync(codes, { recursive: true, force: true });
    await user('daemon-reload');
  }

  return {
    folder,
    takesPort,
    mustBeApart,
    check,
    start,
    stop,
    remove,
    state,
    stoppedBy,
    leave,
    noted,
    kept,
    isAround,
    isHere,
    answers,
    tidy,
    where,
  };
}
