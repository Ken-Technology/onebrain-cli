import { readFileSync, statSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import {
  type CutFirst,
  MASK_RULES_HEADER,
  type Part,
  type UploadOutcome,
  uploadSession,
} from '@useonebrain/sdk';
import { redact, sourceMask } from '@useonebrain/sdk/redaction';
import {
  beginHere,
  isRefused,
  sharedWith,
  takeStarts,
  writtenAnew,
} from '../capture/connection.ts';
import { holdLine } from '../capture/hold.ts';
import { type Connection, readConnection } from '../capture/place.ts';
import { refusal, ruleOf, whyPrivate } from '../capture/private.ts';
import { isOwn } from '../capture/refusal.ts';
import { answeredAt, teamSettings } from '../capture/settings.ts';
import { slim } from '../capture/slim.ts';
import { namedFolders, updateSession } from '../capture/state.ts';
import { type SendPart, syncSessions } from '../capture/sync.ts';
import { madeAt, saidSince } from '../capture/tail.ts';
import { liveFile, targetOf } from '../capture/target.ts';
import { settle } from '../capture/whose.ts';
import {
  ApiError,
  type CliClient,
  CliError,
  type Command,
  type Io,
  noAnswer,
  SignedOut,
  UnsendableToken,
  unwrap,
  within,
} from '../client.ts';
import { besideSender } from '../connect/update.ts';
import { CLI } from '../fail-open.ts';
import { lineFor } from '../recall-line.ts';
import { repoName, sessionRepo } from '../repo.ts';
import { WorkspaceNeeded } from '../sign-in.ts';
import { senderOf } from './init.ts';

const USAGE =
  'Usage: onebrain capture <transcript|-> [--folder <path> | --private] [--ref <external ref>] [--repo <name> | --cwd <dir>]\n       onebrain capture on [--share-captures | --no-share-captures]\n       onebrain capture off | status\n       onebrain capture --sync';

type Source = {
  /** What the content is called in the form. */
  name: string;
  content: Uint8Array;
  occurredAt: string;
  private: boolean;
  repo: string | null;
  folder?: string | undefined;
  ref?: string | undefined;
  /** The rules a part was masked by before the session was cut: the server is told (Part). */
  maskedBy?: string | undefined;
};

/** Posts a session, or one part of it, as its own source. */
function postSource({ api, workspace }: CliClient, source: Source, signal?: AbortSignal) {
  const form = new FormData();
  form.append('kind', 'session');
  if (source.folder) form.append('folder', source.folder);
  if (source.private) form.append('visibility', 'private');
  if (source.ref) form.append('externalRef', source.ref);
  form.append('occurredAt', source.occurredAt);
  if (source.repo) form.append('repo', source.repo);
  form.append('content', new Blob([source.content], { type: 'text/plain' }), source.name);
  return api.POST('/v1/workspaces/{workspace}/sources', {
    params: { path: { workspace } },
    ...(source.maskedBy ? { headers: { [MASK_RULES_HEADER]: source.maskedBy } } : {}),
    body: form as never,
    bodySerializer: (body) => body as unknown as FormData,
    ...(signal ? { signal } : {}),
  });
}

/**
 * How long one part may take, its sign-in included: 20 seconds, and one more for every 50 KB, as a
 * slow line needs them and nobody waits for it but the sender, which tries again.
 */
const sendMs = (bytes: number) => 20_000 + Math.floor(bytes / 50_000) * 1_000;

/** Sends a part of a session for the sender (capture/sync.ts), and ends by itself. */
export function sendPart(io: Io): SendPart {
  return async (part) => {
    try {
      return await within(sendMs(part.content.length), (fetch, signal) =>
        sendOnce(io, part, fetch, signal),
      );
    } catch (error) {
      // From the workspace lookup, which the client makes itself.
      if (error instanceof ApiError) {
        return { status: error.status, retryAfter: null, ...whoSaid(error.status, { error }) };
      }
      if (error instanceof SignedOut || error instanceof UnsendableToken) {
        return { status: 401, retryAfter: null };
      }
      throw error;
    }
  };
}

async function sendOnce(
  io: Io,
  part: Parameters<SendPart>[0],
  bounded: typeof fetch,
  signal: AbortSignal,
) {
  // For each part anew: a sender runs for hours, and the person may sign in or move on meanwhile.
  // The sender itself sends again what was refused as busy.
  const client = await io.client({ fetch: bounded, signal, retryBusy: false, retryLookup: false });
  // Somebody else signed in just now, or this machine was connected: the sender sees it next.
  if (targetOf(io).id !== part.target) throw new Error('another target');
  // Asked again: the folder may have been marked since the hook ran.
  const asked = ruleOf(io.home, part, { noted: true });
  const { rule, cwd, folders, since } = asked;
  const keep = (kept: NonNullable<Awaited<ReturnType<SendPart>>['kept']>) => ({
    status: 0,
    retryAfter: null,
    kept,
  });
  if (asked.rule === 'never' && asked.unclear) return keep({ unclear: asked.unclear });
  if (rule === 'never' || rule === 'unknown') return keep(rule);
  if (since !== null && since > (part.held?.until ?? '')) return keep({ until: since });
  const own = part.private || rule === 'private' || cwd === null;
  updateSession(io.home, part.path, (known) => ({
    private: known.private || rule === 'private' || cwd === null,
    folders: [...new Set([...namedFolders(known), ...folders])],
  }));
  const { data, error, response } = await postSource(
    client,
    {
      name: 'session.jsonl',
      content: part.content,
      occurredAt: part.occurredAt,
      private: own,
      repo: cwd === null ? null : sessionRepo(cwd),
      // The server takes a folder or private, not both.
      folder: own ? undefined : io.env.ONEBRAIN_CAPTURE_FOLDER,
      ref: part.ref,
    },
    signal,
  );
  // A team agent has no private place, and never gets one: to ask again would not help.
  if (own && response.status === 400 && /no private/.test(error?.error?.message ?? '')) {
    return keep('no_private');
  }
  // Nor is this one's 404 about who asks: the folder that was named is not there.
  if (response.status === 404 && /^No folder at /.test(error?.error?.message ?? '')) {
    return keep('no_folder');
  }
  // No capture folder that this person can write: the server kept the part private. So does the
  // rest of the session stay, even when there is a folder by then.
  if (data?.folder === null && !own) updateSession(io.home, part.path, { private: true });
  return {
    status: response.status,
    retryAfter: Number(response.headers.get('retry-after')) || null, // null for a date too
    ...whoSaid(response.status, error),
  };
}

/** Of a refusal, whether One Brain itself said it. */
const whoSaid = (status: number, error: unknown) =>
  status === 401 || status === 404 ? { own: isOwn(status, error) } : {};

/**
 * What never goes over the connection of this environment, read again when its file changed. One that has not
 * begun, as a hook leaves that to the sender (start.ts), does so here.
 */
function connectionOf(io: Io, say: (text: string) => void) {
  let last: { file: string; mtimeMs: number; connection: Connection | null } | null = null;
  return (target = targetOf(io)) => {
    if (!target.connection) return null;
    const file = liveFile(io.home, target.connection);
    takeStarts(io.home, target);
    const timeOf = () => statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0;
    if (last?.file === file && last.mtimeMs === timeOf()) return last.connection;
    let connection: Connection | null = null;
    try {
      connection = readConnection(file);
    } catch {} // damaged: it is set aside, and all that was said up to now counts as from before
    if (!connection) {
      for (const path of beginHere(io)?.damaged ?? []) say(`damaged, set aside: ${path}\n`);
      takeStarts(io.home, target); // of hooks that ran meanwhile
      connection = readConnection(file);
    }
    last = { file, mtimeMs: timeOf(), connection };
    return connection;
  };
}

/** Which file the CLI is now: an update or a disconnect puts another one in its place. */
const cliFile = () => statSync(CLI, { throwIfNoEntry: false })?.ino;

/**
 * Sends what is new in every session the hooks noted for this server, workspace and sign-in, until
 * nothing is left, and holds the line for the next prompts 30 minutes longer (capture/hold.ts). What
 * it says goes to the capture log when a hook started it, so it says codes and counts only. Tests
 * replace the clock.
 */
export async function syncCaptures(
  io: Io,
  clock: Pick<Parameters<typeof syncSessions>[0], 'now' | 'sleep'> = {},
): Promise<number> {
  let stopped: string | null;
  const started = cliFile();
  const isInPlace = () => cliFile() === started;
  /** The connection of which it was asked whose it is: some keys the server never tells. */
  let settled: string | null | undefined;
  try {
    const done = await syncSessions({
      home: io.home,
      target: () => targetOf(io),
      send: sendPart(io),
      settings: teamSettings(io, clock.now),
      connection: connectionOf(io, io.stderr),
      anew: (path, size) => writtenAnew(io.home, targetOf(io).connection ?? '', path, size),
      others: (sessions, target = targetOf(io)) => sharedWith(io.home, target, sessions),
      answeredAt: ({ id } = targetOf(io)) => answeredAt(io.home, id),
      // Nothing goes to a team before it is known whose the sign-in is: the next hook asks again.
      refusedBy: async (turn = targetOf(io)) => {
        let target = turn;
        if (settled !== turn.connection) {
          if (!(await settle(io))) return '401';
          target = targetOf(io); // the server's answer may be what names the connection
          settled = target.connection;
        }
        return isRefused(io, clock.now?.(), target.id);
      },
      slim,
      // What the server masks in a source, so that no secret leaves the machine.
      mask: (text) => redact(text, { toolOutput: true }).text,
      beside: () => {
        let line = holdLine(io);
        return {
          end: () => line.end(),
          holds: () => {
            // For another key of the same agent there is another one.
            if (line.path !== lineFor(io)) {
              line.end();
              line = holdLine(io);
            }
            return isInPlace() && line.holds();
          },
        };
      },
      ...clock,
    });
    io.stdout(`Parts sent: ${done.sent}\n`);
    stopped = done.stopped;
  } catch (error) {
    if (error instanceof WorkspaceNeeded) {
      io.stderr(`capture --sync: ${error.message}\n`);
      return 1;
    }
    // The error's own text could quote a session.
    const code = (error as NodeJS.ErrnoException | null)?.code;
    stopped = typeof code === 'string' ? code : 'error';
  }
  if (stopped === null) return 0;
  io.stderr(`capture --sync: stopped (${stopped})\n`);
  return 1;
}

/**
 * What capture says of a transcript that it cuts before it is masked (uploadSession's CutFirst):
 * the server then masks each part by itself, as every onebrain before DEV-37367 had it do.
 */
const CUT_FIRST: Record<CutFirst, string> = {
  rules:
    'the server masks by other rules than this onebrain, or does not say by which, so the transcript is cut before it is masked and the server masks each part by itself: a part by itself can keep a secret that only the whole transcript gives away. It is masked whole when onebrain and the server are of the same version: update the older one.',
  'rules-changed':
    "the server's masking rules changed while the parts went, so the rest of the transcript is cut before it is masked and the server masks each part by itself. Update onebrain to mask the next one whole.",
  redactor:
    'no redactor whose rules are known, so the transcript is cut before it is masked and the server masks each part by itself.',
};

export default {
  name: 'capture',
  describe: `Store a session transcript as a source: in --folder, else the workspace's capture folder, else private. --private keeps it yours whatever the capture folder. --repo names the repository the session worked in, and --cwd <dir> reads it from that folder's repository (the "repo" of its .onebrain.json, else the name of its git remote): the workspace's folder map files what One Brain learns from the session by it. Only the name is sent, never the remote's URL. A transcript over the server's largest source is stored in parts, cut at line ends, with refs <ref>#part-<n>. It is masked whole before it is cut, as the server masks one, when the server masks by the same rules as this onebrain; when its rules are others (this onebrain is older than the server), it is cut first and the server masks each part by itself, and capture says so. Every part of a Codex session starts with its session_meta line. --sync sends what is new in each session the hooks noted with the same server, workspace and sign-in, with its secrets masked, and ends when nothing is left, or on a Mac and on Linux 30 minutes after the last change: until then it holds a connection to the server open, over which recall is faster. The hooks start it in the background.

on sets up the capture of sessions alone, on a machine that has a key already, in its environment or from onebrain connect or login: a hook in every config folder of Claude Code, Codex, Cursor and Gemini CLI that notes each session, and nothing else of One Brain. Sessions are shared with your team, unless this machine kept them private before or you pass --no-share-captures. What the onebrain-capture script sent goes on where it stopped. off takes the hooks out, and nothing more is sent. status says what this machine sends, what waits, and which sessions are left out. ONEBRAIN_CAPTURE_FOLDER in the environment names the folder for them, where the workspace has none or this key may write to another one only. A transcript with one of these names is ./on, ./off or ./status.\n\n${USAGE}`,
  run: async (args, io) => {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      allowNegative: true,
      options: {
        'share-captures': { type: 'boolean' },
        folder: { type: 'string' },
        private: { type: 'boolean' },
        ref: { type: 'string' },
        repo: { type: 'string' },
        cwd: { type: 'string' },
        sync: { type: 'boolean' },
      },
    });
    if (values.sync && args.length === 1) {
      const beside = besideSender(io);
      const code = await syncCaptures(io, { sleep: beside.sleep });
      if (await beside.end()) senderOf(io)(targetOf(io));
      return code;
    }
    const [path] = positionals;
    const { 'share-captures': share, ...others } = values;
    if (positionals.length === 1 && Object.keys(others).length === 0) {
      // Loaded only then: the sender is this command too.
      const alone = () => import('../connect/capture-alone.ts');
      if (path === 'on') return (await alone()).captureOn(io, share);
      if (path === 'off' && share === undefined) return (await alone()).captureOff(io);
      if (path === 'status' && share === undefined) return (await alone()).captureSays(io);
    }
    if (
      values.sync ||
      share !== undefined ||
      !path ||
      positionals.length > 1 ||
      (values.private && values.folder) ||
      (values.repo !== undefined && values.cwd !== undefined)
    ) {
      io.stderr(`${USAGE}\n`);
      return 2;
    }
    // A repository that cannot be named is left out: the capture is sent without one.
    const repo =
      values.repo !== undefined
        ? repoName(values.repo)
        : values.cwd !== undefined
          ? sessionRepo(values.cwd)
          : null;
    const stdin = path === '-';
    const all = stdin ? Buffer.from((await io.readStdin()) ?? '') : readFileSync(path);
    const name = stdin ? 'session.txt' : basename(path);
    const occurredAt = (stdin ? new Date() : statSync(path).mtime).toISOString();

    // What `onebrain private` marked holds for a capture by hand too: by the folder the session ran
    // in, and by the one the content comes from.
    const from = resolve(io.cwd, path); // of stdin it is a name in this folder
    const place = whyPrivate(from, io.home);
    const cwd = values.cwd === undefined ? null : resolve(io.cwd, values.cwd);
    const ran = ruleOf(io.home, { path: from, cwd }, { transcript: stdin ? all : undefined });
    const why = ran.rule === 'never' ? { mark: 'never' as const, by: ran.by } : place;
    if (why && why.mark !== 'private') throw new CliError(refusal(why));
    if (ran.rule === 'unknown') {
      throw new CliError(
        'Nothing was sent: some folders are marked (onebrain private --list), and the transcript does not say which one it ran in. Name it with --cwd <dir>.',
      );
    }
    const said = ran.since === null ? null : saidSince(all, ran.since, stdin ? null : madeAt(from));
    const held = said !== null && !said.isNew;
    if (held && said.from === all.length) {
      throw new CliError(
        `Nothing was sent: it may be from before ${ran.since}, when a folder was still marked --never. If it ran in another one, name that with --cwd <dir>.`,
      );
    }
    if (held) io.stderr(`Left out: what is from before ${ran.since}, under --never.\n`);
    const bytes = all.subarray(said?.from ?? 0);
    const own = place !== null || ran.rule === 'private' || held;
    if (own && values.folder) io.stderr(`Sent as private, not to ${values.folder}.\n`);

    // What it prints may land in a log: ids, counts and sizes, never content.
    const session = values.ref ?? name;
    /**
     * What it prints for a session it did not capture: its ref, its transcript, when and why, so
     * that whoever ran it can send it again (README, "Busy").
     */
    const notCaptured = (code: string) =>
      io.stderr(
        `${session}: not captured (${code}) at ${new Date().toISOString()}, transcript ${stdin ? 'from stdin' : resolve(path)}\n`,
      );

    let outcome: UploadOutcome;
    try {
      // uploadSession sends a 503 busy again itself: the client's own retries would multiply it.
      // The client still sends its workspace lookup again (retryLookup), or a busy one would lose
      // the session: nothing sends it later (DEV-17725). A post waits for its answer's first word
      // as long as Node's fetch does: a slow line is still sending the session (DEV-35560).
      const client = await io.client({ retryBusy: false, uploads: true });
      /** The whole transcript, or with `part` one part of it: its own source, ref and name. */
      const post = (content: Uint8Array, part?: Part) =>
        postSource(client, {
          name: part ? `${name} part ${part.n} of ${part.of}` : name,
          content,
          occurredAt,
          private: values.private || own,
          repo,
          folder: own ? undefined : values.folder,
          ref: values.ref && (part ? `${values.ref}#part-${part.n}` : values.ref),
          maskedBy: part?.maskedBy,
        });

      outcome = await uploadSession({
        bytes,
        post,
        // What the capture settings say of the largest source; an older server has none (404).
        cap: async () =>
          (
            await client.api.GET('/v1/workspaces/{workspace}/capture/config', {
              params: { path: { workspace: client.workspace } },
            })
          ).data?.sourceMaxBytes,
        onPart: (part) => {
          const where = `part ${part.part.n} of ${part.part.of}`;
          if ('stored' in part) io.stdout(`${part.stored.id}\n`);
          else if ('rateLimited' in part) {
            io.stderr(
              `${session}: rate limited at ${where}, ${part.part.of - part.part.n + 1} parts not sent\n`,
            );
          } else if (part.refused.status === 503 && part.refused.code === 'busy') {
            // Still busy after its retries: uploadSession sends no part after it.
            const after = part.part.of - part.part.n;
            io.stderr(
              `${session}: ${where} refused (busy): the server stayed busy${after > 0 ? `, ${after} parts after it not sent` : ''}\n`,
            );
          } else {
            io.stderr(
              `${session}: ${where} refused (${part.refused.code}), ${part.bytes} bytes, the largest source is ${part.maxBytes} bytes\n`,
            );
          }
        },
        // Masked whole before it is cut: a part by itself can keep what the whole text gives away.
        // Only for a server that masks by this onebrain's rules; else cut first, and one line.
        mask: () => sourceMask().catch(() => null),
        onCutFirst: (why) => io.stderr(`${session}: ${CUT_FIRST[why]}\n`),
      });
      if ('whole' in outcome) {
        const source = unwrap(outcome.whole);
        io.stdout(`${source.id}\n`);
        if (source.duplicate) io.stderr('Already captured.\n');
        return 0;
      }
    } catch (error) {
      // The lookup or the whole session failed: main() still prints the error and exits 1. A
      // request that got no answer is the network's (noAnswer); any other TypeError is a fault
      // of ours.
      notCaptured(
        error instanceof ApiError
          ? error.code
          : noAnswer(error) !== null
            ? 'network_error'
            : 'error',
      );
      throw error;
    }
    const { parts, stored, duplicates, refused, rateLimited, notSent } = outcome;
    io.stderr(
      `${session}: ${bytes.length} bytes in ${parts} parts: ${stored.length} stored${duplicates > 0 ? ` (${duplicates} captured before)` : ''}, ${refused.length} refused${notSent > 0 ? `, ${notSent} not sent` : ''}\n`,
    );
    if (stored.length === parts) return 0;
    // What stopped it: a second 429, else the last refusal (a part still busy is the last one).
    notCaptured((rateLimited ?? refused.at(-1))?.error.code ?? 'error');
    return 1;
  },
} satisfies Command;
