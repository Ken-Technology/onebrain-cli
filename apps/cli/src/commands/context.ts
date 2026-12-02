import { parseArgs } from 'node:util';
import { type Command, unwrap } from '../client.ts';
import { CONTEXT_BUDGET_MS, failOpen, hookInput, hookOutput, scopeFlags } from '../fail-open.ts';
import { scopeFor } from '../scope.ts';

const USAGE =
  'Usage: onebrain context [--scope <path>]... [--budget <n>] [--hook <client>] [--json]';

type Flags = { scope?: string[]; budget?: string; hook?: string; json?: boolean };

/** The flags, or null for a usage mistake (printed, and still exit 0). */
function flags(args: string[]): Flags | null {
  try {
    const { values } = parseArgs({
      args,
      options: {
        scope: { type: 'string', multiple: true },
        budget: { type: 'string' },
        hook: { type: 'string' },
        json: { type: 'boolean' },
      },
    });
    const budget = values.budget === undefined ? undefined : Number(values.budget);
    if (budget !== undefined && !(Number.isInteger(budget) && budget >= 200 && budget <= 4000)) {
      return null;
    }
    return values;
  } catch {
    return null;
  }
}

export default {
  name: 'context',
  describe: [
    'Print what an agent should know before it starts: the One Brain brief for this repository',
    '',
    USAGE,
    '',
    'The scope is --scope, else the scope in .onebrain.json at the repository root, else the whole',
    'workspace. A .onebrain.json it cannot use prints no brief, and one line on stderr saying why;',
    'with --hook that line is also the hook output, so the agent reads it and can fix the file.',
    '--hook <client> is how a session-start hook calls it (onebrain init writes it). It gives up',
    'after 3 seconds and prints nothing on any error, so it never holds up a session.',
  ].join('\n'),
  run: async (args, io) => {
    const values = flags(args);
    if (values === null) {
      io.stderr(`${USAGE}\n`);
      return 0;
    }
    return failOpen(io, CONTEXT_BUDGET_MS, async (client) => {
      const input = values.hook ? hookInput(await io.readStdin()) : { prompt: null, cwd: null };
      const given = scopeFlags(values.scope);
      const scope = scopeFor(io, given, input.cwd ?? io.cwd);
      // A .onebrain.json that cannot be used: no brief, not the whole workspace; a hook says why.
      if (!Array.isArray(scope))
        return values.hook ? hookOutput(values.hook, 'start', scope.bad) : '';
      const { api, workspace } = await client();
      const brief = unwrap(
        await api.GET('/v1/workspaces/{workspace}/context', {
          params: {
            path: { workspace },
            query: {
              ...(scope.length > 0 ? { scope } : {}),
              ...(values.budget ? { budget: Number(values.budget) } : {}),
            },
          },
        }),
      );
      if (values.json) return `${JSON.stringify(brief, null, 2)}\n`;
      return hookOutput(values.hook, 'start', brief.text);
    });
  },
} satisfies Command;
