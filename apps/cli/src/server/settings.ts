import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { type ParseArgsOptionsConfig, parseEnv } from 'node:util';
import { CliError, type Io } from '../client.ts';
import type { Endpoint } from './model.ts';
import type { BackupTarget, ModelChoice, ServerSettings } from './templates.ts';

// What `onebrain server up` is told, by flag, by answer or by an earlier run. No flag takes a key
// itself: everyone on the machine can read a running command's arguments.

export const SETTINGS_FILE = 'settings.json';

type S3 = Extract<BackupTarget, { kind: 's3' }>;
/** What a run leaves for the next one, in SETTINGS_FILE. It holds no secret. */
export type Saved = Omit<ServerSettings, 'backup' | 'model' | 'embeddings'> & {
  backup: Extract<BackupTarget, { kind: 'folder' }> | Omit<S3, 'keyId' | 'secret'>;
  model: ModelChoice | null;
  /** The hosted model that embeds. Left out: the worker's own does. */
  embeddings?: { url: string; model: string };
  email: string;
  team: string;
  workspace: string;
  /** The first admin's id, once the team is made. */
  admin?: string;
  /**
   * The monthly cap in cents, once it is set. `chosen`: by a person. Another one is worked out again
   * from the number of people, each time this command runs with a model.
   */
  cap?: { cents: number; chosen: boolean };
  /**
   * When each restore began a line of its own in the stream of changes, in milliseconds, and when
   * `restore --back` took one up again, or left one for the line before it. With it a restore finds
   * the line that a moment is on: the backups do not say.
   */
  lines?: { line: number; since: number }[];
  /**
   * The optional orchestration part. `owner`: the login on the tailnet it acts for. `at`: this
   * machine's name there, once the part was put on it.
   */
  orchestration?: { owner: string; image?: string; at?: string };
  /** A run came to its end: the admin has had their links. */
  ready?: boolean;
};

export type Ask = (question: string, options?: { secret?: boolean }) => Promise<string>;

export const FLAGS = {
  dir: { type: 'string' },
  domain: { type: 'string' },
  port: { type: 'string' },
  email: { type: 'string' },
  team: { type: 'string' },
  backup: { type: 'string' },
  's3-endpoint': { type: 'string' },
  's3-region': { type: 'string' },
  's3-key-id': { type: 'string' },
  's3-secret': { type: 'string' },
  model: { type: 'string' },
  'model-name': { type: 'string' },
  'model-price': { type: 'string' },
  'model-key': { type: 'string' },
  cap: { type: 'string' },
  embeddings: { type: 'string' },
  'embeddings-model': { type: 'string' },
  'embeddings-key': { type: 'string' },
  'recovery-key-file': { type: 'string' },
  version: { type: 'string' },
  'server-image': { type: 'string' },
  'postgres-image': { type: 'string' },
  with: { type: 'string' },
  without: { type: 'string' },
  owner: { type: 'string' },
  'orchestration-image': { type: 'string' },
} as const satisfies ParseArgsOptionsConfig;
export type Flags = { [name in keyof typeof FLAGS]?: string | undefined };

/** What this run does: the settings to save, the secrets a person gave, and what they asked for. */
export type Plan = {
  saved: Saved;
  /** With the keys, for renderServer. */
  settings: ServerSettings;
  /** Files whose secret a flag replaces. */
  replaces: string[];
  capCents: number | null;
  /** Learning goes on: a model came with this run. */
  learn: boolean;
  /** The backup goes to another place than before: a folder is this run's to make. */
  newBackup: boolean;
};

/** The settings of the server in `dir`, or null when there is none yet. */
export function readSettings(dir: string): Saved | null {
  const file = join(dir, SETTINGS_FILE);
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as Saved;
  } catch {
    throw new CliError(`${file} is damaged. Put back a good copy.`);
  }
}

/** The version of this CLI, which is the version of the server it installs. */
const cliVersion = () =>
  (
    JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as {
      version: string;
    }
  ).version;

const usageError = (message: string) => new CliError(message, 2);

/**
 * The models a name stands for. Prices are USD per million tokens, and the monthly cap counts by
 * them. melious and anthropic are the README's tested recipes. openai (read 2026-12-25) refuses
 * max_tokens, so it gets the most any call asks for; its input is priced as a cache write, which
 * is what OpenAI bills for a prompt it stores by itself.
 */
const MODELS: Record<string, Endpoint> = {
  melious: {
    name: 'melious',
    url: 'https://api.melious.ai/v1',
    shape: 'openai',
    model: 'deepseek-v4-flash-0731',
    keyEnv: 'MELIOUS_API_KEY',
    body: { reasoning_effort: 'none' },
    batch: 'none',
    prices: { input: 0.11, cachedInput: 0.022, output: 0.275 },
  },
  anthropic: {
    name: 'anthropic',
    url: 'https://api.anthropic.com/v1',
    shape: 'anthropic',
    model: 'claude-haiku-5-5',
    keyEnv: 'ANTHROPIC_API_KEY',
    body: { thinking: { type: 'disabled' } },
    batch: 'anthropic',
    prices: { input: 0.1, cachedInput: 0.01, output: 0.5, batchFactor: 0.5 },
  },
  openai: {
    name: 'openai',
    url: 'https://api.openai.com/v1',
    shape: 'openai',
    model: 'gpt-6-luna',
    keyEnv: 'OPENAI_API_KEY',
    body: { reasoning_effort: 'none', max_tokens: null, max_completion_tokens: 4000 },
    batch: 'openai',
    prices: { input: 0.125, cachedInput: 0.01, output: 0.5, batchFactor: 0.5 },
  },
};

/**
 * The models that check which access rules cover a memory, for a provider where one was measured to
 * keep them (README, "Access rules quality"; the entries are those of deploy/README.md, section 11).
 * For any other that check goes to the model above.
 */
const RULE_MODELS: Record<string, Endpoint[]> = {
  melious: [
    {
      name: 'melious-rules',
      url: 'https://api.melious.ai/v1',
      shape: 'openai',
      model: 'deepseek-v4.1-flash-1214',
      keyEnv: 'MELIOUS_API_KEY',
      body: { reasoning_effort: 'high', max_tokens: 32_000 },
      timeoutMs: 240_000,
      batch: 'none',
      prices: { input: 0.321, cachedInput: 0.032, output: 1.283 },
    },
    {
      name: 'melious-rules-2',
      url: 'https://api.melious.ai/v1',
      shape: 'openai',
      model: 'glm-5.4',
      keyEnv: 'MELIOUS_API_KEY',
      body: { reasoning_effort: 'high', max_tokens: 32_000 },
      timeoutMs: 240_000,
      batch: 'none',
      prices: { input: 1.39, cachedInput: 0.235, output: 3.743 },
    },
  ],
};

/** Hosted models for search by meaning. melious is tested in the README; both answer 1,024 numbers. */
const EMBEDDERS: Record<string, { url: string; model: string }> = {
  openai: { url: 'https://api.openai.com/v1', model: 'text-embedding-3-small' },
  melious: { url: 'https://api.melious.ai/v1', model: 'qwen3-embedding-8b' },
};
/** Whether a hosted model embeds after a run with these flags: such a server needs less memory. */
export const embedsElsewhere = (flags: Flags, old: Saved | null) =>
  flags.embeddings === undefined ? old?.embeddings !== undefined : flags.embeddings !== 'local';

/**
 * The words the server refuses as a workspace's slug. A test holds them to the server's own list: a
 * name it refuses would stop the first run after everything was pulled and made.
 */
export const RESERVED_SLUGS = [
  'signin',
  'signup',
  'invite',
  'auth',
  'not-invited',
  'onboarding',
  'desktop',
  'v1',
  'mcp',
  'assets',
  'healthz',
  'api',
  'static',
  'downloads',
  'admin',
];

/** The team's name as it stands in addresses: always one the server takes. */
export const slugOf = (team: string) => {
  const slug = team
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 50)
    .replace(/-+$/, '');
  if (RESERVED_SLUGS.includes(slug)) return `${slug}-team`;
  return slug.length > 1 ? slug : `team${slug && `-${slug}`}`;
};

/** Dollars a month as whole cents. */
export function readCap(value: string | undefined): number | null {
  if (value === undefined) return null;
  const [, dollars = '', cents = ''] = /^(\d{1,6})(?:\.(\d{1,2}))?$/.exec(value) ?? [];
  const total = Number(dollars) * 100 + Number(cents.padEnd(2, '0'));
  if (!dollars || total > 10_000_000) {
    throw usageError('--cap is dollars a month, from 0 to 100000, like 20 or 7.50.');
  }
  return total;
}

/** A secret from the file a flag names, or with - from standard input. */
export async function readSecret(flag: string, from: string, io: Io): Promise<string> {
  let text: string | null;
  try {
    text = from === '-' ? await io.readStdin() : readFileSync(resolve(io.cwd, from), 'utf8');
  } catch {
    // Not what was given: it may be the key itself.
    throw usageError(
      `--${flag} takes a file that holds the key, or - for standard input, and there is no such file. A key typed on a command line can be read by others on this machine: if you did that, replace it.`,
    );
  }
  const secret = (text ?? '').trim();
  if (!secret) throw usageError(`--${flag}: the key is empty.`);
  return secret;
}

/** A flag's value, else what the person answers, else an error that names the flag. */
async function need(flag: string, value: string | undefined, ask: Ask | null, question: string) {
  const given = (value ?? (await ask?.(question)) ?? '').trim();
  if (!given) throw usageError(`Give --${flag}.`);
  return given;
}

/** The value of one variable in an env file of the folder, or '' when it has none. */
function held(dir: string, file: string, name: string): string {
  const path = join(dir, file);
  return existsSync(path) ? (parseEnv(readFileSync(path, 'utf8'))[name] ?? '') : '';
}

async function readModel(flags: Flags, ask: Ask | null, given: string) {
  const preset = Object.hasOwn(MODELS, given) ? MODELS[given] : undefined;
  if (preset) return preset;
  if (!/^https?:\/\//.test(given)) {
    throw usageError(`--model is ${Object.keys(MODELS).join(', ')} or the https URL of another.`);
  }
  const model = await need('model-name', flags['model-name'], ask, 'The name of the model there:');
  // Without its price a model would cost nothing by our count, and the cap would never stop it.
  const price = await need(
    'model-price',
    flags['model-price'],
    ask,
    'Its price in dollars per million tokens, input/output, like 0.10/0.40:',
  );
  const [, input, output] = /^(\d+(?:\.\d+)?)\/(\d+(?:\.\d+)?)$/.exec(price) ?? [];
  if (!input || !output) {
    throw usageError('--model-price is dollars per million tokens, input/output, like 0.10/0.40.');
  }
  return {
    name: 'own',
    url: given,
    shape: 'openai',
    model,
    keyEnv: 'MODEL_KEY',
    batch: 'none',
    prices: { input: Number(input), cachedInput: Number(input), output: Number(output) },
  };
}

/** What makes the vectors for search by meaning: the worker's own model, unless a flag names another. */
async function readEmbeddings(
  dir: string,
  old: Saved | null,
  flags: Flags,
  io: Io,
  ask: Ask | null,
): Promise<ServerSettings['embeddings']> {
  const given = flags.embeddings;
  if (!embedsElsewhere(flags, old)) {
    if (flags['embeddings-key'] !== undefined || flags['embeddings-model'] !== undefined) {
      throw usageError('--embeddings-key and --embeddings-model need --embeddings.');
    }
    return 'local';
  }
  const preset = given !== undefined && Object.hasOwn(EMBEDDERS, given) ? EMBEDDERS[given] : null;
  if (given !== undefined && !preset && !/^https:\/\//.test(given)) {
    throw usageError(
      `--embeddings is local, ${Object.keys(EMBEDDERS).join(', ')} or the https URL of another.`,
    );
  }
  const known = given === undefined ? old?.embeddings : preset;
  const model =
    flags['embeddings-model'] ??
    known?.model ??
    (await need('embeddings-model', undefined, ask, 'The name of the embedding model there:'));
  const url = known?.url ?? (given as string);
  // A key goes to no endpoint it was not given for.
  const kept = url === old?.embeddings?.url && held(dir, 'embeddings.env', 'EMBEDDINGS_REMOTE_KEY');
  const key = flags['embeddings-key']
    ? await readSecret('embeddings-key', flags['embeddings-key'], io)
    : kept ||
      (await ask?.('The key for the embedding model (not shown):', { secret: true }))?.trim();
  if (!key) throw usageError('Give --embeddings-key <file>, or - for standard input.');
  return { url, model, key };
}

/** `env` is where AWS_* count: a run that names no bucket leaves them, they may be for another. */
export async function readS3(
  bucket: string,
  flags: Pick<Flags, 's3-endpoint' | 's3-region' | 's3-key-id' | 's3-secret'>,
  io: Io,
  ask: Ask | null,
  old: S3 | null,
  env: Io['env'],
): Promise<S3> {
  if (!flags['s3-key-id'] && !flags['s3-secret'] && env.AWS_SESSION_TOKEN) {
    throw usageError(
      'The AWS_* keys here are temporary (AWS_SESSION_TOKEN), and backups would stop when they end. Give lasting ones: --s3-key-id and --s3-secret <file>.',
    );
  }
  const region = await need(
    's3-region',
    flags['s3-region'] ?? env.AWS_REGION ?? env.AWS_DEFAULT_REGION ?? old?.region,
    ask,
    "The bucket's region:",
  );
  const endpoint =
    flags['s3-endpoint'] ??
    env.AWS_ENDPOINT_URL_S3 ??
    env.AWS_ENDPOINT_URL ??
    old?.endpoint ??
    `s3.${region}.amazonaws.com`;
  const keyId = await need(
    's3-key-id',
    flags['s3-key-id'] ?? env.AWS_ACCESS_KEY_ID ?? old?.keyId,
    ask,
    "The bucket's access key id:",
  );
  const secret = flags['s3-secret']
    ? await readSecret('s3-secret', flags['s3-secret'], io)
    : (env.AWS_SECRET_ACCESS_KEY ??
      old?.secret ??
      (await ask?.("The bucket's secret key (not shown):", { secret: true })));
  if (!secret) throw usageError('Give --s3-secret <file>, or - for standard input.');
  // Every store but Amazon's own takes the bucket in the path; not all take it in the host name.
  const pathStyle = !/(^|\.)amazonaws\.com(\.cn)?\/?$/.test(endpoint);
  return { kind: 's3', endpoint, bucket, region, keyId, secret, pathStyle };
}

/** The saved backup with its keys, as the folder holds them. */
const savedBackup = (dir: string, { backup }: Saved): BackupTarget =>
  backup.kind === 'folder'
    ? backup
    : {
        ...backup,
        keyId: held(dir, 's3.env', 'PGBACKREST_REPO1_S3_KEY'),
        secret: held(dir, 's3.env', 'PGBACKREST_REPO1_S3_KEY_SECRET'),
      };

/** A backup as SETTINGS_FILE holds it: without the bucket's keys. */
export function openPart(backup: BackupTarget): Saved['backup'] {
  if (backup.kind === 'folder') return backup;
  const { keyId: _, secret: __, ...open } = backup;
  return open;
}

/** The optional part after a run with these flags. `--without` leaves it in: `up` takes it off first. */
function readOrchestration(flags: Flags, old: Saved | null, email: string) {
  const { with: add, without: drop, 'orchestration-image': image } = flags;
  if ([add, drop].some((name) => name !== undefined && name !== 'orchestration')) {
    throw usageError('--with and --without take one word: orchestration.');
  }
  if (add && drop) throw usageError('Give --with or --without, not both.');
  const before = old?.orchestration;
  if (drop || !(add || before)) {
    if (flags.owner === undefined && image === undefined) return before;
    throw usageError('--owner and --orchestration-image need --with orchestration.');
  }
  // Of the machine's own registry, as the server's images: a new version needs a new name.
  if (flags.version && before?.image && !image) throw usageError('Give --orchestration-image too.');
  // An owner that nobody named is the first admin, whose email can change until the team is made.
  const named = flags.owner ?? (before?.owner === old?.email ? undefined : before?.owner);
  const owner = (named ?? email).trim().toLowerCase();
  if (!/^[^\s@,]+@[^\s@,]+$/.test(owner)) {
    throw usageError('--owner is one login on your tailnet, like you@example.com.');
  }
  return { ...before, owner, ...(image ? { image } : {}) };
}

/**
 * The settings of this run: what the folder `dir` holds, changed only by what a flag says. On the
 * first run a person at a terminal is asked for the rest (`ask`), and without one the defaults
 * are: this machine only, backups in a folder beside the server's files, and no model.
 */
export async function makePlan(
  dir: string,
  old: Saved | null,
  flags: Flags,
  io: Io,
  terminal: Ask | null,
): Promise<Plan> {
  const ask = old ? null : terminal;
  const capCents = readCap(flags.cap);
  const secrets = [flags['model-key'], flags['s3-secret'], flags['embeddings-key']];
  if (secrets.filter((from) => from === '-').length > 1)
    throw usageError('Only one key can come from standard input.');

  const address = await need('email', flags.email ?? old?.email, ask, 'Your email, as its admin:');
  const email = address.toLowerCase();
  if (!/^[^\s@-][^\s@]*@[^\s@]+$/.test(email)) throw usageError('--email is not an email address.');
  const team = await need('team', flags.team ?? old?.team, ask, "Your team's name:");
  if (!/^[^\p{C}]{1,80}$/u.test(team)) throw usageError('--team is a name of 1 to 80 characters.');
  if (old?.admin && (email !== old.email || team !== old.team)) {
    throw usageError(
      `The team ${old.team} and its first admin ${old.email} are made already. Add people and change names on the admin page: npx @useonebrain/cli server link.`,
    );
  }

  const domain =
    flags.domain ??
    (old
      ? old.domain
      : ((await ask?.(
          'The domain that points at this machine, like brain.example.com (Enter: this machine only):',
        )) ?? ''));
  const port = flags.port === undefined ? (old?.port ?? 8787) : Number(flags.port);

  // The backup. A flag about it makes it new; anything else leaves it alone.
  const aboutS3 = (['s3-endpoint', 's3-region', 's3-key-id', 's3-secret'] as const).some(
    (name) => flags[name] !== undefined,
  );
  const where =
    flags.backup ??
    (await ask?.(`Where backups go, a folder or s3://bucket (Enter: ${join(dir, 'backups')}):`)) ??
    '';
  let backup: BackupTarget;
  const bucket = /^s3:\/\/([^/]*)\/?$/.exec(where)?.[1];
  const kept = old ? savedBackup(dir, old) : null;
  if (bucket !== undefined) {
    const same = kept?.kind === 's3' && kept.bucket === bucket ? kept : null;
    backup = await readS3(bucket, flags, io, ask, same, io.env);
  } else if (where) {
    if (where.startsWith('s3:')) throw usageError('--backup takes a whole bucket: s3://bucket.');
    const path = where.replace(/^~(?=\/)/, io.home);
    backup = { kind: 'folder', path: resolve(io.cwd, path) };
  } else if (kept?.kind === 's3' && aboutS3) {
    backup = await readS3(kept.bucket, flags, io, ask, kept, {});
  } else backup = kept ?? { kind: 'folder', path: join(dir, 'backups') };
  if (aboutS3 && backup.kind !== 's3') throw usageError('--s3-* flags need --backup s3://bucket.');

  // The model.
  const named =
    flags.model ??
    (await ask?.(
      'A model to learn from sessions: openai, anthropic, melious or an https URL (Enter: none):',
    )) ??
    '';
  let model: ServerSettings['model'] = old?.model ?? null;
  if (named) {
    const given = named.trim();
    const endpoint = await readModel(flags, ask, given);
    const rules = Object.hasOwn(RULE_MODELS, given) ? (RULE_MODELS[given] ?? []) : [];
    model = {
      endpoints: JSON.stringify([endpoint, ...rules]),
      defaultName: endpoint.name,
      accessRules: rules.map(({ name }) => name),
    };
  }
  if (!model && flags['model-key'] !== undefined) {
    throw usageError('--model-key needs --model: openai, anthropic, melious or an https URL.');
  }
  const keyEnv = model
    ? ((JSON.parse(model.endpoints) as Endpoint[])[0]?.keyEnv as string)
    : undefined;
  if (model && keyEnv) {
    const key = flags['model-key']
      ? await readSecret('model-key', flags['model-key'], io)
      : held(dir, 'model.env', keyEnv) ||
        (await ask?.('The key for it (not shown):', { secret: true }))?.trim();
    if (!key) throw usageError('Give --model-key <file>, or - for standard input.');
    model = { ...model, keys: { [keyEnv]: key } };
  }

  const embeddings = await readEmbeddings(dir, old, flags, io, ask);

  const images = flags['server-image'] || flags['postgres-image'];
  if (images && !(flags['server-image'] && flags['postgres-image'])) {
    throw usageError('Give both --server-image and --postgres-image.');
  }
  if (flags.version && old?.images && !images) {
    throw usageError(
      'This server runs images given by name: give the new ones with --server-image and --postgres-image.',
    );
  }
  const own = images
    ? { server: flags['server-image'] as string, postgres: flags['postgres-image'] as string }
    : old?.images;
  const shared = {
    version: flags.version ?? old?.version ?? cliVersion(),
    ...(own ? { images: own } : {}),
    ...(old?.data ? { data: old.data } : {}),
    domain: domain ? domain.trim() : null,
    port,
  };
  const open = openPart(backup);
  const orchestration = readOrchestration(flags, old, email);
  return {
    saved: {
      ...shared,
      backup: open,
      model: model && {
        endpoints: model.endpoints,
        defaultName: model.defaultName,
        accessRules: model.accessRules ?? [],
      },
      ...(embeddings === 'local'
        ? {}
        : { embeddings: { url: embeddings.url, model: embeddings.model } }),
      email,
      team,
      workspace: old?.workspace && team === old.team ? old.workspace : slugOf(team),
      ...(old?.admin ? { admin: old.admin } : {}),
      ...(old?.cap ? { cap: old.cap } : {}),
      ...(old?.lines ? { lines: old.lines } : {}),
      ...(orchestration ? { orchestration } : {}),
      ...(old?.ready ? { ready: true } : {}),
    },
    settings: { ...shared, backup, model, embeddings },
    replaces: [
      ...(named || flags['model-key'] ? ['model.env'] : []),
      ...(flags.backup || aboutS3 ? ['s3.env'] : []),
      ...(flags.embeddings || flags['embeddings-key'] ? ['embeddings.env'] : []),
    ],
    capCents,
    learn: model !== null && (named !== '' || !old?.cap),
    newBackup: !old || JSON.stringify(old.backup) !== JSON.stringify(open),
  };
}
