import { parseArgs } from 'node:util';
import { type Io, unwrap } from '../../client.ts';
import { findMember, pick, table, usage } from './shared.ts';

const USAGE = `Usage: onebrain admin members list [--json]
       onebrain admin members add <email> --role admin|editor|viewer [--name <display name>]
       onebrain admin members remove <email>
       onebrain admin members address <email> <address>
       onebrain admin members address <email> --remove

address gives a member a fixed address for agent messages: the address of the clients that are
signed in as them and have no hooks, such as claude.ai. The member themselves or an admin; where
the workspace has agent messages on. An agent gets its own with onebrain admin agents address.`;

export async function run(args: string[], io: Io): Promise<number> {
  const { positionals, values } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      json: { type: 'boolean' },
      role: { type: 'string' },
      name: { type: 'string' },
      remove: { type: 'boolean' },
    },
  });
  const [action, email, ...extra] = positionals;

  if (action === 'list' && !email) {
    const { api, workspace } = await io.client();
    const result = unwrap(
      await api.GET('/v1/workspaces/{workspace}/members', { params: { path: { workspace } } }),
    );
    // A column more once one of them has a fixed address.
    const named = result.data.some((m) => m.address);
    io.stdout(
      values.json
        ? `${JSON.stringify(result, null, 2)}\n`
        : table(
            result.data.map((m) => [
              m.principalId,
              m.email,
              m.displayName,
              m.role,
              ...(named ? [m.address ?? '-'] : []),
            ]),
          ),
    );
    return 0;
  }

  if (action === 'add' && email && extra.length === 0) {
    const role = pick(values.role, ['admin', 'editor', 'viewer'], '--role');
    if (!role) return usage(io, USAGE);
    const { api, workspace } = await io.client();
    const added = unwrap(
      await api.POST('/v1/workspaces/{workspace}/members', {
        params: { path: { workspace } },
        body: { email, role, ...(values.name ? { displayName: values.name } : {}) },
      }),
    );
    io.stdout(`${added.principalId}\n`);
    return 0;
  }

  if (action === 'remove' && email && extra.length === 0) {
    const { api, workspace } = await io.client();
    const member = await findMember(api, workspace, email);
    unwrap(
      await api.DELETE('/v1/workspaces/{workspace}/members/{principalId}', {
        params: { path: { workspace, principalId: member.principalId } },
      }),
    );
    io.stdout('removed\n');
    return 0;
  }

  // One of the two: a name to give, or --remove.
  if (action === 'address' && email && extra.length === (values.remove ? 0 : 1)) {
    const { api, workspace } = await io.client();
    const member = await findMember(api, workspace, email);
    const params = { path: { workspace, principalId: member.principalId } };
    const [address] = extra;
    const path = '/v1/workspaces/{workspace}/members/{principalId}/address';
    const changed = unwrap(
      address === undefined
        ? await api.DELETE(path, { params })
        : await api.PUT(path, { params, body: { address } }),
    );
    io.stdout(changed.address ? `${changed.address}\n` : 'removed\n');
    return 0;
  }

  return usage(io, USAGE);
}
