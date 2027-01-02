import { ApiError, type CliClient, CliError, type Io, unwrap } from '../client.ts';
import { send } from './upload.ts';

/**
 * Makes sure the --into folder exists. A file or skill is refused; a folder open to the workspace
 * needs allowOpen (not under me/); a missing one under me/ is private, elsewhere created restricted
 * with a manage grant (people only). Retried like uploads; a 409 rereads and checks it (DEV-17725).
 */
export async function ensureImportFolder(
  client: CliClient,
  into: string,
  io: Io,
  options: { allowOpen?: boolean } = {},
): Promise<'created' | 'existing'> {
  const { api, workspace } = client;
  const params = { path: { workspace } };
  const mine = into === 'me' || into.startsWith('me/');

  /** The node at `into`, or null when there is none. */
  const read = async () => {
    try {
      const tree = unwrap(
        await send(() =>
          api.GET('/v1/workspaces/{workspace}/tree', {
            params: { ...params, query: { path: into } },
          }),
        ),
      );
      return tree.node ?? null;
    } catch (error) {
      if (error instanceof ApiError && error.code === 'not_found') return null;
      throw error;
    }
  };
  /**
   * Refuses a node that is not a folder, and a folder open to the whole workspace unless it is
   * under me/ or allowOpen is set.
   */
  const refuseUnfit = (node: { kind: string; access: string | null }) => {
    if (node.kind !== 'folder') {
      throw new CliError(`${into} is a ${node.kind}, not a folder: import into a folder.`);
    }
    if (node.access === 'open' && !mine && !options.allowOpen) {
      throw new CliError(
        `${into} is open to the whole workspace. Import into a restricted folder, or pass --allow-open to import where everyone can read.`,
      );
    }
  };

  const existing = await read();
  if (existing) {
    refuseUnfit(existing);
    return 'existing';
  }

  if (mine) {
    unwrap(
      await send(() =>
        api.POST('/v1/workspaces/{workspace}/folders', { params, body: { path: into } }),
      ),
    );
    io.stderr(`Created ${into}: private.\n`);
    return 'created';
  }

  const me = unwrap(await send(() => api.GET('/v1/me')));
  if (me.principal.kind === 'agent') {
    throw new CliError(
      `An agent key cannot create ${into}: only a person can grant access. A person runs onebrain admin folders create ${into} --access restricted and onebrain admin grants put ${into} --principal <their email> --role manage; then import again.`,
    );
  }
  const email = me.principal.email;
  if (!email) throw new CliError(`Cannot grant access on ${into}: your account has no email.`);
  let made = true;
  try {
    unwrap(
      await send(() =>
        api.POST('/v1/workspaces/{workspace}/folders', {
          params,
          body: { path: into, access: 'restricted' },
        }),
      ),
    );
  } catch (error) {
    if (!(error instanceof ApiError && error.code === 'conflict')) throw error;
    // A node is at the path: this run's create, its reply lost and the create sent again, or
    // someone else's, made since the read above. Either way it is used as an existing folder is.
    const node = await read();
    if (!node) throw error;
    refuseUnfit(node);
    if (node.access === 'open') return 'existing';
    made = false;
  }
  // The grant is the same when set twice, and answers 403 to a person who cannot manage the folder.
  unwrap(
    await send(() =>
      api.PUT('/v1/workspaces/{workspace}/grants', {
        params,
        body: { path: into, principal: email, role: 'manage' },
      }),
    ),
  );
  io.stderr(`${made ? 'Created' : 'Using'} ${into}: restricted, manage for ${email}.\n`);
  return made ? 'created' : 'existing';
}
