import { end, moveOn } from '../capture/connection.ts';
import { isOffTeam, readRefusal } from '../capture/refusal.ts';
import { targetOf } from '../capture/target.ts';
import { noteLogin, savedLogin, settle } from '../capture/whose.ts';
import {
  ApiError,
  apiUrl,
  CliError,
  type Command,
  connect,
  deviceInUse,
  unwrap,
} from '../client.ts';
import { readConfig, writeConfig } from '../config.ts';
import {
  createCredentialStore,
  discover,
  RefreshLockBusy,
  withRefreshLock,
} from '../credentials.ts';

type Tokens = { accessToken: string; refreshToken: string | null; expiresAt: string };

type DeviceLoginOptions = {
  issuer: string;
  clientId: string;
  audience: string | null;
  fetch: typeof fetch;
  sleep: (ms: number) => Promise<void>;
  show: (verificationUri: string, userCode: string) => void;
  now?: () => number;
};

// No redirect: the device code is what the issuer trades for the sign-in, and goes nowhere else.
const form = (fields: Record<string, string>): RequestInit => ({
  method: 'POST',
  redirect: 'error',
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams(fields).toString(),
});

/** The OAuth device authorization flow: shows a code, then polls until the person confirms it. */
export async function deviceLogin(options: DeviceLoginOptions): Promise<Tokens> {
  const now = options.now ?? Date.now;
  const { deviceEndpoint, tokenEndpoint } = await discover(options.issuer, options.fetch);
  if (!deviceEndpoint) {
    throw new CliError(
      `The identity provider at ${options.issuer} does not offer the device flow.`,
    );
  }
  const start = await options.fetch(
    deviceEndpoint,
    form({
      client_id: options.clientId,
      scope: 'openid email profile offline_access',
      ...(options.audience ? { audience: options.audience } : {}),
    }),
  );
  const grant = (await start.json().catch(() => ({}))) as {
    device_code?: string;
    user_code?: string;
    verification_uri?: string;
    verification_uri_complete?: string;
    interval?: number;
    expires_in?: number;
  };
  if (!start.ok || !grant.device_code || !grant.user_code) {
    throw new CliError(`The identity provider refused the sign-in (HTTP ${start.status}).`);
  }
  options.show(
    grant.verification_uri_complete ?? grant.verification_uri ?? options.issuer,
    grant.user_code,
  );

  let interval = grant.interval ?? 5;
  const deadline = now() + (grant.expires_in ?? 600) * 1000;
  while (now() < deadline) {
    await options.sleep(interval * 1000);
    const response = await options.fetch(
      tokenEndpoint,
      form({
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
        device_code: grant.device_code,
        client_id: options.clientId,
      }),
    );
    const body = (await response.json().catch(() => ({}))) as {
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
      error?: string;
    };
    if (response.ok && body.access_token) {
      return {
        accessToken: body.access_token,
        refreshToken: body.refresh_token ?? null,
        expiresAt: new Date(now() + (body.expires_in ?? 3600) * 1000).toISOString(),
      };
    }
    if (body.error === 'slow_down') interval += 5;
    else if (body.error === 'access_denied') throw new CliError('Sign-in was denied.');
    else if (body.error === 'expired_token') break;
    else if (body.error !== 'authorization_pending') {
      throw new CliError(`Sign-in failed: ${body.error ?? `HTTP ${response.status}`}.`);
    }
  }
  throw new CliError('The sign-in code expired. Run it again.');
}

/**
 * What a person is told who signed in but may not use One Brain here, or null for another error.
 * `command`: what to run again. email_unverified: the API refused an email the issuer has not
 * verified, whether or not a workspace added it. The web app's /not-invited screen says the same.
 */
export function notInvited(error: unknown, command: string): string | null {
  if (!(error instanceof ApiError) || error.code !== 'not_invited') return null;
  return error.extra.reason === 'email_unverified'
    ? `Signed in, but the email you used is not verified yet. Open the verification email sent when you signed up, verify the address, then run ${command} again.`
    : 'Signed in, but no One Brain workspace has invited you yet.';
}

type SignIn = { issuer: string; clientId: string; audience: string | null };

const text = (value: unknown): string | null =>
  typeof value === 'string' && value !== '' ? value : null;

/**
 * The issuer, the CLI's client id and the audience. A variable wins; what it leaves unset comes
 * from the API's protected-resource document, fetched once and only when something is missing.
 */
export async function signInSettings(
  url: string,
  env: Record<string, string | undefined>,
  fetchFn: typeof fetch,
): Promise<SignIn> {
  const set = {
    // Without the whitespace around it, which a CRLF .env leaves (DEV-17725).
    issuer: env.OIDC_ISSUER?.trim() || null,
    clientId: env.ONEBRAIN_CLI_CLIENT_ID || null,
    audience: env.OIDC_AUDIENCE || null,
  };
  // Else fetch fails on it as "cannot reach the One Brain API (unknown scheme)" (DEV-17725).
  if (set.issuer && !(/^https?:\/\/\S+$/i.test(set.issuer) && URL.canParse(set.issuer))) {
    throw new CliError(
      `OIDC_ISSUER (${set.issuer}) is not an http(s) URL: set it to the issuer's address, such as https://login.example.com, or unset it to use the one ${url} publishes.`,
    );
  }
  let doc: Record<string, unknown> | null = null;
  if (!set.issuer || !set.clientId || !set.audience) {
    const response = await fetchFn(`${url}/.well-known/oauth-protected-resource/mcp`);
    const body: unknown = response.ok ? await response.json().catch(() => null) : null;
    if (body && typeof body === 'object') doc = body as Record<string, unknown>;
  }
  const servers = doc?.authorization_servers;
  const clientId = set.clientId ?? text(doc?.onebrain_cli_client_id);
  if (!clientId) {
    throw new CliError(
      `Set ONEBRAIN_CLI_CLIENT_ID to the One Brain CLI client id, or ask the admin of ${url} to set OIDC_CLI_CLIENT_ID.`,
      2,
    );
  }
  const issuer = set.issuer ?? text(Array.isArray(servers) ? servers[0] : null);
  if (!issuer) {
    throw new CliError(`Set OIDC_ISSUER: ${url} does not publish its sign-in metadata yet.`);
  }
  return { issuer, clientId, audience: set.audience ?? text(doc?.onebrain_audience) };
}

export default {
  name: 'login',
  describe: `Sign in with your browser (device authorization)\n\nUsage: onebrain login\n\nSigns in to the API ONEBRAIN_URL names, else to the one this machine is connected to, else\nto the one you last signed in to. The API publishes the issuer, the CLI client id and the audience;\nONEBRAIN_CLI_CLIENT_ID, OIDC_ISSUER and OIDC_AUDIENCE override them when set.\n\nA machine that onebrain connect connected to that API has a key of its own\n(~/.config/onebrain/device.json), which every command uses first: login then says so and signs\nnobody in.`,
  run: async (_args, io) => {
    const url = apiUrl(io.env, io.home);
    // Every command would go on with the key, so a sign-in would change nothing and look as if it had.
    if (deviceInUse(io)) {
      throw new CliError(
        `This machine is connected to ${url} with a key of its own, which every command uses, so there is nothing to sign in to. If the key does not work any more, run onebrain connect. To sign in as yourself instead, run onebrain disconnect first.`,
        2,
      );
    }
    const { issuer, clientId, audience } = await signInSettings(url, io.env, fetch);
    const tokens = await deviceLogin({
      issuer,
      clientId,
      audience,
      fetch,
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      show: (uri, code) => io.stderr(`Open ${uri} and confirm the code ${code}.\n`),
    });
    const last = savedLogin(io, url);
    await settle(last);
    const before = targetOf(last);
    const { person, workspace } = readConfig(io.home);
    const store = createCredentialStore({ home: io.home, env: io.env });
    // Until the server says who it is: what waits to be sent may be somebody else's.
    writeConfig(io.home, { person: undefined });
    const save = () => store.save({ url, issuer, clientId, audience, ...tokens });
    // Under the lock the CLI and the Mac app refresh under, so a refresh of an older login is
    // never written over this one. A lock that stays held does not cost the sign-in.
    const where = await withRefreshLock({ home: io.home }, save).catch((error: unknown) => {
      if (error instanceof RefreshLockBusy) return save();
      throw error;
    });
    writeConfig(io.home, { url });

    const api = connect(url, tokens.accessToken);
    try {
      const me = unwrap(await api.GET('/v1/me'));
      const { principal } = me;
      const here = { ...last, env: { ...last.env, ONEBRAIN_URL: url } };
      noteLogin({ ...here, workspace: io.workspace ?? null }, me);
      // They were taken off that team, also when they are on it again by now.
      const isGone = principal.id === person && !me.workspaces.some((w) => w.slug === workspace);
      moveOn(here, before, isGone || isOffTeam(readRefusal(io.home, before.id)));
      const place = where === 'keychain' ? 'the keychain' : '~/.config/onebrain/credentials.json';
      io.stdout(
        `Signed in as ${principal.displayName} (${principal.email ?? principal.kind}). Stored in ${place}.\n`,
      );
      return 0;
    } catch (error) {
      const told = notInvited(error, 'onebrain login');
      // Nobody knows who is signed in now.
      end(io.home, io.env, before, told !== null);
      if (told === null) throw error;
      io.stderr(`${told}\n`);
      return 1;
    }
  },
} satisfies Command;
