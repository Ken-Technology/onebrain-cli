import { parseArgs } from 'node:util';
import { type Command, unwrap } from '../client.ts';

const USAGE = 'Usage: onebrain who <topic> [--json]';

type Counts = { files: number; memories: number; edits: number; citations: number };

/** "1 file, 2 memories, 3 citations": the counts above 0, as GET experts gives them. */
function words(expert: Counts): string {
  const parts: [number, string, string][] = [
    [expert.files, 'file', 'files'],
    [expert.memories, 'memory', 'memories'],
    [expert.edits, 'edit', 'edits'],
    [expert.citations, 'citation', 'citations'],
  ];
  return parts
    .filter(([n]) => n > 0)
    .map(([n, one, many]) => `${n} ${n === 1 ? one : many}`)
    .join(', ');
}

export default {
  name: 'who',
  describe: `Who knows about a topic: the people and agents who wrote, edited, saved and were cited most on it\n\n${USAGE}`,
  run: async (args, io) => {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: { json: { type: 'boolean' } },
    });
    const topic = positionals.join(' ').trim();
    if (!topic || topic.length > 200) {
      io.stderr(`${USAGE}\n`);
      return 2;
    }
    const { api, workspace } = await io.client();
    const response = unwrap(
      await api.GET('/v1/workspaces/{workspace}/experts', {
        params: { path: { workspace }, query: { q: topic } },
      }),
    );
    if (values.json) {
      io.stdout(`${JSON.stringify(response, null, 2)}\n`);
      return 0;
    }
    for (const expert of response.data) {
      io.stdout(`${expert.name}  ${expert.kind}  score ${expert.score}\n  ${words(expert)}\n`);
    }
    if (response.data.length === 0) {
      io.stderr('No one yet: nothing on this topic that you can read.\n');
    }
    return 0;
  },
} satisfies Command;
