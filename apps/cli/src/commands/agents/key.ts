import { ApiError, CliError, type Io, unwrap } from '../../client.ts';
import { readConfig, readOurs } from '../../config.ts';
import { readDevice, removePrivate, writePrivate } from '../../device.ts';
import {
  apiUrl,
  chosenSignIn,
  namedUrl,
  sameServer,
  sendable,
  UnsendableToken,
} from '../../sign-in.ts';
import { clean, command } from './print.ts';

/**
 * The key `onebrain agents` alone goes out with. A server's normal sign-in is often the key of a team
 * agent with no owner, and the coding agents act only for a person. It is ONEBRAIN_AGENTS_KEY, else
 * the one in this file, as long as the server in use is the one it was saved for.
 */
const FILE = 'agents.json';
type Kept = { url: string; key: string; workspace: string };

function kept(home: string): Kept | null {
  try {
    const { url, key, workspace } = JSON.parse(readOurs(home, FILE)) as Record<string, unknown>;
    const filled = (one: unknown): one is string => typeof one === 'string' && one !== '';
    return filled(url) && filled(key) ? { url, key, workspace: String(workspace ?? '') } : null;
  } catch {
    return null; // none, or one that is not ours to trust: main says so
  }
}

/** The settings with this key as the sign-in, which may not be able to ask for its workspace. */
const signedWith = (io: Io, key: string, workspace = '', url = io.env.ONEBRAIN_URL) => ({
  ...io.env,
  ...(url ? { ONEBRAIN_URL: url } : {}),
  ONEBRAIN_API_KEY: key,
  ONEBRAIN_WORKSPACE: io.env.ONEBRAIN_WORKSPACE || workspace || chosenSignIn(io).workspace,
});

/** A client with the key of `onebrain agents`, or with the normal sign-in where it has none. */
export async function agentsClient(
  io: Io,
  options: { fetch?: typeof fetch } = {},
): ReturnType<Io['client']> {
  const { env, home } = io;
  const given = env.ONEBRAIN_AGENTS_KEY;
  const file = given ? null : kept(home);
  const { url } = namedUrl(env, home);
  if (file && url && !sameServer(url, file.url)) {
    const save = command(io, 'login', '--key', '-', ...(isOwn(io, url) ? [] : ['--url', url]));
    io.stderr(
      `The key in ~/.config/onebrain/${FILE} is for ${file.url}, and this machine uses ${url}: going on with its normal sign-in. Save a key for that server with ${save}\n`,
    );
    return io.client({ ...options, env });
  }
  if (!given && !file) return io.client({ ...options, env });
  const from = given ? 'ONEBRAIN_AGENTS_KEY' : `The key in ~/.config/onebrain/${FILE}`;
  const key = sendable(given || (file?.key ?? ''), from, 'set it exactly as One Brain showed it');
  try {
    return await io.client({
      ...options,
      env: signedWith(io, key, file?.workspace, file?.url),
    });
  } catch (error) {
    if (!(error instanceof UnsendableToken)) throw error;
    throw new UnsendableToken(error.message.replace('ONEBRAIN_API_KEY', from));
  }
}

/** This machine's own server: the one it was connected to, or the one `onebrain login` saved. */
const isOwn = ({ home }: Io, url: string): boolean =>
  [readDevice(home)?.url, readConfig(home).url].some((own) => own && sameServer(own, url));

/**
 * The server a new key goes to: this machine's own, or the one `--url` names. ONEBRAIN_URL may be a
 * project's setting (DEV-32571), and the key would go to whoever wrote it there: so a server that is
 * not this machine's own is named by hand, and without that nothing is sent.
 */
function serverFor(io: Io, named?: string): string {
  const { env, home } = io;
  if (named !== undefined) {
    try {
      return apiUrl({ ONEBRAIN_URL: named }, home);
    } catch (error) {
      if (!(error instanceof CliError)) throw error;
      throw new CliError(error.message.replace('ONEBRAIN_URL', '--url'), 2);
    }
  }
  const url = apiUrl(env, home);
  if (!env.ONEBRAIN_URL || isOwn(io, url)) return url;
  const own = readDevice(home)?.url || readConfig(home).url || 'no server of its own';
  throw new CliError(
    `ONEBRAIN_URL names ${url}, and this machine is connected to ${own}. A new key goes to this machine's own server alone, so nothing was sent. If the key was made on ${url}, name that server yourself: ${command(io, 'login', '--key', '-', '--url', url)}`,
    2,
  );
}

/** Saves the key on stdin, once the server has taken it: `named` is the server `--url` gave. */
export async function login(io: Io, named?: string): Promise<number> {
  const url = serverFor(io, named);
  const given = (await io.readStdin())?.trim();
  if (!given) throw new CliError('Pass the key on stdin: onebrain agents login --key - < file', 2);
  const key = sendable(given, 'The key on stdin', 'copy it exactly as One Brain showed it');
  // The workspace is the one this machine has on that server, not on the one its settings name.
  const there = { ...io, env: { ...io.env, ONEBRAIN_URL: url } };
  const { api, workspace } = await io.client({ env: signedWith(there, key, '', url) });
  const path = '/v1/workspaces/{workspace}/coding-agents/list';
  try {
    unwrap(await api.POST(path, { params: { path: { workspace } }, body: { limit: 1 } }));
  } catch (error) {
    // Not turned on there yet: the key may come first.
    if (!(error instanceof ApiError && error.status === 404)) throw error;
    io.stderr(clean(`The server says: ${error.message}. The key is saved all the same.\n`));
  }
  writePrivate(io.home, FILE, { url, workspace, key });
  io.stdout(
    `onebrain agents uses this key from now on, in workspace ${workspace}. It is in ~/.config/onebrain/${FILE}: onebrain agents logout deletes it, and the normal sign-in is used again.\n`,
  );
  return 0;
}

/** Deletes the saved key. The key itself goes on working wherever else it is kept. */
export function logout(io: Io): number {
  const file = `~/.config/onebrain/${FILE}`;
  io.stdout(
    removePrivate(io.home, FILE)
      ? `${file} is deleted: onebrain agents uses the normal sign-in again. The key itself still works for whoever has it. To end it: onebrain admin keys revoke <agent> <key id>\n`
      : `There is no key in ${file}: onebrain agents uses the normal sign-in.\n`,
  );
  if (io.env.ONEBRAIN_AGENTS_KEY) {
    io.stdout(
      'ONEBRAIN_AGENTS_KEY is set in the environment, and onebrain agents still uses it.\n',
    );
  }
  return 0;
}
