import { parseArgs } from 'node:util';
import { CliError, type Command, type Io, unwrap } from '../client.ts';
import { oneLine, printedJson, scopeFlags } from '../hook.ts';
import { sentScope, withoutSecrets } from '../recall-ask.ts';
import { printEach } from '../several.ts';

const USAGE =
  'Usage: onebrain search <query...> [--also <question>]... [--kind file|memory]... [--folder <path>] [--limit <n>] [--min-confidence <0-1>] [--scope <path>]... [--include-archived] [--json]';
// `skill` still works for a script that passes it; the help no longer names it.
const KINDS = ['file', 'skill', 'memory'] as const;
type Kind = (typeof KINDS)[number];

export default {
  name: 'search',
  describe: `Search files and memories\n\n${USAGE}\n\n--also asks another question in the same run, with the same flags.`,
  run: async (args, io) => {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: {
        also: { type: 'string', multiple: true },
        kind: { type: 'string', multiple: true },
        folder: { type: 'string' },
        limit: { type: 'string' },
        'min-confidence': { type: 'string' },
        scope: { type: 'string', multiple: true },
        'include-archived': { type: 'boolean' },
        json: { type: 'boolean' },
      },
    });
    const questions = [positionals.join(' '), ...(values.also ?? [])].map((one) => one.trim());
    const kinds = (values.kind ?? []) as string[];
    const limit = values.limit === undefined ? undefined : Number(values.limit);
    const floor =
      values['min-confidence'] === undefined ? undefined : Number(values['min-confidence']);
    const scope = await sentScope(scopeFlags(values.scope));
    if (!Array.isArray(scope)) throw new CliError(scope.bad);
    if (
      questions.includes('') ||
      kinds.some((k) => !KINDS.includes(k as Kind)) ||
      (limit !== undefined && !Number.isInteger(limit)) ||
      (floor !== undefined && !(floor >= 0 && floor <= 1))
    ) {
      io.stderr(`${USAGE}\n`);
      return 2;
    }
    const { api, workspace } = await io.client();
    return printEach(
      io,
      questions,
      { name: 'query', json: values.json ?? false },
      async (question) => {
        const query = await withoutSecrets(question);
        if (query === '') {
          throw new CliError('Nothing was asked: without its secrets the question is empty.');
        }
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
        const print = (out: Pick<Io, 'stdout' | 'stderr'>) => {
          if (values.json) out.stdout(`${printedJson(response)}\n`);
          else {
            for (const hit of response.data) {
              const sure =
                hit.confidence === undefined ? '' : `  confidence ${hit.confidence.toFixed(2)}`;
              const flag = hit.untrusted ? '  untrusted' : '';
              // A memory's path is only its folder: read and forget take its id.
              const memory = hit.kind === 'memory';
              const where = memory || hit.path === null ? hit.id : hit.path;
              const folder = memory && hit.path !== null ? `  folder ${oneLine(hit.path)}` : '';
              const [name, status] = [oneLine(where), oneLine(hit.status)];
              out.stdout(
                `${oneLine(hit.kind)}  ${name}  ${status}  ${hit.score.toFixed(3)}${sure}${flag}${folder}\n  ${oneLine(hit.snippet)}\n`,
              );
            }
            if (response.data.length === 0) out.stderr('No results.\n');
          }
          if (!response.vector) {
            out.stderr('Full-text only: the embedding service did not answer.\n');
          }
        };
        return { data: response, print };
      },
    );
  },
} satisfies Command;
