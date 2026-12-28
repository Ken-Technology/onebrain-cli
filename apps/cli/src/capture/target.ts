import { createHash, createHmac, randomBytes } from 'node:crypto';
import { readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Io } from '../client.ts';
import { configDir, ensureConfigDir, readText } from '../config.ts';
import type { Device } from '../device.ts';
import { bareUrl, chosenSignIn } from '../sign-in.ts';

/**
 * Where a session goes and as whom: the server, the workspace and the sign-in together. Two shells
 * of one machine may hold two people's keys, so a hook notes the target of its session, and a
 * sender sends only the sessions of the target it runs with.
 */
export type Target = {
  /** A short hash of the three. */
  id: string;
  /** Whether it is this machine's own key: a session noted without a target goes with that one. */
  device: boolean;
  /**
   * The connection it belongs to (connection.ts): the same one with the next key of the same person. Null:
   * nobody is signed in, or this machine does not know yet who it is or which workspace of theirs it goes
   * to (whose.ts). Then nothing is sent.
   */
  connection?: string | null;
};

/**
 * The target of this environment now. The hash is keyed with a random text of this machine, so it
 * tells nothing about a key, not even to who has a list of keys to try.
 */
export function targetOf({ env, home, workspace }: Pick<Io, 'env' | 'home' | 'workspace'>): Target {
  const { url, workspace: slug, who, device, person } = chosenSignIn({ env, home, workspace });
  const id = createHmac('sha256', machineSalt(home))
    .update(JSON.stringify([url, slug, who]))
    .digest('hex')
    .slice(0, 16);
  // A key opens the one workspace it was made for. A person may have several.
  const isKnown = who !== 'login ' && (slug !== '' || who.startsWith('key '));
  // A person's id is no secret, so this one outlives the random text, which onebrain disconnect deletes.
  const connection = person === null ? id : connectionOf(url, slug, person);
  return { id, device, connection: isKnown ? connection : null };
}

/** The id of a person's connection to a workspace of a server. */
const connectionOf = (url: string, workspace: string, person: string): string =>
  createHash('sha256')
    .update(JSON.stringify([url, workspace, person]))
    .digest('hex')
    .slice(0, 16);

/** The one that this machine's own key belongs to. */
export const connectionOfKey = ({ url, workspace, agentId, person }: Omit<Device, 'key'>): string =>
  connectionOf(bareUrl(new URL(url).href), workspace, person ?? `agent ${agentId}`);

/** What is kept of a connection as long as it goes on (place.ts). None: it has not begun, or is over. */
export const liveFile = (home: string, id: string): string =>
  join(configDir(home), 'connections', `${id}.json`);
/**
 * Whether no other sign-in ever had a connection here, begun or over: nearly always. The entry asks at every
 * hook, so this reads one small folder and nothing else.
 */
export function isAlone(home: string, { id, connection }: Pick<Target, 'id' | 'connection'>) {
  try {
    return readdirSync(join(configDir(home), 'connections')).every((name) =>
      [connection, id].some((own) => name.startsWith(`${own}.`)),
    );
  } catch {
    return true; // none has begun
  }
}
/** Where hooks note a session for one that has not begun (start.ts). */
export const startsDir = (home: string): string => join(configDir(home), 'capture-starts');

/** What is noted of a session (state.ts). Its name says nothing about the path. */
export const sessionFile = (home: string, path: string): string =>
  join(
    configDir(home),
    'sessions',
    `${createHash('sha256').update(path).digest('hex').slice(0, 32)}.json`,
  );

/**
 * Whether the session that a client names to a hook is noted for this sign-in: then no other one's sender
 * takes what it says, and a hook that only prints has nothing to note of it (early.ts). Not one that this
 * sign-in took up again for what was left of it (`taken` in state.ts): no hook of ours has noted that yet.
 */
export function isNotedFor(home: string, { id }: Target, input: string): boolean {
  try {
    const { transcript_path: path } = JSON.parse(input);
    const { target, taken } = JSON.parse(readFileSync(sessionFile(home, path), 'utf8'));
    return target === id && !taken;
  } catch {
    return false; // it names none, or none is noted
  }
}

/** The lock of a target's one sender. */
export const senderLock = (home: string, target: Target): string =>
  join(ensureConfigDir(home), `capture-${target.id}.lock`);

const SALT = /^[0-9a-f]{64}$/;

/** This machine's random text, made once. Hooks may start together: the first one's stays. */
function machineSalt(home: string): string {
  // It is there but for once, and a sender reads it at every look: to try to make it first cost a folder, a
  // write that fails and an error each time (DEV-35565).
  try {
    const salt = readText(join(configDir(home), 'capture.salt'));
    if (SALT.test(salt)) return salt;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const file = join(ensureConfigDir(home), 'capture.salt');
  const fresh = randomBytes(32).toString('hex');
  for (let tries = 0; tries < 20; tries++) {
    try {
      writeFileSync(file, fresh, { flag: 'wx', mode: 0o600 });
      return fresh;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    const salt = readText(file);
    if (SALT.test(salt)) return salt;
    // Another hook is just writing it.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
  }
  // Its writer died over it.
  writeFileSync(`${file}.${process.pid}.tmp`, fresh, { mode: 0o600 });
  renameSync(`${file}.${process.pid}.tmp`, file);
  return fresh;
}
