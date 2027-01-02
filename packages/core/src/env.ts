import { createPublicKey } from 'node:crypto';
import { BlockList, isIP } from 'node:net';
import { resolve } from 'node:path';
import { z } from 'zod';

// Loopback, private, shared, link-local and unspecified ranges, and IPv4 mapped into IPv6. One list
// per family: a BlockList checks an IPv4 address against its IPv6 rules as ::ffff:a.b.c.d, so one
// list with ::ffff:0:0/96 would refuse every IPv4 address.
const PRIVATE_V4 = new BlockList();
const PRIVATE_V6 = new BlockList();
const V4 = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.168.0.0', 16],
] as const;
const V6 = [
  ['::', 127],
  ['::ffff:0:0', 96],
  ['fc00::', 7],
  ['fe80::', 10],
] as const;
for (const [network, prefix] of V4) PRIVATE_V4.addSubnet(network, prefix, 'ipv4');
for (const [network, prefix] of V6) PRIVATE_V6.addSubnet(network, prefix, 'ipv6');

/** True for an address in a private range, and for anything that is not an IP address. */
export function isPrivateAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return PRIVATE_V4.check(address, 'ipv4');
  return family === 0 || PRIVATE_V6.check(address, 'ipv6');
}

/**
 * What is wrong with an embeddings endpoint as a URL, or null; no lookup, the URL alone. https
 * (http too with `allowPrivate`), no user, password, query or fragment, and a public address unless
 * `allowPrivate`. A workspace admin's save checks it (checkEndpoint), and so does loadEnv for every
 * endpoint the operator allows, so none is offered that could never be saved.
 */
export function endpointProblem(raw: string, allowPrivate: boolean): string | null {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return 'The endpoint is not a URL';
  }
  if (url.protocol !== 'https:' && !(allowPrivate && url.protocol === 'http:')) {
    return 'The endpoint must use https';
  }
  if (url.username || url.password || url.search || url.hash) {
    return 'The endpoint must not hold a user, a password, a query or a fragment';
  }
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const local =
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    (isIP(host) !== 0 && isPrivateAddress(host));
  if (!allowPrivate && local) return 'The endpoint must be a public address';
  return null;
}

const postgresUrl = z.url({ protocol: /^postgres(ql)?$/ });
const port = z.coerce.number().int().min(1).max(65535);
const list = z
  .string()
  .default('')
  .transform((value) =>
    value
      .split(',')
      .map((item) => item.trim().toLowerCase())
      .filter(Boolean),
  );

// Comma-separated URLs, kept as written: a URL's path is case-sensitive.
const urlList = z
  .string()
  .default('')
  .transform((value) =>
    value
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean),
  )
  .pipe(z.array(z.url()));

// A setting that holds JSON. An error never repeats the value: an operator may have pasted a key
// into it, and the message goes to the log.
const jsonSetting = <T extends z.ZodType>(schema: T, empty: string) =>
  z
    .string()
    .default(empty)
    .transform((value, ctx) => {
      try {
        return JSON.parse(value) as unknown;
      } catch {
        ctx.issues.push({ code: 'custom', message: 'Not valid JSON', input: '' });
        return z.NEVER;
      }
    })
    .pipe(schema);

// An RSA public key: PEM, or the base64 of its SPKI DER on one line, since an env file holds one
// line. A private key is refused, so one never sits on a server. The message never repeats the value.
const rsaPublicKey = z
  .string()
  .min(1)
  .refine((value) => {
    const text = value.trim();
    if (text.includes('PRIVATE')) return false;
    try {
      const key = text.startsWith('-----BEGIN')
        ? createPublicKey(text)
        : createPublicKey({ key: Buffer.from(text, 'base64'), format: 'der', type: 'spki' });
      return (
        key.asymmetricKeyType === 'rsa' && (key.asymmetricKeyDetails?.modulusLength ?? 0) >= 2048
      );
    } catch {
      return false;
    }
  }, 'Must be an RSA public key of 2048 bits or more: PEM, or the base64 of its SPKI DER on one line');

// One entry of MODEL_ENDPOINTS: the ModelEndpoint type in interfaces/model-provider.ts.
const modelEndpoint = z.strictObject({
  name: z.string().regex(/^[a-z0-9-]{1,40}$/),
  url: z.url(),
  shape: z.enum(['openai', 'anthropic']),
  model: z.string().min(1).max(200),
  keyEnv: z
    .string()
    .regex(/^[A-Z][A-Z0-9_]{0,99}$/)
    .optional(),
  headers: z.record(z.string(), z.string()).optional(),
  body: z.record(z.string(), z.unknown()).optional(),
  strict: z.boolean().optional(),
  // For a model that thinks. At most 300 seconds: Node's fetch gives up on an answer then.
  timeoutMs: z.number().int().min(1_000).max(300_000).optional(),
  batch: z.enum(['openai', 'anthropic', 'none']),
  prices: z.strictObject({
    input: z.number().min(0),
    cachedInput: z.number().min(0),
    output: z.number().min(0),
    batchFactor: z.number().gt(0).max(1).optional(),
  }),
  // The recorded calibration of this endpoint as a verifier (S-tier memory, D8): its precision on
  // `items` labeled items, and the day it was measured. Left out: not calibrated, so no change
  // the loop drafts is applied through this endpoint.
  verifier: z
    .strictObject({
      precision: z.number().min(0).max(1),
      items: z.number().int().min(1),
      measuredAt: z.iso.date(),
    })
    .optional(),
});
/**
 * The kinds of model call MODEL_BY_KIND may name: packages/db's MODEL_JOB_KINDS, which this package
 * cannot import. A test holds the two alike (packages/domain/test/models/by-kind.test.ts).
 */
export const MODEL_BY_KIND_KINDS = [
  'extract',
  'merge',
  'draft',
  'verify',
  'judge',
  'dream',
  'fix',
  'reverify',
  'summarize',
  'access',
] as const;
// Job kind to the name of an entry. The message names a kind that does not exist and never an
// entry: a key pasted into the setting would stand where the entry's name does.
const modelByKind = z
  .record(z.string(), z.string())
  .superRefine((value, ctx) => {
    const kinds: readonly string[] = MODEL_BY_KIND_KINDS;
    const unknown = Object.keys(value).filter((kind) => !kinds.includes(kind));
    if (unknown.length === 0) return;
    const named = unknown.map((kind) => `"${kind}"`).join(', ');
    ctx.addIssue(`No such job kind: ${named}. The kinds are: ${kinds.join(', ')}`);
  })
  .transform((value) => value as Partial<Record<(typeof MODEL_BY_KIND_KINDS)[number], string>>);
// A header that carries a key. The key goes in the variable keyEnv names, never in Env.
const KEY_HEADER = /^(authorization|x-api-key|api-key)$/i;

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/** True when the database in this URL runs on this machine. */
export function isLocalDatabase(url: string): boolean {
  return LOCAL_HOSTS.has(new URL(url).hostname);
}

const DEFAULT_PASSWORDS = {
  ONEBRAIN_APP_DB_PASSWORD: 'onebrain_app',
  ONEBRAIN_WORKER_DB_PASSWORD: 'onebrain_worker',
  ONEBRAIN_LOOP_DB_PASSWORD: 'onebrain_loop',
} as const;
type PasswordKey = keyof typeof DEFAULT_PASSWORDS;

/**
 * The password of each app role: the setting, or a well-known default. The defaults only apply
 * when every database URL given is on this machine, so a deploy that forgets the setting fails
 * instead of resetting a server's passwords to the defaults. Throws, naming the missing setting.
 */
export function rolePasswords(
  databaseUrls: (string | undefined)[],
  source: Partial<Record<PasswordKey, string | undefined>> = process.env,
): Record<PasswordKey, string> {
  const remote = databaseUrls.some((url) => url !== undefined && !isLocalDatabase(url));
  const pick = (key: PasswordKey): string => {
    const value = source[key];
    if (value) return value;
    if (remote) throw new Error(`${key} must be set when the database is not on localhost`);
    return DEFAULT_PASSWORDS[key];
  };
  return {
    ONEBRAIN_APP_DB_PASSWORD: pick('ONEBRAIN_APP_DB_PASSWORD'),
    ONEBRAIN_WORKER_DB_PASSWORD: pick('ONEBRAIN_WORKER_DB_PASSWORD'),
    ONEBRAIN_LOOP_DB_PASSWORD: pick('ONEBRAIN_LOOP_DB_PASSWORD'),
  };
}

const envSchema = z.object({
  DATABASE_URL: postgresUrl.optional(), // admin: migrate, bootstrap, backup
  DATABASE_APP_URL: postgresUrl.optional(), // the API, as onebrain_app
  DATABASE_WORKER_URL: postgresUrl.optional(), // the worker, as onebrain_worker
  // Loop jobs in the worker, as onebrain_loop. Unset: the loop is off on this server.
  DATABASE_LOOP_URL: postgresUrl.optional(),
  ONEBRAIN_APP_DB_PASSWORD: z.string().min(1).optional(), // see rolePasswords
  ONEBRAIN_WORKER_DB_PASSWORD: z.string().min(1).optional(),
  ONEBRAIN_LOOP_DB_PASSWORD: z.string().min(1).optional(),
  PORT: port.default(8787),
  WORKER_PORT: port.default(8788),
  // The one address both listen on, such as 127.0.0.1. Unset: every address of the machine, or the container.
  LISTEN_HOST: z.string().min(1).optional(),
  PUBLIC_URL: z.url().default('http://localhost:8787'),
  // Where people open the pages they sign in to, when that is not PUBLIC_URL, the API's address: a
  // provider that takes sign-ins back on one host needs it (pagesUrl). Only its origin counts.
  PAGES_URL: z.url({ protocol: /^https?$/ }).optional(),
  // The board of the orchestration part, which people sign in to this server from (boardSignIn).
  BOARD_URL: z.url({ protocol: /^https?$/ }).optional(),
  OIDC_ISSUER: z.url().optional(),
  OIDC_AUDIENCE: z.string().min(1).optional(),
  // The CLI's public client id at the provider, not a secret: the sign-in document publishes it.
  OIDC_CLI_CLIENT_ID: z.string().min(1).optional(),
  // The public client id the admin page signs people in with at the provider, not a secret: the
  // sign-in document publishes it.
  OIDC_WEB_CLIENT_ID: z.string().min(1).optional(),
  // The issuer people signed in at before OIDC_ISSUER, while its tokens still work, and the ids its
  // two clients had there (createOidcIdentityProvider, apps/api/src/auth.ts). No document names them.
  OIDC_PREVIOUS_ISSUER: z.url().optional(),
  OIDC_PREVIOUS_CLI_CLIENT_ID: z.string().min(1).optional(),
  OIDC_PREVIOUS_WEB_CLIENT_ID: z.string().min(1).optional(),
  // Whether the issuer signs people in with GitHub and calls them github|<number>, as Auth0 does. Then
  // an admin adds people by their GitHub username (apps/api/src/admin/screens/ways-in.ts).
  OIDC_GITHUB: z.stringbool().default(true),
  // Where a username is looked up: GitHub's public API, or a GitHub Enterprise server's.
  GITHUB_API_URL: z.url({ protocol: /^https?$/ }).default('https://api.github.com'),
  ONEBRAIN_KEK_FILE: z.string().min(1).optional(),
  ONEBRAIN_PLATFORM_ADMINS: list,
  EMBED_URL: z.url().default('http://localhost:8788/embed'),
  // How many milliseconds a recall (search's mode "recall", asked before every prompt) waits for its
  // query's vector before it answers on words alone. Unset: 500 for a workspace whose vectors come
  // from a remote endpoint, and as long as the embedder itself waits (2 s) for one on the local
  // model, whose queries stand behind the document it is embedding (recallWait in
  // packages/domain/src/search/search.ts). Set, it holds for every workspace: over 2000 no recall
  // goes on without a vector the embedder would still have given. At most 2,147,483,647, the
  // longest timer Node sets: a longer one it sets to 1 ms, so 3000000000 would wait for no vector.
  RECALL_EMBED_WAIT_MS: z.coerce.number().int().min(1).max(2_147_483_647).optional(),
  // remote: the server's own endpoint (EMBEDDINGS_REMOTE_URL) embeds for every workspace that chose
  // no other, and the local model is never loaded: for a server without the memory it takes.
  EMBEDDINGS: z.enum(['local', 'remote', 'fake']).default('local'),
  // Threads the worker's local model computes with. Left alone, the runtime takes one per CPU of
  // the host, and a CPU quota does not change what it counts: with more threads than the quota
  // the kernel pauses every service in the group. Keep it one below the quota.
  EMBED_THREADS: z.coerce.number().int().min(1).max(64).default(3),
  // The local model reads this many tokens of a text and leaves out the rest. Unset, it reads all of
  // it: a memory of 20,000 characters then takes 7.6 GB, which a small server does not have.
  // A change embeds nothing again, and no count shows it: a vector made before stays as long as its
  // text does, made from as much of it as the limit was then. Both kinds are of the same model and
  // compare well; only what a long text's end says is found by meaning in one and not in the other.
  // A rebuild-index job with `force` makes a workspace's vectors all again.
  EMBED_MAX_TOKENS: z.coerce.number().int().min(512).optional(),
  // The server's remote endpoint (task 28). No default: the operator chooses every endpoint.
  EMBEDDINGS_REMOTE_URL: z.url().optional(),
  // Further endpoints a workspace admin may choose; with EMBEDDINGS_REMOTE_URL, the allowlist.
  EMBEDDINGS_ALLOWED_ENDPOINTS: urlList,
  EMBEDDINGS_REMOTE_MODEL: z.string().min(1).default('text-embedding-3-small'),
  EMBEDDINGS_REMOTE_KEY: z.string().min(1).optional(), // used only for EMBEDDINGS_REMOTE_URL
  EMBEDDINGS_ALLOW_PRIVATE: z.stringbool().default(false), // http and private addresses, for a self-hosted model
  // The shared secret on the worker's /embed. Required in production (embedToken).
  WORKER_EMBED_TOKEN: z.string().min(32).optional(),
  NODE_ENV: z.string().optional(),
  // The daily audit anchors: the worker appends to it, the API reads it in GET audit/verify.
  AUDIT_ANCHOR_FILE: z.string().min(1).optional(),
  // The state of the backups, which GET status reads: the backup service of `onebrain server up`
  // writes it (deploy/selfhost/onebrain-backup), or the nightly backup of a VM in a cloud
  // (deploy/cloud/backup.sh). Unset: GET status knows nothing of this server's backups, and the
  // admin page says so.
  BACKUP_STATUS_FILE: z.string().min(1).optional(),
  LINK_ALLOWLIST: list,
  // The loop's models (AMEM-62). The operator's list, the default chain by name, and whether a
  // model may be on http or a private address (a self-hosted model, the fake model in tests).
  MODEL_ENDPOINTS: jsonSetting(z.array(modelEndpoint).max(50), '[]'),
  MODEL_DEFAULT: list,
  // The entry that a job kind's calls try before MODEL_DEFAULT, as JSON of job kind to entry name
  // (packages/domain/src/models/by-kind.ts). A kind it does not name goes through MODEL_DEFAULT.
  MODEL_BY_KIND: jsonSetting(modelByKind, '{}'),
  // The entries that are asked which access rules cover a memory, for every workspace without a
  // key of its own: a rule counts when one of them names it. While one is down the check waits, and
  // never goes to another entry (models/chain.ts, statesFor). None: where every other call of the
  // workspace goes.
  MODEL_ACCESS_RULES: list,
  // The entry that takes a quick look at old memories before those are asked about them, for the
  // preview of a rule (domain's access-rules/quick.ts). It decides nothing. Unset: the first of
  // MODEL_ACCESS_RULES with thinking off.
  MODEL_ACCESS_QUICK: z.string().trim().min(1).optional(),
  MODEL_ALLOW_PRIVATE: z.stringbool().default(false),
  // The wake webhooks of agents (DEV-34829) may then use http, any port, private addresses and the
  // server's own: for a receiver on the network of a self-hosted server. Off, every call goes to a
  // public https address on port 443 only.
  AGENT_WEBHOOKS_ALLOW_PRIVATE: z.stringbool().default(false),
  // true lets the loop call an endpoint on api.openai.com or api.anthropic.com (S-tier D8: no call
  // goes to OpenAI or Anthropic until a budget is set). Off: such an entry is never called, and the
  // default chain passes over it as over one without a key (models/endpoints.ts, refusedEndpoint).
  MODEL_ALLOW_OPENAI_ANTHROPIC: z.stringbool().default(false),
  // Numbers merged over DEFAULT_THRESHOLDS (packages/domain/src/loop/thresholds.ts), which checks the names.
  LOOP_THRESHOLDS: jsonSetting(z.record(z.string(), z.number().min(0)), '{}'),
  // How many loop-extract jobs, and how many loop-merge jobs, the worker runs at once: each holds
  // one model call at a time, so with the one loop-propose job at most 2 x LOOP_CONCURRENCY + 1
  // calls are in flight. 1 is one job per queue, as before the setting. What it changes:
  // - The cap. A call is counted when it comes back, so the month's spend can pass the cap by the
  //   calls in flight when it is reached: at most 2 x LOOP_CONCURRENCY + 1 calls, each at most one
  //   window in (windowTokens) and 2,000 tokens out.
  // - Endpoint trouble. Above 1, calls that fail together count once toward fallbackFailures
  //   (models/chain.ts), so an outage costs up to fallbackFailures x 2 x LOOP_CONCURRENCY failed
  //   calls before the endpoint rests.
  // - Merges. Two merges at once never label near-duplicate candidates of one place together
  //   (loop/merge-claims.ts). That holds inside one worker process: run one worker.
  // - The tick sends tickSources waiting rows for each reader every 5 minutes, and its looks for
  //   sources with no row add up to as many each (loop/tick/queue-extractions.ts), so the readers
  //   do not run dry between two ticks.
  // deploy/README.md, section 11, has the values for a backfill and for steady state.
  LOOP_CONCURRENCY: z.coerce.number().int().min(1).max(64).default(1),
  // The search rebuild's pace, the worker's alone. Set the first two for the hours after a restore,
  // while the chunk jobs deploy/rebuild-index.ts queued and the vectors after them catch up, and
  // unset them once they have: 1, the default of each, is the worker as it runs every other day.
  // - CHUNK_CONCURRENCY: how many readers take chunk jobs at once (pg-boss's localConcurrency, as
  //   LOOP_CONCURRENCY for the loop). A reader takes 20 jobs a fetch, the next fetch at once
  //   after a full one whose jobs all completed and else half a second after the last (paced,
  //   apps/worker/src/work.ts), and runs them one after another, a
  //   workspace's bulk memory jobs among them as a set (apps/worker/src/jobs/chunk.ts,
  //   CHUNK_SETS). Every job alone was 41 jobs a second when it was
  //   measured, with the database server three quarters idle. A running job holds one of the
  //   worker's 10 database connections while it reads or writes, and the database server's CPU
  //   is the next bound. Two jobs for one file or memory at once are safe (writeChunks,
  //   packages/domain/src/chunks/index-owner.ts).
  // - EMBED_FILL_CONCURRENCY: how many requests of 64 texts a fill pass (the sweep's, and a
  //   re-embed's) sends a workspace's remote embeddings endpoint at once. A pass reads 64 times
  //   this many chunks without a vector, sends them, and writes their vectors in one transaction;
  //   by default it sends one request and waits for its answer. The endpoint's own limit then
  //   bounds it. A request that answers 429, or takes over 30 seconds, ends the pass; the fill
  //   resumes at the next quarter hour, for chunks of the last day only. If the log shows
  //   'Fill pass failed', lower EMBED_FILL_CONCURRENCY. When one of the requests fails, the
  //   answers of the requests after it are dropped although the endpoint was paid for them, up
  //   to (EMBED_FILL_CONCURRENCY - 1) x 64 texts a failure. The local model takes one text at a
  //   time whatever this says.
  // - CHUNK_SETS: true, the default, works a fetched batch's bulk memory jobs as a set and has a
  //   reader fetch again at once after a full batch whose jobs all completed (DEV-35560). false
  //   is the way back, with no deploy: every chunk job runs alone and a reader waits out its half
  //   second, as before it. The worker's "Worker started" line says which (chunkSets).
  CHUNK_CONCURRENCY: z.coerce.number().int().min(1).max(16).default(1),
  EMBED_FILL_CONCURRENCY: z.coerce.number().int().min(1).max(16).default(1),
  CHUNK_SETS: z.stringbool().default(true),
  // The lowest confidence the brief and `onebrain recall` include (S-tier memory, D5).
  RECALL_MIN_CONFIDENCE: z.coerce.number().min(0).max(1).default(0.6),
  // true: a search and a recall look for their words and their meaning at the same time, the meaning in
  // a transaction of its own, while transactions hold at most 4 of the API's database connections, its
  // own among them
  // (nearestBeside in packages/domain/src/search/search.ts, DEV-38814, DEV-35179). false is the way
  // back, with no new code: one after the other in one transaction, as before. It finds the same either
  // way. The API's alone.
  SEARCH_SIDE_BY_SIDE: z.stringbool().default(true),
  // How many worker threads redact a long text (over 50,000 characters) at once, in the API and
  // in the worker each (packages/domain/src/redaction/async.ts); more texts wait for a thread.
  // Each thread holds its own copies of its text: up to about 175 MB at its peak for an 8 MB
  // session, so the setting caps the memory a burst of uploads takes. 2 is the default.
  REDACTION_WORKERS: z.coerce.number().int().min(1).max(8).default(2),
  // The hours of each day, in UTC, in which the recompress job starts no batch, as "03:20-04:40": while
  // a nightly dump or another long snapshot is open, vacuum reclaims nothing the job leaves dead. Name
  // the hours of your own; `none` for no such hours.
  RECOMPRESS_QUIET_UTC: z
    .string()
    .regex(/^(?:none|(?:[01]\d|2[0-3]):[0-5]\d-(?:[01]\d|2[0-3]):[0-5]\d)$/)
    .default('03:20-04:40'),
  // What starts a job in the worker (apps/worker/src/pickup.ts). notify: its insert wakes a reader, and
  // one statement every half second finds the jobs that are due. poll: every reader looks by itself
  // every half second or two and no insert sends a NOTIFY, as before DEV-35560. The worker's alone.
  JOB_PICKUP: z.enum(['notify', 'poll']).default('notify'),
  // Writes and searches a minute for each agent key, and for a person through MCP (AMEM-102). 0
  // turns a limit off. An operator raises them for a bulk job run with an agent key.
  RATE_LIMIT_WRITES_PER_MINUTE: z.coerce.number().int().min(0).max(6000).default(60),
  RATE_LIMIT_SEARCHES_PER_MINUTE: z.coerce.number().int().min(0).max(6000).default(120),
  // Requests a minute to each of the web app's session routes that start or continue a session, and
  // to the admin page, from one client address (CF-Connecting-IP behind Cloudflare). A page load
  // asks once; a team behind one address shares it. 0 turns it off.
  RATE_LIMIT_SESSION_PER_MINUTE: z.coerce.number().int().min(0).max(6000).default(60),
  // Requests under /v1 and /mcp the API runs at once (DEV-17150). The rest wait up to 5 s for one
  // to finish, then answer 503 busy with Retry-After; one whose client left runs nothing. The
  // API's pool has 10 connections, so 16 keeps it busy with a short line behind it.
  API_MAX_IN_FLIGHT: z.coerce.number().int().min(1).max(1000).default(16),
  // Bytes of request bodies over 1 MiB the API holds while they arrive, before sign-in, every byte
  // counted (DEV-17724): a body that would not fit answers 503 busy before it is read, and one that
  // outgrows the room left answers it then. One client (an IPv4 address, an IPv6 /56) holds at
  // most 64 MiB of it, and a body of 1 MiB or less counts for nothing, so it is never refused for
  // want of room (apps/api/src/gate.ts). At least 16 MiB, the largest body, so an idle API takes
  // any upload.
  API_MAX_BODY_BYTES_IN_FLIGHT: z.coerce
    .number()
    .int()
    .min(16 * 1024 * 1024)
    .default(512 * 1024 * 1024),
  // Milliseconds the API gives the requests in flight to be answered when it is told to stop, as
  // every deploy does (DEV-35560). It takes no new request meanwhile, so one that outlasts it adds
  // that long to the time with no API. The API then closes its pools, which still answers a write
  // that ends meanwhile, and exits, which cuts the rest. 0 is the stop from before: nothing is
  // waited for, and what is in flight is cut when the API exits (apps/api/src/drain.ts). At most
  // 4000: the API has to be gone 10 seconds after the signal, and closing its pools can take 5.
  API_DRAIN_MS: z.coerce.number().int().min(0).max(4000).default(4000),
  // Milliseconds the worker's /embed have to answer what they hold when the worker is
  // told to stop, once its jobs have ended: until then they answer, so search keeps its vectors
  // while a job ends (DEV-35560). 0 is the stop from before: they close first, and a search of
  // those up to 34 seconds runs on full text (apps/worker/src/stop.ts). At most 500.
  WORKER_EMBED_DRAIN_MS: z.coerce.number().int().min(0).max(500).default(500),
  // The largest file body stored, in UTF-8 bytes as sent, before redaction (AMEM-102).
  FILE_MAX_BYTES: z.coerce.number().int().min(1000).max(8_000_000).default(1_000_000),
  // The largest session or upload POST sources stores, in UTF-8 bytes as sent, before redaction.
  // The loop sends every byte of a source to the model (hardening 17).
  SOURCE_MAX_BYTES: z.coerce.number().int().min(1000).max(8_000_000).default(8_000_000),
  // Originals (web Stage 3): the bytes of uploaded PDF, Word, Excel and board files, sealed, as
  // files under this directory. Unset, missing or not writable: the API and the worker start
  // without a store and the originals routes answer 404 (openOriginals, local-file-store.ts).
  ORIGINALS_DIR: z.string().min(1).optional(),
  // The largest original stored, in bytes as uploaded. The API's body limit is 16 MB.
  ORIGINAL_MAX_BYTES: z.coerce.number().int().min(1000).max(15_000_000).default(15_000_000),
  // The originals one workspace may hold, in bytes as uploaded.
  ORIGINALS_WORKSPACE_MAX_BYTES: z.coerce.number().int().min(0).default(2_000_000_000),
  // The free space the volume keeps: Postgres lives on it too. 0 turns the floor off.
  ORIGINALS_MIN_FREE_BYTES: z.coerce.number().int().min(0).default(5_000_000_000),
  // The originals sweep's operator allowance, the worker's alone: a run refused as too_many
  // deletes up to this many orphans. Set for one night to the refusal's `orphans` once a purge or
  // a workspace delete explains them. Unset: 20.
  ORIGINALS_SWEEP_ALLOW: z.coerce.number().int().min(0).optional(),
  // The macOS app. The operator's Deepgram key: the API asks Deepgram for short-lived tokens with it.
  // Never logged, never sent to a client. Unset: this server hands out no transcription tokens.
  DEEPGRAM_API_KEY: z.string().min(1).optional(),
  // Where the token is asked for, and what its listenUrl is built on. Tests point it at a local
  // fake; a server leaves it unset.
  DEEPGRAM_URL: z.url().default('https://api.deepgram.com'),
  // The coding agents (packages/domain/src/coding-agents), for one workspace of this server: the
  // address their own server takes calls at, the key it knows this one by, and the workspace's id. Not
  // its slug, which another workspace can get once this one is deleted.
  // The API's alone. All three or none, and with none there are no such tools and no such routes.
  // Never logged, never sent to a client.
  CODING_AGENTS_URL: z.string().min(1).optional(),
  CODING_AGENTS_KEY: z.string().min(1).optional(),
  CODING_AGENTS_WORKSPACE: z.uuid("Give the workspace's id, not its slug").optional(),
  // The hosts a link of their own may be on in an MCP tool's answer, beside LINK_ALLOWLIST: their
  // share servers. A pull request's is on GitHub, which needs no line here (mcp/agent-tools.ts).
  CODING_AGENTS_LINKS: list,
  // The folder the API serves under /downloads/: the Mac app's update feed, read by
  // apps/api/src/downloads.ts. Unset: nothing is served there.
  DOWNLOADS_DIR: z.string().min(1).optional(),
  // Where originals and transcripts are kept: local (ORIGINALS_DIR, TRANSCRIPTS_DIR) or one bucket
  // or container of azure, s3 or gcs. A cloud store's adapter is loaded only when it is chosen
  // (stores.ts), and loadEnv stops a store chosen without its settings.
  FILE_STORE: z.enum(['local', 'azure', 's3', 'gcs']).default('local'),
  // What wraps each workspace's data key: local (ONEBRAIN_KEK_FILE) or a cloud key service.
  KEY_STORE: z.enum(['local', 'azure', 'aws', 'gcp']).default('local'),
  // FILE_STORE=azure. Sign-in: the VM's managed identity, or AZURE_TENANT_ID, AZURE_CLIENT_ID and
  // AZURE_CLIENT_SECRET, which @azure/identity reads itself. ENDPOINT and KEY are for an emulator:
  // its address, and the account's shared key (a secret: never logged).
  AZURE_STORAGE_ACCOUNT: z.string().min(1).optional(),
  AZURE_STORAGE_CONTAINER: z.string().min(1).default('onebrain'),
  AZURE_STORAGE_ENDPOINT: z.url().optional(),
  AZURE_STORAGE_KEY: z.string().min(1).optional(),
  // A container (or bucket, below) of its own for the audit anchors, where a write-once rule can
  // be on. Unset: anchors/ in the main one.
  AZURE_STORAGE_ANCHORS_CONTAINER: z.string().min(1).optional(),
  // FILE_STORE=s3. ENDPOINT and FORCE_PATH_STYLE are for an S3-compatible store.
  S3_BUCKET: z.string().min(1).optional(),
  S3_REGION: z.string().min(1).optional(),
  S3_ENDPOINT: z.url().optional(),
  S3_FORCE_PATH_STYLE: z.stringbool().default(false),
  S3_ANCHORS_BUCKET: z.string().min(1).optional(),
  // FILE_STORE=gcs. ENDPOINT is for an emulator.
  GCS_BUCKET: z.string().min(1).optional(),
  GCS_ENDPOINT: z.url().optional(),
  GCS_ANCHORS_BUCKET: z.string().min(1).optional(),
  // KEY_STORE=azure: the key's full identifier, version included.
  AZURE_KEY_VAULT_KEY_ID: z.url().optional(),
  // KEY_STORE=aws: the key's ARN, and for an emulator the KMS address.
  AWS_KMS_KEY_ARN: z.string().min(1).optional(),
  AWS_KMS_ENDPOINT: z.url().optional(),
  // KEY_STORE=gcp: the crypto key's full resource name.
  GCP_KMS_KEY_NAME: z.string().min(1).optional(),
  // Set: every workspace key is also stored encrypted to this public key, a way back that does
  // not need the key store. Its private half is kept offline.
  KEY_RECOVERY_PUBLIC_KEY: rsaPublicKey.optional(),
  // FILE_STORE=local: the directory session bodies are written to, sealed. Unset, missing or not
  // writable: bodies stay in source_items.content_enc, as before.
  TRANSCRIPTS_DIR: z.string().min(1).optional(),
  // on: summaries are written and transcripts removed at each workspace's keep time. Off by default.
  TRANSCRIPT_RETENTION: z.enum(['on', 'off']).default('off'),
  // The transcripts sweep's operator allowance, the worker's alone, as ORIGINALS_SWEEP_ALLOW is
  // the originals sweep's. Unset: 20.
  TRANSCRIPTS_SWEEP_ALLOW: z.coerce.number().int().min(0).optional(),
});

export type Env = Omit<z.infer<typeof envSchema>, PasswordKey> & Record<PasswordKey, string>;

// The settings each cloud store cannot run without (loadEnv checks them).
const STORE_NEEDS: Record<
  'FILE_STORE' | 'KEY_STORE',
  Record<string, (keyof z.infer<typeof envSchema>)[]>
> = {
  FILE_STORE: {
    azure: ['AZURE_STORAGE_ACCOUNT'],
    s3: ['S3_BUCKET', 'S3_REGION'],
    gcs: ['GCS_BUCKET'],
  },
  KEY_STORE: {
    azure: ['AZURE_KEY_VAULT_KEY_ID'],
    aws: ['AWS_KMS_KEY_ARN'],
    gcp: ['GCP_KMS_KEY_NAME'],
  },
};

/**
 * The address of the pages people sign in to, with no slash at its end: PAGES_URL, else PUBLIC_URL.
 * For the API, MCP and OAuth, and for the links that carry a secret, the address is PUBLIC_URL.
 */
export const pagesUrl = (env: Pick<Env, 'PUBLIC_URL' | 'PAGES_URL'>): string =>
  env.PAGES_URL ? new URL(env.PAGES_URL).origin : env.PUBLIC_URL.replace(/(?<!\/)\/+$/, '');

/** Throws unless the coding agents' settings are all there or all missing. It names no value. */
function checkCodingAgents(env: z.infer<typeof envSchema>): void {
  const { CODING_AGENTS_URL, CODING_AGENTS_KEY, CODING_AGENTS_WORKSPACE } = env;
  const all = Object.entries({ CODING_AGENTS_URL, CODING_AGENTS_KEY, CODING_AGENTS_WORKSPACE });
  const missing = all.filter(([, value]) => value === undefined).map(([name]) => name);
  if (missing.length > 0 && missing.length < all.length) {
    throw new Error(
      `Invalid environment:\nThe coding agents need all three settings or none. Not set: ${missing.join(', ')}`,
    );
  }
  if (CODING_AGENTS_URL === undefined) return;
  // The key goes with every call, so it leaves this machine over https alone.
  const problem =
    endpointProblem(CODING_AGENTS_URL, true) ??
    (new URL(CODING_AGENTS_URL).protocol === 'https:' ||
    LOCAL_HOSTS.has(new URL(CODING_AGENTS_URL).hostname)
      ? null
      : 'The endpoint must use https');
  if (problem) throw new Error(`Invalid environment:\nCODING_AGENTS_URL: ${problem}`);
}

/** Every setting of the API and the worker. An empty value counts as unset. */
export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const set = Object.fromEntries(Object.entries(source).filter(([, value]) => value !== ''));
  const result = envSchema.safeParse(set);
  if (!result.success) {
    throw new Error(`Invalid environment:\n${z.prettifyError(result.error)}`);
  }
  const env = result.data;
  if (env.EMBEDDINGS === 'remote' && !env.EMBEDDINGS_REMOTE_URL) {
    throw new Error('Invalid environment:\nEMBEDDINGS=remote needs EMBEDDINGS_REMOTE_URL');
  }
  // Every endpoint the operator allows passes the save path's check, or nothing starts: workspace
  // admins see the list. The message names the host and the reason, never a user or password.
  const allowed = {
    EMBEDDINGS_ALLOWED_ENDPOINTS: env.EMBEDDINGS_ALLOWED_ENDPOINTS,
    EMBEDDINGS_REMOTE_URL: env.EMBEDDINGS_REMOTE_URL ? [env.EMBEDDINGS_REMOTE_URL] : [],
  };
  for (const [key, endpoints] of Object.entries(allowed)) {
    for (const endpoint of endpoints) {
      const problem = endpointProblem(endpoint, env.EMBEDDINGS_ALLOW_PRIVATE);
      if (problem) {
        const host = new URL(endpoint).hostname;
        throw new Error(`Invalid environment:\n${key} names an endpoint on ${host}: ${problem}`);
      }
    }
  }
  // The model endpoints pass the same URL check, or nothing starts. A message names the entry and
  // the field, and of a URL only its host: never a header, a body field or a key.
  const names = new Set<string>();
  for (const endpoint of env.MODEL_ENDPOINTS) {
    const where = `MODEL_ENDPOINTS entry "${endpoint.name}"`;
    if (names.has(endpoint.name)) {
      throw new Error(`Invalid environment:\n${where} is listed twice`);
    }
    names.add(endpoint.name);
    const problem = endpointProblem(endpoint.url, env.MODEL_ALLOW_PRIVATE);
    if (problem) {
      const host = new URL(endpoint.url).hostname;
      throw new Error(
        `Invalid environment:\n${where}, field url, names an endpoint on ${host}: ${problem}`,
      );
    }
    if (Object.keys(endpoint.headers ?? {}).some((header) => KEY_HEADER.test(header))) {
      throw new Error(
        `Invalid environment:\n${where}, field headers, must not hold a key: name the variable that holds it in keyEnv`,
      );
    }
  }
  for (const setting of ['MODEL_DEFAULT', 'MODEL_ACCESS_RULES'] as const) {
    env[setting].forEach((name, index) => {
      if (!names.has(name)) {
        throw new Error(
          `Invalid environment:\n${setting} entry ${index + 1} is not the name of an entry in MODEL_ENDPOINTS`,
        );
      }
    });
  }
  for (const [kind, name] of Object.entries(env.MODEL_BY_KIND)) {
    if (!names.has(name)) {
      throw new Error(
        `Invalid environment:\nMODEL_BY_KIND entry for "${kind}" is not the name of an entry in MODEL_ENDPOINTS`,
      );
    }
  }
  if (env.MODEL_ACCESS_QUICK !== undefined && !names.has(env.MODEL_ACCESS_QUICK)) {
    throw new Error(
      'Invalid environment:\nMODEL_ACCESS_QUICK is not the name of an entry in MODEL_ENDPOINTS',
    );
  }
  // Without an issuer the server signs people in itself, and takes no token of any issuer.
  if (env.OIDC_PREVIOUS_ISSUER !== undefined && env.OIDC_ISSUER === undefined) {
    throw new Error('Invalid environment:\nOIDC_PREVIOUS_ISSUER needs OIDC_ISSUER');
  }
  // A cloud store chosen without its settings stops the start. The message names the setting,
  // never a value.
  for (const choice of ['FILE_STORE', 'KEY_STORE'] as const) {
    const missing = (STORE_NEEDS[choice][env[choice]] ?? []).find((key) => env[key] === undefined);
    if (missing) {
      throw new Error(
        `Invalid environment:\n${missing} must be set when ${choice} is ${env[choice]}`,
      );
    }
  }
  // Two settings that name the same place would let one job delete or misread the other's objects:
  // on local files both stores use the same key layout, so the originals sweep would delete every
  // session body as an orphan. The bucket checks hold whatever FILE_STORE is.
  checkCodingAgents(env);
  const clashes = [
    env.TRANSCRIPTS_DIR !== undefined &&
      env.ORIGINALS_DIR !== undefined &&
      resolve(env.TRANSCRIPTS_DIR) === resolve(env.ORIGINALS_DIR) &&
      'TRANSCRIPTS_DIR must not be ORIGINALS_DIR',
    env.AZURE_STORAGE_ANCHORS_CONTAINER !== undefined &&
      env.AZURE_STORAGE_ANCHORS_CONTAINER === env.AZURE_STORAGE_CONTAINER &&
      'AZURE_STORAGE_ANCHORS_CONTAINER must not be AZURE_STORAGE_CONTAINER',
    env.S3_ANCHORS_BUCKET !== undefined &&
      env.S3_ANCHORS_BUCKET === env.S3_BUCKET &&
      'S3_ANCHORS_BUCKET must not be S3_BUCKET',
    env.GCS_ANCHORS_BUCKET !== undefined &&
      env.GCS_ANCHORS_BUCKET === env.GCS_BUCKET &&
      'GCS_ANCHORS_BUCKET must not be GCS_BUCKET',
  ].filter((line) => typeof line === 'string');
  if (clashes.length > 0) {
    throw new Error(`Invalid environment:\n${clashes.join('\n')}`);
  }
  // Only the admin connection (the migrate step, the bootstrap command) uses the role passwords,
  // so only it demands them: the API and the worker start on a server without them.
  let passwords: Record<PasswordKey, string>;
  try {
    passwords = rolePasswords([env.DATABASE_URL], env);
  } catch (error) {
    throw new Error(`Invalid environment:\n${(error as Error).message}`);
  }
  // Each by its name: with a spread, code scanning takes every setting for a password from here on.
  return {
    ...env,
    ONEBRAIN_APP_DB_PASSWORD: passwords.ONEBRAIN_APP_DB_PASSWORD,
    ONEBRAIN_WORKER_DB_PASSWORD: passwords.ONEBRAIN_WORKER_DB_PASSWORD,
    ONEBRAIN_LOOP_DB_PASSWORD: passwords.ONEBRAIN_LOOP_DB_PASSWORD,
  };
}

/**
 * Whether people sign in by invite link (packages/domain/src/identity/invites.ts): on a server that
 * names no OpenID Connect issuer. With one, the issuer signs people in and the links are off.
 */
export function builtInSignIn(env: Pick<Env, 'OIDC_ISSUER'>): boolean {
  return env.OIDC_ISSUER === undefined;
}

/** Whether a board may sign people in here: one is named, and no provider does it. */
export const boardSignIn = (env: Pick<Env, 'OIDC_ISSUER' | 'BOARD_URL'>): boolean =>
  builtInSignIn(env) && env.BOARD_URL !== undefined;

/** A setting this process cannot run without. */
export function requireSetting<K extends keyof Env>(env: Env, key: K): NonNullable<Env[K]> {
  const value = env[key];
  if (value === undefined || value === null) {
    throw new Error(`${key} is not set`);
  }
  return value as NonNullable<Env[K]>;
}

/**
 * The shared secret between the API and the worker's POST /embed, or undefined. Throws in
 * production without one, so neither process starts there with an open /embed. Never log it.
 */
export function embedToken(env: Pick<Env, 'NODE_ENV' | 'WORKER_EMBED_TOKEN'>): string | undefined {
  if (env.NODE_ENV === 'production' && !env.WORKER_EMBED_TOKEN) {
    throw new Error('WORKER_EMBED_TOKEN must be set in production');
  }
  return env.WORKER_EMBED_TOKEN;
}
