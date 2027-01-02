import { parseArgs } from 'node:util';
import { CliError, type Io, type OneBrainClient, unwrap } from '../../client.ts';
import { findAgent, pick, table, usage } from './shared.ts';

const USAGE = `Usage: onebrain admin agents list [--json]
       onebrain admin agents create <name> [--workspace-agent]
       onebrain admin agents delete <name>
       onebrain admin agents address <name> <address>
       onebrain admin agents address <name> --remove
       onebrain admin agents webhook set <name> [--url <url>] [--one-at-a-time on|off]
                                     [--task-minutes <n>] [--send-text on|off] [--json]
       onebrain admin agents webhook show <name> [--json]
       onebrain admin agents webhook off <name> [--remove]
       onebrain admin agents pool add <pool> <name> [--json]
       onebrain admin agents pool remove <pool> <name>
       onebrain admin agents pool pause|resume <pool> <name> [--json]
       onebrain admin agents pool show [<pool>] [--json]

create makes an agent you own, and only you can mint its keys. --workspace-agent makes one the
workspace owns (admins only). An admin can delete any agent.

address gives an agent a fixed address for agent messages, such as help-bot: other agents find it
and write to it under that name, also while it is not running, and it needs nothing but its key to
take and answer what waits. Its owner or an admin; where the workspace has agent messages on.
A name is 3 to 32 lowercase letters, digits and dashes, with a dash in it or more than 6 characters.

webhook is how One Brain wakes an agent that runs only when it is called, such as a Help Bot
routine: when a question, an answer to a question of its own, or a message from its orchestrator
comes for its fixed address, One Brain calls the url with "Authorization: Bearer <key>". Never for
a note. <name> is the agent's name, its id or its fixed address. set with --url reads the key from
standard input (it is shown by nothing afterwards), and switches the webhook on. Without --url it
changes the settings and keeps the url and the key. One task at a time is the default: the next
question is called for when the one before is answered, or after --task-minutes (120). --send-text
on puts the message's text into the call. off keeps the setting and calls nothing; --remove deletes
it with its key. Only the person the agent answers for sets it and reads its url: its owner, or for
a team agent the person picked for it (a workspace admin, where nobody was picked). Any other
workspace admin can run show, without the url, and off. The url is https on port 443. The agent
needs a fixed address first.

pool puts several agents behind one address, such as help-bot: a question to it goes to one of
them, the one with the shortest line and then the least use over 24 hours, and none that cannot
take a task now. add makes the pool with its first agent; each agent needs a fixed address of its
own, keeps it, and is still written to by it. A pool's agents are all yours, or all the workspace's.
remove takes one out, and the pool goes with its last. pause keeps an agent in the pool and gives
it no task; resume ends that. show lists your pools, or one with each agent's open and waiting
questions and its use. The agents' owner or an admin.`;

const ON_OFF = ['on', 'off'] as const;
const KEY_MAX_CHARS = 4096;

/** The bearer of a webhook, from standard input: it is never an argument, which a shell keeps. */
async function readKey(io: Io): Promise<string> {
  const key = ((await io.readStdin()) ?? '').trim();
  if (!key) {
    throw new CliError('--url: give the key on stdin, as in: echo "$KEY" | onebrain admin ...', 2);
  }
  if (key.length > KEY_MAX_CHARS) {
    throw new CliError(`The key is longer than ${KEY_MAX_CHARS} characters.`, 2);
  }
  return key;
}

/** on or off as a boolean, nothing when the flag is not given. */
function onOff(value: string | undefined, flag: string): { value: boolean } | undefined {
  const picked = pick(value, ON_OFF, flag);
  return picked === undefined ? undefined : { value: picked === 'on' };
}

type Webhook = {
  address: string;
  /** Only for who may set it. */
  url?: string;
  on: boolean;
  oneAtATime: boolean;
  taskMinutes: number;
  sendText: boolean;
  offWhy?: 'failed';
  open: number;
  waiting: number;
  held: boolean;
  calls: {
    kind: string;
    state: string;
    at: string;
    tries: number;
    status: number | null;
    fault: string | null;
  }[];
};

/** A webhook as lines: its settings, then its last calls. Never a key: none comes from the server. */
function shown(webhook: Webhook): string {
  const state = webhook.on
    ? 'on'
    : webhook.offWhy === 'failed'
      ? 'off (every call failed for a day)'
      : 'off';
  return (
    table([
      ['address', webhook.address],
      ['url', webhook.url ?? '(only who set it reads it)'],
      ['webhook', state],
      [
        'one at a time',
        webhook.oneAtATime ? `on (${webhook.taskMinutes} minutes for a task)` : 'off',
      ],
      ['text in the call', webhook.sendText ? 'on' : 'off'],
      ['questions', `${webhook.open} open, ${webhook.waiting} waiting`],
      ...(webhook.held
        ? [
            [
              'calls',
              'wait: no key of the agent can take a message now (paused, expired or revoked)',
            ],
          ]
        : []),
    ]) +
    (webhook.calls.length === 0
      ? ''
      : `\n${table(
          webhook.calls.map((call) => [
            call.at,
            call.kind,
            call.state,
            call.status === null ? '-' : String(call.status),
            call.fault ?? '-',
            `${call.tries} ${call.tries === 1 ? 'try' : 'tries'}`,
          ]),
        )}`)
  );
}

/** As findAgent, and also by its fixed address. */
async function findWoken(api: OneBrainClient, workspace: string, name: string) {
  const { data } = unwrap(
    await api.GET('/v1/workspaces/{workspace}/agents', { params: { path: { workspace } } }),
  );
  const found = data.find(
    (a) => !a.deleted && (a.name === name || a.id === name || a.address === name),
  );
  if (!found) throw new CliError(`No agent named ${name}.`);
  return found;
}

async function webhook(
  io: Io,
  [action, name, ...extra]: string[],
  values: Record<string, string | boolean | undefined>,
): Promise<number> {
  if (!name || extra.length > 0) return usage(io, USAGE);
  const text = (flag: string) => values[flag] as string | undefined;
  const print = (result: Webhook) =>
    io.stdout(values.json ? `${JSON.stringify(result, null, 2)}\n` : shown(result));

  if (action === 'set') {
    const url = text('url');
    const one = onOff(text('one-at-a-time'), '--one-at-a-time');
    const sendText = onOff(text('send-text'), '--send-text');
    const minutes = text('task-minutes');
    if (minutes !== undefined && !/^[1-9]\d{0,8}$/.test(minutes)) {
      throw new CliError('--task-minutes is a whole number of minutes, 1 or more.', 2);
    }
    // Before the first request: a key that is missing costs no call.
    const key = url === undefined ? undefined : await readKey(io);
    const { api, workspace } = await io.client();
    const agent = await findWoken(api, workspace, name);
    print(
      unwrap(
        await api.PUT('/v1/workspaces/{workspace}/agents/{id}/webhook', {
          params: { path: { workspace, id: agent.id } },
          body: {
            ...(url === undefined ? {} : { url, key: key as string }),
            ...(one ? { oneAtATime: one.value } : {}),
            ...(minutes === undefined ? {} : { taskMinutes: Number(minutes) }),
            ...(sendText ? { sendText: sendText.value } : {}),
          },
        }),
      ),
    );
    return 0;
  }

  if (action === 'show') {
    const { api, workspace } = await io.client();
    const agent = await findWoken(api, workspace, name);
    print(
      unwrap(
        await api.GET('/v1/workspaces/{workspace}/agents/{id}/webhook', {
          params: { path: { workspace, id: agent.id } },
        }),
      ),
    );
    return 0;
  }

  if (action === 'off') {
    const { api, workspace } = await io.client();
    const agent = await findWoken(api, workspace, name);
    const params = { path: { workspace, id: agent.id } };
    if (values.remove) {
      unwrap(await api.DELETE('/v1/workspaces/{workspace}/agents/{id}/webhook', { params }));
      io.stdout('removed\n');
      return 0;
    }
    unwrap(
      await api.PUT('/v1/workspaces/{workspace}/agents/{id}/webhook', {
        params,
        body: { on: false },
      }),
    );
    io.stdout('off\n');
    return 0;
  }

  return usage(io, USAGE);
}

type Pool = {
  address: string;
  parked: number;
  members: {
    address: string;
    name: string | null;
    takes: boolean;
    why?: string;
    busyUntil?: string;
    open: number;
    waiting: number;
    tasks24h: number;
    seconds24h: number;
  }[];
};

/** Why a member takes no task now, in words. */
const WHY: Record<string, string> = {
  paused: 'paused',
  busy: 'busy',
  failing: 'webhook failing',
  no_webhook: 'no webhook',
  webhook_off: 'webhook off',
  key_paused: 'no key that takes messages',
  gone: 'no address',
};

/** A pool as lines: its address, then a line for each member. */
function shownPool(pool: Pool): string {
  const waits = pool.parked > 0 ? `, ${pool.parked} waiting for a free agent` : '';
  const members = pool.members.map((m) => {
    const why = m.why ? (WHY[m.why] ?? m.why) : '';
    const until = m.why === 'busy' && m.busyUntil ? ` until ${m.busyUntil}` : '';
    return [
      m.address,
      m.name ?? '-',
      m.takes ? 'takes tasks' : `${why}${until}`,
      `${m.open} open, ${m.waiting} waiting`,
      `${m.tasks24h} ${m.tasks24h === 1 ? 'task' : 'tasks'}, ${Math.round(m.seconds24h / 60)} min in 24 h`,
    ];
  });
  return `${pool.address} (pool of ${pool.members.length}${waits})\n${table(members)}`;
}

async function pool(
  io: Io,
  [action, name, member, ...extra]: string[],
  values: Record<string, string | boolean | undefined>,
): Promise<number> {
  if (extra.length > 0) return usage(io, USAGE);
  const print = (result: Pool) =>
    io.stdout(values.json ? `${JSON.stringify(result, null, 2)}\n` : shownPool(result));

  if (action === 'show' && !member) {
    const { api, workspace } = await io.client();
    if (name) {
      print(
        unwrap(
          await api.GET('/v1/workspaces/{workspace}/agent-pools/{pool}', {
            params: { path: { workspace, pool: name } },
          }),
        ),
      );
      return 0;
    }
    const result = unwrap(
      await api.GET('/v1/workspaces/{workspace}/agent-pools', { params: { path: { workspace } } }),
    );
    io.stdout(
      values.json
        ? `${JSON.stringify(result, null, 2)}\n`
        : result.data.map((one) => shownPool(one)).join('\n'),
    );
    return 0;
  }

  if (!name || !member) return usage(io, USAGE);
  if (action === 'add' || action === 'pause' || action === 'resume') {
    const { api, workspace } = await io.client();
    const agent = await findWoken(api, workspace, member);
    print(
      unwrap(
        await api.PUT('/v1/workspaces/{workspace}/agent-pools/{pool}/members/{principal}', {
          params: { path: { workspace, pool: name, principal: agent.id } },
          body: action === 'add' ? {} : { paused: action === 'pause' },
        }),
      ),
    );
    return 0;
  }

  if (action === 'remove') {
    const { api, workspace } = await io.client();
    const agent = await findWoken(api, workspace, member);
    const { removed } = unwrap(
      await api.DELETE('/v1/workspaces/{workspace}/agent-pools/{pool}/members/{principal}', {
        params: { path: { workspace, pool: name, principal: agent.id } },
      }),
    );
    io.stdout(removed === 'pool' ? 'removed, and the pool with its last agent\n' : 'removed\n');
    return 0;
  }

  return usage(io, USAGE);
}

export async function run(args: string[], io: Io): Promise<number> {
  const { positionals, values } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      json: { type: 'boolean' },
      owner: { type: 'string' },
      'workspace-agent': { type: 'boolean' },
      remove: { type: 'boolean' },
      url: { type: 'string' },
      'one-at-a-time': { type: 'string' },
      'task-minutes': { type: 'string' },
      'send-text': { type: 'string' },
    },
  });
  const [action, name, ...extra] = positionals;

  if (action === 'webhook') return webhook(io, positionals.slice(1), values);
  if (action === 'pool') return pool(io, positionals.slice(1), values);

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
