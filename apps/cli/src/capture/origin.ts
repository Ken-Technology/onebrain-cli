import { statSync } from 'node:fs';
import { firstLineOf, readTail } from './tail.ts';

/**
 * Whether a person drove a session or a script did, by what the client itself writes in its
 * transcript. Only what a client marks as automated is that: one that cannot be told counts as a
 * person's, since a session lost without a word is worse than one too many.
 */

/** Claude Code's `entrypoint` for a run without a person: `claude -p`, its SDKs, its GitHub action. */
const AUTOMATED = /^(sdk-.*|claude-code-github-action)$/;
/**
 * Of those, a program that uses the Agent SDK (`sdk-ts`, `sdk-py`). Scripts do, and so does an editor
 * like Zed, where a person may sit: the client does not tell the two apart, so they are counted apart.
 */
const SDK = /^sdk-(?!cli$)/;
const MARK = /"entrypoint"\s*:\s*"([^"\\]*)"/;
/** Codex's `turn_trigger` of a turn that a person typed; one of `codex exec` has "exec". */
const TYPED = /"turn_trigger"\s*:\s*"user"/;
const CHUNK = 4 * 1024 * 1024;

export type Origin = {
  /** null: nothing in it says so yet */
  who: 'person' | 'script' | null;
  /** up to which byte it was read */
  upTo: number;
  /** the script came through the Agent SDK */
  sdk?: boolean;
};

/** Reads on from what is known. A person who goes on with an automated run makes it theirs. */
export function originOf(client: string, path: string, known?: Origin): Origin {
  if (client !== 'claude-code' && client !== 'codex') return { who: null, upTo: 0 };
  const { size } = statSync(path);
  // Shorter than what was read: the client wrote it anew.
  let { who, upTo, sdk }: Origin = known && known.upTo <= size ? known : { who: null, upTo: 0 };
  if (who === 'person' || upTo === size) return { who, upTo, sdk };
  if (client === 'codex') {
    who ??= ofCodex(firstLineOf(path));
    if (who !== 'script') return { who, upTo: size };
  }
  for (;;) {
    const tail = readTail(path, upTo, CHUNK, false);
    if (!tail) return { who, upTo, sdk };
    for (const line of Buffer.from(tail.bytes).toString('utf8').split('\n')) {
      if (client === 'codex') {
        if (TYPED.test(line) && isTyped(parse(line))) return { who: 'person', upTo: tail.next };
        continue;
      }
      const mark = MARK.exec(line)?.[1];
      // Every record has one: only what may change the answer is worth parsing.
      if (mark === undefined || (who === 'script' && AUTOMATED.test(mark))) continue;
      const entrypoint = parse(line)?.entrypoint; // what a tool was given may hold the word too
      if (typeof entrypoint !== 'string') continue;
      if (!AUTOMATED.test(entrypoint)) return { who: 'person', upTo: tail.next };
      who = 'script';
      sdk = SDK.test(entrypoint);
    }
    upTo = tail.next;
  }
}

/**
 * Whether a record of Codex starts a turn that a person typed. A session that is resumed goes on in its
 * file, and its session_meta stays what it was. A Codex from before it noted this says nothing.
 */
// biome-ignore lint/suspicious/noExplicitAny: a client's own record, in any shape
const isTyped = (record: any): boolean =>
  record?.type === 'event_msg' && record.payload?.turn_attribution?.turn_trigger === 'user';

/** Codex says it once, in the session_meta its file starts with: `codex exec`, or a subagent. */
function ofCodex(first: Uint8Array): Origin['who'] {
  const { type, payload } = parse(Buffer.from(first).toString('utf8')) ?? {};
  if (type !== 'session_meta' || !payload) return null;
  const { source, thread_source: thread } = payload;
  const isSubagent = JSON.stringify([source, thread]).includes('subagent');
  if (source === 'exec' || isSubagent) return 'script';
  return typeof source === 'string' ? 'person' : null;
}

// biome-ignore lint/suspicious/noExplicitAny: a client's own record, in any shape
function parse(line: string): any {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}
