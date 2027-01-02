import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { configDir, readConfig, readText } from './config.ts';
import { type Device, readDevice, writePrivate } from './device.ts';

// What a request goes out with, as far as the environment and the files in ~/.config/onebrain say it.
// The short way of recall reads it at every prompt (recall-quick.ts), so this file imports no SDK.

export class CliError extends Error {
  exitCode: number;
  constructor(message: string, exitCode = 1) {
    super(message);
    this.name = 'CliError';
    this.exitCode = exitCode;
  }
}

/** A key or a token that no request can carry: as good as none, and no wait mends it. */
export class UnsendableToken extends CliError {
  constructor(message: string) {
    super(message);
    this.name = 'UnsendableToken';
  }
}

/** Nobody is signed in on this machine, or the issuer refused to renew the saved sign-in. */
export class SignedOut extends CliError {
  constructor(message: string) {
    super(message);
    this.name = 'SignedOut';
  }
}

/**
 * Which workspace ONEBRAIN_API_KEY opens has to be named, or named right: the key may not ask, or the server
 * has none by that name for it. No wait mends that and no session is at fault, so the sender ends with it.
 */
export class WorkspaceNeeded extends CliError {
  constructor(message: string) {
    super(message);
    this.name = 'WorkspaceNeeded';
  }
}

/** What every command says on a machine that knows no server. */
export const NO_SERVER =
  'This machine is not connected to a One Brain server. Ask your admin for a connect link and run onebrain connect <link>, or set ONEBRAIN_URL.';

/**
 * The API when ONEBRAIN_URL, device.json and the saved login name none: a checkout, which runs src/,
 * uses the local server (DEV-19120). The npm package runs dist/, whose build turns each .ts file into
 * a .js one, and has none: each team runs its own server, and no key goes to somebody else's.
 */
const DEFAULT_API = import.meta.url.endsWith('.ts') ? 'http://localhost:8787' : '';

/** `url` without the whitespace around it and its trailing slashes. */
export const bareUrl = (url: string) => url.trim().replace(/\/+$/, '');

/**
 * Compared parsed, as credentials.ts does: a saved login must not win over the device key by
 * spelling.
 */
export function sameServer(a: string, b: string): boolean {
  if (!URL.canParse(a) || !URL.canParse(b)) return false;
  return bareUrl(new URL(a).href) === bareUrl(new URL(b).href);
}

/**
 * The API's URL as the settings name it, not checked yet, and empty for none. `device`: this
 * machine's, when it is that one.
 */
export function namedUrl(env: Record<string, string | undefined>, home: string) {
  const device = env.ONEBRAIN_URL ? undefined : readDevice(home)?.url;
  return {
    url: (env.ONEBRAIN_URL || device || readConfig(home).url || DEFAULT_API).trim(),
    device,
  };
}

/** The hosts plain HTTP is for: this machine, as a URL spells them. */
export const LOOPBACK = ['localhost', '127.0.0.1', '[::1]'];

/**
 * The API URL without trailing slash: ONEBRAIN_URL, the connected server, the saved login, else
 * DEFAULT_API. CliError before any request for none, not http(s), whitespace, or plain HTTP to
 * another machine (DEV-17725, DEV-32586).
 */
export function apiUrl(env: Record<string, string | undefined>, home: string): string {
  const { url, device } = namedUrl(env, home);
  if (!url) throw new SignedOut(NO_SERVER);
  // The default always passes, so a URL refused without the first two is the saved one.
  const [from, fix] = env.ONEBRAIN_URL
    ? ['ONEBRAIN_URL', 'set it to the One Brain API address, such as https://brain.example.com']
    : device
      ? [
          'The server URL in ~/.config/onebrain/device.json',
          'delete that file and connect this machine again, or set ONEBRAIN_URL to the One Brain API address',
        ]
      : [
          'The server URL onebrain login saved in ~/.config/onebrain/config.json',
          'set ONEBRAIN_URL to the One Brain API address and run onebrain login again',
        ];
  if (!/^https?:\/\//i.test(url)) {
    throw new CliError(
      `${from} (${url}) must start with https:// (or http:// for a local server): ${fix}.`,
    );
  }
  // URL.canParse takes a space in the path, which the request then sends as %20.
  if (/\s/.test(url) || !URL.canParse(url)) {
    throw new CliError(`${from} (${url}) is not a valid URL: ${fix}.`);
  }
  const { protocol, hostname } = new URL(url);
  if (protocol !== 'https:' && !LOOPBACK.includes(hostname)) {
    throw new CliError(
      `${from} (${url}) must start with https:// (http:// works only for localhost, 127.0.0.1 and [::1], as it sends your key unencrypted): ${fix}.`,
    );
  }
  return bareUrl(url);
}

/**
 * `token` without the whitespace around it, which a header drops anyway, when the rest is printable
 * ASCII with no spaces; else a CliError that names where it came from (`from`) and what to do. A
 * pasted curly quote would otherwise throw fetch's own TypeError: a stack trace, not a line.
 */
export function sendable(token: string, from: string, fix: string): string {
  const trimmed = token.trim();
  if (/^[\x21-\x7e]+$/.test(trimmed)) return trimmed;
  throw new UnsendableToken(
    `${from} holds a character an HTTP header cannot carry, such as a space or a curly quote: ${fix}.`,
  );
}

/**
 * The workspace ONEBRAIN_API_KEY opens, remembered between commands, so that a hook makes one
 * request per prompt and not two: `<sha256 of key and url>` to slug in key-workspace.json. The key
 * itself is never written.
 */
const KEY_WORKSPACES = 'key-workspace.json';

export function keyWorkspaces(home: string): Record<string, unknown> {
  try {
    const all: unknown = JSON.parse(readText(join(configDir(home), KEY_WORKSPACES)));
    return typeof all === 'object' && all !== null && !Array.isArray(all) ? { ...all } : {};
  } catch {
    return {};
  }
}

/** Remembers `slug` for `id`, or forgets it when null. A home that cannot be written costs a lookup. */
export function rememberKeyWorkspace(home: string, id: string, slug: string | null): void {
  const { [id]: known, ...others } = keyWorkspaces(home);
  if (slug === (known ?? null)) return;
  try {
    writePrivate(home, KEY_WORKSPACES, slug === null ? others : { ...others, [id]: slug }, {
      warn: () => {}, // a hook prints nothing, and there is no secret in this file
    });
  } catch {}
}

/** The name a key's workspace is remembered under: the key itself is never written. */
export const keyId = (key: string, url: string) =>
  createHash('sha256').update(`${key}\n${url}`).digest('hex');

/**
 * The server each environment key was first used with (key-server.json). A project's ONEBRAIN_URL
 * could otherwise send the person's key elsewhere (DEV-32571), so it goes to its first server alone
 * (LOOPBACK aside; a token stands for its person): for another this throws before any request.
 * Returns what ties the bearer once the server takes it. A key whose workspace 0.3.0 remembered for
 * a server this machine names counts as taken by that one.
 */
const KEY_SERVERS = 'key-server.json';

function keepToServer(
  home: string,
  bearer: string,
  named: string,
  from: string,
): (() => void) | undefined {
  // However it is written: a host in capitals, the default port.
  const url = bareUrl(new URL(named).href);
  const read = (): Record<string, unknown> => {
    try {
      return { ...JSON.parse(readText(join(configDir(home), KEY_SERVERS))) };
    } catch {
      return {}; // none yet
    }
  };
  const known = read();
  const who = personIn(bearer) ?? bearer;
  if (known[keyId(who, url)] === url) return;
  let isTied = false;
  /** Once: a sender has many answers. With the file as it is then, as another key may be tied meanwhile. */
  const tie = () => {
    if (isTied) return;
    isTied = true;
    try {
      // A hook prints nothing. A home that cannot be written ties nothing.
      writePrivate(home, KEY_SERVERS, { ...read(), [keyId(who, url)]: url }, { warn: () => {} });
    } catch {}
  };
  const isElsewhere = (server: string) =>
    URL.canParse(server) && !LOOPBACK.includes(new URL(server).hostname);
  const servers = new Set(Object.values(known).filter((one) => typeof one === 'string'));
  let first = [...servers].find((server) => known[keyId(who, server)] === server);
  if (first === undefined) {
    const taken = keyWorkspaces(home);
    first = [named, readDevice(home)?.url, readConfig(home).url]
      .flatMap((one) => (one && isElsewhere(one) ? [bareUrl(one)] : []))
      .find((server) => typeof taken[keyId(who, server)] === 'string');
    if (first !== undefined && sameServer(first, url)) return void tie();
  }
  if (first !== undefined) {
    throw new UnsendableToken(
      `${from} was first used with ${first} on this machine, and the server named now is ${url}. A key of the environment goes to its first server alone, so nothing was sent. If that server has moved, delete ~/.config/onebrain/${KEY_SERVERS} and ${KEY_WORKSPACES} beside it, and run this again.`,
    );
  }
  return isElsewhere(url) ? tie : undefined;
}

/** A fetch that ties a key to its server (keepToServer) when that one answers it as One Brain does. */
export function tying(base: typeof fetch, tie: () => void): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const response = await base(input, init);
    if (response.ok && response.headers.get('content-type')?.includes('json')) tie();
    return response;
  }) as typeof fetch;
}

export type GivenSignIn = {
  url: string;
  /** Null: only a login onebrain login saved can sign in, which the keychain may hold. */
  bearer: string | null;
  /** Whether the bearer is ONEBRAIN_API_KEY. */
  agent: boolean;
  /** Whose key the bearer is, on a connected machine. */
  device: Device | null;
  /** Ties a key or a token of the environment to this server, where it is tied to none (sendingSignIn). */
  tie?: (() => void) | undefined;
};

/**
 * The server, and the bearer the environment or this machine's own file gives, by the first of:
 * ONEBRAIN_API_KEY, ONEBRAIN_TOKEN, the key of this machine when it was connected to the URL in use
 * (device.ts). It opens no keychain and asks nobody.
 */
export function givenSignIn(env: Record<string, string | undefined>, home: string): GivenSignIn {
  const url = apiUrl(env, home);
  if (env.ONEBRAIN_API_KEY) {
    const key = sendable(
      env.ONEBRAIN_API_KEY,
      'ONEBRAIN_API_KEY',
      'set it to the key exactly as One Brain showed it',
    );
    return { url, bearer: key, agent: true, device: null };
  }
  if (env.ONEBRAIN_TOKEN) {
    const token = sendable(
      env.ONEBRAIN_TOKEN,
      'ONEBRAIN_TOKEN',
      'set it to the token exactly as it was issued',
    );
    return { url, bearer: token, agent: false, device: null };
  }
  const device = readDevice(home);
  if (!device || !sameServer(device.url, url)) {
    return { url, bearer: null, agent: false, device: null };
  }
  const key = sendable(
    device.key,
    'The device key in ~/.config/onebrain/device.json',
    'delete that file and connect this machine again',
  );
  return { url, bearer: key, agent: false, device };
}

/** For a request going out now: a key tied to another server is refused. `tie`: call once taken. */
export function sendingSignIn(env: Record<string, string | undefined>, home: string): GivenSignIn {
  const given = givenSignIn(env, home);
  const { url, bearer, agent, device } = given;
  if (bearer === null || device) return given;
  const from = agent ? 'ONEBRAIN_API_KEY' : 'ONEBRAIN_TOKEN';
  return { ...given, tie: keepToServer(home, bearer, url, from) };
}

/**
 * The workspace a request with this sign-in goes to, when no server has to say it: null when it does,
 * or when `asked` (the global --workspace flag) names another than the key opens.
 */
export function givenWorkspace(
  { url, bearer, agent, device }: GivenSignIn,
  env: Record<string, string | undefined>,
  home: string,
  asked: string | null,
): string | null {
  if (bearer === null) return null;
  if (!agent && !device)
    return asked || env.ONEBRAIN_WORKSPACE || readConfig(home).workspace || null;
  const own = device ? device.workspace : keyWorkspaces(home)[keyId(bearer, url)];
  return typeof own === 'string' && own && (!asked || asked === own) ? own : null;
}

/**
 * signIn's choice without keychain or network. `who` may hold a key: only hashed
 * (capture/target.ts).
 */
export function chosenSignIn({
  env,
  home,
  workspace,
}: {
  env: Record<string, string | undefined>;
  home: string;
  workspace?: string | null | undefined;
}): {
  url: string;
  workspace: string;
  who: string;
  device: boolean;
  /** Which person it acts for, as far as this machine knows. Null: only the server can say. */
  person: string | null;
} {
  const named = namedUrl(env, home).url;
  const url = URL.canParse(named) ? bareUrl(new URL(named).href) : named;
  const key = env.ONEBRAIN_API_KEY?.trim();
  // A key opens the one workspace it was made for, whatever the settings say.
  if (key) return { url, workspace: '', who: `key ${key}`, device: false, person: null };
  const { workspace: saved = '', person = '' } = readConfig(home);
  const chosen = workspace || env.ONEBRAIN_WORKSPACE || saved;
  const token = env.ONEBRAIN_TOKEN?.trim();
  if (token) {
    const person = personIn(token);
    return { url, workspace: chosen, who: `token ${token}`, device: false, person };
  }
  const device = readDevice(home);
  if (device && sameServer(device.url, url)) {
    const { workspace, agentId, person = `agent ${agentId}` } = device;
    return { url, workspace, who: `device ${agentId}`, device: true, person };
  }
  const whose = person || null;
  return { url, workspace: chosen, who: `login ${person}`, device: false, person: whose };
}

/** Whom a token of a sign-in service is for: it is renewed each hour, and is the same person's. */
function personIn(token: string): string | null {
  try {
    const { iss, sub } = JSON.parse(
      Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8'),
    ) as { iss?: unknown; sub?: unknown };
    return typeof sub === 'string' ? `${iss} ${sub}` : null;
  } catch {
    return null;
  }
}
