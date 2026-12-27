import { parseArgs } from 'node:util';
import { type Io, unwrap } from '../../client.ts';
import { usage } from './shared.ts';

export const USAGE = `Usage: onebrain admin erase (--email <email> | --name <name>) [--wait] [--json]

Erases a person from the workspace: deletes every memory that holds the email or the name, and masks it in every source, file version and message between agents. A name is the person's full name, two words or more: one word would erase that word everywhere. Workspace admins only. Prints the erasure's id and state; with --wait, waits until it ends and prints what it erased.`;

/** How long --wait waits between two reads of the erasure. */
export const WAIT_MS = 2_000;
/** The eleven counts in the order they print, each with its words. */
const COUNTS = [
  ['memories', 'memories'],
  ['sources', 'sources'],
  ['forgotten', 'forgotten'],
  ['chunks', 'chunks'],
  ['evidence', 'evidence quotes'],
  ['extractions', 'extractions'],
  ['fileVersions', 'file versions'],
  ['improvements', 'improvements'],
  ['descriptions', 'descriptions'],
  ['skillVersions', 'skill versions'],
  ['messages', 'messages'],
] as const;
const nap = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Erases a person from the workspace (D28): asks for the erasure and, with --wait, waits for its counts. */
export async function run(
  args: string[],
  io: Io,
  sleep: (ms: number) => Promise<void> = nap,
): Promise<number> {
  const { positionals, values } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      email: { type: 'string' },
      name: { type: 'string' },
      wait: { type: 'boolean' },
      json: { type: 'boolean' },
    },
  });
  const { email, name } = values;
  if (positionals.length > 0 || (email === undefined) === (name === undefined)) {
    return usage(io, USAGE);
  }

  const { api, workspace } = await io.client();
  let erasure = unwrap(
    await api.POST('/v1/workspaces/{workspace}/erasure', {
      params: { path: { workspace } },
      body: email !== undefined ? { email } : { name: name as string },
    }),
  );
  while (values.wait && (erasure.state === 'queued' || erasure.state === 'running')) {
    await sleep(WAIT_MS);
    erasure = unwrap(
      await api.GET('/v1/workspaces/{workspace}/erasure/{id}', {
        params: { path: { workspace, id: erasure.id } },
      }),
    );
  }
  if (values.json) {
    io.stdout(`${JSON.stringify(erasure, null, 2)}\n`);
  } else {
    const c = erasure.counts;
    // A server from before a count was added does not send it.
    const erased = c
      ? `: ${COUNTS.map(([key, words]) => `${words} ${c[key] ?? 0}`).join(', ')}`
      : '';
    io.stdout(`${erasure.id} ${erasure.state}${erased}\n`);
  }
  return erasure.state === 'failed' ? 1 : 0;
}
