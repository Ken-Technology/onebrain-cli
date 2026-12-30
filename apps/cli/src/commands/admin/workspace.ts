import { parseArgs } from 'node:util';
import { apiUrl, type CliClient, CliError, type Io, unwrap } from '../../client.ts';
import { pick, table, usage } from './shared.ts';

const USAGE = `Usage: onebrain admin workspace list
       onebrain admin workspace create <slug> [--name <name>] [--org <organization id>]
       onebrain admin workspace set [<slug>] --transcript-days <days>|forever
       onebrain admin workspace set <slug> --agents-may-widen on|off
       onebrain admin workspace set <slug> --agent-messages on|off
       onebrain admin workspace set [<slug>] --capture-sessions person|all
       onebrain admin workspace set [<slug>] --capture-quiet-minutes <minutes>|default
       onebrain admin workspace revoke-key <slug> --yes
       onebrain admin workspace delete <slug> --yes

set --transcript-days: how long a captured session's transcript is kept, 30 to 3650 days, or
forever, where the server has TRANSCRIPT_RETENTION=on (elsewhere nothing is removed). Its summary
and the memories drawn from it stay. Without <slug>, the current workspace.
set --agent-messages: whether the workspace's AI agents may message each other. Off by default.
set --capture-sessions: which agent sessions the machines of the team send: person (the default),
only those a person drove; all, automated runs too, also those of the last 30 days that are still
on a machine. Sessions another program started through the Agent SDK count as automated.
set --capture-quiet-minutes: how long a session rests before a part of it goes up, 1 to 43200
minutes; default is 30 seconds. A machine follows a change of either within about ten minutes.`;

/** The settings that are on or off. */
const SWITCHES = ['agents-may-widen', 'agent-messages'] as const;

/** How often a delete asks whether the workspace is gone yet, and for how long (the job's expiry). */
const GONE_POLL_MS = 2_000;
const GONE_WAIT_MS = 20 * 60_000;

/**
 * DELETE answers 202 and the server removes the workspace in the background (DEV-17155): wait
 * until GET answers 404. False when it is still there after GONE_WAIT_MS.
 */
async function waitUntilGone(api: CliClient['api'], slug: string): Promise<boolean> {
  const deadline = Date.now() + GONE_WAIT_MS;
  for (;;) {
    const read = await api.GET('/v1/workspaces/{workspace}', {
      params: { path: { workspace: slug } },
    });
    if (read.response.status === 404) return true;
    // A read that meets the job's last statement, the delete of the workspace row, waits for it
    // and then fails (500): the server is still at it, so ask again. Any other refusal ends the
    // wait with its message.
    if (read.response.status < 500) unwrap(read);
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, GONE_POLL_MS));
  }
}

/** --transcript-days as whole days, or null for forever. The API judges the range (30 to 3650). */
function transcriptDays(value: string | undefined): number | null {
  if (value === 'forever') return null;
  if (value === undefined || !/^\d{1,5}$/.test(value)) {
    throw new CliError(
      '--transcript-days takes a whole number of days from 30 to 3650, or forever.',
      2,
    );
  }
  return Number(value);
}

/** --capture-quiet-minutes as whole minutes, or null for the default. The API judges the range. */
function quietMinutes(value: string): number | null {
  if (value === 'default') return null;
  if (!/^\d{1,5}$/.test(value)) {
    throw new CliError(
      '--capture-quiet-minutes takes a whole number of minutes from 1 to 43200, or default.',
      2,
    );
  }
  return Number(value);
}

export async function run(args: string[], io: Io): Promise<number> {
  const { positionals, values } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      name: { type: 'string' },
      org: { type: 'string' },
      yes: { type: 'boolean' },
      'transcript-days': { type: 'string' },
      'agents-may-widen': { type: 'string' },
      'agent-messages': { type: 'string' },
      'capture-sessions': { type: 'string' },
      'capture-quiet-minutes': { type: 'string' },
    },
  });
  const [action, slug, ...extra] = positionals;

  if (action === 'list' && !slug) {
    const { api } = await io.client({ needWorkspace: false });
    const me = unwrap(await api.GET('/v1/me'));
    const rows = me.workspaces.map((w) => [
      `${w.slug === me.currentWorkspace?.slug ? '*' : ' '} ${w.slug}`,
      w.name,
      w.role ?? '',
    ]);
    io.stdout(table(rows));
    return 0;
  }

  if (action === 'create' && slug && extra.length === 0) {
    const { api } = await io.client({ needWorkspace: false });
    let organization = values.org;
    if (!organization) {
      const { organizations } = unwrap(await api.GET('/v1/me'));
      const [only] = organizations;
      if (organizations.length === 1 && only) organization = only.id;
      else {
        const list = organizations.map((o) => `${o.id} (${o.name})`).join(', ');
        io.stderr(
          organizations.length === 0
            ? 'Pass --org <organization id> (the bootstrap command printed it).\n'
            : `Pass --org with one of: ${list}.\n`,
        );
        return 2;
      }
    }
    const created = unwrap(
      await api.POST('/v1/organizations/{organization}/workspaces', {
        params: { path: { organization } },
        body: { name: values.name ?? slug, slug },
      }),
    );
    io.stdout(`${created.id}\n`);
    return 0;
  }

  // DEV-20542: whether an agent may move memories into a folder more people read. DEV-33599: whether
  // agents may message each other. Both off by default. One setting a call: --transcript-days goes
  // alone (below).
  const flag = SWITCHES.find((name) => values[name] !== undefined);
  if (action === 'set' && extra.length === 0 && flag) {
    const others = ['transcript-days', 'capture-sessions', 'capture-quiet-minutes'] as const;
    const alone = [...SWITCHES, ...others].every(
      (name) => name === flag || values[name] === undefined,
    );
    if (!slug || !alone) return usage(io, USAGE);
    const to = pick(values[flag], ['on', 'off'] as const, `--${flag}`);
    if (to === undefined) return usage(io, USAGE);
    const on = to === 'on';
    const { api } = await io.client({ needWorkspace: false });
    const answer = await api.PATCH('/v1/workspaces/{workspace}', {
      params: { path: { workspace: slug } },
      body: flag === 'agent-messages' ? { agentMessages: on } : { agentsMayWiden: on },
    });
    // A connected machine signs in as an agent, and only an admin who is a person may do this.
    if (flag === 'agent-messages' && answer.response.status === 403) {
      const page = `${apiUrl(io.env, io.home)}/admin/settings?workspace=${encodeURIComponent(slug)}`;
      throw new CliError(
        `An admin switches agent messages on or off in the browser, signed in as a person: ${page}`,
      );
    }
    const updated = unwrap(answer);
    const now = flag === 'agent-messages' ? updated.agentMessages : updated.agentsMayWiden;
    io.stdout(`${flag.replaceAll('-', ' ')}: ${now ? 'on' : 'off'}\n`);
    return 0;
  }

  // DEV-34294: what the machines of the team send of their sessions.
  const which = values['capture-sessions'];
  const quiet = values['capture-quiet-minutes'];
  if (action === 'set' && extra.length === 0 && (which ?? quiet) !== undefined) {
    if ((which !== undefined && quiet !== undefined) || values['transcript-days'] !== undefined) {
      return usage(io, USAGE);
    }
    const captureSessions = pick(which, ['person', 'all'] as const, '--capture-sessions');
    const body =
      quiet === undefined ? { captureSessions } : { captureQuietMinutes: quietMinutes(quiet) };
    const { api, workspace } = await io.client(slug ? { needWorkspace: false } : {});
    const updated = unwrap(
      await api.PATCH('/v1/workspaces/{workspace}', {
        params: { path: { workspace: slug ?? workspace } },
        body,
      }),
    );
    const minutes = updated.captureQuietMinutes;
    io.stdout(
      quiet === undefined
        ? `sessions sent: ${updated.captureSessions === 'all' ? 'all, automated runs too' : 'only those a person drove'}\n`
        : `a session rests ${minutes ? `${minutes} minutes` : '30 seconds'} before a part of it is sent\n`,
    );
    return 0;
  }

  if (action === 'set' && extra.length === 0) {
    const days = transcriptDays(values['transcript-days']);
    const { api, workspace } = await io.client(slug ? { needWorkspace: false } : {});
    const target = slug ?? workspace;
    unwrap(
      await api.PATCH('/v1/workspaces/{workspace}', {
        params: { path: { workspace: target } },
        body: { transcriptRetentionDays: days },
      }),
    );
    io.stdout(
      days === null
        ? `Transcripts in ${target} are kept until someone deletes them.\n`
        : `Transcripts in ${target} are kept ${days} days.\n`,
    );
    return 0;
  }

  if ((action === 'revoke-key' || action === 'delete') && slug && extra.length === 0) {
    if (!values.yes) throw new CliError('This cannot be undone. Run it again with --yes.', 2);
    const { api } = await io.client({ needWorkspace: false });
    const params = { params: { path: { workspace: slug } } };
    if (action === 'revoke-key') {
      unwrap(await api.POST('/v1/workspaces/{workspace}/key/revoke', params));
      io.stdout('revoked\n');
      return 0;
    }
    unwrap(await api.DELETE('/v1/workspaces/{workspace}', params));
    if (await waitUntilGone(api, slug)) {
      io.stdout('deleted\n');
    } else {
      io.stderr(`The server is still deleting ${slug}; it finishes on its own.\n`);
      io.stdout('deleting\n');
    }
    return 0;
  }

  return usage(io, USAGE);
}
