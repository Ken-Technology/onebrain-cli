import { parseArgs } from 'node:util';
import { isOwnPath, refusal, whyPrivate } from '../capture/private.ts';
import { type Command, unwrap } from '../client.ts';

const USAGE = 'Usage: onebrain remember <text...|-> [--folder <path>] [--private] [--kind <kind>]';
// MEMORY_KINDS on the API's side.
const KINDS = [
  'fact',
  'decision',
  'preference',
  'procedure',
  'correction',
  'event',
  'opinion',
] as const;
type Kind = (typeof KINDS)[number];

export default {
  name: 'remember',
  describe: `Save a memory\n\n${USAGE}`,
  run: async (args, io) => {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: {
        folder: { type: 'string' },
        private: { type: 'boolean' },
        kind: { type: 'string' },
      },
    });
    const folder = values.folder?.replace(/^[\s/]+|[\s/]+$/g, '');
    if (values.private && folder && folder !== 'me' && !folder.startsWith('me/')) {
      io.stderr(`A private memory has no folder or one under me/: ${values.folder} is shared.\n`);
      return 2;
    }
    if (values.kind !== undefined && !KINDS.includes(values.kind as Kind)) {
      io.stderr(`--kind is one of ${KINDS.join(', ')}.\n${USAGE}\n`);
      return 2;
    }
    const given = positionals.join(' ');
    const text = given && given !== '-' ? given : await io.readStdin();
    if (!text?.trim()) {
      io.stderr(`${USAGE}\n`);
      return 2;
    }
    const why = whyPrivate(io.cwd, io.home);
    if (why && why.mark !== 'private') {
      io.stderr(`${refusal(why)}\n`);
      return 1;
    }
    // The server refuses a private memory in a shared folder.
    const dropped = why !== null && Boolean(folder) && !isOwnPath(folder);
    if (dropped) io.stderr(`Saved as private, not in ${values.folder}: ${why?.by} is private.\n`);
    const { api, workspace } = await io.client();
    const result = await api.POST('/v1/workspaces/{workspace}/memories', {
      params: { path: { workspace } },
      body: {
        text,
        ...(values.folder && !dropped ? { folder: values.folder } : {}),
        ...(values.private || why ? { visibility: 'private' as const } : {}),
        ...(values.kind ? { kind: values.kind as Kind } : {}),
      },
    });
    const saved = unwrap(result);
    // Where it went: the folder it is in (private: none), and how the folder map placed it when
    // it did (DEV-20545).
    io.stdout(
      `${saved.id}\nstatus: ${saved.status}\nfolder: ${saved.folder ?? 'private'}\n${saved.routed ? `routed: ${saved.routed}\n` : ''}`,
    );
    if (result.response.status === 200) io.stderr('Already saved.\n');
    return 0;
  },
} satisfies Command;
