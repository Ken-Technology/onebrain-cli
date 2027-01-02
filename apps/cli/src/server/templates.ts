import { createHash } from 'node:crypto';
import { CliError } from '../client.ts';
import { publicUrl, readEndpoints } from './model.ts';
import { SECRETS_FILE, type ServerSecrets } from './secrets.ts';

// The files a self-hosted server runs from, as strings: the npm package holds only dist/. Nothing
// a person gave goes into a file before it matched a strict pattern (checked, and readEndpoints for
// the models), so no value can add a line, a service or a setting of its own.

/** Where backups go. The folder is a full path, kept for them alone: `prepare` gives it to Postgres. */
export type BackupTarget =
  | { kind: 'folder'; path: string }
  | {
      kind: 's3';
      endpoint: string;
      bucket: string;
      region: string;
      keyId: string;
      secret: string;
      pathStyle: boolean;
    };

/** Endpoints as JSON, the one learning runs on, and those that check the access rules, if any. */
export type ModelChoice = { endpoints: string; defaultName: string; accessRules?: string[] };

export type ServerSettings = {
  /** The image tag. */
  version: string;
  /** Full names, for tests and private registries. */
  images?: { server: string; postgres: string };
  /** The folder of the data in its volume, for a server that a restore made. */
  data?: string;
  /** What Docker has in all, in bytes, as this run found it. Without it Postgres gets the least. */
  memory?: number;
  /** Null: this machine only. A name on a tailnet: that tailnet only (onTailnet). */
  domain: string | null;
  /** On 127.0.0.1, unless the domain is one the world reaches. */
  port: number;
  backup: BackupTarget;
  /**
   * MODEL_ENDPOINTS, MODEL_DEFAULT and, when `accessRules` names any, MODEL_ACCESS_RULES; null: no
   * extraction. `keys` holds the value of each variable an endpoint's keyEnv names. One left out is
   * an empty line in model.env, for a person to fill in.
   */
  model: (ModelChoice & { keys?: Record<string, string> }) | null;
  /** The worker's own model, or an OpenAI-compatible endpoint: that needs far less memory. */
  embeddings: 'local' | { url: string; model: string; key: string };
};

/** Every file renderServer may return: the rest of a server's folder is none of ours. */
export const SERVER_FILES = [
  SECRETS_FILE,
  '.env',
  'keys.env',
  'postgres.env',
  'migrate.env',
  'api.env',
  'worker.env',
  'backup.env',
  's3.env',
  'model.env',
  'embeddings.env',
  'server.env',
  'pgbackrest.conf',
  'Caddyfile',
  'compose.yml',
];

/** Before 0.4.0 the images were private and had other names. A server or a backup of then asks for those. */
export const hasPrivateImages = (version: string) => /^0\.[0-3]\./.test(version);
export const imagesOf = ({ images, version }: Pick<ServerSettings, 'images' | 'version'>) => {
  const name = `ghcr.io/ken-technology/onebrain${hasPrivateImages(version) ? '' : '-server'}`;
  return images ?? { server: `${name}:${version}`, postgres: `${name}-postgres:${version}` };
};

type Files = Record<string, { content: string; secret: boolean }>;

/** What each service may take beside Postgres, in MB: the same on every machine. */
const LIMITS = { api: 512, backup: 256, caddy: 128, worker: { local: 2560, hosted: 768 } };

/**
 * What Postgres may take, in MB: all that the other services and 1 GB for the system leave, never more
 * than half of the machine, and 1 GB at least. The others need no more on a larger machine. Postgres
 * does: it answers from memory what it finds there, and the search index for over 300,000 memories
 * takes 0.7 to 2.2 GB to build beside what it holds (deploy/selfhost/onebrain-search-index). In steps of
 * 64 MB, as a machine shows a little more or less after an update, and a new number restarts Postgres.
 */
export function postgresMemory(machine: number | undefined, hosted: boolean): number {
  const all = (machine ?? 0) / 1024 ** 2;
  const { api, backup, caddy, worker } = LIMITS;
  const others = api + backup + caddy + worker[hosted ? 'hosted' : 'local'];
  return Math.max(1024, Math.floor(Math.min(all - others - 1024, all / 2) / 64) * 64);
}

// Caddy's own image, by version and digest: 2.11.9, for amd64 and arm64.
const CADDY =
  'caddy:2.11.9-alpine@sha256:003a97808e781aa9f7e75cc2f43d34d461099031faf5e20faefb9f61126836f0';
/** The Compose project of the server that this machine runs, and of a restore until it is finished. */
export const PROJECT = 'onebrain';
export const RESTORING = `${PROJECT}-restore`;
/** The volume of the database, and where it is in a container. */
export const DATA_VOLUME = `${PROJECT}_pgdata`;
export const PGVOLUME = '/var/lib/postgresql/data';
/** Where the Postgres image keeps a folder's backups. */
export const REPOSITORY = '/var/lib/pgbackrest';
/** Where in a bucket they are. */
export const BUCKET_PATH = '/onebrain';
/** How Postgres sends each piece of its stream of changes to the backup. */
const ARCHIVE = 'pgbackrest --stanza=onebrain archive-push %p';
const KEK_FILE = '/run/secrets/kek';
/** Where the backup service says how it goes, for the API to read. */
const STATUS = '/var/lib/onebrain-status';

const LABEL = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?';
const DOMAIN = new RegExp(`^(?=.{1,253}$)(?:${LABEL}\\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])$`);
const HOST = new RegExp(`^(?=.{1,253}$)(?:${LABEL}\\.)*${LABEL}(?::[0-9]{1,5})?$`);
const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]{1,60})?$/;
// [registry[:port]/]path, then a tag, a digest or both. Never a name alone: Docker reads it as latest.
const IMAGE =
  /^(?:[a-z0-9.-]+(?::\d{1,5})?\/)?[a-z0-9._-]+(?:\/[a-z0-9._-]+)*(?::(?!latest\b)\w[\w.-]{0,127}(?:@sha256:[0-9a-f]{64})?|@sha256:[0-9a-f]{64})$/;
const DATA = /^(?:pgdata|restored-\w+)$/;
const FOLDER = /^(?!.*\/\.\.?(?:\/|$))(?:\/[A-Za-z0-9._-]+)+$/;
const BUCKET = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
const REGION = /^[A-Za-z0-9][A-Za-z0-9-]{0,62}$/;
/**
 * Printable ASCII, with no space, quote or backslash: it goes into an env file between single quotes.
 * Each sign is named, so no range runs from one kind of sign over the letters into another.
 */
const KEY = /^[\w!#$%&()*+,./:;<=>?@[\]^`{|}~-]{1,4096}$/;
/** The names the server itself takes (its MODEL_NAME). */
const EMBEDDING_MODEL = /^(?=.{1,200}$)@?[\w.:/-]+$/;

/**
 * Whether a domain is a machine's name on a tailnet. Tailscale is then in front of the server: it has the
 * certificate, and nobody outside the tailnet gets here.
 */
export const onTailnet = (domain: string | null): boolean => /\.ts\.net$/.test(domain ?? '');

/** The message names the value and its rule, never the value: it may be a key in the wrong place. */
function checked(name: string, value: string, pattern: RegExp, rule: string): string {
  if (!pattern.test(value)) throw new CliError(`${name} is not valid: ${rule}`);
  return value;
}

/** Single quotes: Docker and Node both take what is between them as it is, $ and # included. */
const envFile = (values: Record<string, string>) =>
  Object.entries(values)
    .map(([name, value]) => `${name}='${value}'\n`)
    .join('');

const secretFile = (content: string) => ({ content, secret: true });
const openFile = (content: string) => ({ content, secret: false });

/** The model's settings, and the env file of its keys. */
function renderModel(model: NonNullable<ServerSettings['model']>) {
  const endpoints = readEndpoints(model.endpoints);
  const { defaultName, accessRules = [] } = model;
  if (![defaultName, ...accessRules].every((one) => endpoints.some(({ name }) => name === one))) {
    throw new CliError('The model default is not valid: give the name of one of the endpoints.');
  }
  const keys: Record<string, string> = {};
  for (const { keyEnv } of endpoints) {
    if (keyEnv === undefined) continue;
    const value = model.keys?.[keyEnv];
    keys[keyEnv] = value
      ? checked(`The model key ${keyEnv}`, value, KEY, 'no spaces, quotes or backslashes.')
      : '';
  }
  const settings: Record<string, string> = {
    // A quote would end the value. JSON reads the escape as the quote it stands for.
    MODEL_ENDPOINTS: JSON.stringify(endpoints).replaceAll("'", '\\u0027'),
    MODEL_DEFAULT: defaultName,
    ...(accessRules.length > 0 ? { MODEL_ACCESS_RULES: accessRules.join(',') } : {}),
  };
  // The server calls these two only when told to. Naming one here is telling it; the monthly cap,
  // without which the loop cannot be turned on, still bounds the cost.
  const theirs = /^api\.(?:openai|anthropic)\.com\.?$/;
  if (endpoints.some(({ url }) => theirs.test(new URL(url).hostname))) {
    settings.MODEL_ALLOW_OPENAI_ANTHROPIC = 'true';
  }
  return { settings, keys: envFile(keys) };
}

/** Which model embeds, and the env file of its key: the worker alone calls it. */
function renderEmbeddings(embeddings: ServerSettings['embeddings']) {
  if (embeddings === 'local') {
    const settings = {
      EMBEDDINGS: 'local',
      // For a VM with 2 CPUs and 6 GB: the default is for a larger one.
      EMBED_THREADS: '2',
      // A longer memory is found by meaning on its start, and by its words on all of it.
      EMBED_MAX_TOKENS: '1024',
    };
    return { settings, key: null };
  }
  const { model, key } = embeddings;
  const urlRule = 'https at a public host name, with no user, password, query or fragment.';
  const url = checked(
    'The embeddings endpoint',
    publicUrl(embeddings.url) ? embeddings.url : '',
    /^https:\/\/[\w.:/~%@-]+$/,
    urlRule,
  );
  const modelRule = '1 to 200 letters, digits and . : / _ - characters.';
  const settings = {
    EMBEDDINGS: 'remote',
    EMBEDDINGS_REMOTE_URL: url,
    EMBEDDINGS_REMOTE_MODEL: checked('The embeddings model', model, EMBEDDING_MODEL, modelRule),
  };
  const keyRule = 'no spaces, quotes or backslashes.';
  return {
    settings,
    key: envFile({ EMBEDDINGS_REMOTE_KEY: checked('The embeddings key', key, KEY, keyRule) }),
  };
}

/** Also what checks a backup's place: it throws a CliError for a value that is not in its shape. */
export function renderBackup(backup: BackupTarget, pgdata = `${PGVOLUME}/pgdata`) {
  let repository: string[];
  let keys: string | null = null;
  let mount = '';
  if (backup.kind === 'folder') {
    const rule = 'a full path of letters, digits, dots, - and _, like /srv/onebrain-backups.';
    const path = checked('The backup folder', backup.path, FOLDER, rule);
    repository = ['repo1-type=posix', `repo1-path=${REPOSITORY}`];
    // Never made by Docker: on a disk that is not mounted, backups would fill the server's own.
    mount = `
      - type: bind
        source: ${path}
        target: ${REPOSITORY}
        bind: { create_host_path: false }`;
  } else {
    const endpoint = checked(
      'The S3 endpoint',
      backup.endpoint.replace(/^https:\/\//, ''),
      HOST,
      'a host name, like s3.eu-central-1.amazonaws.com, over https and with no path.',
    );
    const bucketRule = '3 to 63 small letters, digits, dots and -.';
    const noSpaces = 'no spaces, quotes or backslashes.';
    repository = [
      'repo1-type=s3',
      `repo1-path=${BUCKET_PATH}`,
      `repo1-s3-endpoint=${endpoint}`,
      `repo1-s3-bucket=${checked('The S3 bucket', backup.bucket, BUCKET, bucketRule)}`,
      `repo1-s3-region=${checked('The S3 region', backup.region, REGION, 'like eu-central-1.')}`,
      `repo1-s3-uri-style=${backup.pathStyle ? 'path' : 'host'}`,
    ];
    keys = envFile({
      PGBACKREST_REPO1_S3_KEY: checked('The S3 key id', backup.keyId, KEY, noSpaces),
      PGBACKREST_REPO1_S3_KEY_SECRET: checked('The S3 secret', backup.secret, KEY, noSpaces),
    });
  }
  const conf = `# Made by onebrain server up, which writes it again each time.
# The passphrase and the bucket's keys are in backup.env and s3.env.
[global]
${repository.join('\n')}
repo1-cipher-type=aes-256-cbc
repo1-retention-full=14
repo1-retention-full-type=count
compress-type=zst
start-fast=y
log-level-console=warn
log-level-file=off

[onebrain]
pg1-path=${pgdata}
pg1-socket-path=/var/run/postgresql
pg1-user=postgres
`;
  return { conf, keys, mount };
}

const renderCaddyfile = (
  domain: string,
) => `# Made by onebrain server up, which writes it again each time.
${domain} {
	reverse_proxy api:8787 {
		# The API counts requests by these two, so they are always the address Caddy sees and
		# never what a caller sent.
		header_up CF-Connecting-IP {remote_host}
		header_up X-Forwarded-For {remote_host}
	}
}
`;

/**
 * On a tailnet Caddy only has the port of this machine that Tailscale hands requests on to. Every request
 * comes from Docker's own address then, and Tailscale writes who asked over whatever a caller sent.
 */
const renderBehindTailscale = (
  domain: string,
) => `# Made by onebrain server up, which writes it again each time.
{
	servers {
		trusted_proxies static private_ranges
	}
}
http://${domain} {
	# Who asked, for the API's counts. Tailscale always names an address of a tailnet. Anything else
	# comes from a program on this machine, which counts as Docker's own address, as on a server
	# with a public domain. The API counts an IPv6 address by its first half, and that is the same
	# for a whole tailnet: such a caller gets a name of its own, so that nobody uses up another's tries.
	map {client_ip} {caller} {
		~^(100[.](?:6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])[.].*)$ "\${1}"
		~^(fd7a:115c:a1e0:.*)$ "tailnet-\${1}"
		default {remote_host}
	}
	reverse_proxy api:8787 {
		header_up CF-Connecting-IP {caller}
		header_up X-Forwarded-For {caller}
	}
}
`;

/** Compose starts a container again when compose.yml changed, not a file it mounts: this shows it. */
const label = (content: string) =>
  `labels: { onebrain.config: "${createHash('sha256').update(content).digest('hex').slice(0, 16)}" }`;

/**
 * compose.yml for the time of a restore. It is a project of its own, so nothing it leaves in Docker is
 * ever taken for a part of the server that this machine runs. And it sends nothing to the backup:
 * `false` always fails, and Postgres keeps every piece until a command takes it.
 */
export const unfinished = (compose: string) =>
  compose
    .replace(`\nname: ${PROJECT}\n`, `\nname: ${RESTORING}\n`)
    .replace(ARCHIVE, 'false')
    .replace('\n  pgdata:\n', `\n  pgdata: { name: ${DATA_VOLUME}, external: true }\n`);

/** What `prepare` runs. Docker makes a volume as root, and the folder belongs to who made it. */
function prepareScript(backup: BackupTarget): string {
  const volumes = `chown 1000:1000 /models
        chown postgres:postgres ${STATUS}`;
  if (backup.kind === 's3') return volumes;
  // Only an empty folder is taken over: a mistyped path must not give /etc to Postgres.
  return `${volumes}
        cd ${REPOSITORY}
        if [ "$$(stat -c %U .)" != postgres ] && [ -n "$$(ls -A)" ]; then
          echo 'The backup folder is not empty and is not owned by user 999 (postgres). Give an empty folder.' >&2
          exit 1
        fi
        chown postgres:postgres .`;
}

/**
 * The files of a server's folder: what to write, and which of them hold a secret. SECRETS_FILE is
 * the first. Sized for 20 people on one VM with 6 GB of memory, or 4 GB when a hosted model embeds: on a
 * larger one Postgres gets more (postgresMemory).
 * Throws a CliError for a value that is not in its shape. `board`: the address of the orchestration
 * part, while the server has it.
 */
export function renderServer(
  settings: ServerSettings,
  secrets: ServerSecrets,
  board?: string,
): Files {
  const { domain, port } = settings;
  if (domain !== null) {
    checked('The domain', domain, DOMAIN, 'a name in small letters only, like brain.example.com.');
  }
  checked('The port', String(port), /^[1-9]\d{0,4}$/, 'a whole number from 1 to 65535.');
  if (port > 65535) throw new CliError('The port is not valid: a whole number from 1 to 65535.');
  checked('The version', settings.version, VERSION, 'three numbers, like 0.3.0.');
  const imageRule = 'a full name with a version or a whole sha256 digest, and not latest.';
  const images = imagesOf(settings);
  checked('The server image', images.server, IMAGE, imageRule);
  checked('The Postgres image', images.postgres, IMAGE, imageRule);
  const model = settings.model ? renderModel(settings.model) : null;
  const embeddings = renderEmbeddings(settings.embeddings);
  const data = checked('The data', settings.data ?? 'pgdata', DATA, 'a name a restore gives.');
  const pgdata = `${PGVOLUME}/${data}`;
  const backup = renderBackup(settings.backup, pgdata);
  const render = onTailnet(domain) ? renderBehindTailscale : renderCaddyfile;
  const caddyfile = domain === null ? null : render(domain);
  const open = onTailnet(domain) ? [`127.0.0.1:${port}:80`] : ['80:80', '443:443', '443:443/udp'];
  const memory = postgresMemory(settings.memory, embeddings.key !== null);
  const { rolePasswords } = secrets;
  const url = (user: string, password: string) =>
    `postgres://${user}:${password}@postgres:5432/onebrain`;
  const envFiles = (...names: string[]) =>
    `env_file:\n${names.map((name) => `      - ${name}\n`).join('')}`.trimEnd();
  const embeddingsEnv = embeddings.key ? ['embeddings.env'] : [];
  // First, so that no name a person chose for a key stands in for a setting of the files after it.
  const modelEnv = model?.keys ? ['model.env'] : [];
  const backupEnv = envFiles('backup.env', ...(backup.keys ? ['s3.env'] : []));

  const compose = `# Made by onebrain server up, which writes it again each time: a change made here is lost.
# It holds no secret. They are in the files beside it that only their owner can read.
name: ${PROJECT}

x-service: &service
  restart: unless-stopped
  security_opt: [no-new-privileges:true]
  cap_drop: [ALL]
  logging:
    driver: json-file
    options: { max-size: 10m, max-file: "5" }

# The key that wraps every workspace's own. 1000 is the user node, who alone may read it.
x-kek: &kek { source: kek, uid: "1000", gid: "1000", mode: 0400 }

services:
  # Runs once, first: gives the volumes and the backup folder to the users that write them.
  prepare:
    <<: *service
    image: ${images.postgres}
    restart: "no"
    user: root
    cap_add: [CHOWN, DAC_OVERRIDE]
    network_mode: none
    mem_limit: 64m
    volumes:
      - models:/models
      - status:${STATUS}${backup.mount}
    entrypoint: ["sh", "-euc"]
    command:
      - |
        ${prepareScript(settings.backup)}

  postgres:
    <<: *service
    image: ${images.postgres}
    user: postgres
    mem_limit: ${memory}m
    shm_size: 256m
    # The shutdown checkpoint writes what the buffers hold; 10 s, the default, could cut it off.
    stop_grace_period: 120s
    ${label(backup.conf)}
    ${envFiles('postgres.env')}${backupEnv.slice('env_file:'.length)}
    environment:
      POSTGRES_DB: onebrain
      PGDATA: ${pgdata}
      # A backup then checks every page it copies.
      POSTGRES_INITDB_ARGS: --data-checksums
    volumes:
      - pgdata:${PGVOLUME}
      - pgsocket:/var/run/postgresql
      - ./pgbackrest.conf:/etc/pgbackrest/pgbackrest.conf:ro${backup.mount}
    command:
      - postgres
      - --shared_preload_libraries=pg_stat_statements
      - --shared_buffers=${Math.max(512, memory / 4)}MB
      - --effective_cache_size=${memory}MB
      - --maintenance_work_mem=128MB
      - --random_page_cost=1.1
      - --jit=off
      # Each change is in the backup within a minute.
      - --archive_mode=on
      - --archive_command=${ARCHIVE}
      - --archive_timeout=60
      # No content and no password in a log: no bind values, no failed statement and none of its
      # row, and no text of the statements that set the roles' passwords.
      - --log_parameter_max_length=0
      - --log_min_error_statement=panic
      - --log_error_verbosity=terse
      - --pg_stat_statements.track_utility=off
    depends_on:
      prepare: { condition: service_completed_successfully }
    # Over TCP: while a new database is made, Postgres answers on the socket alone.
    healthcheck:
      test: ["CMD", "pg_isready", "-h", "127.0.0.1", "-U", "postgres", "-d", "onebrain"]
      interval: 5s
      timeout: 3s
      retries: 30

  # Runs once, before the API and the worker: the tables, the roles and their passwords.
  migrate:
    <<: *service
    image: ${images.server}
    restart: "no"
    user: node
    mem_limit: 512m
    ${envFiles('server.env', 'keys.env', 'migrate.env')}
    secrets: [*kek]
    working_dir: /app/packages
    command: ["node", "db/src/migrate.ts"]
    depends_on:
      postgres: { condition: service_healthy }

  api:
    <<: *service
    image: ${images.server}
    user: node
    mem_limit: ${LIMITS.api}m
    ${envFiles(...modelEnv, 'server.env', 'keys.env', 'api.env')}
    environment:
      PORT: "8787"
      BACKUP_STATUS_FILE: ${STATUS}/backup.json
    secrets: [*kek]
    volumes:
      - status:${STATUS}:ro${
        domain === null
          ? `
    ports:
      - "127.0.0.1:${port}:8787"`
          : ''
      }
    working_dir: /app/apps
    command: ["node", "api/src/index.ts"]
    depends_on:
      migrate: { condition: service_completed_successfully }
    healthcheck:
      test: ["CMD", "node", "-e", "fetch('http://127.0.0.1:8787/healthz').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
      interval: 10s
      timeout: 5s
      retries: 12
      start_period: 20s

  # Most of its memory is the embedding model, when that runs here: 1.5 GB on a short text, and
  # 2.3 GB on the longest it reads (EMBED_MAX_TOKENS). At 1792m the kernel ended it in the middle of
  # ordinary saves.
  worker:
    <<: *service
    image: ${images.server}
    user: node
    mem_limit: ${LIMITS.worker[embeddings.key ? 'hosted' : 'local']}m
    # A running job has 30 s to end; 10 s, the default, would cut it off.
    stop_grace_period: 40s
    ${envFiles(...modelEnv, ...embeddingsEnv, 'server.env', 'keys.env', 'worker.env')}
    environment:
      WORKER_PORT: "8788"
    secrets: [*kek]
    volumes:
      - models:/models
    working_dir: /app/apps
    command: ["node", "worker/src/index.ts"]
    depends_on:
      migrate: { condition: service_completed_successfully }

  # Reads the database's files, and talks to it over its socket. It starts with Postgres, not after
  # the migrate step: nothing is archived before it has made the backup's store.
  backup:
    <<: *service
    image: ${images.postgres}
    user: postgres
    mem_limit: ${LIMITS.backup}m
    # It looks after the search index when it starts, so it starts again when Postgres gets more memory.
    ${label(`${backup.conf}${memory}`)}
    ${backupEnv}
    volumes:
      - pgdata:${PGVOLUME}:ro
      - pgsocket:/var/run/postgresql
      - status:${STATUS}
      # The weekly test restores the whole database here, so it takes as much disk again.
      - scratch:/var/lib/onebrain-scratch
      - ./pgbackrest.conf:/etc/pgbackrest/pgbackrest.conf:ro${backup.mount}
    command: ["/usr/local/bin/onebrain-backup"]
    depends_on:
      postgres: { condition: service_healthy }
${
  caddyfile === null
    ? ''
    : `
  # ${
    onTailnet(domain)
      ? 'Tailscale hands every request on to it, and has the certificate. Nothing else is reached.'
      : 'The only service the world reaches. It gets the certificate and renews it.'
  }
  caddy:
    <<: *service
    image: ${CADDY}
    cap_add: [NET_BIND_SERVICE]
    mem_limit: ${LIMITS.caddy}m
    ${label(caddyfile)}
    ports:
${open.map((one) => `      - "${one}"\n`).join('')}    volumes:
      - ./Caddyfile:/etc/caddy/Caddyfile:ro
      - caddy-data:/data
      - caddy-config:/config
    depends_on:
      api: { condition: service_healthy }
    healthcheck:
      test: ["CMD", "wget", "-q", "--spider", "http://127.0.0.1:2019/config/"]
      interval: 10s
      timeout: 5s
      retries: 12
`
}
# From .env, and copied into each container by Compose. A mounted file would keep the owner and the
# mode it has on this machine, and the container's user could not read it.
secrets:
  kek:
    environment: ONEBRAIN_KEK

volumes:
  pgdata:
  pgsocket:
  models:
  status:
  scratch:${caddyfile === null ? '' : '\n  caddy-data:\n  caddy-config:'}
`;

  return {
    [SECRETS_FILE]: secretFile(`${JSON.stringify(secrets, null, 2)}\n`),
    '.env': secretFile(envFile({ ONEBRAIN_KEK: secrets.kek })),
    // Not a secret, but it has to stay the one whose private half the person was shown.
    'keys.env': secretFile(
      envFile({
        KEY_RECOVERY_PUBLIC_KEY: secrets.recoveryPublicKey,
        WORKER_EMBED_TOKEN: secrets.embedToken,
      }),
    ),
    'postgres.env': secretFile(envFile({ POSTGRES_PASSWORD: secrets.postgresPassword })),
    'migrate.env': secretFile(
      envFile({
        DATABASE_URL: url('postgres', secrets.postgresPassword),
        ONEBRAIN_APP_DB_PASSWORD: rolePasswords.app,
        ONEBRAIN_WORKER_DB_PASSWORD: rolePasswords.worker,
        ONEBRAIN_LOOP_DB_PASSWORD: rolePasswords.loop,
      }),
    ),
    'api.env': secretFile(envFile({ DATABASE_APP_URL: url('onebrain_app', rolePasswords.app) })),
    'worker.env': secretFile(
      envFile({
        DATABASE_WORKER_URL: url('onebrain_worker', rolePasswords.worker),
        DATABASE_LOOP_URL: url('onebrain_loop', rolePasswords.loop),
      }),
    ),
    'backup.env': secretFile(envFile({ PGBACKREST_REPO1_CIPHER_PASS: secrets.backupPassphrase })),
    ...(backup.keys ? { 's3.env': secretFile(backup.keys) } : {}),
    ...(model?.keys ? { 'model.env': secretFile(model.keys) } : {}),
    ...(embeddings.key ? { 'embeddings.env': secretFile(embeddings.key) } : {}),
    'server.env': openFile(
      envFile({
        PUBLIC_URL: domain === null ? `http://localhost:${port}` : `https://${domain}`,
        ...(board ? { BOARD_URL: board } : {}), // the board that people sign in from
        ...embeddings.settings,
        EMBED_URL: 'http://worker:8788/embed',
        ONEBRAIN_KEK_FILE: KEK_FILE,
        // The defaults are for a larger machine: a burst of large uploads would take more memory
        // than the API and the worker have.
        REDACTION_WORKERS: '1',
        API_MAX_BODY_BYTES_IN_FLIGHT: String(64 * 1024 * 1024),
        ...model?.settings,
      }),
    ),
    'pgbackrest.conf': openFile(backup.conf),
    ...(caddyfile === null ? {} : { Caddyfile: openFile(caddyfile) }),
    'compose.yml': openFile(compose),
  };
}
