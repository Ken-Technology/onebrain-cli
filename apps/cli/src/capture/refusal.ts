import { rmSync } from 'node:fs';
import { join } from 'node:path';
import type { CliClient, Io } from '../client.ts';
import { configDir, readText } from '../config.ts';
import { writePrivate } from '../device.ts';
import { chosenSignIn, givenSignIn, givenWorkspace } from '../sign-in.ts';
import { targetOf } from './target.ts';

/**
 * That the server of a target refused what it got, until it takes the sign-in again. No prompt and nothing
 * of a session goes out meanwhile: only the question whether it does, which holds no text, once a minute at
 * most.
 */
export type Refusal = {
  /** The status code. */
  stopped: string;
  /**
   * true: One Brain itself said so, the person is off its team. false: something that stands before it did,
   * as a wifi login page or a proxy. None: no server was asked, as the sign-in here is good for nothing.
   */
  own?: boolean | undefined;
  askedAt?: number;
};

const ASK_EVERY_MS = 60_000;

const nameOf = (target: string) => `capture-${target}.status.json`;

export function readRefusal(home: string, target: string): Refusal | null {
  try {
    const refusal = JSON.parse(readText(join(configDir(home), nameOf(target)))) as Refusal | null;
    return typeof refusal?.stopped === 'string' ? refusal : null;
  } catch {
    return null;
  }
}

/** Notes what stopped the sender of a target, or with null that it works again. */
export function saveStopped(home: string, target: string, stopped: string | null, own?: boolean) {
  if (stopped === null) return rmSync(join(configDir(home), nameOf(target)), { force: true });
  const known = readRefusal(home, target);
  const is = known?.own || own;
  if (known?.stopped === stopped && known.own === is) return;
  writePrivate(home, nameOf(target), { ...known, stopped, own: is });
}

/** Whether an answer is One Brain's own word that it does not know who asks, or not in this workspace. */
export function isOwn(status: number, body: unknown): boolean {
  const code = (body as { error?: { code?: unknown } } | null | undefined)?.error?.code;
  return (status === 401 && code === 'unauthorized') || (status === 404 && code === 'not_found');
}

/** Whether a person who is still signed in was taken off the team. */
export const isOffTeam = (refusal: Refusal | null): boolean =>
  refusal?.own === true && refusal.stopped === '404';

type Here = Pick<Io, 'env' | 'home' | 'workspace'>;

/**
 * The refusal that is noted of this sign-in. None where this machine's random text cannot be read. `target`:
 * the id of the sign-in's target, from a caller that read it just now.
 */
export function refusalOf(io: Here, target?: string): (Refusal & { target: string }) | null {
  try {
    const id = target ?? targetOf(io).id;
    const refusal = readRefusal(io.home, id);
    return refusal && { ...refusal, target: id };
  } catch {
    return null;
  }
}

/** Notes what a prompt was answered with, when it is a refusal of this sign-in. */
export function noteRefusal(io: Here, status: number, body: unknown): void {
  const own = isOwn(status, body);
  if (status !== 401 && !own) return;
  try {
    saveStopped(io.home, targetOf(io).id, String(status), own);
  } catch {} // as above: the next prompt asks again
}

/**
 * What the server refused this sign-in with, as far as that is known here, or null when it takes it. It is
 * asked for that alone, and only after a refusal.
 */
export async function refusedBy(
  io: Here,
  client: () => Promise<CliClient>,
  now = Date.now(),
  target?: string,
): Promise<string | null> {
  const { home } = io;
  const noted = refusalOf(io, target);
  if (!noted) return null;
  // The caller may have waited for the server since it read the target. Of somebody else who signed in
  // meanwhile this refusal says nothing, and the server would answer for them (DEV-35565).
  if (target !== undefined && targetOf(io).id !== target) return null;
  const { target: id, ...refusal } = noted;
  const { stopped, askedAt = 0 } = refusal;
  if (Math.abs(now - askedAt) < ASK_EVERY_MS) return stopped;
  writePrivate(home, nameOf(id), { ...refusal, askedAt: now });
  const { api } = await client();
  const { workspace, who } = chosenSignIn(io);
  let isTaken: boolean;
  if (/^(key|device) /.test(who)) {
    // The server may know a key that is not good for the workspace this machine uses.
    const used = givenWorkspace(givenSignIn(io.env, home), io.env, home, null);
    const { data, error, response } = await api.GET('/v1/device');
    isTaken = Boolean(data?.agent) && (used === null || data?.workspace === used);
    if (isOwn(response.status, error)) saveStopped(home, id, stopped, true);
    // A key that may only save cannot ask that. What the team chose it can, or has the same word for an
    // answer from an older server: either comes only once the workspace is known to be the key's. A 401
    // made this machine forget which one that is (client.ts), so the one that is named is asked then.
    const at = used ?? (io.workspace || io.env.ONEBRAIN_WORKSPACE);
    if (at && error?.error?.code === 'insufficient_scope') {
      const params = { path: { workspace: at } };
      const chose = await api.GET('/v1/workspaces/{workspace}/capture/config', { params });
      isTaken = Boolean(chose.data) || chose.error?.error?.code === 'insufficient_scope';
    }
  } else {
    // A person who was taken off a team is still signed in: their workspaces tell.
    const { data } = await api.GET('/v1/me');
    isTaken = data?.workspaces?.some(({ slug }) => !workspace || slug === workspace) ?? false;
  }
  if (!isTaken) return stopped;
  // A key that was taken back never works again. A login does, once its person is invited again: what was
  // said in between is not for that team. By name, as this file is read at every prompt.
  if (isOffTeam(refusal)) (await import('./connection.ts')).moveOn(io, targetOf(io), true);
  saveStopped(home, id, null);
  return null;
}
