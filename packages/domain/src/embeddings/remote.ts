import type { LookupAddress } from 'node:dns';
import { lookup } from 'node:dns/promises';
import { Agent as HttpAgent, request as httpRequest, type IncomingMessage } from 'node:http';
import { globalAgent, Agent as HttpsAgent, request as httpsRequest } from 'node:https';
import { isIP, type LookupFunction } from 'node:net';
import { pipeline } from 'node:stream';
import { json } from 'node:stream/consumers';
import { createGunzip } from 'node:zlib';
import { type Env, endpointProblem, isPrivateAddress } from '@onebrain/core';
import { DomainError } from '../errors.ts';
import type { Embedder } from '../types.ts';

export { isPrivateAddress };

export const EMBEDDING_DIMENSIONS = 1024;
export const REMOTE_BATCH = 64;
export const REMOTE_TIMEOUT_MS = 30_000;

/** Anything an endpoint did wrong. The message never holds content, so it may be logged. */
export class EndpointError extends Error {
  /** The HTTP status it answered, when that was the trouble. */
  readonly status: number | undefined;
  constructor(message: string, status?: number) {
    super(message);
    this.name = 'EndpointError';
    this.status = status;
  }
}

/**
 * The endpoint refused this one text as input: a single-text request answered 400, 413 or 422. The
 * fill records such a chunk and goes on. Anything else (401, 403, 429, 5xx, a timeout, a wrong
 * answer) is endpoint trouble and ends the pass.
 */
export class RefusedInputError extends EndpointError {
  override readonly status: number;
  constructor(status: number) {
    super(`The embeddings endpoint refused the input: it answered ${status}`);
    this.name = 'RefusedInputError';
    this.status = status;
  }
}
const REFUSED_INPUT = new Set([400, 413, 422]);

/** What a log line may say about an error: an EndpointError's message, else the error's name only. */
export function errorText(error: unknown): string {
  if (error instanceof EndpointError) return error.message;
  return error instanceof Error ? error.name : 'unknown';
}

/**
 * What the merge sends when a candidate's text failed, to learn whether the embedder answers at all
 * (loop/merge.ts). Nobody's content, so it may go to any endpoint. embedderFor never keeps its
 * vector: a kept one would say an endpoint works while it is down.
 */
export const PROBE_TEXT = 'One Brain';

const hostOf = (url: URL) => url.hostname.replace(/^\[|\]$/g, '');

/** The endpoint as stored and compared: without a trailing slash. */
export const normalizeEndpoint = (endpoint: string) => new URL(endpoint).href.replace(/\/+$/, '');

export const ENDPOINT_NOT_ALLOWED =
  'This server does not allow that embeddings endpoint. Ask its operator to add it.';

/**
 * The endpoints a workspace may send its content to: EMBEDDINGS_ALLOWED_ENDPOINTS and
 * EMBEDDINGS_REMOTE_URL, normalized, once each. The operator chooses them; empty means no remote.
 */
export function allowedEndpoints(
  env: Pick<Env, 'EMBEDDINGS_ALLOWED_ENDPOINTS' | 'EMBEDDINGS_REMOTE_URL'>,
): string[] {
  const listed = [...env.EMBEDDINGS_ALLOWED_ENDPOINTS];
  if (env.EMBEDDINGS_REMOTE_URL) listed.push(env.EMBEDDINGS_REMOTE_URL);
  return [...new Set(listed.map(normalizeEndpoint))];
}

/** Exact match after normalizeEndpoint: scheme, host, port and path. */
export const isAllowedEndpoint = (
  env: Pick<Env, 'EMBEDDINGS_ALLOWED_ENDPOINTS' | 'EMBEDDINGS_REMOTE_URL'>,
  endpoint: string,
) => allowedEndpoints(env).includes(normalizeEndpoint(endpoint));

/**
 * At save: what the URL itself says (endpointProblem, which loadEnv also runs on every endpoint
 * the operator allows). Returns the endpoint as stored.
 */
export function checkEndpoint(raw: string, allowPrivate: boolean): string {
  const problem = endpointProblem(raw, allowPrivate);
  if (problem) throw new DomainError('invalid_request', problem);
  return normalizeEndpoint(raw.trim());
}

/** The addresses of a host as the network says now, or an EndpointError when it has none or a private one. */
async function publicAddresses(host: string): Promise<LookupAddress[]> {
  const family = isIP(host);
  let addresses: LookupAddress[];
  try {
    addresses = family ? [{ address: host, family }] : await lookup(host, { all: true });
  } catch {
    throw new EndpointError(`The endpoint host ${host} does not resolve`);
  }
  if (addresses.length === 0 || addresses.some(({ address }) => isPrivateAddress(address))) {
    throw new EndpointError(`The endpoint host ${host} resolves to a private address`);
  }
  return addresses;
}

/**
 * Before every request: what the network says now, so a name that pointed outside at save and points
 * inside now is refused. https covers the gap to fetch's own lookup: a server inside the network
 * cannot show a certificate for the admin's name.
 */
export async function assertPublic(url: URL, allowPrivate: boolean): Promise<void> {
  if (allowPrivate) return;
  if (url.protocol !== 'https:') throw new EndpointError('The endpoint must use https');
  await publicAddresses(hostOf(url));
}

/**
 * assertPublic for a connection that is kept: each new one asks what the network says now, and goes to
 * the very addresses that were checked. Nothing is looked up again between the check and the connect.
 */
const publicLookup: LookupFunction = (host, options, done) => {
  publicAddresses(host).then(
    (addresses) => {
      const [first] = addresses as [LookupAddress];
      if (options.all) done(null, addresses);
      else done(null, first.address, first.family);
    },
    (error: EndpointError) => done(error, []),
  );
};

/**
 * How long an idle connection to an endpoint is kept. Node's fetch closes one after 4 s, which cost a
 * search after a quiet moment 52 ms for a new one. Under the 65 s after which one provider hangs up.
 */
const KEPT_MS = 55_000;
const kept = { keepAlive: true, timeout: KEPT_MS };
/** For every embedder of this process, as fetch's own pool is: a job keeps a connection warm for a search. */
const PUBLIC_AGENT = new HttpsAgent({ ...kept, lookup: publicLookup });
const ANY_AGENTS = { 'https:': new HttpsAgent(kept), 'http:': new HttpAgent(kept) };

/** What a kept connection that the endpoint has just closed fails with. */
const HUNG_UP = new Set(['ECONNRESET', 'EPIPE']);

type Post = { headers: Record<string, string>; signal: AbortSignal; allowPrivate: boolean };
/** What an endpoint answered, once its headers are in: the body is read, or dropped. */
type Answer = { status: number | undefined; json(): Promise<unknown>; drop(): unknown };

/**
 * POST over a kept connection. The endpoint may close one just as a request goes out on it: that
 * request had no answer and is sent `again` once, on a new connection that closes after it. Not on
 * another kept one, which may be closing too: the text could go out once per kept connection, and a
 * provider may bill each.
 */
function postKept(url: URL, options: Post, body: string, again = false): Promise<Answer> {
  const { signal, allowPrivate } = options;
  const headers = { ...options.headers, 'content-length': `${Buffer.byteLength(body)}` };
  const secure = url.protocol === 'https:';
  const agent = allowPrivate ? ANY_AGENTS[secure ? 'https:' : 'http:'] : PUBLIC_AGENT;
  const fresh = { agent: false, ...(!allowPrivate && { lookup: publicLookup }) };
  return new Promise((resolve, reject) => {
    let answered = false;
    const sent = (secure ? httpsRequest : httpRequest)(
      url,
      { method: 'POST', headers, signal, ...(again ? fresh : { agent }) },
      (answer) => {
        answered = true;
        const { statusCode: status } = answer;
        resolve({ status, json: () => jsonOf(answer), drop: () => answer.destroy() });
      },
    );
    sent.on('error', (error: NodeJS.ErrnoException) => {
      const hungUp = !answered && sent.reusedSocket && HUNG_UP.has(error.code ?? '');
      if (hungUp && !again && !signal.aborted) resolve(postKept(url, options, body, true));
      else reject(error);
    });
    sent.end(body);
  });
}

/**
 * Whether Node was told to send fetch through a proxy: by NODE_USE_ENV_PROXY=1 or --use-env-proxy, with a
 * proxy named. It read both when it started, and its own agent holds what it read (no type says so yet).
 */
const { proxyEnv = {} } = globalAgent.options as { proxyEnv?: NodeJS.ProcessEnv };
const PROXIED = ['http_proxy', 'https_proxy'].some(
  (name) => proxyEnv[name] || proxyEnv[name.toUpperCase()],
);

/**
 * POST by fetch, for a server behind a proxy. An agent takes the proxy settings too (`proxyEnv`), but
 * on Node 22.23.5 it reads them differently: with only HTTP_PROXY set it goes around the proxy to an
 * https endpoint, splits NO_PROXY at commas and not spaces, and lets `.example.com` take in
 * `badexample.com`. The name is checked before every request, as the proxy looks it up itself.
 */
async function postByFetch(url: URL, options: Post, body: string): Promise<Answer> {
  const { headers, signal, allowPrivate } = options;
  await assertPublic(url, allowPrivate);
  const answer = await fetch(url, { method: 'POST', headers, body, redirect: 'error', signal });
  const { status } = answer;
  return { status, json: () => answer.json(), drop: () => answer.body?.cancel() };
}

/** The answer's JSON. The endpoint may compress it, as fetch lets it: a vector is 4 KB so, and 17 KB plain. */
const jsonOf = (body: IncomingMessage): Promise<unknown> =>
  json(
    body.headers['content-encoding'] === 'gzip'
      ? pipeline(body, createGunzip(), () => {}) // its error ends the reading below it
      : body,
  );

function vectors(data: unknown, count: number): number[][] {
  if (!Array.isArray(data) || data.length !== count) {
    const got = Array.isArray(data) ? data.length : 0;
    throw new EndpointError(
      `The embeddings endpoint returned ${got} embeddings for ${count} texts`,
    );
  }
  return [...(data as { index: number; embedding: unknown }[])]
    .sort((a, b) => a.index - b.index)
    .map(({ embedding }) => {
      if (!Array.isArray(embedding) || !embedding.every((v) => typeof v === 'number')) {
        throw new EndpointError(
          'The embeddings endpoint returned an embedding that is not a list of numbers',
        );
      }
      if (embedding.length !== EMBEDDING_DIMENSIONS) {
        throw new EndpointError(
          `The endpoint returned ${embedding.length} dimensions; One Brain stores 1,024`,
        );
      }
      return embedding as number[];
    });
}

/** The rows of a remote model carry the model and where it runs. */
export const remoteModelId = (model: string, endpoint: string) =>
  `${model}@${endpoint.replace(/^https?:\/\//, '')}`;

/**
 * Any OpenAI-compatible embeddings endpoint: POST <endpoint>/embeddings, at most 64 texts per
 * request, one request at a time. Queries and documents are embedded the same way.
 */
export function createRemoteEmbedder(options: {
  endpoint: string;
  model: string;
  apiKey: string | null;
  allowPrivate: boolean;
  timeoutMs?: number;
}): Required<Embedder> {
  const url = new URL(`${options.endpoint}/embeddings`);
  const timeoutMs = options.timeoutMs ?? REMOTE_TIMEOUT_MS;
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'accept-encoding': 'gzip',
    'user-agent': 'node', // as fetch names itself: some gateways refuse a request that has no name
  };
  if (options.apiKey) headers.authorization = `Bearer ${options.apiKey}`;
  const { allowPrivate } = options;
  const post = async (input: string[]): Promise<unknown> => {
    // What needs no lookup, before every request: https, and an address in the URL itself, which a
    // connection looks up nowhere. A name is checked where its connection is made (publicLookup).
    if (url.protocol !== 'https:' || isIP(hostOf(url))) await assertPublic(url, allowPrivate);
    const body = JSON.stringify({ model: options.model, input, dimensions: EMBEDDING_DIMENSIONS });
    const signal = AbortSignal.timeout(timeoutMs);
    let response: Answer;
    let data: unknown;
    try {
      response = await (PROXIED ? postByFetch : postKept)(
        url,
        { headers, signal, allowPrivate },
        body,
      );
      if (response.status === 200) {
        data = ((await response.json()) as { data?: unknown } | null)?.data;
      } else {
        await response.drop();
      }
    } catch (error) {
      if (error instanceof EndpointError) throw error;
      if (signal.aborted) {
        throw new EndpointError(`The embeddings endpoint did not answer within ${timeoutMs} ms`);
      }
      throw new EndpointError(
        'The embeddings endpoint could not be reached or did not answer JSON',
      );
    }
    if (response.status !== 200) {
      if (input.length === 1 && response.status && REFUSED_INPUT.has(response.status)) {
        throw new RefusedInputError(response.status);
      }
      throw new EndpointError(
        `The embeddings endpoint answered ${response.status}`,
        response.status,
      );
    }
    return data;
  };
  const embedMany = async (texts: string[]): Promise<number[][]> => {
    const out: number[][] = [];
    for (let start = 0; start < texts.length; start += REMOTE_BATCH) {
      const input = texts.slice(start, start + REMOTE_BATCH);
      out.push(...vectors(await post(input), input.length));
    }
    return out;
  };
  return {
    modelId: remoteModelId(options.model, options.endpoint),
    embed: async (text) => (await embedMany([text]))[0] as number[],
    embedMany,
  };
}
