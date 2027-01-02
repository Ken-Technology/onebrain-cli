import { noteRefusal, refusedBy } from '../capture/refusal.ts';
import { ApiError, type Command, unwrap } from '../client.ts';
import { failOpen } from '../fail-open.ts';
import { hookOutput } from '../hook.ts';
import {
  maskedSearch,
  parseRecall,
  RECALL_BUDGET_MS,
  RECALL_USAGE,
  recallAsk,
  recallMode,
} from '../recall-ask.ts';
import { FLOOR_DEFAULT, type Found, recallText } from '../recall-text.ts';

// The long way: the entry tries recall-quick.ts first, which asks and prints the same.
export default {
  name: 'recall',
  describe: [
    'Print what One Brain knows about a prompt: at most three memories about it, or nothing',
    '',
    RECALL_USAGE,
    '',
    'Only memories close enough to the prompt, none flagged untrusted; a new or imported one not',
    'confirmed yet comes last, marked (new, not confirmed). RECALL_MIN_CONFIDENCE, when set, is the',
    'lowest confidence shown. A prompt with no subject of its own (a slash command, "yes", "undo that")',
    'asks nothing. --hook <client> reads the prompt from the hook input on stdin (onebrain connect',
    'writes it). It gives up after 1.5 seconds and prints nothing on any error, so it never holds',
    'up a prompt.',
  ].join('\n'),
  run: async (args, io) => {
    const parsed = parseRecall(args);
    if (parsed === null) {
      io.stderr(`${RECALL_USAGE}\n`);
      return 0;
    }
    return failOpen(io, RECALL_BUDGET_MS, async (client) => {
      const asked = await recallAsk(parsed, io);
      if (asked.print !== undefined) return asked.print;
      const masked = await maskedSearch(asked.body);
      if (masked === null) return '';
      if ('bad' in masked) {
        io.stderr(`${masked.bad}\n`);
        return parsed.values.hook ? hookOutput(parsed.values.hook, 'prompt', masked.bad) : '';
      }
      if (await refusedBy(io, () => client({ needWorkspace: false }))) return '';
      const { api, workspace } = await client();
      const search = (body: Record<string, unknown>) =>
        api.POST('/v1/workspaces/{workspace}/search', {
          params: { path: { workspace } },
          body: { ...masked, ...body },
        });
      // The recall mode decides what is close enough and marks what is new; without a floor chosen
      // the server's own rule decides (0.5, an import 0.45).
      const mode = recallMode(io.env);
      let found: Found;
      try {
        found = unwrap(await search(mode));
      } catch (error) {
        // A server older than the mode refuses it (400): ask as before, with the floor.
        if (!(error instanceof ApiError) || error.status !== 400) {
          if (error instanceof ApiError) noteRefusal(io, error.status, { error });
          throw error;
        }
        found = unwrap(await search({ minConfidence: mode.minConfidence ?? FLOOR_DEFAULT }));
        return recallText(found, parsed, io.env, false);
      }
      return recallText(found, parsed, io.env, true);
    });
  },
} satisfies Command;
