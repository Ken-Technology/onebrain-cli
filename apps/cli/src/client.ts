import { createOneBrainClient, type OneBrainClient } from '@useonebrain/sdk';
import { homeOf, readConfig } from './config.ts';
import {
  type CredentialStore,
  createCredentialStore,
  KeychainRefused,
  RefreshLockBusy,
  type RefreshLockOptions,
  refreshShared,
  type StoredLogin,
} from './credentials.ts';
import { type Device, readDevice } from './device.ts';
import {
  CliError,
  chosenSignIn,
  keyId,
  keyWorkspaces,
  rememberKeyWorkspace,
  SignedOut,
  sendable,
  sendingSignIn,
  tying,
  WorkspaceNeeded,
} from './sign-in.ts';

export {
  apiUrl,
  CliError,
  chosenSignIn,
  LOOPBACK,
  SignedOut,
  sameServer,
  UnsendableToken,
  WorkspaceNeeded,
} from './sign-in.ts';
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
  /** The global --workspace flag. */
  workspace?: string | null;
  /**
   * getClient with the global --workspace flag. fetch bounds every request it sends, signal stops
   * a keychain read, renew: false never refreshes the sign-in (fail-open commands),
   * retryBusy: false never sends a 503 busy again (a command that retries itself, or has no time
   * to wait), and retryLookup: false does the same for the workspace lookup (no time to wait).
   * Without a fetch, each try of a request waits answerMs for its answer's headers (default
   * ANSWER_MS), and ANSWER_MS at most before each piece of its body; with uploads, a request that
   * sends a body waits for the headers as long as Node's fetch does (answering). env: other settings
   * than the command's own, for one that signs in with a key of its own (agents).
   */
  client: (options?: {
    env?: Record<string, string | undefined>;
    needWorkspace?: boolean;
    fetch?: typeof fetch;
    answerMs?: number;
    uploads?: boolean;
    signal?: AbortSignal;
    renew?: boolean;
    retryBusy?: boolean;
    retryLookup?: boolean;
  }) => Promise<CliClient>;
};

export type Command = {
  name: string;
  describe: string;
  /** What --help prints for the words behind the name. Without it: `describe`. */
  help?: (args: string[]) => string;
  /** Only hooks call it: `onebrain --help` leaves it out. */
  hidden?: boolean;
  run: (args: string[], io: Io) => Promise<number>;
};

/**
 * Runs `work` for `ms` at most: its fetch and its signal are cut off then, and it is waited for no
 * longer. A request with a limit of its own is one to the sign-in's issuer. Cut off, it could end the
 * sign-in: the issuer may have replaced the refresh token already.
 */
export async function within<T>(
  ms: number,
  work: (bounded: typeof fetch, signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const { signal } = controller;
  const bounded = ((input: string | URL | Request, init?: RequestInit) =>
    fetch(input, init?.signal ? init : { ...init, signal })) as typeof fetch;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error('late'));
    }, ms);
  });
  try {
    return await Promise.race([work(bounded, signal), late]);
  } finally {
    clearTimeout(timer);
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

type Refused = {
  code?: unknown;
  message?: unknown;
  access?: { need?: { scope?: unknown } };
};

/** What One Brain says went wrong. Reads a copy of the body, so the answer stays readable. */
async function errorIn(response: Response): Promise<Refused | undefined> {
  const body = (await response
    .clone()
    .json()
    .catch(() => null)) as { error?: Refused } | null;
  return body?.error;
}

/** Whether an answer is 503 busy. */
const isBusy = async (response: Response): Promise<boolean> =>
  response.status === 503 && (await errorIn(response))?.code === 'busy';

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
 * How long one try of a request may get nothing from the server, when its caller gave it no limit
 * (DEV-35560): from the send to the answer's headers, and anew before every piece of its body.
 * Node's fetch waits 300 seconds for the headers and 300 more between two pieces of a body, so a
 * command hung for five minutes on a server that took its request and never answered. The server
 * ends a statement of a request after 60 seconds, and `onebrain mcp` gives a tool call 55
 * (commands/mcp.ts): past this, no answer comes that says more. An answer that keeps coming is not
 * cut, however slow the line.
 */
export const ANSWER_MS = 60_000;

/**
 * What a request cut off at its answer limit rejects with. The name is the one
 * AbortSignal.timeout gives, which the commands already tell a timeout by.
 */
export class NoAnswer extends Error {
  constructor(ms: number) {
    super(`no answer in ${ms / 1000} seconds`);
    this.name = 'TimeoutError';
  }
}

/**
 * A fetch that cuts a request off when the server sends nothing for too long: `ms` from the send
 * to the answer's headers, and then ANSWER_MS at most (`ms` when that is less) before each piece
 * of the body. It rejects with NoAnswer, and resolves only with the body read (wholeAnswer). Each
 * send has the time anew, so a request sent again after a 503 busy has it for every try. A request
 * with a limit of its own is left alone: one to the sign-in's issuer (within). The fetch is the
 * global one at the time of the request, unless `base` is given.
 *
 * With `uploads`, for a client that sends a file or a session (`capture`, the files of `import`),
 * a request with a body has no limit of the command's until its answer's headers, so Node's own
 * holds, as before there was a limit here. An upload cannot be seen moving, as an answer can:
 * Node's fetch hands a body to the system at once (1.5 MB in under a second, measured), the system
 * sends it on for as long as the line takes, and Node's own 300 seconds start anew each time the
 * system is slow to take a piece of the body. So any time counted here, by the size or from the
 * send, cut an upload that was still moving: 8 MB at 40 KB a second took 200 seconds behind a
 * proxy that collects a body before it hands it on, as Cloudflare does, and 9 KB at 100 bytes a
 * second took 98. Once its answer starts, the limit holds between the pieces, and a request with
 * no body (the workspace lookup) has `ms` as on any client.
 */
export function answering(
  ms: number = ANSWER_MS,
  base?: typeof fetch,
  uploads = false,
): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const send = base ?? fetch;
    if (init?.signal) return send(input, init);
    const late = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Not AbortSignal.timeout: it cannot start again, and its reason does not say how long was waited.
    const waitFor = (wait: number) => {
      clearTimeout(timer);
      timer = setTimeout(() => late.abort(new NoAnswer(wait)), wait);
      timer.unref();
    };
    const signal =
      input instanceof Request ? AbortSignal.any([input.signal, late.signal]) : late.signal;
    const idle = Math.min(ms, ANSWER_MS);
    const sends = input instanceof Request ? input.body !== null : init?.body != null;
    try {
      if (!(uploads && sends)) waitFor(ms);
      const response = await send(input, { ...init, signal });
      waitFor(idle);
      return await wholeAnswer(response, signal, () => waitFor(idle));
    } finally {
      clearTimeout(timer);
    }
  }) as typeof fetch;
}

/**
 * `response` with its body read to the end, or `signal`'s reason once that aborts. `moved` is
 * called after every piece read. The body is read here and not left to fetch's own handling of the
 * signal: Node's fetch (22.23, undici 6.29) no longer ends the body of a request sent with
 * redirect: 'error' (straight) when its signal aborts after a garbage collection, and a body that
 * stopped in the middle then waited fetch's own 300 seconds. An answer of the API is small enough
 * to hold: a file is 1 MB by default and 8 MB at most, and a skill comes with all its files. A
 * caller that reads a stream passes a fetch of its own (the message line).
 */
async function wholeAnswer(
  response: Response,
  signal: AbortSignal,
  moved: () => void,
): Promise<Response> {
  if (!response.body) return response;
  const reader = response.body.getReader();
  const stop = () => void reader.cancel(signal.reason).catch(() => {});
  signal.addEventListener('abort', stop, { once: true });
  const pieces: Uint8Array[] = [];
  try {
    if (signal.aborted) stop();
    for (;;) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      pieces.push(value);
      moved();
    }
  } finally {
    signal.removeEventListener('abort', stop);
  }
  const { status, statusText, headers } = response;
  return new Response(new Blob(pieces), { status, statusText, headers });
}

/**
 * Why a request got no answer, or null when `error` is not that: Node's fetch throws TypeError
 * "fetch failed" when it cannot reach the server and TypeError "terminated" when the connection
 * ends in the middle of an answer, and a request cut off at its limit rejects with NoAnswer. Any
 * other TypeError is a fault of ours.
 */
export function noAnswer(error: unknown): string | null {
  if (error instanceof NoAnswer) return error.message;
  if (!(error instanceof TypeError)) return null;
  if (error.message !== 'fetch failed' && error.message !== 'terminated') return null;
  const cause = (error as { cause?: { code?: string; message?: string } }).cause;
  return cause?.code ?? cause?.message ?? error.message;
}

/**
 * A fetch that follows no redirect: an answer that sends the request elsewhere fails it. A 307 or a
 * 308 sends the same body on, a prompt or a memory, to whatever address the answer names, and to the
 * same host the key with it. Every request to the API goes through one (connect, lookUp).
 */
export function straight(base: typeof fetch): typeof fetch {
  return ((input: string | URL | Request, init?: RequestInit) =>
    base(input, { ...init, redirect: 'error' })) as typeof fetch;
}

/**
 * createOneBrainClient plus the X-OneBrain-Via: cli header the API records on every write. A 503
 * busy is sent again (busyRetryingFetch) unless retryBusy is false. No request follows a redirect
 * (straight). Without a fetch of the caller's, each try waits ANSWER_MS for its answer (answering).
 */
export function connect(
  url: string,
  token: string,
  fetchFn?: typeof fetch,
  { retryBusy = true }: { retryBusy?: boolean } = {},
): OneBrainClient {
  const sender = straight(fetchFn ?? answering());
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
  if (!next) throw new SignedOut('Your sign-in expired. Run onebrain login.');
  return next;
}

/**
 * A fetch that, on a 401, refreshes the stored login once and repeats the request with the new
 * token. Requests running at the same time share one refresh. If the new token is refused too,
 * nothing is refreshed again: every later 401 comes back as it is. The refresh runs under the
 * lock shared with the desktop app, and takes a newer stored login instead of refreshing when another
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
  /**
   * The fetch every request goes out with. One given here bounds its requests itself: a hook's
   * budget, a part's time, the message line that stays open. Without one, each try of a request
   * waits answerMs for its answer (answering).
   */
  fetch?: typeof fetch;
  /** Default ANSWER_MS. */
  answerMs?: number;
  /** For a command that sends files or a session: no limit on a request with a body until its answer's headers (answering). */
  uploads?: boolean;
  /**
   * Stops a keychain read that has not answered: a fail-open command's deadline (D32). Also the
   * renewal of a login about to expire, until the issuer is asked for the token (refreshLogin).
   */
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

/** GET /v1/me through `sender`, sent again after a 503 busy (busyRetryingFetch) when `retry` is. */
async function lookUp(api: OneBrainClient, sender: typeof fetch, retry: boolean) {
  const direct = straight(sender);
  return unwrap(await api.GET('/v1/me', { fetch: retry ? busyRetryingFetch(direct) : direct }));
}

/** Which workspace the server takes for a person who chose none. */
export const workspaceIn = ({
  currentWorkspace,
  workspaces,
}: Awaited<ReturnType<typeof lookUp>>): string | undefined =>
  currentWorkspace?.slug ?? (workspaces.length === 1 ? workspaces[0]?.slug : undefined);

/** Whether an answer refuses a key for want of the `read` scope: it may not ask for its workspace either. */
async function lacksRead(response: Response): Promise<boolean> {
  if (response.status !== 403) return false;
  const { code, access } = (await errorIn(response)) ?? {};
  return code === 'insufficient_scope' && access?.need?.scope === 'read';
}

/** Whether One Brain has no such workspace for who asks. The same words for one that is somebody else's. */
const hasNoWorkspace = async (response: Response): Promise<boolean> =>
  response.status === 404 && (await errorIn(response))?.message === 'No such workspace';

/**
 * getClient for ONEBRAIN_API_KEY. A 401 or 403 forgets the workspace: the next command asks again. Not one
 * for want of `read`: that key would only be refused once more.
 *
 * A key that may only `remember` may not ask GET /v1/me (DEV-32651). Only then the workspace that --workspace
 * or ONEBRAIN_WORKSPACE names counts, and the server decides: each request has it in its path. The first one
 * it takes is its word that the key belongs there, so it is remembered as a lookup is. Else each part of a
 * session would cost one more refused lookup, which the server writes into its audit log.
 */
async function agentKeyClient(
  url: string,
  key: string,
  home: string,
  options: GetClientOptions,
): Promise<CliClient> {
  const id = keyId(key, url);
  const base = options.fetch ?? fetch;
  /** The workspace that was named and that the server has not taken the key in yet. */
  let named = '';
  const sender = (async (input: string | URL | Request, init?: RequestInit) => {
    const response = await base(input, init);
    const { status } = response;
    if (status === 401 || (status === 403 && !(await lacksRead(response)))) {
      rememberKeyWorkspace(home, id, null);
    }
    const asked = input instanceof Request ? input.url : String(input);
    if (named && asked.includes(`/v1/workspaces/${encodeURIComponent(named)}/`)) {
      if (await hasNoWorkspace(response)) {
        throw new WorkspaceNeeded(
          `The server has no workspace ${named} for this agent key: set ONEBRAIN_WORKSPACE to the one it belongs to.`,
        );
      }
      if (response.ok && response.headers.get('content-type')?.includes('json')) {
        rememberKeyWorkspace(home, id, named);
        named = '';
      }
    }
    return response;
  }) as typeof fetch;
  const api = connect(url, key, sender, { retryBusy: options.retryBusy ?? true });
  if (!(options.needWorkspace ?? true)) return { api, workspace: '' };

  const known = keyWorkspaces(home)[id];
  // Another --workspace is refused on the server's word, not on a remembered one.
  if (typeof known === 'string' && known && (!options.workspace || options.workspace === known)) {
    return { api, workspace: known };
  }
  const me = await lookUp(api, sender, options.retryLookup ?? true).catch((error) => {
    if (error instanceof ApiError && error.code === 'insufficient_scope') return null;
    throw error;
  });
  if (!me) {
    named = options.workspace || (options.env ?? process.env).ONEBRAIN_WORKSPACE || '';
    if (named) return { api, workspace: named };
    throw new WorkspaceNeeded(
      'This agent key may not ask which workspace it belongs to: set ONEBRAIN_WORKSPACE=<workspace>.',
    );
  }
  const slug = me.currentWorkspace?.slug;
  if (!slug) throw new CliError('This agent key has no workspace.');
  rememberKeyWorkspace(home, id, slug);
  if (options.workspace && options.workspace !== slug) {
    throw new CliError(`This agent key belongs to workspace ${slug}.`, 2);
  }
  return { api, workspace: slug };
}

/** `refused` is an access token the server answered 401: a saved login still holding it is renewed. */
type BearerOptions = GetClientOptions & { refused?: string | undefined };

type SignIn = {
  url: string;
  bearer: string;
  /** Whether the bearer is ONEBRAIN_API_KEY. */
  agent: boolean;
  /** Whose key the bearer is, on a connected machine. */
  device: Device | null;
  /** The fetch that keeps a saved login fresh; the caller's own for any other bearer. */
  send: typeof fetch | undefined;
};

/** This machine's own key when it is what requests to the server in use go out with, else null. */
export function deviceInUse({ env, home }: Pick<Io, 'env' | 'home'>): Device | null {
  return chosenSignIn({ env, home }).device ? readDevice(home) : null;
}

/**
 * What every request goes out with, by the first of: ONEBRAIN_API_KEY, ONEBRAIN_TOKEN, the key of
 * this machine when it was connected to the URL in use (device.ts), the login onebrain login saved,
 * renewed when it expires within a minute.
 */
async function signIn(options: BearerOptions): Promise<SignIn> {
  const env = options.env ?? process.env;
  const home = options.home ?? homeOf(env);
  const fetchFn = options.fetch ?? fetch;
  const renew = options.renew ?? true;
  const { url, bearer, agent, device, tie } = sendingSignIn(env, home);
  // A key of the environment is tied to this server once it has taken it.
  const own = tie ? tying(fetchFn, tie) : options.fetch;
  if (bearer !== null) return { url, bearer, agent, device, send: own };

  const store = createCredentialStore({ home, env });
  let login = await storedLogin(store, url, options.signal);
  if (
    login &&
    (login.accessToken === options.refused ||
      new Date(login.expiresAt).getTime() - Date.now() < 60_000)
  ) {
    if (!renew) throw new RenewalNeeded();
    const lock = { home, signal: options.signal };
    login = await renewLogin(store, url, login.accessToken, fetchFn, lock);
  }
  if (!login) {
    throw new SignedOut(
      `This machine is not connected to ${url}. Ask your admin for a connect link and run onebrain connect <link>, or set ONEBRAIN_API_KEY or ONEBRAIN_TOKEN.`,
    );
  }
  const token = sendable(login.accessToken, 'The saved sign-in', 'run onebrain login again');
  const send = renew
    ? refreshingFetch(fetchFn, store, login, { home })
    : renewalNeededOn401(fetchFn);
  return { url, bearer: token, agent: false, device: null, send };
}

/**
 * The server's address and a bearer to send now, by the same rules as getClient. The same bearer
 * as `refused` means there is nothing to renew: it is a key or a token, not a saved login.
 */
export async function getBearer(
  options: BearerOptions = {},
): Promise<{ url: string; bearer: string }> {
  const { url, bearer } = await signIn(options);
  return { url, bearer };
}

/** A client for the API, signed in as signIn says. */
export async function getClient(given: GetClientOptions = {}): Promise<CliClient> {
  const options = {
    ...given,
    fetch: given.fetch ?? answering(given.answerMs, undefined, given.uploads),
  };
  const env = options.env ?? process.env;
  const home = options.home ?? homeOf(env);
  const needWorkspace = options.needWorkspace ?? true;
  const retryBusy = options.retryBusy ?? true;
  const retryLookup = options.retryLookup ?? true;
  const { url, bearer, agent, device, send } = await signIn(options);
  if (agent) return agentKeyClient(url, bearer, home, { ...options, fetch: send });

  const api = connect(url, bearer, send, { retryBusy });
  if (device) {
    if (!needWorkspace) return { api, workspace: '' };
    if (options.workspace && options.workspace !== device.workspace) {
      throw new CliError(`This machine is connected to workspace ${device.workspace}.`, 2);
    }
    return { api, workspace: device.workspace };
  }

  const chosen = options.workspace || env.ONEBRAIN_WORKSPACE || readConfig(home).workspace;
  if (chosen) return { api, workspace: chosen };
  if (!needWorkspace) return { api, workspace: '' };

  const me = await lookUp(api, send ?? fetch, retryLookup);
  const slug = workspaceIn(me);
  if (slug) return { api, workspace: slug };
  const names = me.workspaces.map((w) => w.slug).join(', ');
  throw new CliError(
    `Choose a workspace: onebrain workspace use <slug> (you belong to: ${names || 'none'}).`,
    2,
  );
}
