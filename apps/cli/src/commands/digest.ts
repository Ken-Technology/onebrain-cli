import { parseArgs } from 'node:util';
import { type Command, unwrap } from '../client.ts';

const USAGE = 'Usage: onebrain digest [--week <YYYY-Www>] [--json]';
const WEEK = /^\d{4}-W(0[1-9]|[1-4]\d|5[0-3])$/;

type Applied = {
  path: string;
  title: string;
  version: number | null;
  undo: { path: string; version: number } | { path: string; delete: true } | null;
  revertedAt: string | null;
  revertReason: string | null;
};
type Digest = {
  week: string;
  from: string;
  to: string;
  applied: Applied[];
  dropped: { total: number; byReason: Record<string, number | undefined> };
  merges?: { count: number };
  archives?: { count: number };
  contradictions?: { memoryId: string; otherId: string; confidence: number }[];
  mostUsed?: { kind: string; title: string; uses: number }[];
  accuracy?:
    | (Record<'sampled' | 'right' | 'wrong' | 'duplicate' | 'stale' | 'sensitive', number> & {
        byConfidence?: { from: number; to: number; sampled: number; right: number }[];
      })
    | null;
  private?: {
    applied: number;
    dropped: number;
    byReason?: Record<string, number | undefined>;
    archived: number;
    merges?: number;
    items?: Applied[];
  };
};

const day = (at: string) => at.slice(0, 10);

/** A count by reason as `reason n, ...`, the empty ones left out. */
const reasonList = (byReason: Record<string, number | undefined>) =>
  Object.entries(byReason)
    .filter(([, n]) => (n ?? 0) > 0)
    .map(([reason, n]) => `${reason} ${n}`)
    .join(', ');

/** One applied change, shared or private: its path, title and version, then its revert or its undo. */
function changeLines(change: Applied): string[] {
  const version = change.version === null ? '' : `  version ${change.version}`;
  const lines = [`  ${change.path}  ${change.title}${version}`];
  if (change.revertedAt) {
    lines.push(`    reverted ${day(change.revertedAt)} (${change.revertReason ?? 'unknown'})`);
  } else if (change.undo && 'delete' in change.undo) {
    // A change that created the file: deleting it undoes it (DELETE nodes).
    lines.push(`    undo: delete ${change.undo.path}`);
  } else if (change.undo) {
    // The API's undo is POST files/restore { path, version }; the CLI has no restore command.
    lines.push(`    undo: restore ${change.undo.path} to version ${change.undo.version}`);
  }
  return lines;
}

/** The digest as lines a person reads: each part that has something, in the API's order. */
export function formatDigest(digest: Digest): string {
  const last = new Date(new Date(digest.to).getTime() - 86_400_000).toISOString();
  const lines = [`Week ${digest.week} (${day(digest.from)} to ${day(last)})`, ''];
  lines.push(`Applied (${digest.applied.length})`);
  for (const change of digest.applied) lines.push(...changeLines(change));
  const reasons = reasonList(digest.dropped.byReason);
  lines.push(`Dropped (${digest.dropped.total})${reasons ? `: ${reasons}` : ''}`);
  if (digest.merges && digest.archives) {
    lines.push(`Merged ${digest.merges.count}, archived ${digest.archives.count}`);
  }
  if (digest.contradictions?.length) {
    lines.push(`Contradictions kept at low confidence (${digest.contradictions.length})`);
    for (const c of digest.contradictions) {
      lines.push(`  ${c.memoryId} contradicts ${c.otherId}  confidence ${c.confidence.toFixed(2)}`);
    }
  }
  if (digest.mostUsed?.length) {
    lines.push('Most used');
    for (const item of digest.mostUsed) {
      lines.push(`  ${item.kind}  ${item.title}  ${item.uses} uses`);
    }
  }
  if (digest.accuracy !== undefined) {
    const a = digest.accuracy;
    lines.push(
      a
        ? `Accuracy: ${a.sampled} sampled, ${a.right} right, ${a.wrong} wrong, ${a.duplicate} duplicate, ${a.stale} stale, ${a.sensitive} sensitive`
        : 'Accuracy: nothing sampled',
    );
    for (const band of a?.byConfidence ?? []) {
      if (band.sampled === 0) continue;
      lines.push(`  confidence ${band.from} to ${band.to}: ${band.right} of ${band.sampled} right`);
    }
  }
  if (digest.private) {
    const p = digest.private;
    const why = p.byReason ? reasonList(p.byReason) : '';
    const merged = p.merges === undefined ? '' : `, ${p.merges} merged`;
    lines.push(
      `Your private items: ${p.applied} applied, ${p.dropped} dropped${why ? ` (${why})` : ''}, ${p.archived} archived${merged}`,
    );
    for (const change of p.items ?? []) lines.push(...changeLines(change));
  }
  return `${lines.join('\n')}\n`;
}

export default {
  name: 'digest',
  describe: `What One Brain changed by itself in one week\n\n${USAGE}`,
  run: async (args, io) => {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: { week: { type: 'string' }, json: { type: 'boolean' } },
    });
    if (positionals.length > 0 || (values.week !== undefined && !WEEK.test(values.week))) {
      io.stderr(`${USAGE}\n`);
      return 2;
    }
    const { api, workspace } = await io.client();
    const digest = unwrap(
      await api.GET('/v1/workspaces/{workspace}/digest', {
        params: { path: { workspace }, query: values.week ? { week: values.week } : {} },
      }),
    );
    io.stdout(
      values.json ? `${JSON.stringify(digest, null, 2)}\n` : formatDigest(digest as Digest),
    );
    return 0;
  },
} satisfies Command;
