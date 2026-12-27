// How a machine gets a key of its own: for an invite link, or for a person who signs in with their
// browser. Nothing on the machine is changed here.
import { hostname } from 'node:os';
import { isOwn, refusalOf } from '../capture/refusal.ts';
import {
  ApiError,
  connect as apiClient,
  apiUrl,
  CliError,
  type Io,
  LOOPBACK,
  refreshingFetch,
  SignedOut,
  sameServer,
  unwrap,
} from '../client.ts';
import { deviceLogin, notInvited, signInSettings } from '../commands/login.ts';
import { createCredentialStore } from '../credentials.ts';
import { type Device, readDevice } from '../device.ts';

/** How long one request may take. */
const WAIT_MS = 30_000;
const bounded = ((input: string | URL | Request, init?: RequestInit) =>
  fetch(input, {
    ...init,
    signal: init?.signal ?? AbortSignal.timeout(WAIT_MS),
  })) as typeof fetch;

export type Link = { url: string; secret: string };
/** How long the secret of a link is on every server (web-credential.ts there). */
const SECRET_LENGTH = 43;

/** `https://<host>/join#<secret>`. The secret stands after the #, so no server and no log has seen it. */
export function parseLink(text: string): Link {
  const url = URL.canParse(text) ? new URL(text) : null;
  const server = /^(https?:\/\/.*)\/join\/?$/.exec(url ? url.origin + url.pathname : '')?.[1];
  const secret = url?.hash.slice(1);
  if (!url || !server || !secret) {
    throw new CliError(
      'That is not a connect link. One looks like https://<your server>/join#<secret>: copy all of it.',
      2,
    );
  }
  if (url.protocol !== 'https:' && !LOOPBACK.includes(url.hostname)) {
    throw new CliError(
      `The link must start with https://: with http:// your key would go to ${url.host} unencrypted.`,
      2,
    );
  }
  return { url: server, secret };
}

/** Why a step failed, for the person. Never the text of an error that may quote what was read. */
export function explain(error: unknown): string {
  if (error instanceof ApiError) {
    return `The server answered with an error: ${error.message} (${error.code}).`;
  }
  if (error instanceof CliError) return error.message;
  const { name, message, code, syscall, path } = (error ?? {}) as NodeJS.ErrnoException;
  if (name === 'TimeoutError') return `The server did not answer in ${WAIT_MS / 1000} seconds.`;
  if (error instanceof TypeError && message === 'fetch failed') {
    return 'The server cannot be reached.';
  }
  if (syscall) return `${path ?? 'A file'} could not be used (${syscall}: ${code}).`;
  return `Something went wrong (${code ?? name ?? 'unknown'}).`;
}

const strange = () =>
  new CliError(
    'The server did not answer as One Brain does. Check the address, and that no wifi login page is in the way.',
  );

function isKey(answer: unknown): answer is Device {
  const { workspace, key, agentId } = (answer ?? {}) as Record<string, unknown>;
  return [workspace, key, agentId].every((value) => typeof value === 'string' && value !== '');
}

/** The key as this machine keeps it: with the address that was reached, not one the server names. */
const keep = (url: string, { workspace, key, agentId }: Device): Device => ({
  url,
  workspace,
  key,
  agentId,
  own: true,
});

/** Trades the link for a key. Null: it does not work any more, whatever the reason. */
async function join({ url, secret }: Link, machine: string): Promise<Device | null> {
  const response = await bounded(`${url}/v1/join`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ secret, machine }),
    redirect: 'error', // the secret goes to the host in the link and to no other
  });
  const answer = (await response.json().catch(() => null)) as {
    error?: { code?: string; message?: string };
  } | null;
  const { code, message } = answer?.error ?? {};
  if (code === 'invite_not_valid') return null;
  if (response.status === 404 && code === 'not_found') {
    throw new CliError(
      `${url} signs people in with their browser, not with a link. Run: ONEBRAIN_URL=${url} onebrain connect`,
    );
  }
  if (!response.ok && code) throw new ApiError(response.status, code, message ?? code);
  if (!response.ok || !isKey(answer)) throw strange();
  return keep(url, answer);
}

/**
 * Whether the server still takes a key, and for the workspace it is kept with. Only its own word is a no: a
 * proxy before it may say 401 too.
 */
async function works({ url, key, workspace }: Device): Promise<boolean> {
  const answer = await apiClient(url, key, bounded).GET('/v1/device');
  if (answer.response.status === 401 && isOwn(401, answer.error)) return false;
  const device = unwrap(answer);
  if (!device?.agent) throw strange();
  return device.workspace === workspace;
}

/**
 * A fetch that tells a sign-in service that is down from one that refuses. The refresh and the
 * device flow read every bad answer as a refusal, and a person would sign in again for nothing.
 */
function tellingOutage(url: string): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const to = new URL(input instanceof Request ? input.url : input);
    if (to.href.startsWith(`${url}/v1/`)) return bounded(input, init);
    const down = (why: string) =>
      new CliError(
        `The sign-in service at ${to.host} does not work now (${why}). Your sign-in is not the reason: try again in a few minutes.`,
      );
    let response: Response;
    try {
      response = await bounded(input, init);
    } catch {
      throw down('no answer');
    }
    const { status } = response;
    if (status < 500 && status !== 429) return response;
    // Some services say with a 429 that they were asked too soon whether the code is confirmed.
    const body = (await response
      .clone()
      .json()
      .catch(() => null)) as { error?: unknown } | null;
    if (status === 429 && body?.error === 'slow_down') return response;
    throw down(`HTTP ${status}`);
  }) as typeof fetch;
}

/** Signs the person in, with the login that is saved here when it still works, and asks for a key. */
async function signIn(io: Io, url: string, machine: string): Promise<Device> {
  const send = tellingOutage(url);
  const ask = async (token: string, fetchFn: typeof fetch) => {
    const api = apiClient(url, token, fetchFn);
    // The key is for the person's current workspace.
    if (io.workspace) {
      unwrap(await api.PUT('/v1/me/workspace', { body: { workspace: io.workspace } }));
    }
    const answer = unwrap(await api.POST('/v1/device', { body: { machine } }));
    if (!isKey(answer)) throw strange();
    return keep(url, answer);
  };
  const store = createCredentialStore({ home: io.home, env: io.env });
  // A keychain that will not say is no reason to stop: the person signs in again.
  const login = await store.load(url).catch(() => null);
  if (login) {
    try {
      return await ask(login.accessToken, refreshingFetch(send, store, login, { home: io.home }));
    } catch (error) {
      const refused = error instanceof ApiError && error.status === 401;
      if (!refused && !(error instanceof SignedOut)) throw error;
    }
  }
  const settings = await signInSettings(url, io.env, send).catch((error: unknown) => {
    if (!(error instanceof CliError) || error.exitCode !== 2) throw error;
    // It names no client for a sign-in with the browser.
    throw new CliError(
      `${url} connects a machine with a link. Ask an admin for one, then run: onebrain connect <link>`,
      2,
    );
  });
  const tokens = await deviceLogin({
    ...settings,
    fetch: send,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    show: (uri, code) => io.stderr(`Open ${uri} and confirm the code ${code}.\n`),
  });
  try {
    // The sign-in is not kept: the key is all this machine needs.
    return await ask(tokens.accessToken, send);
  } catch (error) {
    const told = notInvited(error, 'onebrain connect');
    throw told === null ? error : new CliError(told);
  }
}

export type GotKey = {
  device: Device;
  /** It was made just now. */
  fresh: boolean;
  /** Why the server could not say whether it still takes the key. */
  down?: string;
  /** The key that was here before is not taken any more. */
  refused?: boolean;
};

/**
 * The key this machine goes on with. A machine that is connected keeps the one it has, also when it
 * comes with the link it used before, and when the server does not answer: that says nothing about
 * the key, and what is missing here can be put back without it.
 */
export async function getKey(io: Io, link: Link | null): Promise<GotKey> {
  const machine = hostname().replace(/\.local$/, '') || 'machine';
  const old = readDevice(io.home);
  // A server that does not say is no refusal, unless the sender of sessions met one.
  const isNoted = () => refusalOf({ env: {}, home: io.home })?.own === true;
  const refused = async () => old !== null && !(await works(old).catch(() => !isNoted()));
  if (link) {
    const joined = await join(link, machine);
    if (joined) return { device: joined, fresh: true, refused: await refused() };
    if (link.secret.length < SECRET_LENGTH) {
      throw new CliError('This connect link is not whole: copy all of it, up to its end.', 2);
    }
    if (old && sameServer(old.url, link.url) && (await works(old))) {
      return { device: old, fresh: false };
    }
    throw new CliError(
      'This connect link does not work any more: each works once, for 7 days. Ask for a new one.',
    );
  }
  const url = apiUrl(io.env, io.home);
  const same = old && sameServer(old.url, url) && (!io.workspace || io.workspace === old.workspace);
  if (same) {
    try {
      if (await works(old)) return { device: old, fresh: false };
    } catch (error) {
      return { device: old, fresh: false, down: explain(error) };
    }
  }
  return { device: await signIn(io, url, machine), fresh: true, refused: await refused() };
}

/** Ends a key. False: the server did not say that it is gone. */
export async function revokeKey({ url, key }: Device): Promise<boolean> {
  const status = await apiClient(url, key, bounded)
    .DELETE('/v1/device')
    .then(({ response }) => response.status)
    .catch(() => 0);
  return status === 204 || status === 401;
}
