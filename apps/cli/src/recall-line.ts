import { createHmac } from 'node:crypto';
import { statSync } from 'node:fs';
import type { RequestOptions } from 'node:http';
import { join } from 'node:path';
import type { Io } from './client.ts';
import { configDir, readText } from './config.ts';
import { type GivenSignIn, givenWorkspace, sendingSignIn } from './sign-in.ts';

// The line between a prompt's recall (recall-quick.ts) and the capture sender (capture/hold.ts), which
// may have a connection to the server open: then the prompt waits for one round trip, not for three.
// The line is a Unix socket. The sender says a line end when it takes a question, or hangs up. It gets
// the body of the search, takes the secrets out of its query (recall-ask.ts), says the Answer, both as
// JSON, and hangs up. It is told no key: the name of the socket says which one it asks with. This file is
// read at every prompt, so it imports no SDK.

/**
 * Part of the socket's name: a command and a sender that speak otherwise never meet. A sender of version 1
 * sends the query as it gets it.
 */
const VERSION = 2;
/** The longest path a socket may have on a Mac. Node cuts a longer one without a word. */
const PATH_MAX = 103;
/**
 * The longest question the sender takes, and the longest answer anybody here reads, in characters:
 * what does not end would fill the memory of a process that stays. Real ones are far below: a question
 * has 8,000 characters and at most 20 folders of 1,024, an answer 10 memories with 240 of each.
 */
export const LONGEST = 1_000_000;
/**
 * The settings by which Node, and OpenSSL in it, choose whom they trust to be a server and how they
 * get there. NODE_OPTIONS and OPENSSL_CONF may say all of it.
 */
const TRUST = [
  'NODE_EXTRA_CA_CERTS',
  'NODE_OPTIONS',
  'NODE_TLS_REJECT_UNAUTHORIZED',
  'NODE_USE_ENV_PROXY',
  'NODE_USE_SYSTEM_CA',
  'OPENSSL_CONF',
  'OPENSSL_CONF_INCLUDE',
  'OPENSSL_ENGINES',
  'OPENSSL_MODULES',
  'SSL_CERT_DIR',
  'SSL_CERT_FILE',
];

export type Answer = { status: number; raw: string };
/** For a question of which nothing is left without its secrets: the server was asked nothing. */
export const NOTHING_ASKED: Answer = { status: 204, raw: '' };
/** For a scope that may not leave this machine, as a server answers one it refuses: the long way says why. */
export const SCOPE_KEPT: Answer = { status: 400, raw: '' };
export type RecallTo = { at: URL; given: GivenSignIn };
type From = Pick<Io, 'env' | 'home' | 'workspace'>;

/** Where a recall goes and as whom, or null when a server or the keychain has to say it first. */
export function recallTo({ env, home, workspace = null }: From): RecallTo | null {
  let given: GivenSignIn;
  try {
    given = sendingSignIn(env, home);
  } catch {
    return null;
  }
  const slug = givenWorkspace(given, env, home, workspace);
  if (slug === null) return null;
  return { at: new URL(`${given.url}/v1/workspaces/${encodeURIComponent(slug)}/search`), given };
}

/**
 * The socket for exactly this server, workspace and key, whose name is a hash keyed with this
 * machine's random text (capture/target.ts): the system shows a socket's name to every user. Null
 * where none can be: on Windows, and in a folder that is not this user's own or that others may enter.
 */
export function linePath({ env, home }: From, { at, given }: RecallTo): string | null {
  try {
    const dir = configDir(home);
    const { uid, mode } = statSync(dir);
    if (uid !== process.getuid?.() || (mode & 0o077) !== 0) return null;
    // Whom Node trusts to be that server is part of it, by its own options too.
    const trust = [...TRUST.map((name) => env[name]), process.execArgv];
    const id = createHmac('sha256', readText(join(dir, 'capture.salt')))
      .update(JSON.stringify([at.href, given.bearer, ...trust]))
      .digest('hex')
      .slice(0, 16);
    // disconnect deletes what is named capture-*.
    const path = join(dir, `capture-recall-${VERSION}-${id}.sock`);
    return Buffer.byteLength(path) <= PATH_MAX ? path : null;
  } catch {
    return null;
  }
}

/** The socket for what the environment and the machine's own files say now, or null. */
export function lineFor(io: From): string | null {
  const to = recallTo(io);
  return to && linePath(io, to);
}

/** Sends one search, over the connection `options` names. An answer over LONGEST ends it. */
export function postSearch(
  { at, given }: RecallTo,
  body: string,
  options: RequestOptions,
  sent: () => void = () => {},
): Promise<Answer> {
  return new Promise((resolve, reject) => {
    // By name, not with import: importing node:http makes all it exports, WebSocket too, and with it
    // Node's whole fetch, 25 ms.
    const request = process.getBuiltinModule('node:http').request({
      method: 'POST',
      path: at.pathname,
      headers: {
        host: at.host,
        authorization: `Bearer ${given.bearer}`,
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(body),
        'user-agent': 'node', // as Node's fetch says
        'x-onebrain-via': 'cli',
      },
      ...options,
    });
    request.on('error', reject);
    request.on('response', (response) => {
      let raw = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => {
        raw += chunk;
        if (raw.length <= LONGEST) return;
        reject(new Error('the answer is too long'));
        request.destroy();
      });
      response.on('error', reject);
      response.on('end', () => resolve({ status: response.statusCode ?? 0, raw }));
    });
    request.on('finish', sent);
    request.end(body);
  });
}
