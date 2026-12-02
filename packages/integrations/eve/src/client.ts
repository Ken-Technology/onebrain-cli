import { createOneBrain, DEFAULT_URL, type OneBrain, OneBrainError } from '@useonebrain/sdk';

/**
 * The URL without trailing slashes. A loop, not a regex: `/\/+$/` takes quadratic time on a long
 * run of slashes.
 */
function withoutTrailingSlashes(url: string): string {
  let end = url.length;
  while (end > 0 && url[end - 1] === '/') end -= 1;
  return url.slice(0, end);
}

/** What an `apiKey` function receives: the eve session the call runs in, with its signed-in caller. */
export type OneBrainCallContext = {
  readonly session: {
    readonly id: string;
    readonly auth: {
      readonly current: {
        readonly principalId?: string;
        readonly principalType?: string;
        readonly issuer?: string;
        readonly attributes?: Readonly<Record<string, unknown>>;
      } | null;
    };
  };
};

/**
 * A workspace agent key (`ob_...`) or a person's OAuth access token. A function is called for each
 * request with the eve session, so it can hand out the token of the person the turn runs for.
 */
export type ApiKey = string | ((context: OneBrainCallContext) => string | Promise<string>);

/** How to reach One Brain. Every field is optional: each falls back to the environment. */
export type ConnectionOptions = {
  /** Default: env ONEBRAIN_API_KEY, read when a request is made, so a build needs no key. */
  apiKey?: ApiKey;
  /** Default: env ONEBRAIN_URL, else https://api.useonebrain.com. */
  url?: string;
  /** The workspace slug. Default: env ONEBRAIN_WORKSPACE, else the key's own workspace. */
  workspace?: string;
  /** The fetch to send requests with. Default: the global fetch. */
  fetch?: typeof globalThis.fetch;
};

/** An environment variable, or undefined. Never throws. */
export function env(name: string): string | undefined {
  try {
    const value = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process
      ?.env?.[name];
    return typeof value === 'string' && value !== '' ? value : undefined;
  } catch {
    return undefined;
  }
}

/** The API's base URL, without a trailing slash. */
export function baseUrl(options: ConnectionOptions): string {
  return withoutTrailingSlashes(options.url ?? env('ONEBRAIN_URL') ?? DEFAULT_URL);
}

/** The key for a request made in `context`: the option, else env ONEBRAIN_API_KEY, else a clear error. */
export async function resolveKey(
  apiKey: ApiKey | undefined,
  context: OneBrainCallContext | undefined,
): Promise<string> {
  let key: string | undefined;
  if (typeof apiKey === 'function') {
    if (context === undefined) {
      throw new OneBrainError(
        'no_api_key',
        'One Brain: apiKey is a function of the eve session, and this call has no session.',
      );
    }
    try {
      key = await apiKey(context);
    } catch (error) {
      // The function is the agent's own code, such as Vercel Connect's getToken for a person who
      // has not signed in to One Brain yet: say that it failed and why.
      throw new OneBrainError(
        'no_token',
        `One Brain: the apiKey function failed for this caller (${shortError(error)}).`,
      );
    }
  } else {
    key = apiKey ?? env('ONEBRAIN_API_KEY');
  }
  if (typeof key !== 'string' || key === '') {
    throw new OneBrainError(
      typeof apiKey === 'function' ? 'no_token' : 'no_api_key',
      typeof apiKey === 'function'
        ? 'One Brain: the apiKey function gave no key or token for this caller.'
        : 'One Brain: no key. Set ONEBRAIN_API_KEY, or pass apiKey.',
    );
  }
  return key;
}

/** The longest a recall or a capture waits on One Brain, so neither can hold a turn for long. */
export const REQUEST_TIMEOUT_MS = 15_000;

const WORKSPACES_MAX = 500;

/** `promise`, or `signal`'s reason as soon as it aborts. */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return promise;
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

/**
 * Answers to a request with a looked-up slug that may mean the key is no longer in that workspace
 * (a key rotated to another one, a person who left it): the slug is dropped (DEV-17725).
 */
const STALE_SLUG = new Set([401, 403, 404]);

/**
 * Makes One Brain clients for eve calls. A client per call, so each request carries the key of the
 * caller it runs for and the call's abort signal; the workspace slug is asked once per key holder
 * (GET /v1/me) and kept, until a request with it answers 401, 403 or 404: then the next call asks
 * again. For a client made with `{ capture: true }`, `staleSlug(brain)` says whether such an answer
 * to its request may be the old workspace's rather than the key's for good: its slug was kept from
 * an earlier call, and no lookup made since the holder's last refused capture on that slug has
 * given it again. Recall at the start of a turn looks a dropped slug up again, so the turn's
 * capture runs on a kept slug: a lasting refusal is told by the same slug coming back from a new
 * lookup. Only captures are kept as refusals: a tool's read of a missing file answers 404 on the
 * key's own slug, and kept, it would make the first capture refused after a key moves look lasting
 * (DEV-17725). For the same reason a capture that works on the refused slug forgets the refusal.
 */
export function clientFactory(options: ConnectionOptions) {
  /**
   * Each key holder's workspace lookup, then its slug: one lookup, with its retries while One Brain
   * is busy, for every call that waits on it. One that fails is dropped, so the next call asks again.
   */
  const workspaces = new Map<string, Promise<string>>();
  /** The clients a request of which was refused on a slug that may be stale. */
  const refusedOnKept = new WeakSet<OneBrain>();
  /** Each key holder's last refused capture's slug, and the lookup that gave it. */
  const refusals = new Map<string, { slug: string; lookup: Promise<string> }>();
  const holder = (context: OneBrainCallContext | undefined) => holderOf(options, context);

  const client = async (
    context: OneBrainCallContext | undefined,
    signal?: AbortSignal,
    use: { capture?: boolean } = {},
  ): Promise<OneBrain> => {
    const send = options.fetch;
    /** The fetch of a client: each request gives up after REQUEST_TIMEOUT_MS, or when `stop` aborts. */
    const fetchUntil =
      (stop: AbortSignal | undefined) => (input: string | URL | Request, init?: RequestInit) => {
        const request = new Request(input, init);
        const signals = [request.signal, stop, AbortSignal.timeout(REQUEST_TIMEOUT_MS)].filter(
          (one): one is AbortSignal => one !== undefined,
        );
        return (send ?? globalThis.fetch)(
          new Request(request, { signal: AbortSignal.any(signals) }),
        );
      };
    const base = { url: baseUrl(options), apiKey: () => resolveKey(options.apiKey, context) };
    const named = options.workspace ?? env('ONEBRAIN_WORKSPACE');
    if (named !== undefined) {
      return createOneBrain({ ...base, fetch: fetchUntil(signal), workspace: named });
    }
    const who = holder(context);
    let lookup = workspaces.get(who);
    const kept = lookup !== undefined;
    if (lookup === undefined) {
      // Shared, so no one call's abort ends it: its retries while One Brain is busy end at its own
      // deadline, REQUEST_TIMEOUT_MS from now, as a request does (DEV-17725).
      const started = createOneBrain({ ...base, fetch: fetchUntil(undefined) }).workspace({
        deadline: Date.now() + REQUEST_TIMEOUT_MS,
      });
      started.catch(() => {
        if (workspaces.get(who) === started) workspaces.delete(who);
      });
      if (workspaces.size >= WORKSPACES_MAX)
        workspaces.delete(workspaces.keys().next().value ?? '');
      workspaces.set(who, started);
      lookup = started;
    }
    const used = lookup;
    // This call stops waiting as soon as it is aborted.
    const slug = await untilAborted(used, signal);
    const fetchWith = fetchUntil(signal);
    const brain: OneBrain = createOneBrain({
      ...base,
      workspace: slug,
      fetch: async (input, init) => {
        const response = await fetchWith(input, init);
        // A capture that works on the slug last refused ends that refusal: else, after the key
        // moves, the first refused capture would count as that slug refused again.
        if (use.capture && response.ok && refusals.get(who)?.slug === slug) refusals.delete(who);
        if (STALE_SLUG.has(response.status)) {
          if (workspaces.get(who) === used) workspaces.delete(who);
          if (!use.capture) return response;
          // The same slug, refused again after a new lookup gave it: the key's own refusal. Two
          // requests on one lookup refused at once (a key just moved) tell nothing more than one.
          const last = refusals.get(who);
          const again = last !== undefined && last.slug === slug && last.lookup !== used;
          if (kept && !again) refusedOnKept.add(brain);
          if (!refusals.has(who) && refusals.size >= WORKSPACES_MAX)
            refusals.delete(refusals.keys().next().value ?? '');
          refusals.set(who, { slug, lookup: used });
        }
        return response;
      },
    });
    return brain;
  };
  return Object.assign(client, {
    staleSlug: (brain: OneBrain): boolean => refusedOnKept.has(brain),
  });
}

export type ClientFactory = ReturnType<typeof clientFactory>;

/**
 * Who holds the key a call uses: `key` for one fixed key, else the signed-in caller (issuer and
 * principal id), whose token the apiKey function hands out.
 */
export function holderOf(
  options: Pick<ConnectionOptions, 'apiKey'>,
  context: OneBrainCallContext | undefined,
): string {
  if (typeof options.apiKey !== 'function') return 'key';
  const current = context?.session.auth.current;
  return JSON.stringify([current?.issuer ?? null, current?.principalId ?? null]);
}

/**
 * An error thrown by the agent's own code, for a message: its name and the start of its message,
 * with anything shaped like a key or a token (a run of 24 or more key characters) cut out.
 */
function shortError(error: unknown): string {
  if (!(error instanceof Error)) return 'not an Error';
  const message = error.message
    .replace(/[A-Za-z0-9_\-.~+/=]{24,}/g, '[redacted]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);
  return message === '' ? error.name : `${error.name}: ${message}`;
}

/** A short description of an error for a log line: its code and status, never content or a key. */
export function describeError(error: unknown): string {
  if (error instanceof OneBrainError) {
    return `${error.code}${error.status ? ` (HTTP ${error.status})` : ''}: ${error.message}`;
  }
  if (error instanceof Error) return error.name;
  return 'unknown error';
}
