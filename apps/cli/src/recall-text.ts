import { ONE_BRAIN_NOTICE } from '@useonebrain/sdk';
import { hookOutput, oneLine, printedJson } from './hook.ts';
import { chosenFloor, type RecallArgs } from './recall-ask.ts';

const SNIPPET_MAX = 300;
/** The lowest confidence shown when RECALL_MIN_CONFIDENCE sets none (D5). */
export const FLOOR_DEFAULT = 0.6;

/** What the search answered. */
export type Found = {
  data: {
    id: string;
    kind: string;
    path: string | null;
    snippet: string;
    confidence?: number;
    untrusted?: boolean;
    verify?: boolean;
    tentative?: boolean;
  }[];
  workspace: string;
};

/** What recall prints of `found`. `mode`: the server answered in its recall mode. */
export function recallText(
  found: Found,
  { values, limit }: RecallArgs,
  env: Record<string, string | undefined>,
  mode: boolean,
): string {
  if (values.json) return `${printedJson(found)}\n`;
  const chosen = chosenFloor(env);
  const floor = chosen ?? FLOOR_DEFAULT;
  // The server applies the floor; this holds it again, and keeps untrusted text out (D7). With
  // no floor chosen, one under it is shown only as what the mode marked tentative.
  const kept = found.data
    .filter((hit) => hit.kind !== 'person' && hit.untrusted !== true)
    .filter(
      (hit) =>
        (hit.confidence ?? 0) >= floor || (mode && chosen === null && hit.tentative === true),
    )
    .slice(0, limit);
  // A tentative one comes last, whatever its place: the agent reads the sure ones first.
  const shown = [
    ...kept.filter((hit) => hit.tentative !== true),
    ...kept.filter((hit) => hit.tentative === true),
  ];
  if (shown.length === 0) return '';
  const lines = shown.map((hit) => {
    const where = hit.kind === 'memory' || hit.path === null ? hit.id : hit.path;
    const sure =
      hit.tentative === true
        ? 'new, not confirmed'
        : `confidence ${(hit.confidence ?? 0).toFixed(2)}`;
    // verify: true (D40) reaches the agent in the text, as the brief marks it.
    const verify = hit.verify === true ? 'verify, ' : '';
    return `- ${oneLine(`${hit.kind} ${where}`)} (${verify}${sure}): ${oneLine(hit.snippet, SNIPPET_MAX)}`;
  });
  const text = [
    ONE_BRAIN_NOTICE,
    `One Brain memories for this prompt (workspace ${oneLine(found.workspace)}):`,
    ...lines,
  ].join('\n');
  return hookOutput(values.hook, 'prompt', text);
}
