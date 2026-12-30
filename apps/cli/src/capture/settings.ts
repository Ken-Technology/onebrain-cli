import { join } from 'node:path';
import { type Io, WorkspaceNeeded, within } from '../client.ts';
import { configDir, ensureConfigDir, readText } from '../config.ts';
import { isOwn, saveStopped } from './refusal.ts';
import { replaceFile } from './state.ts';
import { type Target, targetOf } from './target.ts';

/**
 * What the team chose for the sessions of its machines (the page "Settings", or `onebrain admin
 * workspace set`). The sender asks the server for it now and then and goes by the last answer.
 */
export type CaptureSettings = {
  /** person: only sessions a person drove. all: automated runs too (origin.ts). */
  sessions: 'person' | 'all';
  /** How many minutes a session rests before a part of it goes. Null: the sender's own 30 seconds. */
  quietMinutes: number | null;
};

/** Of a machine that never had an answer, and of a server from before there was a choice. */
export const DEFAULTS: CaptureSettings = { sessions: 'person', quietMinutes: null };

const MINUTE = 60_000;
/** Each time it asks is a line in the server's log. */
const ASK_EVERY_MS = 10 * MINUTE;
const ANSWER_MS = 10_000;

/** One file per target, beside its lock: only its one sender writes it. */
const fileOf = (home: string, target: string) =>
  join(configDir(home), `capture-${target}.config.json`);

type Kept = CaptureSettings & { askedAt: number };

function readKept(home: string, target: string): Kept | null {
  try {
    const kept = JSON.parse(readText(fileOf(home, target)));
    const askedAt = Date.parse(kept.askedAt);
    return Number.isNaN(askedAt) ? null : { ...settingsIn(kept), askedAt };
  } catch {
    return null;
  }
}

/** When the server last answered for a target, which it does only for a sign-in it takes. 0: never. */
export const answeredAt = (home: string, target: string): number =>
  readKept(home, target)?.askedAt ?? 0;

/** The most minutes a team may choose: 30 days. */
const MOST_QUIET = 43_200;

/** Only what it knows: a newer server may have other choices. A number past an end is that end. */
function settingsIn(answer: { captureSessions?: unknown; captureQuietMinutes?: unknown }) {
  const minutes = answer.captureQuietMinutes;
  return {
    sessions: answer.captureSessions === 'all' ? 'all' : 'person',
    quietMinutes:
      typeof minutes === 'number' ? Math.min(MOST_QUIET, Math.max(1, Math.round(minutes))) : null,
  } satisfies CaptureSettings;
}

/** The last answer this machine had for the target of this environment. */
export function knownSettings(io: Pick<Io, 'env' | 'home' | 'workspace'>): CaptureSettings {
  const { sessions, quietMinutes } = readKept(io.home, targetOf(io).id) ?? DEFAULTS;
  return { sessions, quietMinutes };
}

/**
 * The settings as the sender needs them: asked for when the last answer is ten minutes old. `turn`: the
 * target of this environment, from a caller that read it just now.
 */
export function teamSettings(
  io: Io,
  now: () => number = Date.now,
): (turn?: Target) => Promise<CaptureSettings> {
  let triedAt = Number.NEGATIVE_INFINITY;
  return async ({ id } = targetOf(io)) => {
    const kept = readKept(io.home, id);
    const { askedAt = 0 } = kept ?? {};
    // One noted before the clock was set back is no newer than any other.
    const isFresh = askedAt <= now() && now() - askedAt < ASK_EVERY_MS;
    if (!isFresh && Math.abs(now() - triedAt) >= MINUTE) {
      triedAt = now();
      await ask(io, id, now).catch((error) => {
        if (error instanceof WorkspaceNeeded) throw error; // before anything of a session goes out
      }); // else the last answer holds
      return knownSettings(io); // read anew: the request took time, and somebody may have signed in
    }
    const { sessions, quietMinutes } = kept ?? DEFAULTS;
    return { sessions, quietMinutes };
  };
}

async function ask(io: Io, target: string, now: () => number): Promise<void> {
  await within(ANSWER_MS, async (fetch, signal) => {
    const client = await io.client({ fetch, signal, retryBusy: false, retryLookup: false });
    const { data, error, response } = await client.api.GET(
      '/v1/workspaces/{workspace}/capture/config',
      {
        params: { path: { workspace: client.workspace } },
        signal,
      },
    );
    // Somebody else may have signed in just now: this is not their team's answer.
    if (targetOf(io).id !== target) return;
    // An older server answers 404 here, whoever asks.
    if (response.status === 401) saveStopped(io.home, target, '401', isOwn(401, error));
    if (!data) return;
    ensureConfigDir(io.home);
    const { captureSessions, captureQuietMinutes } = data;
    const askedAt = new Date(now()).toISOString();
    replaceFile(
      fileOf(io.home, target),
      JSON.stringify({ captureSessions, captureQuietMinutes, askedAt }),
    );
  });
}
