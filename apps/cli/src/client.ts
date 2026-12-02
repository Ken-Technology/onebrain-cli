import { homedir } from 'node:os';
import { createOneBrainClient, DEFAULT_URL, type OneBrainClient } from '@useonebrain/sdk';
import { readConfig } from './config.ts';
import {
  type CredentialStore,
  createCredentialStore,
  KeychainRefused,
  RefreshLockBusy,
  type RefreshLockOptions,
  refreshShared,
  type StoredLogin,
} from './credentials.ts';

export type { OneBrainClient };

export type CliClient = { api: OneBrainClient; workspace: string };

export type Io = {
  /** Writes as is; callers add '\n'. */
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  /** The whole of stdin as UTF-8, or null when stdin is a terminal. */
  readStdin: () => Promise<string | null>;
  env: Record<string, string | undefined>;
  home: string;
  cwd: string;
  /**
   * getClient with the global --workspace flag. fetch bounds every request it sends, signal stops
   * a keychain read, renew: false never refreshes the sign-in (fail-open commands),
   * retryBusy: false never sends a 503 busy again (a command that retries itself, or has no time
   * to wait), and retryLookup: false does the same for the workspace lookup (no time to wait).
   */
  client: (options?: {
    needWorkspace?: boolean;
    fetch?: typeof fetch;
    signal?: AbortSignal;
    renew?: boolean;
    retryBusy?: boolean;
    retryLookup?: boolean;
  }) => Promise<CliClient>;
};

export type Command = {
  name: string;
  describe: string;
  run: (args: string[], io: Io) => Promise<number>;
};

export class CliError extends Error {
  exitCode: number;
  constructor(message: string, exitCode = 1) {
    super(message);
    this.name = 'CliError';
    this.exitCode = exitCode;
  }
}

/**
 * getClient with renew: false met a login that needs a refresh: it expires within a minute, or
 * the server answered 401. Nothing was refreshed: no lock taken, no issuer called.
 */
export class RenewalNeeded extends CliError {
  constructor() {
    super('Your sign-in needs a refresh. Run onebrain whoami.');
    this.name = 'RenewalNeeded';
  }
}

/** For renew: false: a 401 throws RenewalNeeded where refreshingFetch would refresh. */
function renewalNeededOn401(base: typeof fetch): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const response = await base(input, init);
    if (response.status === 401) throw new RenewalNeeded();
    return response;
  }) as typeof fetch;
}

export class ApiError extends CliError {
  status: number;
  code: string;
  extra: Record<string, unknown>;
  constructor(status: number, code: string, message: string, extra: Record<string, unknown> = {}) {
    super(message, 1);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

/**
 * Times a request answered 503 busy is sent again (DEV-17150): the API's line was full, three long
 * jobs already ran, or Postgres ended the request as a deadlock victim. Nothing changed, so it is
 * safe to send again.
 */
const BUSY_RETRIES = 3;
/** The longest wait before one, whatever Retry-After says. */
const BUSY_MAX_WAIT_SECONDS = 10;

/** Whether an answer is 503 busy. Reads a copy of the body, so the answer stays readable. */
async function isBusy(response: Response): Promise<boolean> {
  if (response.status !== 503) return false;
  const body = (await response
    .clone()
    .json()
    .catch(() => null)) as { error?: { code?: unknown } } | null;
  return body?.error?.code === 'busy';
}

/**
 * A fetch that sends a request again after a 503 busy, up to BUSY_RETRIES times, each after the
 * answer's Retry-After in seconds (1 when it has none, at most BUSY_MAX_WAIT_SECONDS). Any other
 * answer, and the last busy, comes back as it is.
 */
export function busyRetryingFetch(base: typeof fetch): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    for (let retry = 0; ; retry++) {
      const response = await base(request.clone());
      if (retry >= BUSY_RETRIES || !(await isBusy(response))) return response;
      await response.body?.cancel();
      const seconds = Number(response.headers.get('retry-after') ?? Number.NaN);
      const wait = Number.isFinite(seconds) && seconds >= 0 ? seconds : 1;
      await new Promise((resolve) =>
        setTimeout(resolve, Math.min(wait, BUSY_MAX_WAIT_SECONDS) * 1000),
      );
    }
  }) as typeof fetch;
}

/**
 * createOneBrainClient plus the X-OneBrain-Via: cli header the API records on every write. A 503
 * busy is sent again (busyRetryingFetch) unless retryBusy is false.
 */
export function connect(
  url: string,
  token: string,
  fetchFn?: typeof fetch,
  { retryBusy = true }: { retryBusy?: boolean } = {},
): OneBrainClient {
  const sender = fetchFn ?? fetch;
  const api = createOneBrainClient({
    baseUrl: url,
    token,
    fetch: retryBusy ? busyRetryingFetch(sender) : sender,
  });
  api.use({
    onRequest: ({ request }) => {
      request.headers.set('X-OneBrain-Via', 'cli');
      return request;
    },
  });
  return api;
}

export function unwrap<T>(result: { data?: T; error?: unknown; response: Response }): T {
  if (result.error === undefined && result.response.ok) return result.data as T;
  const body = (result.error ?? {}) as { error?: Record<string, unknown> };
  const { code, message, ...extra } = body.error ?? {};
  throw new ApiError(
    result.response.status,
    typeof code === 'string' ? code : `http_${result.response.status}`,
    typeof message === 'string' ? message : result.response.statusText,
    extra,
  );
}

/**
 * The API when neither ONEBRAIN_URL nor a saved login names one. The npm package runs dist/, whose
 * build turns each .ts file into a .js one, and uses the SDK's default, One Brain's hosted API. A
 * checkout runs src/ and uses the local server (DEV-19120).
 */
export const DEFAULT_API = import.meta.url.endsWith('.ts') ? 'http://localhost:8787' : DEFAULT_URL;

/**
 * The API's URL, without a trailing slash: ONEBRAIN_URL, else the one onebrain login saved, else
 * DEFAULT_API, without the whitespace around it (URL.canParse ignores that, a request does not).
 * One that is not an http(s) URL, or has whitespace inside it, is a CliError that names it and the
 * setting it came from, before any request (DEV-17725).
 */
export function apiUrl(env: Record<string, string | undefined>, home: string): string {
  const url = (env.ONEBRAIN_URL || readConfig(home).url || DEFAULT_API).trim();
  // The default always passes, so a URL refused without ONEBRAIN_URL is the saved one.
  const [from, fix] = env.ONEBRAIN_URL
    ? ['ONEBRAIN_URL', 'set it to the One Brain API address, such as https://api.useonebrain.com']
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
  return url.replace(/\/+$/, '');
}

/** refreshShared, with its failures as the CLI says them. Nobody signed in is "expired". */
async function renewLogin(
  store: CredentialStore,
  url: string,
  stale: string,
  fetchFn: typeof fetch,
  lock: RefreshLockOptions,
): Promise<StoredLogin> {
  let next: StoredLogin | null;
  try {
    next = await refreshShared(store, url, stale, fetchFn, lock);
  } catch (error) {
    if (error instanceof RefreshLockBusy || error instanceof KeychainRefused) {
      throw new CliError(error.message);
    }
    if (error instanceof Error && error.name === 'TimeoutError') {
      throw new CliError('The sign-in service did not answer in 20 seconds. Try again.');
    }
    throw error;
  }
  if (!next) throw new CliError('Your sign-in expired. Run onebrain login.');
  return next;
}

/**
 * A fetch that, on a 401, refreshes the stored login once and repeats the request with the new
 * token. Requests running at the same time share one refresh. If the new token is refused too,
 * nothing is refreshed again: every later 401 comes back as it is. The refresh runs under the
 * lock shared with the Mac app, and takes a newer stored login instead of refreshing when another
 * process already did.
 */
export function refreshingFetch(
  base: typeof fetch,
  store: CredentialStore,
  initial: StoredLogin,
  lock: RefreshLockOptions,
): typeof fetch {
  let login = initial;
  let refreshing: Promise<void> | null = null;
  let refused = false;

  const renew = async (): Promise<void> => {
    login = await renewLogin(store, login.url, login.accessToken, base, lock);
  };
  const refresh = (stale: string): Promise<void> => {
    if (login.accessToken !== stale) return Promise.resolve(); // another request already did it
    refreshing ??= renew().finally(() => {
      refreshing = null;
    });
    return refreshing;
  };

  return (async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    const sent = login.accessToken; // after a refresh, every request starts with the new token
    request.headers.set('authorization', `Bearer ${sent}`);
    const again = request.clone();
    const response = await base(request);
    if (response.status !== 401 || refused) return response;

    await refresh(sent);
    again.headers.set('authorization', `Bearer ${login.accessToken}`);
    const second = await base(again);
    if (second.status === 401) refused = true;
    return second;
  }) as typeof fetch;
}

/**
 * The login the store holds for this server, or null. A Mac keychain that would not say is not
 * "Not signed in": the CLI ends with 1 and the store's own sentence.
 */
export async function storedLogin(
  store: CredentialStore,
  url: string,
  signal?: AbortSignal,
): Promise<StoredLogin | null> {
  try {
    return await store.load(url, signal);
  } catch (error) {
    throw error instanceof KeychainRefused ? new CliError(error.message) : error;
  }
}

export type GetClientOptions = {
  /** The global --workspace flag. */
  workspace?: string | null;
  /** Default true; false returns workspace '' when none is chosen. */
  needWorkspace?: boolean;
  env?: Record<string, string | undefined>;
  home?: string;
  fetch?: typeof fetch;
  /** Stops a keychain read that has not answered: a fail-open command's deadline (D32). */
  signal?: AbortSignal;
  /**
   * Default true. False never takes the refresh lock nor calls the issuer, which can take 15 s
   * and more: a stored login that needs a refresh, or a 401, throws RenewalNeeded instead.
   */
  renew?: boolean;
  /** Default true: a 503 busy is sent again up to 3 times (busyRetryingFetch). */
  retryBusy?: boolean;
  /**
   * Default true: getClient's own GET /v1/me, which finds the workspace for an agent key or a
   * person with none chosen, sends a 503 busy again up to 3 times, whatever retryBusy says. A
   * command that leaves a busy upload to its own retries still sends nothing without its workspace
   * (DEV-17725). False sends it once: a fail-open hook has no time to wait.
   */
  retryLookup?: boolean;
};

/**
 * `token` without the whitespace around it, which a header drops anyway, when the rest is printable
 * ASCII with no spaces; else a CliError that names where it came from (`from`) and what to do. A
 * pasted curly quote would otherwise throw fetch's own TypeError: a stack trace, not a line.
 */
function sendable(token: string, from: string, fix: string): string {
  const trimmed = token.trim();
  if (/^[\x21-\x7e]+$/.test(trimmed)) return trimmed;
  throw new CliError(
    `${from} holds a character an HTTP header cannot carry, such as a space or a curly quote: ${fix}.`,
  );
}

/** GET /v1/me through `sender`, sent again after a 503 busy (busyRetryingFetch) when `retry` is. */
async function lookUp(api: OneBrainClient, sender: typeof fetch, retry: boolean) {
  return unwrap(await api.GET('/v1/me', { fetch: retry ? busyRetryingFetch(sender) : sender }));
}

export async function getClient(options: GetClientOptions = {}): Promise<CliClient> {
  const env = options.env ?? process.env;
  const home = options.home ?? env.HOME ?? homedir();
  const fetchFn = options.fetch ?? fetch;
  const needWorkspace = options.needWorkspace ?? true;
  const renew = options.renew ?? true;
  const retryBusy = options.retryBusy ?? true;
  const retryLookup = options.retryLookup ?? true;
  const url = apiUrl(env, home);

  const agentKey =
    env.ONEBRAIN_API_KEY &&
    sendable(
      env.ONEBRAIN_API_KEY,
      'ONEBRAIN_API_KEY',
      'set it to the key exactly as One Brain showed it',
    );
  if (agentKey) {
    const api = connect(url, agentKey, options.fetch, { retryBusy });
    if (!needWorkspace) return { api, workspace: '' };
    const me = await lookUp(api, options.fetch ?? fetch, retryLookup);
    const slug = me.currentWorkspace?.slug;
    if (!slug) throw new CliError('This agent key has no workspace.');
    if (options.workspace && options.workspace !== slug) {
      throw new CliError(`This agent key belongs to workspace ${slug}.`, 2);
    }
    return { api, workspace: slug };
  }

  let token =
    env.ONEBRAIN_TOKEN &&
    sendable(env.ONEBRAIN_TOKEN, 'ONEBRAIN_TOKEN', 'set it to the token exactly as it was issued');
  let sendWith = options.fetch;
  if (!token) {
    const store = createCredentialStore({ home, env });
    let login = await storedLogin(store, url, options.signal);
    if (login && new Date(login.expiresAt).getTime() - Date.now() < 60_000) {
      if (!renew) throw new RenewalNeeded();
      login = await renewLogin(store, url, login.accessToken, fetchFn, { home });
    }
    token = login
      ? sendable(login.accessToken, 'The saved sign-in', 'run onebrain login again')
      : undefined;
    if (login) {
      sendWith = renew
        ? refreshingFetch(fetchFn, store, login, { home })
        : renewalNeededOn401(fetchFn);
    }
  }
  if (!token) {
    throw new CliError(
      'Not signed in. Run onebrain login, or set ONEBRAIN_API_KEY or ONEBRAIN_TOKEN.',
    );
  }

  const api = connect(url, token, sendWith, { retryBusy });
  const chosen = options.workspace || env.ONEBRAIN_WORKSPACE || readConfig(home).workspace;
  if (chosen) return { api, workspace: chosen };
  if (!needWorkspace) return { api, workspace: '' };

  const me = await lookUp(api, sendWith ?? fetch, retryLookup);
  const slug =
    me.currentWorkspace?.slug ?? (me.workspaces.length === 1 ? me.workspaces[0]?.slug : undefined);
  if (slug) return { api, workspace: slug };
  const names = me.workspaces.map((w) => w.slug).join(', ');
  throw new CliError(
    `Choose a workspace: onebrain workspace use <slug> (you belong to: ${names || 'none'}).`,
    2,
  );
}
