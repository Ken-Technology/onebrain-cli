import { parseArgs } from 'node:util';
import { type Command, unwrap } from '../client.ts';
import { scopeFlags } from '../fail-open.ts';

const USAGE =
  'Usage: onebrain search <query...> [--kind file|skill|memory]... [--folder <path>] [--limit <n>] [--min-confidence <0-1>] [--scope <path>]... [--include-archived] [--json]';
const KINDS = ['file', 'skill', 'memory'] as const;
type Kind = (typeof KINDS)[number];

export default {
  name: 'search',
  describe: `Search files, skills and memories\n\n${USAGE}`,
  run: async (args, io) => {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: {
        kind: { type: 'string', multiple: true },
        folder: { type: 'string' },
        limit: { type: 'string' },
        'min-confidence': { type: 'string' },
        scope: { type: 'string', multiple: true },
        'include-archived': { type: 'boolean' },
        json: { type: 'boolean' },
      },
    });
    const query = positionals.join(' ').trim();
    const kinds = (values.kind ?? []) as string[];
    const limit = values.limit === undefined ? undefined : Number(values.limit);
    const floor =
      values['min-confidence'] === undefined ? undefined : Number(values['min-confidence']);
    const scope = scopeFlags(values.scope);
    if (
      !query ||
      kinds.some((k) => !KINDS.includes(k as Kind)) ||
      (limit !== undefined && !Number.isInteger(limit)) ||
      (floor !== undefined && !(floor >= 0 && floor <= 1))
    ) {
      io.stderr(`${USAGE}\n`);
      return 2;
    }
    const { api, workspace } = await io.client();
    const response = unwrap(
      await api.POST('/v1/workspaces/{workspace}/search', {
        params: { path: { workspace } },
        // The SDK types `limit` as required (the schema's output type); the API defaults it to 10.
        body: {
          query,
          ...(kinds.length ? { kinds: kinds as Kind[] } : {}),
          ...(values.folder ? { folder: values.folder } : {}),
          ...(limit !== undefined ? { limit } : {}),
          ...(floor !== undefined ? { minConfidence: floor } : {}),
          ...(scope.length ? { scope } : {}),
          ...(values['include-archived'] ? { includeArchived: true } : {}),
        } as { query: string; limit: number },
      }),
    );
    if (values.json) io.stdout(`${JSON.stringify(response, null, 2)}\n`);
    else {
      for (const hit of response.data) {
        const snippet = hit.snippet.replace(/\s*\n\s*/g, ' ').trim();
        const sure =
          hit.confidence === undefined ? '' : `  confidence ${hit.confidence.toFixed(2)}`;
        const flag = hit.untrusted ? '  untrusted' : '';
        io.stdout(
          `${hit.kind}  ${hit.path ?? hit.id}  ${hit.status}  ${hit.score.toFixed(3)}${sure}${flag}\n  ${snippet}\n`,
        );
      }
      if (response.data.length === 0) io.stderr('No results.\n');
    }
    if (!response.vector) io.stderr('Full-text only: the embedding service did not answer.\n');
    return 0;
  },
} satisfies Command;
