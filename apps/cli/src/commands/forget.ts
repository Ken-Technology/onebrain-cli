import { parseArgs } from 'node:util';
import { refusal, whyPrivate } from '../capture/private.ts';
import { type Command, unwrap } from '../client.ts';

const USAGE = 'Usage: onebrain forget <id> --reason <why> [--correction <text|->]';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export default {
  name: 'forget',
  describe: [
    'Retire a memory that is wrong or out of date',
    '',
    USAGE,
    '',
    '--correction saves what is true instead, in the same folder; - reads it from stdin.',
    'In a folder marked with onebrain private it is saved as private.',
  ].join('\n'),
  run: async (args, io) => {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: { reason: { type: 'string' }, correction: { type: 'string' } },
    });
    const [id] = positionals;
    const correction = values.correction === '-' ? await io.readStdin() : values.correction;
    // A correction asked for and empty is refused, never dropped: the old memory would go for good.
    const missing = values.correction !== undefined && !correction?.trim();
    if (!id || !UUID.test(id) || positionals.length > 1 || !values.reason?.trim() || missing) {
      if (id && !UUID.test(id)) {
        io.stderr(`${id} is not a memory id: onebrain search prints the id of each memory.\n`);
      }
      io.stderr(`${USAGE}\n`);
      return 2;
    }
    const why = whyPrivate(io.cwd, io.home);
    if (why && why.mark !== 'private') {
      io.stderr(`${refusal(why)}\n`);
      return 1;
    }
    const { api, workspace } = await io.client();
    const path = { workspace, id };
    // The server saves a correction where the old memory is. From a private folder that must be a
    // place only this person reads; else it is a private save of its own, made first: when it is
    // refused, nothing is retired.
    const apart =
      why !== null &&
      typeof correction === 'string' &&
      unwrap(await api.GET('/v1/workspaces/{workspace}/memories/{id}', { params: { path } }))
        .visibility !== 'private';
    const saved = apart
      ? unwrap(
          await api.POST('/v1/workspaces/{workspace}/memories', {
            params: { path: { workspace } },
            body: { text: correction, visibility: 'private' },
          }),
        )
      : null;
    if (saved) {
      io.stderr(`The correction is saved as private (${saved.id}): ${why?.by} is private.\n`);
    }
    const { memory, ...answer } = unwrap(
      await api.POST('/v1/workspaces/{workspace}/memories/{id}/forget', {
        params: { path },
        body: { reason: values.reason, ...(correction && !saved ? { correction } : {}) },
      }),
    );
    const replacement = saved ?? answer.replacement;
    io.stdout(`${memory.id}\nstatus: ${memory.status}\n`);
    if (replacement) {
      io.stdout(
        `replaced by: ${replacement.id}\nstatus: ${replacement.status}\nfolder: ${replacement.folder ?? 'private'}\n`,
      );
    }
    return 0;
  },
} satisfies Command;
