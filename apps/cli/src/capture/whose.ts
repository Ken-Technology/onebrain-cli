import {
  type CliClient,
  deviceInUse,
  getClient,
  type Io,
  SignedOut,
  within,
  workspaceIn,
} from '../client.ts';
import { readConfig, writeConfig } from '../config.ts';
import { readDevice, saveDevice } from '../device.ts';
import { goOnAs, keepOlder, rename } from './connection.ts';
import { connectionOfKey, targetOf } from './target.ts';

/**
 * Whose a sign-in is, and which workspace of theirs it goes to. A connection (connection.ts) has its name by
 * both, so this machine notes them as soon as it can ask the server: a key file that a setup script put here
 * names no person, and a login of an older version neither person nor workspace.
 */

/** How long the server may take to say it, once. */
const ASK_MS = 10_000;
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * What GET /v1/me says. False: that it does not take this sign-in. Null: there was no clear answer, also when
 * it was asked again.
 */
export async function askWho(
  client: (options: Parameters<Io['client']>[0]) => Promise<Pick<CliClient, 'api'>>,
  tries: number,
) {
  for (let n = 1; ; n += 1) {
    const answer = await within(ASK_MS, async (fetch, signal) => {
      const { api } = await client({ needWorkspace: false, fetch, signal, retryBusy: false });
      return api.GET('/v1/me');
    }).catch((error: unknown) => (error instanceof SignedOut ? 'nobody' : null));
    if (answer === 'nobody') return false;
    if (typeof answer?.data === 'object' && answer.data !== null) return answer.data;
    // One Brain's own no. Anything else may be over in a moment.
    const { status = 0 } = answer?.response ?? {};
    const isOwn = typeof answer?.error?.error?.code === 'string';
    if (isOwn && status < 500 && status !== 429) return false;
    if (n >= tries) return null;
    await pause(n * 1_000);
  }
}
type Me = Exclude<Awaited<ReturnType<typeof askWho>>, false | null>;

/** The id of whom a key acts for. A team agent's acts for itself. Undefined: the server does not say. */
export const personOf = ({ actsFor }: Partial<Me>, agentId: string): string | undefined =>
  actsFor === undefined ? undefined : (actsFor?.id ?? `agent ${agentId}`);

/** Notes whose the saved login is, and its workspace: the one that is chosen, if it is theirs. */
export function noteLogin(
  { home, env, workspace }: Pick<Io, 'home' | 'env' | 'workspace'>,
  me: Me,
) {
  const chosen = workspace || env.ONEBRAIN_WORKSPACE || readConfig(home).workspace;
  const isTheirs = me.workspaces.some(({ slug }) => slug === chosen);
  const slug = isTheirs ? chosen : workspaceIn(me);
  writeConfig(home, { person: me.principal.id, workspace: slug });
}

/**
 * The login that is saved here, as hooks go by it: without the key or token the environment may hold, or a
 * workspace that one command names. `url`: when it names no server.
 */
export function savedLogin(io: Io, url?: string): Io {
  const { home } = io;
  const env = {
    ...io.env,
    ONEBRAIN_API_KEY: undefined,
    ONEBRAIN_TOKEN: undefined,
    ONEBRAIN_URL: readConfig(home).url ?? url ?? io.env.ONEBRAIN_URL,
  };
  return { ...io, env, workspace: null, client: (given) => getClient({ ...given, env, home }) };
}

/**
 * Makes sure that this machine knows whose its sign-in is. False: there was no answer, and what it says may
 * still change. A hook does not ask, as it never waits for the network: what runs before and after it does.
 */
export async function settle(io: Io, tries = 1): Promise<boolean> {
  const { home, env } = io;
  const was = targetOf(io);
  const device = deviceInUse(io);
  if (was.connection && (!device || device.person)) return true;
  const me = await askWho(io.client, tries);
  if (!me) return me === false && was.connection !== null; // a key that is refused has a name, a login none
  if (device) {
    const person = personOf(me, device.agentId);
    if (!person) return true; // an older server names none: the key goes by its own name
    rename(home, was.connection ?? '', connectionOfKey({ ...device, person }), () => {
      // Another connect may have saved its own key since.
      if (readDevice(home)?.key === device.key) saveDevice(home, { ...device, person });
    });
  } else if (env.ONEBRAIN_TOKEN) writeConfig(home, { workspace: workspaceIn(me) });
  else noteLogin(io, me);
  const now = targetOf(io);
  if (!now.connection) return false;
  keepOlder(home, env, now, was);
  goOnAs(home, was, now);
  return true;
}
