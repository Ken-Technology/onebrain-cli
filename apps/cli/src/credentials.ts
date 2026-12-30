import { spawn } from 'node:child_process';
import {
  accessSync,
  chmodSync,
  constants,
  linkSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { delimiter, join } from 'node:path';
import { configDir, ensureConfigDir, readOurs, readText } from './config.ts';
import { type KeepOptions, keepToUser } from './private.ts';

export type StoredLogin = {
  url: string;
  issuer: string;
  clientId: string;
  audience: string | null;
  accessToken: string;
  refreshToken: string | null;
  expiresAt: string;
};

/** `stderr` is read only to tell a refusal from "no such item", and never shown. */
type RunResult = { status: number; stdout: string; stderr?: string };
export type Runner = (
  command: string,
  args: string[],
  input?: string,
  signal?: AbortSignal,
) => RunResult | Promise<RunResult>;

export type CredentialStore = {
  /** `signal` stops a keychain read that has not answered (fail-open commands, D32). */
  load(url: string, signal?: AbortSignal): Promise<StoredLogin | null>;
  save(login: StoredLogin): Promise<'keychain' | 'file'>;
};

const SERVICE = 'onebrain';
/** How `security` ends when the keychain has no such item. */
const NO_SUCH_ITEM = 44;

/**
 * The keychain helper would not say whether it holds a login: on a Mac the keychain is locked, as
 * it is over SSH (exit 36), or the person refused; on Linux the keyring is locked, or there is no
 * session bus or keyring service to reach (a server over SSH, where nobody may have signed in
 * yet). Not the same as "not signed in".
 */
export class KeychainRefused extends Error {
  constructor(exit: number, helper: 'security' | 'secret-tool' = 'security') {
    super(
      helper === 'security'
        ? `The keychain refused (exit ${exit}). Run this in Terminal on the Mac.`
        : `The keyring did not answer (secret-tool exit ${exit}). Unlock it, run onebrain login, or set ONEBRAIN_API_KEY or ONEBRAIN_TOKEN.`,
    );
    this.name = 'KeychainRefused';
  }
}

const helperFor = (platform: NodeJS.Platform) =>
  platform === 'darwin' ? 'security' : platform === 'linux' ? 'secret-tool' : null;

function onPath(name: string, path: string | undefined): boolean {
  return (path ?? '').split(delimiter).some((dir) => {
    if (!dir) return false;
    try {
      accessSync(join(dir, name), constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
}

/**
 * Runs the keychain helper without blocking: a locked keyring that never answers must not hold
 * up the timers of a fail-open command. The helper is killed after 10 s, or when `signal` aborts.
 * Its stderr is kept only to be tested for text. A helper that could not start, was killed or was
 * stopped exits 1 with `stopped` on stderr: that is a refusal, never "no such item".
 */
const defaultRun: Runner = (command, args, input, signal) =>
  new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    const child = spawn(command, args, {
      signal,
      timeout: 10_000,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.on('error', () => resolve({ status: 1, stdout: '', stderr: 'stopped' }));
    // No status: a signal ended it.
    child.on('close', (status) =>
      resolve(
        status === null ? { status: 1, stdout: '', stderr: 'stopped' } : { status, stdout, stderr },
      ),
    );
    child.stdin.on('error', () => {}); // a helper that exits before reading its input
    child.stdin.end(input);
  });

function parseLogin(text: string, encoding: 'json' | 'base64'): StoredLogin | null {
  try {
    const json = encoding === 'base64' ? Buffer.from(text.trim(), 'base64').toString('utf8') : text;
    const parsed = JSON.parse(json) as StoredLogin;
    return typeof parsed.accessToken === 'string' ? parsed : null;
  } catch {
    return null;
  }
}

export function createCredentialStore(options: {
  home: string;
  env: Record<string, string | undefined>;
  platform?: NodeJS.Platform;
  run?: Runner;
  /** How the folder and the file are kept to the user on Windows (private.ts). Tests replace it. */
  keep?: KeepOptions;
}): CredentialStore {
  const platform = options.platform ?? process.platform;
  const run = options.run ?? defaultRun;
  const keep = { platform, ...options.keep };
  const helper = helperFor(platform);
  const useKeychain = helper !== null && onPath(helper, options.env.PATH);
  const file = join(configDir(options.home), 'credentials.json');

  const readFile = (read = () => readText(file)): Record<string, StoredLogin> => {
    try {
      return JSON.parse(read()) as Record<string, StoredLogin>;
    } catch {
      return {};
    }
  };
  // Windows has no keychain helper here: the file is the store, kept to the user at every write.
  const writeFile = (all: Record<string, StoredLogin>) => {
    ensureConfigDir(options.home, keep);
    writeFileSync(file, `${JSON.stringify(all, null, 2)}\n`, { mode: 0o600 });
    chmodSync(file, 0o600);
    keepToUser(file, 'file', keep);
  };

  async function keychainSave(account: string, json: string): Promise<boolean> {
    if (!useKeychain) return false;
    const result = await (platform === 'darwin'
      ? run(
          'security',
          ['-i'],
          `add-generic-password -U -s ${SERVICE} -a ${account} -w ${Buffer.from(json).toString('base64')}\n`,
        )
      : run(
          'secret-tool',
          ['store', '--label=One Brain', 'service', SERVICE, 'account', account],
          json,
        ));
    return result.status === 0;
  }

  /** The keychain's login, or null when it has none. A refusal throws KeychainRefused. */
  async function keychainLoad(account: string, signal?: AbortSignal): Promise<StoredLogin | null> {
    if (!useKeychain) return null;
    if (platform === 'darwin') {
      const args = ['find-generic-password', '-s', SERVICE, '-a', account, '-w'];
      const result = await run('security', args, undefined, signal);
      if (result.status === 0) return parseLogin(result.stdout, 'base64');
      if (result.status === NO_SUCH_ITEM) return null;
      throw new KeychainRefused(result.status);
    }
    const args = ['lookup', 'service', SERVICE, 'account', account];
    const result = await run('secret-tool', args, undefined, signal);
    if (result.status === 0) return parseLogin(result.stdout, 'json');
    // secret-tool ends 1 and prints nothing when no item matches, and prints why when the keyring
    // would not answer (no session bus, a locked keyring); a helper that was stopped says so too.
    if (result.status === 1 && !result.stderr?.trim()) return null;
    throw new KeychainRefused(result.status, 'secret-tool');
  }

  /** Takes the keychain's item away if it can. A refusal is fine: `load` reads the file first. */
  async function keychainDelete(account: string): Promise<void> {
    if (!useKeychain) return;
    if (platform === 'darwin') {
      await run('security', ['delete-generic-password', '-s', SERVICE, '-a', account]);
    } else await run('secret-tool', ['clear', 'service', SERVICE, 'account', account]);
  }

  return {
    async load(url, signal) {
      const account = new URL(url).origin;
      // The file holds an account only when the last save went there (a save the keychain
      // takes removes it): it is then the newest login, whatever the keychain still holds.
      const filed = readFile(() => readOurs(options.home, 'credentials.json'))[account] ?? null;
      return filed ?? keychainLoad(account, signal);
    },
    async save(login) {
      const account = new URL(login.url).origin;
      if (await keychainSave(account, JSON.stringify(login))) {
        const all = readFile();
        if (account in all) {
          delete all[account];
          writeFile(all);
        }
        return 'keychain';
      }
      writeFile({ ...readFile(), [account]: login });
      await keychainDelete(account); // tidying: no older item stays behind; `load` reads the file first
      return 'file';
    },
  };
}

export type RefreshLockOptions = {
  home: string;
  /** Milliseconds since the epoch. Tests pass a fake clock. Default Date.now. */
  now?: () => number;
  /** Default: a real timer. */
  sleep?: (ms: number) => Promise<void>;
  /**
   * Nothing outside tests. A test that stops here puts other processes' file calls between two of
   * this one's, in an order it chooses: "create", "inside" (the lock is taken), "wait", each file
   * call of a takeover, "release". The app's lock names the same points (refresh.rs).
   */
  step?: (point: string) => void;
  /**
   * Stops what can be stopped at no loss: the wait for the lock and, in refreshShared, reading the
   * store and the issuer's discovery call. Never the token call (refreshLogin).
   */
  signal?: AbortSignal | undefined;
};

const LOCK_RETRY_MS = 100;
const LOCK_WAIT_MS = 15_000;
const LOCK_STALE_MS = 30_000;
/**
 * A dead claim (takeOver) is taken over through a claim of its own, at most this deep; the deepest
 * with none.
 */
const CLAIM_DEPTH = 2;
/** A release that finds no lock looks again this often, this many times: 2 s (releaseLock). */
const RELEASE_PAUSE_MS = 20;
const RELEASE_TRIES = 100;
/** A lock is stale at 30 s, so reading the store and the token call end well before: 20 s. */
const REFRESH_BUDGET_MS = 20_000;

/** The lock stayed held for 15 s. Nobody is signed out by it. */
export class RefreshLockBusy extends Error {
  constructor() {
    super('Another One Brain process is refreshing your sign-in. Try again in a moment.');
    this.name = 'RefreshLockBusy';
  }
}

/** The lock's bytes and when it was taken: its `at`, else the file's time. Null: gone. */
function readLock(file: string): { text: string; at: number } | null {
  try {
    const text = readFileSync(file, 'utf8');
    let at = Number.NaN;
    try {
      const parsed = JSON.parse(text) as { at?: unknown } | null;
      if (typeof parsed?.at === 'string') at = Date.parse(parsed.at);
    } catch {}
    if (Number.isNaN(at)) at = statSync(file).mtimeMs;
    return { text, at };
  } catch {
    return null;
  }
}

/** Its holder died: older than 30 s, or dated more than 30 s ahead (a clock that was set back). */
const isStale = (age: number) => age > LOCK_STALE_MS || age < -LOCK_STALE_MS;

/** What a lock or a claim holds: this process and the time it was taken. */
const lockText = (now: () => number) =>
  JSON.stringify({ pid: process.pid, at: new Date(now()).toISOString() });

/** Makes `file` holding `text` when no file of that name is there. False: one is. */
function createLock(file: string, text: string): boolean {
  try {
    writeFileSync(file, text, { flag: 'wx', mode: 0o600 });
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // Windows will not make a file under a name a delete has not let go of yet (another process
    // still had the file open when it was deleted): held, for a moment.
    const deleting = process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES');
    if (code === 'EEXIST' || deleting) return false;
    throw error;
  }
}

/**
 * Takes the dead lock that was judged out of the way, if it is still there (DEV-19611). Only the
 * waiter that holds the claim `<file>.break` may: an exclusive create, with the lock's own bytes.
 * Under it the lock is read again and left alone unless it still holds the bytes judged dead.
 * Nothing else changes a dead lock meanwhile: its holder is gone, a create fails while it is there,
 * and every other takeover waits for the claim. So a live lock that came after the judged one is
 * never moved, and its name is never empty while it is held: before, a takeover on a judgment
 * another waiter had already acted on moved the new holder's lock aside, and a third waiter got in
 * through the empty name. True: the dead lock is gone, so try at once.
 *
 * A dead claim (its holder died within these few file calls) is taken over the same way, through
 * its own claim, and then this waiter tries again after its wait. The deepest claim is taken over
 * with no claim of its own, as every takeover was before: so no files left dead keep the lock from
 * being taken for good.
 */
function takeOver(
  file: string,
  judged: string,
  now: () => number,
  step: (point: string) => void,
  depth = 0,
): boolean {
  const claim = `${file}.break`;
  const mine = lockText(now);
  step('claim');
  let claimed = false;
  try {
    claimed = createLock(claim, mine);
  } catch {
    return false;
  }
  if (!claimed) {
    const held = readLock(claim);
    if (held && isStale(now() - held.at)) {
      if (depth < CLAIM_DEPTH) takeOver(claim, held.text, now, step, depth + 1);
      else moveAside(claim, held.text, step);
    }
    return false;
  }
  step('recheck');
  let dead = false;
  try {
    dead = readFileSync(file, 'utf8') === judged && moveAside(file, judged, step);
  } catch {}
  step('unclaim');
  try {
    if (readFileSync(claim, 'utf8') === mine) rmSync(claim, { force: true });
  } catch {}
  return dead;
}

let takeovers = 0;

/**
 * Renames the lock to a name of its own and deletes it there if its bytes are the ones judged.
 * Anything else goes back, unless a newer lock is there: a CLI from before DEV-19611, whose
 * takeover takes no claim, may have changed the lock since it was read under the claim. True: it
 * was the judged lock.
 */
function moveAside(file: string, judged: string, step: (point: string) => void): boolean {
  const aside = `${file}.${process.pid}-${takeovers++}`;
  step('move');
  try {
    renameSync(file, aside);
  } catch {
    return false;
  }
  step('compare');
  let dead = false;
  try {
    dead = readFileSync(aside, 'utf8') === judged;
  } catch {}
  if (!dead) {
    step('put-back');
    try {
      linkSync(aside, file);
    } catch {}
  }
  rmSync(aside, { force: true });
  return dead;
}

/**
 * Deletes the lock if it is still this process's. One that is not in the folder may be under
 * another name for a moment: the takeover of a CLI from before DEV-19611, which takes no claim,
 * moves the lock it judged dead aside to compare its bytes, and puts back one that is not, as this
 * live one. Put back after its holder looked, it would be held by nobody until it is 30 s old, and
 * every waiter would give up at 15 s, which Windows' slower file calls showed (DEV-18922). So it is
 * looked for again, every 20 ms for 2 s. On Windows a delete another process's open handle holds up
 * is tried again the same way.
 */
async function releaseLock(file: string, mine: string, sleep: (ms: number) => Promise<void>) {
  for (let i = 0; i < RELEASE_TRIES; i++) {
    try {
      if (readFileSync(file, 'utf8') === mine) rmSync(file, { force: true });
      return;
    } catch {}
    await sleep(RELEASE_PAUSE_MS);
  }
}

/**
 * Runs `inside` while holding ~/.config/onebrain/refresh.lock, the lock every One Brain program
 * on this machine (this CLI, the desktop app) takes before it refreshes the stored login.
 * Exclusive create; a held lock is retried every 100 ms for 15 s; one older than 30 s, or dated
 * more than 30 s ahead, is taken over. A takeover holds the claim `refresh.lock.break` (exclusive
 * create) while it reads the lock again and, only if it still holds the bytes that were judged,
 * renames it to a name of its own and deletes it there; any other lock it moved goes back. After
 * the work the lock is deleted if it is still this process's (releaseLock).
 */
export async function withRefreshLock<T>(
  options: RefreshLockOptions,
  inside: () => Promise<T>,
): Promise<T> {
  const now = options.now ?? Date.now;
  const sleep =
    options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const step = options.step ?? (() => {});
  const file = join(ensureConfigDir(options.home), 'refresh.lock');
  const deadline = now() + LOCK_WAIT_MS;
  let mine = '';
  for (;;) {
    options.signal?.throwIfAborted();
    mine = lockText(now);
    step('create');
    if (createLock(file, mine)) {
      step('inside');
      break;
    }
    const held = readLock(file);
    // A dead lock is taken over and tried again at once. One that cannot be taken over is
    // waited on like a live one.
    if (held && isStale(now() - held.at) && takeOver(file, held.text, now, step)) continue;
    if (now() >= deadline) throw new RefreshLockBusy();
    step('wait');
    await sleep(LOCK_RETRY_MS);
  }
  try {
    return await inside();
  } finally {
    step('release');
    await releaseLock(file, mine, sleep);
  }
}

/** What withLockSync waits: longer than a lock left by a process that died takes to count as dead. */
const SYNC_WAIT_MS = LOCK_STALE_MS + 5_000;

/**
 * Runs `inside` while holding the lock `file`, for work that cannot await: the same exclusive
 * create and takeover as withRefreshLock. Throws `busy()` when the lock stays held.
 */
export function withLockSync<T>(file: string, busy: () => Error, inside: () => T): T {
  const pause = () =>
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, RELEASE_PAUSE_MS);
  const deadline = Date.now() + SYNC_WAIT_MS;
  let mine = '';
  for (;;) {
    mine = lockText(Date.now);
    if (createLock(file, mine)) break;
    const held = readLock(file);
    const dead = held !== null && isStale(Date.now() - held.at);
    if (dead && takeOver(file, held.text, Date.now, () => {})) continue;
    if (Date.now() >= deadline) throw busy();
    pause();
  }
  try {
    return inside();
  } finally {
    // Tried again for Windows, where another process reading the lock holds up its delete.
    for (let i = 0; i < RELEASE_TRIES && !dropLock(file, mine); i++) pause();
  }
}

/** Deletes the lock if it is still this process's. False: it could not be read or deleted yet. */
function dropLock(file: string, mine: string): boolean {
  try {
    if (readFileSync(file, 'utf8') === mine) rmSync(file, { force: true });
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT';
  }
}

/** Reads the issuer's discovery document. A trailing slash on the issuer is dropped for the URL only. */
export async function discover(
  issuer: string,
  fetchFn: typeof fetch,
): Promise<{ deviceEndpoint: string | null; tokenEndpoint: string }> {
  const url = `${issuer.replace(/\/$/, '')}/.well-known/openid-configuration`;
  const response = await fetchFn(url);
  const doc = (await response.json().catch(() => ({}))) as {
    device_authorization_endpoint?: string;
    token_endpoint?: string;
  };
  if (!response.ok || !doc.token_endpoint) {
    throw new Error(`${issuer} does not publish OpenID configuration (HTTP ${response.status})`);
  }
  return {
    deviceEndpoint: doc.device_authorization_endpoint ?? null,
    tokenEndpoint: doc.token_endpoint,
  };
}

/**
 * Null: no refresh token, or the issuer refused it. `signal` stops it until the token call is sent,
 * and not after: an issuer that rotates has then ended the old refresh token, and an answer nobody
 * reads would sign the machine out.
 */
export async function refreshLogin(
  login: StoredLogin,
  fetchFn: typeof fetch,
  signal?: AbortSignal,
): Promise<StoredLogin | null> {
  if (!login.refreshToken) return null;
  const stoppable = ((input: string | URL | Request) =>
    fetchFn(input, signal && { signal })) as typeof fetch;
  const { tokenEndpoint } = await discover(login.issuer, stoppable);
  signal?.throwIfAborted();
  const response = await fetchFn(tokenEndpoint, {
    method: 'POST',
    redirect: 'error', // the refresh token goes to the issuer's own address and to no other
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: login.refreshToken,
      client_id: login.clientId,
    }).toString(),
  });
  if (!response.ok) return null;
  const tokens = (await response.json()) as {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
  };
  if (!tokens.access_token) return null;
  return {
    ...login,
    accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token ?? login.refreshToken,
    expiresAt: new Date(Date.now() + (tokens.expires_in ?? 3600) * 1000).toISOString(),
  };
}

/**
 * The one refresh every path uses, under the lock. `stale` is the access token that expired or
 * that the server refused. Answers the login to go on with, or null when nobody is signed in any
 * more: no stored login, no refresh token, or the issuer refused it. When another login was saved
 * while the issuer answered, that login, saved over by nothing; null also when the store was
 * emptied meanwhile.
 */
export async function refreshShared(
  store: CredentialStore,
  url: string,
  stale: string,
  fetchFn: typeof fetch,
  lock: RefreshLockOptions,
): Promise<StoredLogin | null> {
  return withRefreshLock(lock, async () => {
    // One budget for reading the store and for the token call: a keychain prompt nobody answers
    // takes its 10 s out of the call's time, not out of the lock's 30 s.
    const signal = AbortSignal.timeout(REFRESH_BUDGET_MS);
    const current = await store.load(url, lock.signal);
    if (!current) return null;
    if (current.accessToken !== stale) return current; // another process refreshed: call nothing
    const bounded = ((input: string | URL | Request, init?: RequestInit) =>
      fetchFn(input, {
        ...init,
        signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal,
      })) as typeof fetch;
    const next = await refreshLogin(current, bounded, lock.signal).catch((error: unknown) => {
      throw signal.aborted ? signal.reason : error; // out of time, wherever it surfaced
    });
    if (!next) return null;
    // A login saved while the issuer took its time (`onebrain login`, or the desktop app's sign-in,
    // gives up on the lock after 15 s and saves without it) is newer than this refresh: it is not
    // written over. The caller goes on with it, or with nobody when the store was emptied
    // meanwhile. A store that will not say now gets the refreshed login, as before.
    const stored = await store.load(url).catch(() => current);
    if (stored?.accessToken !== current.accessToken) return stored;
    // An issuer that rotates has ended the old refresh token already, so this login is the only
    // one there is: the caller goes on with it even when the store refused it.
    await store.save(next).catch(() => undefined);
    return next;
  });
}
