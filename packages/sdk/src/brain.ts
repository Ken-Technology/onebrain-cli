import createClient from 'openapi-fetch';
import { OneBrainError, unwrap } from './errors.ts';
import type { components, operations, paths } from './schema.ts';
import { type Message, transcriptMessages } from './transcript.ts';
import {
  type BusyLimits,
  type CutFirst,
  MASK_RULES_HEADER,
  type Part,
  type SessionMask,
  sendAgainWhileBusy,
  uploadSession,
} from './upload.ts';

type Schemas = components['schemas'];
type Json<O extends keyof operations, S extends number> = operations[O]['responses'] extends {
  [K in S]: { content: { 'application/json': infer T } };
}
  ? T
  : never;

export type SearchInput = Schemas['SearchBody'];
export type SearchResponse = Json<'search', 200>;
/** Exactly one of path and id, as the MCP tool takes them. */
export type ReadInput = { path?: string; id?: string };
export type ListInput = { path?: string; skills?: boolean };
export type TreeResponse = Json<'listTree', 200>;
export type SkillsResponse = Json<'listSkills', 200>;
export type RememberInput = {
  text: string;
  /** Shares the memory with whoever may read the folder; with none, or one under me/, it is private. */
  folder?: string;
  private?: boolean;
  source?: Schemas['SourceRef'];
};
export type WriteInput = {
  path: string;
  body: string;
  /** The version the edit is based on; 0 creates. Default: the file's current version, or 0. */
  baseVersion?: number;
  title?: string;
  why?: string;
};
/** The file at its new version. */
export type WriteResponse = Json<'putFile', 200>;
export type ForgetInput = { id: string; reason: string; correction?: string };
export type ForgetResponse = Json<'forget', 200>;
/** 1 to 200 memory ids and the folder they move to, as the MCP tool takes them. */
export type MoveMemoriesInput = Schemas['MoveMemoriesBody'];
export type MoveMemoriesResponse = Json<'moveMemories', 200>;
/** The workspace's folder map: where new memories go, as the MCP tool `folder_map` reads it. */
export type FolderMapResponse = Json<'getFolderMap', 200>;
export type SkillFile = Schemas['SkillDetail']['files'][number];
export type CaptureInput = {
  /** The messages to store. Send only the ones not captured yet: see capture(). */
  messages: readonly Message[];
  /** A label for the session, such as `<session id>#turn-<n>`. Stored as the source's externalRef. */
  ref?: string;
  /** Who captured it, such as `my-app`. With a ref, the ref is stored as `<client>:<ref>`, as the CLI's hooks name theirs. */
  client?: string;
  /** The folder to store it in. Not with `private`. */
  folder?: string;
  /** Keep it private to the person the caller acts for. A workspace agent has no private sources. */
  private?: boolean;
  /**
   * The repository the session was worked in: its name, or a git remote's URL. The workspace's
   * folder map files the session's memories in the folder that repository is mapped to.
   */
  repo?: string;
  /** When the conversation happened. Default: now. */
  occurredAt?: Date | string;
};

export type OneBrainOptions = {
  /** The API's base URL, such as https://brain.example.com. Default: env ONEBRAIN_URL. One of the two has to name it. */
  url?: string;
  /**
   * A workspace agent key (`ob_...`) or a person's OAuth access token, sent as a Bearer token. A
   * function is called before every request, so it can hand out a fresh token. Default: env
   * ONEBRAIN_API_KEY.
   */
  apiKey?: string | (() => string | Promise<string>);
  /** The workspace slug. Default: env ONEBRAIN_WORKSPACE, else the caller's own from GET /v1/me. */
  workspace?: string;
  /** The fetch to send requests with. Default: the global fetch at the time of the request. */
  fetch?: typeof globalThis.fetch;
  /**
   * How long, in milliseconds, a request of the client's own methods may get nothing from the API
   * before it rejects with a `TimeoutError`. Default 60,000. The time starts anew with the answer's
   * headers and each piece of its body. A request that sends a file or a session has no limit
   * before its answer's headers: an upload cannot be seen moving. `api` requests have none. 0, a
   * negative number, `Infinity` and `NaN` set no limit.
   */
  timeoutMs?: number;
};

/** OneBrainOptions.timeoutMs when none is given. */
const ANSWER_MS = 60_000;
/** The longest a timer runs: past it Node's sets one of a millisecond. About 24.8 days. */
const LONGEST_TIMER_MS = 2 ** 31 - 1;
/** A limit as a timer takes it: at least a millisecond, at most the longest one. */
const timerMs = (ms: number) => Math.min(Math.max(Math.ceil(ms), 1), LONGEST_TIMER_MS);
/** The errors a request's own limit ended it with: lookUp tells them from a deadline that passed. */
const cutOff = new WeakSet<object>();
/**
 * The requests out under a limit. Node's fetch follows the signal of a Request it is handed only
 * while that Request lives: one that nothing keeps is garbage collected in the middle of its wait,
 * and the request then waits fetch's own 300 seconds again. Today's V8 keeps the variables of a
 * function that waits, which would do as well; this does not rest on that.
 */
const out = new Set<Request>();

/**
 * The answer to `request` from `send`, body read, or a TimeoutError after `firstMs` without headers
 * or `idleMs` without a piece of the body.
 *
 * No `firstMs` for an upload: fetch hands the body to the system at once, so any time counted here
 * cuts uploads that are still moving (apps/cli/src/client.ts does the same).
 *
 * A body that is no web stream (node-fetch) is handed on unread, and the answer is built from
 * bytes, not a Blob (jsdom). `send` gets the request alone, both signals inside, so a fetch that
 * sets its own signal keeps ours; and the wait ends here too, for a fetch that ignores the abort.
 */
async function answerWithin(
  send: typeof globalThis.fetch,
  request: Request,
  firstMs: number | undefined,
  idleMs: number,
): Promise<Response> {
  const ended = new AbortController();
  const { signal } = ended;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const waitFor = (ms: number) => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      const late = new DOMException(`The One Brain API sent nothing for ${ms} ms`, 'TimeoutError');
      cutOff.add(late);
      ended.abort(late);
    }, ms);
  };
  const byCaller = () => ended.abort(request.signal.reason);
  request.signal.throwIfAborted();
  request.signal.addEventListener('abort', byCaller, { once: true });
  const limited = new Request(request, { signal });
  out.add(limited);
  let sent: Promise<Response> | undefined;
  try {
    if (firstMs !== undefined) waitFor(firstMs);
    sent = Promise.resolve(send(limited));
    const response = await untilLimits(sent, { signal });
    sent = undefined;
    if (typeof response.body?.getReader !== 'function') return response;
    waitFor(idleMs);
    const reader = response.body.getReader();
    const stop = () => void reader.cancel(signal.reason).catch(() => {});
    signal.addEventListener('abort', stop, { once: true });
    if (signal.aborted) stop();
    const pieces: Uint8Array<ArrayBuffer>[] = [];
    for (;;) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      pieces.push(value);
      waitFor(idleMs);
    }
    const whole = new Uint8Array(pieces.reduce((sum, piece) => sum + piece.length, 0));
    let at = 0;
    for (const piece of pieces) {
      whole.set(piece, at);
      at += piece.length;
    }
    const { status, statusText, headers } = response;
    return new Response(whole, { status, statusText, headers });
  } finally {
    clearTimeout(timer);
    request.signal.removeEventListener('abort', byCaller);
    out.delete(limited);
    // An answer that comes after the wait ended is not read.
    sent?.then((late) => late.body?.cancel()).catch(() => {});
  }
}

/**
 * An environment variable, or undefined. Never throws: there is no `process` in a Cloudflare
 * Worker without nodejs_compat, and reading the environment can be refused elsewhere.
 */
function env(name: string): string | undefined {
  try {
    const process = (globalThis as { process?: { env?: Record<string, string | undefined> } })
      .process;
    const value = process?.env?.[name];
    return typeof value === 'string' && value !== '' ? value : undefined;
  } catch {
    return undefined;
  }
}

/** A space or a slash: what trimPath takes off a path's ends. */
const isEdge = (char: string) => char === '/' || /\s/.test(char);

/**
 * A path as the API keeps it: no spaces or slashes at either end. A loop, not a regex: a regex
 * anchored at the end takes quadratic time on a long run of slashes, and paths come from agents.
 */
function trimPath(path: string): string {
  let start = 0;
  let end = path.length;
  while (start < end && isEdge(path[start] as string)) start += 1;
  while (end > start && isEdge(path[end - 1] as string)) end -= 1;
  return path.slice(start, end);
}

/**
 * The URL without trailing slashes. A loop, not a regex: `/\/+$/` takes quadratic time on a long
 * run of slashes.
 */
function withoutTrailingSlashes(url: string): string {
  let end = url.length;
  while (end > 0 && url[end - 1] === '/') end -= 1;
  return url.slice(0, end);
}

/**
 * `promise`, or a rejection as soon as `limits.signal` aborts (with its reason) or
 * `limits.deadline` passes (with a TimeoutError). `promise` itself goes on.
 */
function untilLimits<T>(promise: Promise<T>, limits: BusyLimits): Promise<T> {
  const { signal, deadline } = limits;
  if (signal === undefined && deadline === undefined) return promise;
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal?.reason);
    signal?.addEventListener('abort', onAbort, { once: true });
    const timer =
      deadline === undefined
        ? undefined
        : setTimeout(
            () => reject(new DOMException('The deadline passed', 'TimeoutError')),
            Math.max(0, deadline - Date.now()),
          );
    promise.then(resolve, reject).finally(() => {
      signal?.removeEventListener('abort', onAbort);
      if (timer !== undefined) clearTimeout(timer);
    });
  });
}

/**
 * The name of this package's redactor, in a variable: a bundler that builds for a runtime without
 * `node:fs` then leaves the import alone instead of failing on it, and Node resolves it when it runs.
 */
const REDACTION = '@useonebrain/sdk/redaction';
type Redaction = { sourceMask: () => Promise<SessionMask> };
let redaction: Promise<Redaction | null> | undefined;

/** uploadSession's `mask`: this package's redactor and its rules; null where it does not load. */
const sourceMask = async (): Promise<SessionMask | null> => {
  redaction ??= (
    import(/* webpackIgnore: true */ /* @vite-ignore */ REDACTION) as Promise<Redaction>
  ).catch(() => null);
  const loaded = await redaction;
  return typeof loaded?.sourceMask === 'function' ? loaded.sourceMask().catch(() => null) : null;
};

const AS_BEFORE =
  'The server masks each part by itself, and a part by itself can keep a secret that only the whole conversation gives away.';
/** What capture says, once each, where it cuts a conversation before it is masked (CutFirst). */
const CUT_FIRST: Record<CutFirst, string> = {
  redactor: `@useonebrain/sdk: capture() could not load its redactor (@useonebrain/sdk/redaction) in this runtime, so a conversation over the server's largest source is cut before it is masked. ${AS_BEFORE} Capture a long conversation from Node, or call uploadSession with a mask of your own.`,
  rules: `@useonebrain/sdk: the server masks by other rules than this version of @useonebrain/sdk, or does not say by which, so a conversation over the server's largest source is cut before it is masked. ${AS_BEFORE} It is masked whole when the package and the server are of the same version: update the older one.`,
  'rules-changed':
    "@useonebrain/sdk: the server's masking rules changed while a conversation was sent in parts, so the rest of it was cut before it is masked. Update @useonebrain/sdk to mask the next one whole.",
};
const said = new Set<CutFirst>();
/**
 * uploadSession's `onCutFirst`. The caller cannot tell from what capture answers, so the first time
 * each happens `console.warn` says so, and only when a conversation is in fact sent in parts.
 */
const sayCutFirst = (why: CutFirst) => {
  if (said.has(why)) return;
  said.add(why);
  console.warn(CUT_FIRST[why]);
};

/**
 * A One Brain client: the workspace's files, skills and memories, and session capture. It runs
 * wherever fetch does: Node 22 and later, Vercel Functions, Cloudflare Workers.
 *
 * Each method resolves with the body its REST route answers, typed from the API's OpenAPI spec,
 * and throws a OneBrainError when the API refuses. `api` is the typed client underneath, already
 * signed in, for every other route.
 */
export function createOneBrain(options: OneBrainOptions = {}) {
  const url = withoutTrailingSlashes(options.url ?? env('ONEBRAIN_URL') ?? '');
  if (!url) {
    throw new OneBrainError(
      'no_url',
      'No One Brain server: pass url to createOneBrain or set ONEBRAIN_URL.',
    );
  }
  const apiKey = options.apiKey ?? env('ONEBRAIN_API_KEY');
  const fetchWith = options.fetch;
  const given = options.timeoutMs ?? ANSWER_MS;
  /** 0: no limit. */
  const answerMs = Number.isFinite(given) && given > 0 ? timerMs(given) : 0;
  /**
   * The fetch of a request under the limit (answerWithin), from the send on or, for one that sends
   * a file or a session (`upload`), from its answer's headers on; the fetch as it is when there is
   * no limit. It is looked up per request, so a fetch swapped in later (a test's, an instrumented
   * one) is used.
   */
  const sendWithin = (upload: boolean) => (request: Request) => {
    const send = fetchWith ?? globalThis.fetch;
    if (answerMs === 0) return send(request);
    return answerWithin(send, request, upload ? undefined : answerMs, answerMs);
  };
  // `api` itself has no limit: through it a caller reaches an export or the message line, which
  // run for minutes. The methods here each pass `within`.
  const api = createClient<paths>({
    baseUrl: url,
    fetch: (request: Request) => (fetchWith ?? globalThis.fetch)(request),
  });
  const within = { fetch: sendWithin(false) };
  /** For the request that sends a file or a session. */
  const uploading = { fetch: sendWithin(true) };
  api.use({
    onRequest: async ({ request }) => {
      const token = typeof apiKey === 'function' ? await apiKey() : apiKey;
      if (!token) {
        throw new OneBrainError(
          'no_api_key',
          'No One Brain key: pass apiKey to createOneBrain or set ONEBRAIN_API_KEY.',
        );
      }
      request.headers.set('Authorization', `Bearer ${token}`);
      return request;
    },
  });

  const named = options.workspace ?? env('ONEBRAIN_WORKSPACE');
  /** The lookup out, if any, and the deadline it runs within: that of the call that started it. */
  let resolving: { slug: Promise<string>; deadline: number | undefined } | null = null;
  const lookUp = (limits: BusyLimits, again: boolean): Promise<string> => {
    if (limits.signal?.aborted) return Promise.reject(limits.signal.reason);
    // A second try joins the lookup out only if that one may run as long as this call waits: else
    // it starts one that no other call joins, so another caller's deadline cannot end it again.
    const out = resolving;
    const joins =
      out !== null &&
      (!again ||
        out.deadline === undefined ||
        (limits.deadline !== undefined && out.deadline >= limits.deadline));
    let found = joins ? out : null;
    if (found === null) {
      // A lookup no other call joins is this call's own, so its signal ends the request too.
      const own = resolving !== null;
      const started = {
        deadline: limits.deadline,
        slug: (async () => {
          const me = unwrap(
            await sendAgainWhileBusy((signal) => api.GET('/v1/me', { ...within, signal }), {
              deadline: limits.deadline,
              signal: own ? limits.signal : undefined,
            }),
          );
          const slug =
            me.currentWorkspace?.slug ??
            (me.workspaces.length === 1 ? me.workspaces[0]?.slug : undefined);
          if (!slug) {
            throw new OneBrainError(
              'no_workspace',
              'No workspace to use: pass workspace to createOneBrain or set ONEBRAIN_WORKSPACE.',
            );
          }
          return slug;
        })().catch((error: unknown) => {
          if (resolving === started) resolving = null; // asked again on the next call
          throw error;
        }),
      };
      if (resolving === null) resolving = started;
      found = started;
    }
    const shared = found;
    const mine = shared.slug.catch((error: unknown) => {
      // Ended at the deadline of the call that started it, which this one would have waited past.
      const outlived =
        shared.deadline !== undefined &&
        (limits.deadline === undefined || limits.deadline > shared.deadline);
      const ended =
        limits.signal?.aborted === true ||
        (limits.deadline !== undefined && Date.now() >= limits.deadline);
      const atDeadline =
        (error as Error | null)?.name === 'TimeoutError' && !cutOff.has(error as object);
      if (!again && outlived && !ended && atDeadline) {
        return lookUp(limits, true);
      }
      throw error;
    });
    return untilLimits(mine, limits);
  };
  /**
   * The workspace slug: the one named, else the caller's own from GET /v1/me, asked once and shared
   * by every call made meanwhile. A busy answer is retried as uploadSession retries, as a caller
   * with no workspace sends nothing. Each call's `limits` end only its own wait; one that finds the
   * shared lookup ended at an earlier caller's deadline starts again.
   */
  const workspace = (limits: BusyLimits = {}): Promise<string> =>
    named ? Promise.resolve(named) : lookUp(limits, false);
  const at = async () => ({ params: { path: { workspace: await workspace() } } });

  const getFile = async (path: string) =>
    unwrap(
      await api.GET('/v1/workspaces/{workspace}/files', {
        ...within,
        params: { path: { workspace: await workspace() }, query: { path } },
      }),
    );
  const getSkill = async (name: string) =>
    unwrap(
      await api.GET('/v1/workspaces/{workspace}/skills/{name}', {
        ...within,
        params: { path: { workspace: await workspace(), name } },
      }),
    );

  /**
   * Reads a file or a skill folder by path, or a memory by id: the MCP tool `read`. A path that is
   * no file but a skill's folder answers the skill with its files.
   */
  async function read(input: { id: string }): Promise<Schemas['Memory']>;
  async function read(input: { path: string }): Promise<Schemas['File'] | Schemas['SkillDetail']>;
  async function read(
    input: ReadInput,
  ): Promise<Schemas['Memory'] | Schemas['File'] | Schemas['SkillDetail']>;
  async function read(
    input: ReadInput,
  ): Promise<Schemas['Memory'] | Schemas['File'] | Schemas['SkillDetail']> {
    if ((input.path === undefined) === (input.id === undefined)) {
      throw new OneBrainError('invalid_request', 'Pass either path or id');
    }
    if (input.id !== undefined) {
      return unwrap(
        await api.GET('/v1/workspaces/{workspace}/memories/{id}', {
          ...within,
          params: { path: { workspace: await workspace(), id: input.id } },
        }),
      );
    }
    const path = input.path as string;
    try {
      return await getFile(path);
    } catch (error) {
      if (
        !(error instanceof OneBrainError) ||
        !['not_found', 'invalid_request'].includes(error.code)
      ) {
        throw error;
      }
      // A skill folder is not a file: the skill named like its last segment, when that is its folder.
      const wanted = trimPath(path);
      const name = wanted.split('/').at(-1) ?? '';
      const skill = name === '' ? null : await getSkill(name).catch(() => null);
      if (skill !== null && skill.path === wanted) return skill;
      throw error;
    }
  }

  /** Lists a folder's children (the root when path is empty), or with skills the skills you may use: the MCP tool `list`. */
  async function list(input?: { path?: string; skills?: false }): Promise<TreeResponse>;
  async function list(input: { skills: true }): Promise<SkillsResponse>;
  async function list(input?: ListInput): Promise<TreeResponse | SkillsResponse>;
  async function list(input: ListInput = {}): Promise<TreeResponse | SkillsResponse> {
    if (input.skills) return skills.list();
    return unwrap(
      await api.GET('/v1/workspaces/{workspace}/tree', {
        ...within,
        params: { path: { workspace: await workspace() }, query: { path: input.path ?? '' } },
      }),
    );
  }

  const skills = {
    /** The skills the caller may use, without their files. */
    list: async (): Promise<SkillsResponse> =>
      unwrap(await api.GET('/v1/workspaces/{workspace}/skills', { ...within, ...(await at()) })),
    /** A skill with every file of it. */
    get: (name: string): Promise<Schemas['SkillDetail']> => getSkill(name),
    /** One file of a skill, by its path in the skill folder (`SKILL.md`, `scripts/run.py`). */
    file: async (name: string, filePath: string): Promise<SkillFile> => {
      const skill = await getSkill(name);
      const wanted = trimPath(filePath);
      const file = skill.files.find((one) => one.path === wanted);
      if (!file) {
        throw new OneBrainError('not_found', `Skill ${skill.name} has no file ${wanted}`, {
          status: 404,
        });
      }
      return file;
    },
  };

  return {
    /** The typed client underneath, signed in with the key, for every other route. */
    api,
    /** The workspace slug this client works in. */
    workspace,

    /** Searches the files, skills and memories the caller may read: the MCP tool `search`. */
    search: async (input: SearchInput): Promise<SearchResponse> =>
      unwrap(
        await api.POST('/v1/workspaces/{workspace}/search', {
          ...within,
          ...(await at()),
          body: input,
        }),
      ),

    read,
    list,
    skills,

    /**
     * Saves something worth keeping as a memory: the MCP tool `remember`. A folder shares it; with
     * no folder, or one under me/, it is private. The same text in the same place answers the
     * memory that exists.
     */
    remember: async (input: RememberInput): Promise<Schemas['Memory']> =>
      unwrap(
        await api.POST('/v1/workspaces/{workspace}/memories', {
          ...within,
          ...(await at()),
          body: {
            text: input.text,
            ...(input.folder === undefined ? {} : { folder: input.folder }),
            ...(input.private ? { visibility: 'private' as const } : {}),
            ...(input.source === undefined ? {} : { source: input.source }),
          },
        }),
      ),

    /**
     * Creates or changes a file or a skill's file: the MCP tool `write`. Without baseVersion it is
     * based on the current version. An agent's write in a folder an admin set to review, or to a
     * skill whose folder no admin set to direct, is refused with `forbidden`: save it with
     * `remember` instead.
     */
    write: async (input: WriteInput): Promise<WriteResponse> => {
      let baseVersion = input.baseVersion;
      if (baseVersion === undefined) {
        baseVersion = await getFile(input.path).then(
          (file) => file.version,
          (error: unknown) => {
            if (error instanceof OneBrainError && error.code === 'not_found') return 0;
            throw error;
          },
        );
      }
      return unwrap(
        await api.PUT('/v1/workspaces/{workspace}/files', {
          ...uploading,
          ...(await at()),
          body: {
            path: input.path,
            body: input.body,
            baseVersion,
            ...(input.title === undefined ? {} : { title: input.title }),
            ...(input.why === undefined ? {} : { why: input.why }),
          },
        }),
      );
    },

    /** Retires a memory that is wrong or out of date, with a reason and an optional correction: the MCP tool `forget`. */
    forget: async (input: ForgetInput): Promise<ForgetResponse> =>
      unwrap(
        await api.POST('/v1/workspaces/{workspace}/memories/{id}/forget', {
          ...within,
          params: { path: { workspace: await workspace(), id: input.id } },
          body: {
            reason: input.reason,
            ...(input.correction === undefined ? {} : { correction: input.correction }),
          },
        }),
      ),

    /**
     * Moves up to 200 memories to a folder, whose readers become theirs: the MCP tool
     * `move_memories`. Answers how many moved, how many merged into a memory the folder already
     * held, and each id skipped with why. An agent's move that would add readers is skipped as
     * `forbidden` unless the workspace lets agents do that (agentsMayWiden); `refused` is a merge
     * the server never makes, whoever asks, so sending it again changes nothing. With `from`, a
     * memory no longer live and directly in that folder is skipped as `elsewhere`. A 409
     * `conflict` moved nothing: send the same call again.
     */
    moveMemories: async (input: MoveMemoriesInput): Promise<MoveMemoriesResponse> =>
      unwrap(
        await api.POST('/v1/workspaces/{workspace}/memories/move', {
          ...within,
          ...(await at()),
          body: {
            ids: input.ids,
            to: input.to,
            ...(input.from === undefined ? {} : { from: input.from }),
          },
        }),
      ),

    /**
     * The workspace's folder map: the landing folder, each folder of the map the caller may see
     * with one line on what goes there and the repositories filed there, and what the last tuning
     * of the similarity step found. `landing` is null when the workspace has no map. Read it to
     * pick the folder a memory belongs in.
     */
    folderMap: async (): Promise<FolderMapResponse> =>
      unwrap(
        await api.GET('/v1/workspaces/{workspace}/folder-map', { ...within, ...(await at()) }),
      ),

    /**
     * Stores a conversation as a session source, as `onebrain capture` stores a transcript, for the
     * learning loop. With no folder and no `private` the server decides where: the workspace's
     * capture folder, else private to the person the caller acts for.
     *
     * Sources are told apart by content only, so send only the messages not captured yet, each time
     * with a ref of its own, such as `<session id>#turn-<n>`. The same content in the same place
     * answers `duplicate: true`.
     *
     * A conversation over the largest source is sent in parts cut between messages, with refs
     * `<ref>#part-<n>`, one stored source each. A refused part is thrown as a OneBrainError once
     * the rest are sent; a part still busy after 3 retries, or a second 429, stops there.
     *
     * In parts it is masked whole here first, as the server masks, since a part alone can keep a
     * secret the whole gives away. That needs `@useonebrain/sdk/redaction` (Node only) and a server
     * with the same rules; else the server masks each part alone and `console.warn` says so once.
     * Masking holds the event loop about a second per 2 MB and over 1 GB of memory for 40 MB of
     * nested JSON, so a server captures large conversations in a worker thread or a job.
     */
    capture: async (input: CaptureInput): Promise<Schemas['Source'][]> => {
      if (input.private && input.folder !== undefined) {
        throw new OneBrainError('invalid_request', 'Name a folder or ask for private, not both');
      }
      const lines = transcriptMessages(input.messages);
      if (lines.length === 0) {
        throw new OneBrainError('invalid_request', 'The conversation has no message to capture');
      }
      const encoder = new TextEncoder();
      const encoded = lines.map((line) => encoder.encode(line));
      const bytes = new Uint8Array(encoded.reduce((sum, one) => sum + one.length, 0));
      const ends: number[] = [];
      for (const one of encoded) {
        const start = ends.at(-1) ?? 0;
        bytes.set(one, start);
        ends.push(start + one.length);
      }
      const ref =
        input.ref === undefined
          ? undefined
          : input.client === undefined
            ? input.ref
            : `${input.client}:${input.ref}`;
      const when = new Date(input.occurredAt ?? Date.now());
      if (Number.isNaN(when.getTime())) {
        throw new OneBrainError('invalid_request', 'occurredAt is not a date');
      }
      const occurredAt = when.toISOString();
      const params = await at();
      const post = (content: Uint8Array, part?: Part) => {
        const form = new FormData();
        form.append('kind', 'session');
        if (input.folder !== undefined) form.append('folder', input.folder);
        if (input.private) form.append('visibility', 'private');
        if (ref !== undefined) form.append('externalRef', part ? `${ref}#part-${part.n}` : ref);
        if (input.repo !== undefined) form.append('repo', input.repo);
        form.append('occurredAt', occurredAt);
        const name = part ? `session part ${part.n} of ${part.of}.txt` : 'session.txt';
        // A copy: a Blob of a view into a larger buffer would not type as a BlobPart everywhere.
        form.append('content', new Blob([content.slice()], { type: 'text/plain' }), name);
        return api.POST('/v1/workspaces/{workspace}/sources', {
          ...params,
          // A part masked here says by which rules: a server on others refuses it (uploadSession).
          ...(part?.maskedBy ? { headers: { [MASK_RULES_HEADER]: part.maskedBy } } : {}),
          body: form as never,
          bodySerializer: (body: unknown) => body as FormData,
          ...uploading,
        });
      };
      // What the capture settings say of the largest source; an older server has none (404).
      const cap = async () =>
        (await api.GET('/v1/workspaces/{workspace}/capture/config', { ...within, ...params })).data
          ?.sourceMaxBytes;
      const outcome = await uploadSession({
        bytes,
        post,
        ends,
        cap,
        mask: sourceMask,
        onCutFirst: sayCutFirst,
      });
      if ('whole' in outcome) return [unwrap(outcome.whole)];
      const first = outcome.refused[0]?.error;
      if (first) throw first;
      if (outcome.rateLimited) throw outcome.rateLimited.error;
      return outcome.stored;
    },
  };
}

export type OneBrain = ReturnType<typeof createOneBrain>;
