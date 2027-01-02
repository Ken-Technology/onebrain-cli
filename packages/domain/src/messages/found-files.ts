import { literal, type Tx } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { hashFields } from '../crypto/index.ts';
import type { Ctx } from '../types.ts';

/** A repository's name or its owner's, as the command line sends them (repoName in its repo.ts). */
const NAME = '[a-z0-9][a-z0-9._-]{0,99}';
/**
 * A word of find naming a file: `acme/acme-app:src/billing.ts`, repository as file reports name it, then the
 * path. `acme-app:src/billing.ts` when the remote names no owner.
 */
const FILE_WORD = new RegExp(`^((?:${NAME}/)?${NAME}):(?:\\./)*([^/].*)$`, 'i');

/** The longest path a report names (TouchAgentFileBody). */
const PATH_MOST = 1_024;

/** Which files of a find each agent changed, among those the asker may know it by. */
export type Changed = {
  /** Whether `word`, in lower case, is such a file of the session, or names one in `fields`. */
  fits: (word: string, session: string, fields: string) => boolean;
  /** The files of the find that the session changed, in the order they were asked. */
  of: (session: string) => string[];
};

/** A file that a word of a find names: what a report of it was hashed from, and its path. */
type Asked = { named: string; path: string };

/**
 * The files among a find's words, by lower-cased word as find compares them: what a report of the file
 * is hashed from (touchFile) and its path, as typed, with the repository lower-cased as the CLI sends it. Words
 * differing only in case are two files of one word.
 */
export function fileWords(find: string): Map<string, Asked[]> {
  const files = new Map<string, Asked[]>();
  for (const word of new Set(find.split(/\s+/))) {
    const [, repo, typed] = FILE_WORD.exec(word) ?? [];
    const path = typed?.normalize('NFC');
    if (!repo || !path || path.length > PATH_MOST) continue;
    const asked = files.get(word.toLowerCase()) ?? [];
    files.set(word.toLowerCase(), asked);
    asked.push({ named: `${repo.toLowerCase()}\n${path}`, path });
  }
  return files;
}

/**
 * Who changed the files a find names. The server holds only a keyed hash of repository and whole path, so
 * only a full match finds anything. One statement over the hash index. `open` says whether the asker may read
 * what session `s` wrote of itself: a path can hold what an access rule hides, as a task can. Agents find does
 * not show are left out by find.
 */
export async function changedFiles(
  tx: Tx,
  ctx: Ctx,
  workspaceId: string,
  find: string,
  open: SQL,
): Promise<Changed> {
  const files = fileWords(find);
  const asked = [...new Set([...files.values()].flat().map(({ named }) => named))];
  /** For each session what the files it changed were hashed from. */
  const changed = new Map<string, Set<string>>();
  if (asked.length > 0) {
    const hashes = await hashFields(tx, ctx, workspaceId, asked);
    const rows = await tx.execute<{ id: string; hash: string }>(sql`
      select f.session_id as id, f.path_hash as hash
        from agent_files f join agent_sessions s on s.id = f.session_id
       where f.workspace_id = ${workspaceId}
         and f.path_hash = any (${literal(`{${hashes.join(',')}}`)}::text[])
         and ${open}`);
    for (const { id, hash } of rows) {
      const theirs = changed.get(id) ?? new Set();
      changed.set(id, theirs);
      theirs.add(asked[hashes.indexOf(hash)] as string);
    }
  }
  return {
    fits: (word, session, fields) => {
      const theirs = changed.get(session);
      const named = files.get(word);
      if (named === undefined) return false;
      if (named.every((file) => theirs?.has(file.named))) return true;
      // A path also fits a field as any word does, as a task names files without the repository. Only what
      // looks like a path: `localhost:3000` is found whole, not by `3000`.
      const [{ path }] = named as [Asked];
      return /[/.]/.test(path) && fields.includes(path.toLowerCase());
    },
    of: (session) => {
      const theirs = changed.get(session);
      const paths = [...files.values()]
        .flat()
        .flatMap((file) => (theirs?.has(file.named) ? [file.path] : []));
      return [...new Set(paths)];
    },
  };
}
