import {
  appendFileSync,
  existsSync,
  readFileSync,
  type Stats,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join, sep } from 'node:path';
import { partHead } from '@useonebrain/sdk';
import { configDir } from '../config.ts';
import { WorkspaceNeeded } from '../sign-in.ts';
import { originOf } from './origin.ts';
import {
  type Connection,
  type Held,
  heldIn,
  holdUpTo,
  isFork,
  type Open,
  openFrom,
  sessionIn,
} from './place.ts';
import { noteFolders } from './private.ts';
import { type CaptureSettings, DEFAULTS } from './settings.ts';
import { partEnd } from './slim.ts';
import {
  addSession,
  followSessions,
  hasUnsent,
  hookedAt,
  type Lock,
  namedFolders,
  notedAt,
  readSession,
  removeSession,
  SETTLED_MS,
  type SessionState,
  saveStopped,
  takeLock,
  updateSession,
  whenNoted,
} from './state.ts';
import { isOff } from './switch.ts';
import {
  alikeUpTo,
  endOfLines,
  firstLineOf,
  halfOf,
  hashOf,
  isLineStart,
  lineBefore,
  madeAt,
  opensDocument,
  readRange,
  readTail,
  saidSince,
  scriptHashOf,
  type Tail,
} from './tail.ts';
import { senderLock, type Target } from './target.ts';

/**
 * The one sender of a target (target.ts): it sends what is new in every session registered for it,
 * part by part, and notes how far the server has each. It leaves the sessions of other targets to
 * their own sender. All it needs to go on is in the state files, so it may die at any moment: the
 * next one starts where the server is.
 */

/**
 * Sends one part and answers the server's status, with the seconds of its Retry-After. It rejects
 * when the server cannot be reached, and has to end by itself: the sender waits for it. `kept`: it
 * was not sent. `own`: whether One Brain itself refused who sends it (Refusal.own). A WorkspaceNeeded ends
 * the sender, and what waits stays as it is.
 */
export type SendPart = (part: {
  ref: string;
  content: Uint8Array;
  /** The id of the target it is for: it may go to no other. */
  target: string;
  /** The transcript, the folders that were named for it, and what of it is held back. */
  path: string;
  cwd: string | null;
  folders?: string[] | undefined;
  held?: SessionState['held'];
  private: boolean;
  occurredAt: string;
}) => Promise<{ status: number; retryAfter: number | null; kept?: Kept; own?: boolean }>;

/**
 * Why a part was not sent. never: its session ran in a folder nothing is sent from. unknown: nobody
 * can tell whether it did. no_private: it is only for its person, and this key has no private place.
 * no_folder: the folder ONEBRAIN_CAPTURE_FOLDER names is not there.
 * Or some of it may be from before `until`, when such a mark was taken off. Or it was in a folder
 * that may be one nothing is sent from (`unclear`, as in a session's state).
 */
type Kept =
  | 'never'
  | 'unknown'
  | 'no_private'
  | 'no_folder'
  | { until: string }
  | { unclear: string };

/** What else the one sender of a target does while it holds the lock (hold.ts). */
type Beside = {
  end: () => void;
  /** Whether it is worth staying for when nothing is left to send. */
  holds: () => boolean;
};

type Options = {
  home: string;
  /** The target it sends to now: a person may sign in or be connected elsewhere while it runs. */
  target: () => Target;
  send: SendPart;
  /**
   * What the team chose, asked before each look: it says itself when that is worth a request. `turn`, here
   * and below: the target as the sender read it just before. Without it each reads the target itself.
   */
  settings?: (turn?: Target) => CaptureSettings | Promise<CaptureSettings>;
  /** What its session files hold that never goes there (place.ts). Null: nobody can tell, so nothing goes. */
  connection?: (turn?: Target) => Connection | null;
  /**
   * Whether another sign-in that is good here now may hold a file: it goes only up to our last hook. `turn`:
   * the target as the sender read it for this look.
   */
  others?: (sessions: SessionState[], turn?: Target) => (path: string) => boolean;
  /** Notes that a session file was written anew: all that stands in it before `size` is held now. */
  anew?: (path: string, size: number) => void;
  /** The code of a refusal that still holds, or null. */
  refusedBy?: (turn?: Target) => Promise<string | null>;
  /** When the server last answered with the settings: it took the sign-in then. */
  answeredAt?: (turn?: Target) => number;
  /** Leaves out what One Brain never reads, by client. */
  slim: (client: string, bytes: Uint8Array) => Uint8Array;
  /** Takes the secrets out. */
  mask: (text: string) => string;
  beside?: () => Beside;
  /** Tests replace the clock. */
  now?: () => number;
  /** `atRest`: nothing is left to send, and it only holds the line. */
  sleep?: (ms: number, atRest?: boolean) => Promise<void>;
};

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const DAY = 24 * 60 * MINUTE;

/** The largest part, its head included, before masking. */
const PART_MAX_BYTES = 4_000_000;
/** A part goes when its transcript rested this long, or when it waited that long. */
const QUIET_MS = 30 * SECOND;
const WAIT_MAX_MS = 180 * SECOND;
/** Where the team chose how long it rests, that alone counts, but never up to when it is forgotten. */
const restOf = (minutes: number) => Math.min(minutes * MINUTE, KEEP_MS - DAY);
/** How long a tool call at the end of a transcript is held back for its answer. */
const ANSWER_MS = 10 * MINUTE;
/** How often it looks for new sessions, and how long after the last change it stops looking. */
const LOOK_MS = 5 * SECOND;
/** With quiet minutes it looks this often at the least: the team may have changed them. */
const LOOK_AT_LEAST_MS = 10 * MINUTE;
const IDLE_MS = 60 * SECOND;
/**
 * While a file of this name is in ~/.config/onebrain, each look asks every state file and works out the
 * answer for every session anew, as each did before the sender remembered any: a way back that needs no
 * other version of the command. A sender that runs goes by it at its next look, and onebrain disconnect
 * leaves it, as it leaves capture.off.
 */
export const EACH_LOOK = 'sender.look-at-all';
/** How long after the last change it ends, when it has a line to hold for the next prompt. */
const HOLD_MS = 30 * MINUTE;
const FAILING_MS = 60 * MINUTE;
/** Between two tries: 2, 4, 8 ... 60 seconds; for a session the server refused 20 minutes to a day. */
const RETRY_MAX_MS = 60 * SECOND;
const PARK_MS = 20 * MINUTE;
/** So many 422 in a row are about the text of a part. One or two may be about the server. */
const REFUSALS = 3;
const GONE_MS = 7 * DAY;
const KEEP_MS = 30 * DAY;
const LOG_MAX_BYTES = 1024 * 1024;

type Run = Omit<Required<Options>, 'target'> & {
  target: Target;
  /** What the team chose, as it was before this look. */
  chosen: CaptureSettings;
  sent: number;
  /** The transcripts of each session that has more than one, by its client and id. */
  copies: Map<string, string[]>;
  /** Up to where two of them were alike, and how far each was read for the folders it names. */
  alike: Map<string, number>;
  read: Map<string, number>;
  /** What the state files say, and the list of it that `copies` was made of. */
  sessions: ReturnType<typeof followSessions>;
  known: SessionState[];
  /** The sessions a look found nothing to send in, by their states, and who asked that (noteStill). */
  still: WeakMap<SessionState, Still>;
  stillFor: string;
  /** When the last look began. */
  lookedAt: number;
  held: Connection | null;
  /** Whether another sign-in may hold a session file, as of this look. */
  isShared: (path: string) => boolean;
  /** The server took the sign-in just now, and when it last answered with the settings. */
  isGood: boolean;
  goodAt: number;
  /** When something last changed: a transcript or a session, or when a hook of the target ran. */
  changedAt: number;
  /** The last of those hooks that it knows of (hookedAt), and when it saw that there was one. */
  hookedAt: number;
  hookSeenAt: number;
  /** Since when nothing but failures came back. */
  failingSince: number | null;
  /** Tries in a row the server did not answer or could not take, and until when it is left alone. */
  misses: number;
  pausedUntil: number;
  /** The answer that no wait mends: 401 or 404. */
  stopped: string | null;
};

/**
 * Runs until nothing is left to send. A second sender of the same target ends at once. It rejects only
 * when its own files cannot be written, as on a full disk, or when a person has to name the workspace
 * (WorkspaceNeeded): then nothing more is sent.
 */
export async function syncSessions(
  options: Options,
): Promise<{ sent: number; stopped: string | null }> {
  const now = options.now ?? Date.now;
  const target = options.target();
  const run: Run = {
    ...options,
    now,
    target,
    beside: options.beside ?? (() => ({ end: () => {}, holds: () => false })),
    settings: options.settings ?? (() => DEFAULTS),
    connection: options.connection ?? (() => ({ files: {} })),
    anew: options.anew ?? (() => {}),
    refusedBy: options.refusedBy ?? (async () => null),
    answeredAt: options.answeredAt ?? (() => 0),
    others: options.others ?? (() => () => false),
    held: null,
    isShared: () => false,
    isGood: false,
    goodAt: options.answeredAt?.(target) ?? 0,
    chosen: DEFAULTS,
    copies: new Map(),
    alike: new Map(),
    read: new Map(),
    sleep: options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
    sent: 0,
    sessions: followSessions(options.home, now),
    known: [],
    still: new WeakMap(),
    stillFor: '',
    lookedAt: 0,
    changedAt: now(),
    hookedAt: hookedAt(options.home, target.id),
    hookSeenAt: now(),
    failingSince: null,
    misses: 0,
    pausedUntil: 0,
    stopped: null,
  };
  try {
    return await sendInTurn(run, options.target);
  } finally {
    run.sessions.close();
  }
}

/** Holds the lock of the target and sends, again for as long as something is left after that. */
async function sendInTurn(
  run: Run,
  target: () => Target,
): Promise<{ sent: number; stopped: string | null }> {
  for (;;) {
    const lock = takeLock(senderLock(run.home, run.target));
    if (!lock) return { sent: run.sent, stopped: null };
    let stopped: string | null;
    const beside = run.beside();
    try {
      stopped = await sendAll(run, lock, target, beside);
    } finally {
      beside.end();
      lock.release();
    }
    // A hook that came just before the release found the lock held, and its sender left. What it
    // registered is seen by this look, after the release.
    const { id } = run.target;
    run.target = target();
    const isLast = async () =>
      isOff(run.home) || (run.target.id === id && isDone(run, await look(run)));
    if (stopped !== null || (await isLast())) {
      return { sent: run.sent, stopped };
    }
  }
}

/**
 * Sends until nothing is left and nothing holds it, or this environment has another target (null),
 * or answers the code that stopped it.
 */
async function sendAll(
  run: Run,
  lock: Lock,
  target: () => Target,
  beside: Beside,
): Promise<string | null> {
  /** The target of this environment, read now, while it is still this sender's to send to. Else null. */
  const ours = (): Target | null => {
    if (!lock.mine()) return null;
    const now = target();
    return now.id === run.target.id && !isOff(run.home) ? now : null;
  };
  const goesOn = () => ours() !== null;
  for (;;) {
    // Reading the target opens the sign-in's files, about 40 file calls. Each question of a turn read it
    // for itself, nine times a look, which was most of what a look costs (DEV-35565). Now it is read once
    // before the questions that wait for nothing, and once more after those that may wait for the server.
    let turn = ours();
    if (!turn) return null;
    run.chosen = await run.settings(turn);
    const refused = await run.refusedBy(turn);
    if (refused !== null) return refused;
    turn = ours(); // the server just said whose the sign-in is, or somebody signed in while it was asked
    if (!turn) return null;
    run.target = turn; // the same id, and whose it is as far as this machine knows now: the look goes by it
    run.held = run.connection(turn);
    const answeredAt = run.answeredAt(turn);
    run.isGood ||= answeredAt !== run.goodAt;
    run.goodAt = answeredAt;
    const seenAt = notedAt(run.home);
    const unsent = await look(run);
    run.isGood = false;
    if (isDone(run, unsent)) {
      const left = run.changedAt + HOLD_MS - run.now();
      const isHeld = () => goesOn() && beside.holds();
      if (left <= 0 || !(await rest(run, left, seenAt, isHeld))) return null;
      continue;
    }
    const now = run.now();
    // One an earlier sender parked fails on, though this one has not tried it.
    if (unsent.length > 0 && unsent.every(({ state }) => state.failures > 0)) {
      run.failingSince ??= now;
    }
    if (run.failingSince !== null && now - run.failingSince >= FAILING_MS) {
      return unsent.find(({ state }) => state.lastCode !== null)?.state.lastCode ?? 'network';
    }
    let moved = false;
    for (const { state, dueAt } of unsent) {
      if (dueAt > now || run.pausedUntil > run.now()) break;
      if (!lock.mine() || isOff(run.home)) return null;
      if (await sendNext(run, state.path)) moved = true;
      if (run.stopped !== null) return run.stopped;
    }
    if (moved) continue; // there may be more of it
    const next = [run.pausedUntil, ...unsent.map(({ dueAt }) => dueAt)].filter((at) => at > now);
    await run.sleep(Math.max(0, Math.min(now + LOOK_MS, ...next) - run.now()));
    // A hook that this look was the first to see: once more now, for what its client wrote right after it. A
    // subagent's folder may be gone within the minute, and then nobody can say any more whose it was. That
    // look came before only as this one's own note had a later time than the hook's (DEV-35565).
    if (now - run.hookSeenAt < LOOK_MS) continue;
    // With quiet minutes a part may be due in an hour, and nothing a client writes makes that sooner:
    // it rests until then. A hook wakes it, and once more it looks for what a client wrote just after one.
    if (run.chosen.quietMinutes === null || unsent.some(({ dueAt }) => dueAt <= now)) continue;
    const again = [run.hookSeenAt + IDLE_MS, now + LOOK_AT_LEAST_MS].filter((at) => at > now);
    const left = Math.min(...next, ...again) - run.now();
    if (unsent.length > 0 && left > 0 && !(await rest(run, left, seenAt, goesOn))) return null;
  }
}

/**
 * Stays for the line alone, or for a part that is not due yet. It reads no session and sends nothing:
 * once a minute it asks whether it is still held, and a hook that notes a session wakes it. True: it has
 * to look at the sessions again.
 */
async function rest(
  run: Run,
  limitMs: number,
  seenAt: number,
  isHeld: () => boolean,
): Promise<boolean> {
  const noted = whenNoted(run.home, run.target.id, { noted: seenAt, hooked: run.hookedAt });
  try {
    for (const until = run.now() + limitMs; run.now() < until && !noted.any(); ) {
      if (!isHeld()) return false;
      await Promise.race([noted.told, run.sleep(Math.min(MINUTE, until - run.now()), true)]);
    }
    return true;
  } finally {
    noted.close();
  }
}

type Unsent = { state: SessionState; dueAt: number; open: Open };

/** Whether this sender may send a session. One from before targets goes with the device's key only. */
const isOurs = ({ target }: Run, state: SessionState) =>
  state.target === undefined ? target.device : state.target === target.id;

/**
 * The sessions with something to send, the one due first in front. After a hook it looks for IDLE_MS
 * again, whatever it finds now: a client may write the last lines of a turn just after its hook. The
 * hook's time only says that there was one: on another machine's disk it is by that one's clock.
 */
async function look(run: Run): Promise<Unsent[]> {
  const now = run.now();
  // The clock was set back: what a hook notes now may be from before a session was registered or written, and
  // each of these counts as a change again once the clock is there (lookAt).
  const isBack = now < run.lookedAt;
  run.lookedAt = now;
  const at = hookedAt(run.home, run.target.id);
  if (at !== run.hookedAt) {
    run.hookedAt = at;
    run.hookSeenAt = run.now();
    run.changedAt = run.now();
  }
  const asksAll = existsSync(join(configDir(run.home), EACH_LOOK));
  const all = run.held ? await run.sessions.read(asksAll) : [];
  run.isShared = run.others(all, run.target);
  if (all !== run.known) run.copies = copiesIn(all);
  run.known = all;
  const { target, chosen } = run;
  const stillFor = `${target.id} ${target.device} ${chosen.sessions}`;
  if (asksAll || isBack || stillFor !== run.stillFor) run.still = new WeakMap();
  run.stillFor = stillFor;
  return all
    .map((state) => lookAt(run, state))
    .filter((unsent) => unsent !== null)
    .sort((a, b) => a.dueAt - b.dueAt);
}

/** A transcript as it was when nothing of it was to be sent, and until when time changes nothing of that. */
type Still = Pick<Stats, 'size' | 'mtimeMs' | 'ctimeMs'> & { until: number };

/**
 * Notes that there is nothing to send of a session, and nothing to note of it, for as long as its state, its
 * transcript and who asks (Run.stillFor) are as they are now. That is so of nearly all of 30,000 sessions at
 * each look, and to work it out for each one again was a third of what a look cost.
 */
function noteStill(
  run: Run,
  state: SessionState,
  { size, mtimeMs, ctimeMs }: Stats,
  until = Number.POSITIVE_INFINITY,
): null {
  // One written just now may change again within the same tick of its clock. One registered or written ahead
  // of the clock counts as a change once the clock is there (lookAt).
  const last = Math.max(mtimeMs, Date.parse(state.registeredAt) || 0);
  if (run.lookedAt - last >= SETTLED_MS) run.still.set(state, { size, mtimeMs, ctimeMs, until });
  return null;
}

/** Whether what was noted of it still holds. A clock that was set back ends all of these (look). */
function wasStill(run: Run, state: SessionState, file: Stats, now: number): boolean {
  const was = run.still.get(state);
  return (
    was?.size === file.size &&
    was.mtimeMs === file.mtimeMs &&
    was.ctimeMs === file.ctimeMs &&
    now < was.until
  );
}

const isDone = (run: Run, unsent: Unsent[]) =>
  unsent.length === 0 && run.now() - run.changedAt >= IDLE_MS;

/**
 * When the next part of a session is due, or null when it has none for this sender. Notes what became
 * of it. Of another target's session only that its transcript is gone: its sender may never run again.
 */
function lookAt(run: Run, known: SessionState): Unsent | null {
  const now = run.now();
  let file: Stats | undefined;
  try {
    file = statSync(known.path, { throwIfNoEntry: false });
  } catch {
    return null; // it may not be read now: that is not the same as nothing to send
  }
  if (file && wasStill(run, known, file, now)) return null;
  let state = known;
  const note = (fields: Partial<SessionState>) => {
    state = updateSession(run.home, state.path, fields) ?? state;
  };
  let rewritten = false;
  let unsent = false;
  let open: Open | null = null;
  try {
    if (file && !isOurs(run, state)) return noteStill(run, known, file);
    if (file && !state.never && !isLeftOut(run, state, file.size)) {
      rewritten = isRewritten(state, file);
      unsent = hasUnsent(rewritten ? { ...state, ...NOTHING_SENT } : state, file.size);
      if (unsent && isAutomated(run, state)) rewritten = unsent = false;
    }
  } catch {
    return null; // as above
  }
  // A session may start long before its first prompt, which makes the transcript.
  const registeredAt = timeOf(state.registeredAt, now);
  if (isOurs(run, state)) run.changedAt = Math.max(run.changedAt, registeredAt);
  if (!file) {
    const moved = follow(run, state);
    if (moved) return lookAt(run, moved);
    // Claude Code writes the file of a fork with its first prompt: only what is in it when it is first seen
    // is from the other session, so it is looked for until then.
    if (state.isFork && isOurs(run, state) && now - registeredAt < HOLD_MS) run.changedAt = now;
    if (!state.goneSince) note({ goneSince: isoOf(now) });
    else if (now - Date.parse(state.goneSince) >= GONE_MS) forget(run, state, 'transcript gone');
    return null;
  }
  if (state.goneSince) note({ goneSince: null });
  // Until a hook or onebrain private says otherwise, or it goes with another key.
  if (state.never || state.leftOut === 'no_private') return noteStill(run, known, file);
  const mtime = file.mtimeMs;
  const changedAt = Math.max(mtime, registeredAt);
  run.changedAt = Math.max(run.changedAt, Math.min(now, changedAt));
  if (rewritten) {
    // What was held back is somewhere else in it now.
    const held = state.held?.any ? { until: '', any: true } : state.held;
    const version = state.version + 1;
    note({ ...NOTHING_SENT, version, skipped: 0, headless: false, held });
    run.alike.clear();
    run.read.delete(state.path);
    log(run, `${refOf(state)}: rewritten, sent again from its start`);
  }
  // What is held back, or waits for another file of it, may go with nothing changed here (noteStill).
  const isStill = !unsent && !rewritten;
  /** Another file of the same session, which sends what both share first. */
  let first: SessionState | null = null;
  if (unsent) {
    try {
      state = noteFolders(run.home, state, run.read);
      ({ state, first } = pastCopies(run, state));
      ({ state, open } = pastHeld(run, state, file.size));
      unsent = first !== null || (open !== null && hasUnsent(state, file.size));
    } catch {
      return null; // as above
    }
  }
  if (!unsent) {
    const last = Math.max(changedAt, state.sentAt ? Date.parse(state.sentAt) : 0);
    // One with something held back is known as long as its transcript is there.
    const until = state.held?.any ? Number.POSITIVE_INFINITY : last + KEEP_MS;
    if (now >= until) forget(run, state, 'at rest for 30 days');
    else if (isStill) noteStill(run, known, file, until);
    return null;
  }
  if (!state.unsentSince) note({ unsentSince: isoOf(Math.min(now, mtime)) });
  if (run.isGood && state.good !== file.size) note({ good: file.size });
  const since = timeOf(state.unsentSince, now);
  const { quietMinutes } = run.chosen;
  // A time ahead of the clock would never have rested.
  const rested = quietMinutes && (mtime > now ? since : mtime) + restOf(quietMinutes);
  const atOnce = state.ended || state.cut;
  const dueAt = atOnce ? since : rested || Math.min(mtime + QUIET_MS, since + WAIT_MAX_MS);
  if (first || !open) {
    if (!first) return null;
    // No hook tells of the other file any more: it goes when this one would.
    const ended = state.ended || dueAt <= now;
    if (first.ended !== ended) updateSession(run.home, first.path, { ended });
    return null;
  }
  return { state, dueAt: Math.max(dueAt, timeOf(state.retryAt, now + DAY)), open };
}

/**
 * Goes past what of a session never goes over this connection. A session that was forked starts with the text
 * of another one, which a client may have dated and numbered anew: where that ends nobody can tell. So all
 * that is in its file when it is first seen counts as from before, when anything on this machine is.
 */
function pastHeld(
  run: Run,
  state: SessionState,
  size: number,
): { state: SessionState; open: Open | null } {
  const { path, offset, parts } = state;
  const connection = run.held ?? { files: {} };
  // A session that went on elsewhere before its first hook here, in a file this connection did not see at its
  // beginning: it was put on this machine since, and what it held then was said somewhere else.
  const cameLater = state.before !== undefined && !(sessionIn(path) in connection.files);
  if (cameLater && offset === 0 && state.firstLine === null) {
    holdUpTo(connection, path, state.before ?? 0);
    run.anew(path, state.before ?? 0);
  }
  const held: Held = heldIn(connection, path);
  const isNew = offset === 0 && state.firstLine === null && held.closed.length === 0;
  const isCopied = isNew && Object.keys(connection.files).length > 0 && isFork(state);
  let open = isCopied
    ? { at: endOfLines(path, size), to: Number.POSITIVE_INFINITY }
    : openFrom(path, offset, size, state.ended, held);
  if (open?.isAnew) {
    holdUpTo(connection, path, open.at);
    run.anew(path, open.at);
  }
  // Under which key a session said what came after its last hook, nobody can say where a shell may hold
  // another one: it waits for the next hook of ours, and so does one we took up again for what was left.
  const { upTo = Number.POSITIVE_INFINITY } = state.taken || run.isShared(path) ? state : {};
  if (open && upTo < open.to) open = open.at < upTo ? { ...open, to: upTo } : null;
  if (!open || open.at <= offset) return { state, open };
  const passed = {
    ...NOTHING_SENT,
    offset: open.at,
    parts,
    // It goes along (nextPart): it says which session it is, and nothing that was said.
    firstLine: hashOf(firstLineOf(path)),
    lastLine: hashOf(lineBefore(path, open.at)),
  };
  log(run, `${refOf(state)}: what is from before this connection is not sent`);
  return { state: updateSession(run.home, path, passed) ?? { ...state, ...passed }, open };
}

/** Whether it is known of an automated run, by its size alone, that nothing of it is to be sent. */
const isLeftOut = ({ chosen }: Run, { origin, leftOut }: SessionState, size: number) =>
  chosen.sessions === 'person' && leftOut === 'automated' && origin?.upTo === size;

/** Whether a session is one the team does not want, as a script drove it. Notes what it found. */
function isAutomated(run: Run, state: SessionState): boolean {
  let { origin } = state;
  if (run.chosen.sessions === 'person') {
    origin = originOf(state.client, state.path, origin);
  }
  const is = run.chosen.sessions === 'person' && origin?.who === 'script';
  const leftOut = is ? 'automated' : state.leftOut === 'automated' ? undefined : state.leftOut;
  if ((origin?.upTo ?? 0) !== (state.origin?.upTo ?? 0) || leftOut !== state.leftOut) {
    updateSession(run.home, state.path, { origin, leftOut });
    if (is && state.leftOut !== leftOut) log(run, `${refOf(state)}: automated, not sent`);
  }
  return is;
}

const sessionOf = ({ client, sessionId }: SessionState) => `${client}:${sessionId}`;

function copiesIn(all: SessionState[]): Map<string, string[]> {
  const files = new Map<string, string[]>();
  for (const state of all) {
    const same = files.get(sessionOf(state));
    if (same) same.push(state.path);
    else files.set(sessionOf(state), [state.path]);
  }
  return new Map([...files].filter(([, paths]) => paths.length > 1));
}

/**
 * One session may be in several files: a person goes on with it under another account, and its file
 * is copied or moved there. What two files share goes up from one of them, the one that is further
 * on (`first`). The other waits for that, and goes on after it as a text of its own. What went up with
 * another key counts too, as it does for one file that goes on under a new key.
 */
function pastCopies(
  run: Run,
  known: SessionState,
): { state: SessionState; first: SessionState | null } {
  let state = known;
  const note = (fields: Partial<SessionState>) => {
    state = updateSession(run.home, state.path, fields) ?? state;
  };
  const others = (run.copies.get(sessionOf(known)) ?? [])
    .filter((path) => path !== known.path)
    .map((path) => readSession(run.home, path))
    .filter((other) => other !== null);
  const version = Math.max(state.version, ...others.map((other) => other.version)) + 1;
  const goOnAfter = (other: SessionState, offset: number) => {
    note({
      ...NOTHING_SENT,
      ...bothOf(state, other),
      offset,
      parts: 0,
      version,
      firstLine: hashOf(firstLineOf(state.path)),
      lastLine: hashOf(lineBefore(state.path, offset)),
      headless: other.headless ?? false,
    });
    log(run, `${refOf(state)}: goes on after what another file of it sent`);
  };
  for (const known of others) {
    let other = known;
    if (!isReadable(other.path)) {
      // Moved here, or copied here before it went: what is known of its text has to tell.
      const there = progressOf(other);
      if (other.offset <= state.offset) continue;
      if (isRewritten({ ...state, ...there }, statSync(state.path))) continue; // another text
      if (existsSync(other.path)) {
        goOnAfter(other, other.offset);
        continue;
      }
      // With the part that was on its way, if any: that one goes again as it was.
      const held = state.held ?? other.held;
      note({ ...bothOf(state, other), ...there, held });
      forget(run, other, 'its transcript was moved');
      continue;
    }
    // Another text by now: what was sent of the old one says nothing about this one.
    if (isRewritten(other, statSync(other.path))) other = { ...other, ...NOTHING_SENT };
    const shared = sharedUpTo(run, state, other);
    if (shared === 0) continue; // another text
    if (other.private && !state.private) note(bothOf(state, other));
    if (shared <= state.offset) continue;
    // Another key's sender may never run again: nobody waits for that one.
    const isSending =
      isOurs(run, other) &&
      !other.never &&
      other.leftOut !== 'no_private' &&
      !isAutomated(run, other);
    const isFurther =
      other.offset > state.offset || (other.offset === state.offset && other.path < state.path);
    if (other.offset < shared && isSending && isFurther) return { state, first: other };
    const sent = Math.min(other.offset, shared);
    if (sent > state.offset) goOnAfter(other, sent);
  }
  return { state, first: null };
}

/** Whether a file is there and may be read: else nothing can be compared with it, or waits for it. */
function isReadable(path: string): boolean {
  try {
    firstLineOf(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Up to where two transcripts are the same text: whole lines, or up to where one of them was sent,
 * as the last line of a session that ended goes without its line end.
 */
function sharedUpTo(run: Run, state: SessionState, other: SessionState): number {
  // A document that is written anew each turn is only sent whole.
  if (opensDocument(firstLineOf(state.path))) return 0;
  const pair = [state.path, other.path].sort().join('\n');
  const alike = alikeUpTo(state.path, other.path, run.alike.get(pair) ?? 0);
  run.alike.set(pair, alike);
  const isThere = (offset: number) => offset <= alike && isLineStart(state.path, offset);
  const sent = isThere(other.offset) ? other.offset : 0;
  return Math.max(endOfLines(state.path, alike), sent);
}

/** How far the server has a session, for another state of it. */
const progressOf = (state: SessionState) => {
  const { offset, parts, version, firstLine, lastLine, cut, headless, held, sentAt } = state;
  return { offset, parts, version, firstLine, lastLine, cut, headless, held, sentAt };
};

/** What two states of a session say of where it ran: any of it may have been said there. */
const bothOf = (one: SessionState, other: SessionState) => ({
  private: one.private || other.private,
  folders: [...new Set([...namedFolders(one), ...namedFolders(other)])],
});

/**
 * Goes on with a session whose file its client put elsewhere. Codex does so with one that is archived
 * and taken back, and no hook says so. The old state goes last: a sender that died before that does
 * the same again. Null: it is not there.
 */
function follow(run: Run, state: SessionState): SessionState | null {
  const path = state.client === 'codex' ? otherPlace(state.path) : null;
  if (!path || !existsSync(path)) return null;
  const known = readSession(run.home, path);
  if (known && known.target !== state.target) return null; // it goes elsewhere now
  if (known) {
    const further = state.offset > known.offset ? progressOf(state) : {};
    updateSession(run.home, path, (now) => ({ ...bothOf(now, state), ...further }));
  } else if (!addSession(run.home, { ...state, path, ended: true, goneSince: null })) {
    return null; // a hook was first, just now
  }
  removeSession(run.home, state.path);
  log(run, `${refOf(state)}: goes on where its file was moved`);
  return known ? null : readSession(run.home, path);
}

/** sessions/2026/12/24/rollout-2026-12-24T...jsonl is archived_sessions/rollout-2026-12-24T...jsonl. */
function otherPlace(path: string): string | null {
  const day = /[\\/]sessions[\\/]\d{4}[\\/]\d\d[\\/]\d\d[\\/](?=[^\\/]+$)/;
  if (day.test(path)) return path.replace(day, `${sep}archived_sessions${sep}`);
  const archived = /[\\/]archived_sessions[\\/](?=rollout-(\d{4})-(\d\d)-(\d\d)T[^\\/]+$)/;
  const [, ...date] = archived.exec(path) ?? [];
  return date.length > 0
    ? path.replace(archived, `${sep}${['sessions', ...date].join(sep)}${sep}`)
    : null;
}

const NOTHING_SENT = {
  offset: 0,
  parts: 0,
  firstLine: null,
  lastLine: null,
  failures: 0,
  retryAt: null,
  lastCode: null,
  cut: null,
  refusedTo: null,
  unsentSince: null,
} satisfies Partial<SessionState>;

/**
 * Whether the transcript is another text than the one that was sent: shorter, with another first or
 * last line of what was sent, or with no line starting where the next part would. What an older version
 * sent has no last line noted.
 */
function isRewritten(state: SessionState, file: { size: number; mtimeMs: number }): boolean {
  if (file.size < (state.cut ?? state.offset)) return true;
  if (state.firstLine === null) return false;
  const untouched = state.sentAt !== null && file.mtimeMs <= Date.parse(state.sentAt);
  if (file.size === state.offset && untouched) return false;
  const first = firstLineOf(state.path);
  const hash = state.firstLine.length === 40 ? scriptHashOf(first) : hashOf(first);
  if (hash !== state.firstLine || !isLineStart(state.path, state.offset)) return true;
  const { lastLine } = state;
  if (lastLine && hashOf(lineBefore(state.path, state.offset)) !== lastLine) return true;
  // Gemini CLI's one document is written anew at each turn, and always starts with the same line.
  return state.client === 'gemini' && state.sentAt !== null && !untouched && opensDocument(first);
}

/**
 * Leaves out what a session said before `until`, when a --never mark on one of its folders was taken
 * off: what was said under it is not sent later either. In doubt a line is from before.
 */
export function passOver(home: string, path: string, until: string): void {
  const made = madeAt(path);
  const first = hashOf(firstLineOf(path));
  const bytes = readFileSync(path);
  updateSession(home, path, ({ offset, parts, firstLine, headless, held, private: own }) => {
    // Of one that was held back before, a file made since is only the same text written anew.
    const { from, isNew } = saidSince(bytes, until, held?.any ? null : made);
    return {
      ...NOTHING_SENT,
      never: false,
      unclear: undefined,
      held: { until, any: !isNew },
      // The rest may tell of it: only for its person, as after a private mark.
      private: own || !isNew,
      offset: Math.max(offset, from),
      parts,
      firstLine: firstLine ?? first,
      // Its first line never went, and goes in front of no part now.
      headless: headless || (offset === 0 && from > 0),
    };
  });
}

/** What a session has that did not fail before. */
const again = { failures: 0, retryAt: null, lastCode: null };

/** Sends the next part of a session. True: the offset moved, or a smaller part goes next. */
async function sendNext(run: Run, path: string): Promise<boolean> {
  // Looked at again: the parts of other sessions may have taken minutes.
  const known = readSession(run.home, path);
  // So is what is held: a hook that notes a session says first what of it is from before.
  run.held = run.connection();
  const due = known && run.held && lookAt(run, known);
  if (!due || due.dueAt > run.now()) return false;
  let part: Part | null;
  try {
    part = nextPart(run, due.state, due.open.to);
  } catch (error) {
    // The error's own text could quote the transcript.
    const code = (error as NodeJS.ErrnoException | null)?.code;
    fail(run, due.state, refOf(due.state), typeof code === 'string' ? code : 'error');
    return false;
  }
  if (!part) return false; // it waits for an answer
  const { firstLine, lastLine, content } = part;
  // The rest of a part that was refused goes next, and nothing after it.
  const { refusedTo } = due.state;
  const rest = refusedTo && refusedTo > part.next ? refusedTo : null;
  const passed = {
    ...NOTHING_SENT,
    parts: due.state.parts,
    offset: part.next,
    firstLine,
    lastLine,
    cut: rest,
    refusedTo: rest,
    // Lines that came after this part was cut wait from when they are seen.
    unsentSince: part.more ? due.state.unsentSince : null,
  };
  if (!content) {
    updateSession(run.home, path, passed);
    return true;
  }
  // Noted before it goes, and the state read again: a hook may have made it private just now.
  const state = updateSession(run.home, path, ({ target = run.target.id }) => ({
    cut: part.next,
    firstLine,
    target,
  }));
  if (!state || !isOurs(run, state)) return false;
  const about = `${refOf(state)} ${content.length} bytes`;
  let status = 0;
  let retryAfter: number | null = null;
  let kept: Kept | undefined;
  let isOwn: boolean | undefined;
  try {
    const { cwd, folders, held, private: own } = state;
    const { occurredAt } = part;
    ({
      status,
      retryAfter,
      kept,
      own: isOwn,
    } = await run.send({
      ref: refOf(state),
      content,
      target: run.target.id,
      path,
      cwd,
      folders,
      held,
      private: own,
      occurredAt,
    }));
  } catch (error) {
    if (error instanceof WorkspaceNeeded) throw error;
  }
  if (kept === 'never') {
    updateSession(run.home, path, { never: true });
    log(run, `${refOf(state)}: not sent, its folder is marked --never`);
    return false;
  }
  if (kept === 'no_private') {
    updateSession(run.home, path, { ...again, cut: null, leftOut: kept });
    log(run, `${refOf(state)}: not sent, only for its person, and this key has no private place`);
    return false;
  }
  if (kept === 'unknown' || kept === 'no_folder') {
    // Not forgotten: registered anew, it would go from its start.
    fail(run, state, about, kept === 'unknown' ? 'folder_unknown' : kept);
    return false;
  }
  if (kept && 'unclear' in kept) {
    updateSession(run.home, path, { never: true, unclear: kept.unclear });
    log(run, `${refOf(state)}: not sent, a .git file names a repository that does not know it`);
    return false;
  }
  if (kept) {
    passOver(run.home, path, kept.until);
    log(run, `${refOf(state)}: what is from before ${kept.until} is not sent`);
    return true;
  }
  if (status === 200 || status === 201) {
    const sentAt = isoOf(run.now());
    updateSession(run.home, path, { ...passed, parts: state.parts + 1, sentAt });
    saveStopped(run.home, run.target.id, null);
    run.sent += 1;
    run.isGood = true;
    run.misses = 0;
    run.failingSince = null;
    log(run, `${about}: ${status}`);
    return true;
  }
  if (status === 401 || status === 404) {
    run.stopped = String(status);
    saveStopped(run.home, run.target.id, run.stopped, isOwn);
    log(run, `${about}: ${status}, stopped`);
    return false;
  }
  if (isRefused(state, status)) {
    // The server is well and the session moves on: this is not one of only failures.
    run.failingSince = null;
    const half = halfOf(part.bytes);
    if (half !== null) {
      const cut = state.offset + partEnd(state.client, part.bytes.subarray(0, half)).end;
      updateSession(run.home, path, { ...again, cut, refusedTo: refusedTo ?? part.next });
      log(run, `${about}: ${status}, cut in half`);
      return true;
    }
    const skipped = (state.skipped ?? 0) + 1;
    const headless = state.headless || state.offset === 0;
    updateSession(run.home, path, { ...passed, skipped, headless });
    log(run, `${refOf(state)}: ${status}, skipped a line of ${part.bytes.length} bytes`);
    return true;
  }
  fail(run, state, about, status === 0 ? 'network' : String(status), retryAfter);
  return false;
}

/**
 * Whether the server will never take this part as it is: it is too large, or its text was refused
 * three times in a row. Of a part refused before, each piece counts at once. A 400 does not count:
 * the server says that of a workspace without a folder for sessions too, and no line is at fault.
 */
function isRefused({ refusedTo, lastCode, failures }: SessionState, status: number): boolean {
  if (status === 413) return true;
  return status === 422 && (Boolean(refusedTo) || (lastCode === '422' && failures >= REFUSALS - 1));
}

type Part = {
  /** The transcript's own bytes of it. */
  bytes: Uint8Array;
  /** Null: nothing in it is worth sending. */
  content: Uint8Array | null;
  next: number;
  firstLine: string;
  lastLine: string;
  /** Whether more waited after it when it was cut. */
  more: boolean;
  occurredAt: string;
};

/**
 * The next part as it is sent: slimmed, masked, and with the session's head in front. It never ends
 * between a tool call and its answer: the server knows One Brain's own answers, which are no news,
 * by the calls they answer. Null: all there is waits for an answer. `to`: where what may go ends.
 */
function nextPart(run: Run, state: SessionState, to: number): Part | null {
  const { path, offset, cut, ended, headless } = state;
  const first = firstLineOf(path);
  const head = offset > 0 && !headless ? partHead(first, PART_MAX_BYTES) : new Uint8Array(0);
  let tail: Tail | null = cut
    ? { bytes: readRange(path, offset, cut), next: cut }
    : readTail(path, offset, Math.min(PART_MAX_BYTES - head.length, to - offset), ended);
  if (!tail) return null;
  const more = readTail(path, tail.next, 1, ended) !== null;
  if (!cut && (more || !ended)) {
    const { end, waits } = partEnd(state.client, tail.bytes);
    const since = timeOf(state.unsentSince, run.now());
    if (waits && !more && run.now() - since < ANSWER_MS) return null;
    // What is held back waits from when it is seen, so it gets its own ten minutes.
    tail = { bytes: tail.bytes.subarray(0, end), next: offset + end };
  }
  // The head too: the first part had it masked.
  const masked = (bytes: Uint8Array) => run.mask(Buffer.from(bytes).toString('utf8'));
  const body = masked(run.slim(state.client, tail.bytes));
  return {
    bytes: tail.bytes,
    content: body.trim() === '' ? null : Buffer.from(masked(head) + body),
    next: tail.next,
    firstLine: hashOf(first),
    lastLine: hashOf(lineBefore(path, tail.next)),
    more,
    occurredAt: statSync(path).mtime.toISOString(),
  };
}

/** `<client>:<session>`, then `#v2` once it was rewritten, then `#part-2` for the second part. */
function refOf({ client, sessionId, version, parts }: SessionState): string {
  const rewritten = version > 1 ? `#v${version}` : '';
  return `${client}:${sessionId}${rewritten}${parts > 0 ? `#part-${parts + 1}` : ''}`;
}

/** Whether a wait may mend it. Anything else is about this one part, and its session is parked. */
const passes = (code: string) => /^(network|408|429|5\d\d)$/.test(code);

/** Notes a failure and when to try again. One that passes is the server's: no session goes then. */
function fail(
  run: Run,
  state: SessionState,
  about: string,
  code: string,
  retryAfter: number | null = null,
): void {
  const now = run.now();
  const passing = passes(code);
  const again = passing ? passes(state.lastCode ?? '') : state.lastCode === code;
  const failures = again ? state.failures + 1 : 1;
  const asked = retryAfter !== null && retryAfter > 0 ? Math.min(retryAfter * SECOND, DAY) : null;
  // 403: this sign-in may not store this session, as a key that cannot hold a private one. The
  // others go on.
  const refused = code === '403';
  const wait = passing
    ? (asked ?? doubled(2 * SECOND, failures, RETRY_MAX_MS))
    : refused
      ? DAY
      : doubled(PARK_MS, failures, DAY);
  updateSession(run.home, state.path, { failures, retryAt: isoOf(now + wait), lastCode: code });
  run.failingSince ??= now;
  if (passing) {
    run.misses += 1;
    run.pausedUntil = now + (asked ?? doubled(2 * SECOND, run.misses, RETRY_MAX_MS));
  }
  log(
    run,
    `${about}: ${code}${refused ? ', not allowed' : ''}, again in ${Math.round(wait / SECOND)} s`,
  );
}

const doubled = (first: number, times: number, most: number) =>
  Math.min(most, first * 2 ** (times - 1));

function forget(run: Run, state: SessionState, why: string): void {
  removeSession(run.home, state.path);
  log(run, `${state.client}:${state.sessionId}: forgotten, ${why}`);
}

const isoOf = (ms: number) => new Date(ms).toISOString();
/** A noted time. One after `latest` was noted before the clock was set back: it counts as long ago. */
function timeOf(noted: string | null | undefined, latest: number): number {
  const time = noted ? Date.parse(noted) : 0;
  return time <= latest ? time : 0;
}

/** One line in capture.log: ids, sizes and codes only. A log that cannot be written stops nothing. */
function log(run: Run, text: string): void {
  const file = join(configDir(run.home), 'capture.log');
  try {
    appendFileSync(file, `${isoOf(run.now())} ${text}\n`, { mode: 0o600 });
    if (statSync(file).size <= LOG_MAX_BYTES) return;
    // Cut in place: the session-end hook's capture may hold the same file open.
    const all = readFileSync(file);
    const from = all.length - LOG_MAX_BYTES;
    writeFileSync(file, all.subarray(all.indexOf(0x0a, from - 1) + 1 || from));
  } catch {}
}
