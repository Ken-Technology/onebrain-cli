#!/usr/bin/env node
// Runs One Brain from this checkout, for working on it: `pnpm dev`. MIT, see LICENSE.
//
//   pnpm dev                      everything below, then the API and the worker until Ctrl+C
//   pnpm dev --email you@example.com   who the first admin is (dev@example.com)
//
// The first time it writes .env from .env.example, with a password of its own for the database, free
// ports and a key file outside the checkout (~/.config/onebrain-dev/kek). A .env that is there is taken
// as it is and never written. Then, each time: the Postgres of docker-compose.yml, unless DATABASE_URL
// names another one; the migrations; a workspace called "dev", when there is none; the API and the
// worker, which start again when a file changes; and a link to the admin page and one to connect an agent.
//
// Everything is safe to run again. To start over: `docker compose down --volumes` and delete .env.
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, parseEnv } from 'node:util';

const root = fileURLToPath(new URL('..', import.meta.url));
const WORKSPACE = 'dev';

class Stop extends Error {}
const say = (line) => process.stdout.write(`${line}\n`);

/** Whether nothing listens on a port of this machine. */
const isFree = (port) =>
  new Promise((done) => {
    const server = createServer();
    server.once('error', () => done(false));
    server.listen(port, '127.0.0.1', () => server.close(() => done(true)));
  });

/** The port itself, or the next one that is free and not taken by another of these. */
async function freePort(from, taken) {
  for (let port = from; port < from + 200; port++) {
    if (!taken.includes(port) && (await isFree(port))) return port;
  }
  throw new Stop(`No free port from ${from} on.`);
}

/** The text of a first .env: .env.example with what this machine needs filled in. */
export function firstEnv(example, { password, db, api, worker, kek }) {
  const set = {
    ONEBRAIN_LOCAL_DB_PASSWORD: password,
    ONEBRAIN_LOCAL_DB_PORT: db,
    DATABASE_URL: `postgres://onebrain:${password}@127.0.0.1:${db}/onebrain`,
    DATABASE_APP_URL: `postgres://onebrain_app:onebrain_app@127.0.0.1:${db}/onebrain`,
    DATABASE_WORKER_URL: `postgres://onebrain_worker:onebrain_worker@127.0.0.1:${db}/onebrain`,
    DATABASE_LOOP_URL: `postgres://onebrain_loop:onebrain_loop@127.0.0.1:${db}/onebrain`,
    PORT: api,
    WORKER_PORT: worker,
    PUBLIC_URL: `http://localhost:${api}`,
    EMBED_URL: `http://localhost:${worker}/embed`,
    ONEBRAIN_KEK_FILE: kek,
  };
  let text = example;
  for (const [name, value] of Object.entries(set)) {
    const line = new RegExp(`^${name}=.*$`, 'm');
    if (!line.test(text)) throw new Error(`.env.example has no ${name}`);
    text = text.replace(line, () => `${name}=${value}`);
  }
  return text;
}

/** Whether the database is the one docker-compose.yml starts. */
export function isOurs(env) {
  if (!env.ONEBRAIN_LOCAL_DB_PASSWORD || !env.DATABASE_URL) return false;
  const { hostname, port } = new URL(env.DATABASE_URL);
  const local = ['127.0.0.1', 'localhost'].includes(hostname);
  return local && port === (env.ONEBRAIN_LOCAL_DB_PORT || '54329');
}

async function writeEnv(file) {
  const kek = join(homedir(), '.config/onebrain-dev/kek');
  if (!existsSync(kek)) {
    mkdirSync(join(kek, '..'), { recursive: true, mode: 0o700 });
    writeFileSync(kek, `${randomBytes(32).toString('base64')}\n`, { mode: 0o600, flag: 'wx' });
  }
  // The shell may name the port, as docker-compose.yml says.
  const named = Number(process.env.ONEBRAIN_LOCAL_DB_PORT);
  const db = named || (await freePort(54329, []));
  const api = await freePort(8787, [db]);
  const worker = await freePort(8788, [db, api]);
  const password = randomBytes(18).toString('hex');
  const example = readFileSync(join(root, '.env.example'), 'utf8');
  const text = firstEnv(example, { password, db, api, worker, kek });
  writeFileSync(file, text, { mode: 0o600, flag: 'wx' });
  say(`Wrote .env: the API on ${api}, the worker on ${worker}, Postgres on ${db}.`);
}

/** Runs one step to its end. What it says is shown only when it fails. */
function step(name, cmd, args, env) {
  process.stdout.write(`${name} ... `);
  const { status, stdout, stderr, error } = spawnSync(cmd, args, {
    cwd: root,
    env,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  if (error || status !== 0) {
    say('failed');
    const text = error
      ? error.message
      : `${stdout}${stderr}`.trim().split('\n').slice(-25).join('\n');
    const old = /password authentication failed/.test(text)
      ? '\nThe database is from an earlier .env. To start it over, which deletes what is in it: docker compose down --volumes'
      : '';
    throw new Stop(`${text}${old}`);
  }
  say('done');
  return stdout.trim();
}

/** Starts a part that stays up, with its name before each line it prints. */
function start(app, env) {
  const name = app.padEnd(6);
  const child = spawn(process.execPath, ['--watch', '--no-warnings', 'src/index.ts'], {
    cwd: join(root, 'apps', app),
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    // A group of its own: Ctrl+C reaches every process of the terminal's, and the part would be told twice.
    detached: true,
  });
  for (const stream of [child.stdout, child.stderr]) {
    let rest = '';
    stream.setEncoding('utf8').on('data', (text) => {
      const lines = (rest + text).split('\n');
      rest = lines.pop() ?? '';
      for (const line of lines) say(`${name} | ${line}`);
    });
  }
  return child;
}

async function answers(url, child) {
  for (let i = 0; i < 240; i++) {
    if (child.exitCode !== null) throw new Stop('The API ended before it answered: see above.');
    const ok = await fetch(url, { signal: AbortSignal.timeout(2000) }).then(
      (answer) => answer.ok,
      () => false,
    );
    if (ok) return;
    await new Promise((done) => setTimeout(done, 250));
  }
  throw new Stop(`The API did not answer at ${url} within a minute.`);
}

async function main() {
  const { values } = parseArgs({
    options: { email: { type: 'string', default: 'dev@example.com' } },
  });
  const [major = 0, minor = 0] = process.versions.node.split('.').map(Number);
  if (major < 22 || (major === 22 && minor < 18)) {
    throw new Stop(`One Brain needs Node 22.18 or newer, and this is ${process.versions.node}.`);
  }
  if (!existsSync(join(root, 'node_modules'))) {
    execFileSync('pnpm', ['install', '--frozen-lockfile'], { cwd: root, stdio: 'inherit' });
  }
  const file = join(root, '.env');
  if (!existsSync(file)) await writeEnv(file);
  // The checkout's .env wins over the shell: another project's DATABASE_URL must not be migrated.
  const settings = parseEnv(readFileSync(file, 'utf8'));
  const env = { ...process.env, ...settings };
  for (const name of ['DATABASE_URL', 'DATABASE_APP_URL', 'DATABASE_WORKER_URL']) {
    if (!settings[name]) throw new Stop(`.env has no ${name}. .env.example says what it is.`);
  }

  if (isOurs(env)) {
    if (spawnSync('docker', ['compose', 'version'], { stdio: 'ignore' }).status !== 0) {
      throw new Stop(
        'The database runs in Docker, and `docker compose` does not work here. Start Docker, or put a Postgres 17 with pgvector of your own into .env.',
      );
    }
    step('Postgres', 'docker', ['compose', 'up', '-d', '--wait', 'postgres'], env);
  }
  const node = (...args) => [process.execPath, ['--no-warnings', ...args], env];
  step('Migrations', ...node('packages/db/src/migrate.ts'));
  const who = ['--owner-email', values.email, '--workspace', WORKSPACE];
  step('Workspace', ...node('packages/domain/src/bootstrap.ts', '--org', 'Dev', ...who));

  const parts = [start('api', env), start('worker', env)];
  const stop = () => {
    for (const part of parts) part.kill('SIGTERM');
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  const ended = Promise.all(parts.map((part) => new Promise((done) => part.once('exit', done))));
  try {
    const url = env.PUBLIC_URL || `http://localhost:${env.PORT || 8787}`;
    await answers(`http://127.0.0.1:${env.PORT || 8787}/healthz`, parts[0]);
    say(`\nOne Brain runs at ${url}. Ctrl+C stops it.`);
    if (env.OIDC_ISSUER) {
      say(`People sign in at ${env.OIDC_ISSUER}.`);
    } else {
      const link = (kind) =>
        step(
          kind === 'page' ? 'A link to the admin page' : 'A link for an agent',
          ...node(
            'packages/domain/src/invite-link.ts',
            '--workspace',
            WORKSPACE,
            '--email',
            values.email,
            '--kind',
            kind,
          ),
        );
      const page = link('page');
      const connect = link('connect');
      say(`
The admin page, good once and for 15 minutes:
  ${page}
Connect the agents of this machine, as a person would (undo: the same with \`disconnect\`):
  node apps/cli/src/index.ts connect '${connect}'
To try that without touching your own, put this in front of it:
  env -u CLAUDE_CONFIG_DIR -u CODEX_HOME HOME="$(mktemp -d)"
`);
    }
  } catch (error) {
    stop();
    await ended;
    throw error;
  }
  await ended;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write(`${error instanceof Stop ? `\n${error.message}` : error.stack}\n`);
    process.exitCode = 1;
  });
}
