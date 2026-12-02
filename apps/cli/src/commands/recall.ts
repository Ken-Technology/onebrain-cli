import { parseArgs } from 'node:util';
import { ONE_BRAIN_NOTICE } from '@useonebrain/sdk';
import { type Command, unwrap } from '../client.ts';
import {
  failOpen,
  hookInput,
  hookOutput,
  RECALL_BUDGET_MS,
  recallFloor,
  scopeFlags,
} from '../fail-open.ts';
import { scopeFor } from '../scope.ts';

const USAGE =
  'Usage: onebrain recall [<prompt...>] [--scope <path>]... [--limit <n>] [--hook <client>] [--json]';
const QUERY_MAX = 500; // the API's query limit
const SNIPPET_MAX = 300;

type Flags = { scope?: string[]; limit?: string; hook?: string; json?: boolean };

function parse(args: string[]): { values: Flags; words: string[]; limit: number } | null {
  try {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: {
        scope: { type: 'string', multiple: true },
        limit: { type: 'string' },
        hook: { type: 'string' },
        json: { type: 'boolean' },
      },
    });
    const limit = values.limit === undefined ? 3 : Number(values.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 10) return null;
    return { values, words: positionals, limit };
  } catch {
    return null;
  }
}

const oneLine = (text: string, max: number) => {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > max ? `${line.slice(0, max - 3)}...` : line;
};

export default {
  name: 'recall',
  describe: [
    'Print what One Brain knows about a prompt: at most three results it is sure of',
    '',
    USAGE,
    '',
    'Only results with confidence at least RECALL_MIN_CONFIDENCE (default 0.6) and none flagged',
    'untrusted. --hook <client> reads the prompt from the hook input on stdin (onebrain init writes',
    'it). It gives up after 1.5 seconds and prints nothing on any error, so it never holds up a prompt.',
  ].join('\n'),
  run: async (args, io) => {
    const parsed = parse(args);
    if (parsed === null) {
      io.stderr(`${USAGE}\n`);
      return 0;
    }
    const { values, words, limit } = parsed;
    return failOpen(io, RECALL_BUDGET_MS, async (client) => {
      const input = values.hook ? hookInput(await io.readStdin()) : { prompt: null, cwd: null };
      const prompt = words.join(' ') || input.prompt || '';
      // Cut without the trailing dots: the query is at most QUERY_MAX characters.
      const query = oneLine(prompt, QUERY_MAX + 3).slice(0, QUERY_MAX);
      if (query === '') return '';
      const given = scopeFlags(values.scope);
      const scope = scopeFor(io, given, input.cwd ?? io.cwd);
      // A .onebrain.json that cannot be used: no recall, not the whole workspace; a hook says why.
      if (!Array.isArray(scope))
        return values.hook ? hookOutput(values.hook, 'prompt', scope.bad) : '';
      const floor = recallFloor(io.env);
      const { api, workspace } = await client();
      const found = unwrap(
        await api.POST('/v1/workspaces/{workspace}/search', {
          params: { path: { workspace } },
          // The SDK types `limit` as required (the schema's output type).
          body: {
            query,
            limit,
            minConfidence: floor,
            ...(scope.length > 0 ? { scope } : {}),
          } as { query: string; limit: number },
        }),
      );
      if (values.json) return `${JSON.stringify(found, null, 2)}\n`;
      // The server applies the floor; this holds it again, and keeps untrusted text out (D7).
      const shown = found.data
        .filter((hit) => hit.kind !== 'person' && hit.untrusted !== true)
        .filter((hit) => (hit.confidence ?? 0) >= floor)
        .slice(0, limit);
      if (shown.length === 0) return '';
      const lines = shown.map((hit) => {
        const where = hit.kind === 'memory' || hit.path === null ? hit.id : hit.path;
        const sure = (hit.confidence ?? 0).toFixed(2);
        // verify: true (D40) reaches the agent in the text, as the brief marks it.
        const verify = hit.verify === true ? 'verify, ' : '';
        return `- ${hit.kind} ${where} (${verify}confidence ${sure}): ${oneLine(hit.snippet, SNIPPET_MAX)}`;
      });
      const text = [
        ONE_BRAIN_NOTICE,
        `One Brain memories for this prompt (workspace ${found.workspace}):`,
        ...lines,
      ].join('\n');
      return hookOutput(values.hook, 'prompt', text);
    });
  },
} satisfies Command;
