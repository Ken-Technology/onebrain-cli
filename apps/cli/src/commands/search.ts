import { parseArgs } from 'node:util';
import { CliError, type Command, type Io, unwrap } from '../client.ts';
import { oneLine, printedJson, scopeFlags } from '../hook.ts';
import { sentScope, withoutSecrets } from '../recall-ask.ts';
import { printEach } from '../several.ts';

const USAGE =
  'Usage: onebrain search <query...> [--also <question>]... [--kind file|memory]... [--folder <path>] [--limit <n>] [--min-confidence <0-1>] [--scope <path>]... [--include-archived] [--json]';
/**
 * The first hits show their whole snippet, those after them its first half (DEV-35567): a hit that
 * far down is rarely the one, and its path or id, which is what `onebrain read` takes, stays.
 * --json has every snippet whole. The MCP server holds the same two numbers (mcp/items.ts).
 */
const WHOLE_HITS = 5;
const SHORT_SNIPPET = 120;
/**
 * How many hits a question shows when --limit names no number (DEV-35567). The API's own default
 * is 10; on the cases measured nothing an agent looked for stood ninth or tenth. The MCP server
 * holds the same number (mcp/tools.ts).
 */
const DEFAULT_HITS = 8;
/** Under a list that the default cut: how to see more of it. */
const MORE = 'More: --limit 20';
/** In the place of a hit's text that an earlier question of the same run printed. */
const SAME_ABOVE = '(same text as above)';
// `skill` still works for a script that passes it; the help no longer names it.
const KINDS = ['file', 'skill', 'memory'] as const;
type Kind = (typeof KINDS)[number];

export default {
  name: 'search',
  describe: `Search files and memories\n\n${USAGE}\n\n--also asks another question in the same run, with the same flags: a hit that an earlier question of the run showed prints its line, and its text only when it differs. Hits are printed best first, 8 of them unless --limit names another number (1 to 50). Those after the fifth show the start of their text: onebrain read <path or id> has the rest, --json every snippet whole and each hit's score. A file's path ends in the parts that matched (notes/plan.md:3+6-7): onebrain read with that prints those parts, and with the path alone the whole file.`,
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
    const folder = await sentScope(values.folder === undefined ? [] : [values.folder], 'folder');
    if (!Array.isArray(folder)) throw new CliError(folder.bad);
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
    // What this run printed of each hit, by its path or id: the questions of one run are about one
    // task and share hits, and a text that stands above is not printed again (DEV-35567).
    const printed = new Map<string, string>();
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
              // --json is the API's answer as it is, with the API's own default.
              ...(limit !== undefined ? { limit } : values.json ? {} : { limit: DEFAULT_HITS }),
              ...(floor !== undefined ? { minConfidence: floor } : {}),
              ...(scope.length ? { scope } : {}),
              ...(values['include-archived'] ? { includeArchived: true } : {}),
            } as { query: string; limit: number },
          }),
        );
        const print = (out: Pick<Io, 'stdout' | 'stderr'>) => {
          if (values.json) out.stdout(`${printedJson(response)}\n`);
          else {
            for (const [at, hit] of response.data.entries()) {
              const sure =
                hit.confidence === undefined ? '' : `  confidence ${hit.confidence.toFixed(2)}`;
              const flag = hit.untrusted ? '  untrusted' : '';
              // A memory's path is only its folder: read and forget take its id.
              const memory = hit.kind === 'memory';
              // A file's path with the parts that matched: `onebrain read` of it reads those.
              const part = hit.parts ? `:${hit.parts}` : '';
              const where = memory || hit.path === null ? hit.id : `${hit.path}${part}`;
              const folder = memory && hit.path !== null ? `  folder ${oneLine(hit.path)}` : '';
              // A memory is unreviewed or accepted. A file is always accepted, so its line does
              // not say it. The score is not printed (DEV-35567): the order is the ranking, and
              // --json has the number.
              const status = memory || hit.status !== 'accepted' ? `  ${oneLine(hit.status)}` : '';
              const text = oneLine(hit.snippet, at < WHOLE_HITS ? undefined : SHORT_SNIPPET);
              // Above already: the same text, or the whole of what is cut short here. A file is
              // the same hit whichever parts a question names of it, so its line keeps its own.
              const item = memory || hit.path === null ? hit.id : hit.path;
              const before = printed.get(item);
              const above =
                before !== undefined &&
                (before === text || (text.endsWith('...') && before.startsWith(text.slice(0, -3))));
              if (!above) printed.set(item, text);
              out.stdout(
                `${oneLine(hit.kind)}  ${oneLine(where)}${status}${sure}${flag}${folder}\n  ${above ? SAME_ABOVE : text}\n`,
              );
            }
            // A full list may go on. It says so under the hits, where a run of several
            // questions shows which list it is about.
            if (limit === undefined && response.data.length >= DEFAULT_HITS) {
              out.stdout(`${MORE}\n`);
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
