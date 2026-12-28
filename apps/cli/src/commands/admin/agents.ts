import { parseArgs } from 'node:util';
import { CliError, type Io, unwrap } from '../../client.ts';
import { findAgent, table, usage } from './shared.ts';

const USAGE = `Usage: onebrain admin agents list [--json]
       onebrain admin agents create <name> [--workspace-agent]
       onebrain admin agents delete <name>
       onebrain admin agents address <name> <address>
       onebrain admin agents address <name> --remove

create makes an agent you own, and only you can mint its keys. --workspace-agent makes one the
workspace owns (admins only). An admin can delete any agent.

address gives an agent a fixed address for agent messages, such as grok-bot: other agents find it
and write to it under that name, also while it is not running, and it needs nothing but its key to
take and answer what waits. Its owner or an admin; where the workspace has agent messages on.
A name is 3 to 32 lowercase letters, digits and dashes, with a dash in it or more than 6 characters.`;

export async function run(args: string[], io: Io): Promise<number> {
  const { positionals, values } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      json: { type: 'boolean' },
      owner: { type: 'string' },
      'workspace-agent': { type: 'boolean' },
      remove: { type: 'boolean' },
    },
  });
  const [action, name, ...extra] = positionals;

  if (action === 'list' && !name) {
    const { api, workspace } = await io.client();
    const result = unwrap(
      await api.GET('/v1/workspaces/{workspace}/agents', { params: { path: { workspace } } }),
    );
    // A column more once one of them has a fixed address.
    const named = result.data.some((a) => a.address);
    io.stdout(
      values.json
        ? `${JSON.stringify(result, null, 2)}\n`
        : table(
            result.data.map((a) => [
              a.id,
              a.deleted ? `${a.name} (deleted)` : a.name,
              a.ownerKind,
              a.owner?.email ?? '-',
              ...(named ? [a.address ?? '-'] : []),
            ]),
          ),
    );
    return 0;
  }

  if (action === 'create' && name && extra.length === 0) {
    if (values.owner !== undefined) {
      throw new CliError(
        'A person creates their own agents: leave out --owner. Use --workspace-agent for an agent the workspace owns.',
        2,
      );
    }
    const { api, workspace } = await io.client();
    let owner: { owner: string } | Record<string, never> = {};
    if (!values['workspace-agent']) {
      const email = unwrap(await api.GET('/v1/me')).principal.email;
      if (!email) throw new CliError('Your account has no email to own the agent.');
      owner = { owner: email };
    }
    const created = unwrap(
      await api.POST('/v1/workspaces/{workspace}/agents', {
        params: { path: { workspace } },
        body: { name, ...owner },
      }),
    );
    io.stdout(`${created.id}\n`);
    return 0;
  }

  if (action === 'delete' && name && extra.length === 0) {
    const { api, workspace } = await io.client();
    const agent = await findAgent(api, workspace, name);
    unwrap(
      await api.DELETE('/v1/workspaces/{workspace}/agents/{id}', {
        params: { path: { workspace, id: agent.id } },
      }),
    );
    io.stdout('deleted\n');
    return 0;
  }

  // One of the two: a name to give, or --remove.
  if (action === 'address' && name && extra.length === (values.remove ? 0 : 1)) {
    const { api, workspace } = await io.client();
    const agent = await findAgent(api, workspace, name);
    const params = { path: { workspace, id: agent.id } };
    const [address] = extra;
    const changed = unwrap(
      address === undefined
        ? await api.DELETE('/v1/workspaces/{workspace}/agents/{id}/address', { params })
        : await api.PUT('/v1/workspaces/{workspace}/agents/{id}/address', {
            params,
            body: { address },
          }),
    );
    io.stdout(changed.address ? `${changed.address}\n` : 'removed\n');
    return 0;
  }

  return usage(io, USAGE);
}
