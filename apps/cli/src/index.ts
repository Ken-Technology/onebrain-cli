#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { isEntry, splitGlobalFlags } from './args.ts';
import { isWaitedFor, noteWait } from './hook.ts';

// The entry imports little: a hook starts it at every prompt, and each file it reads is a wait. recall
// goes the short way first (recall-quick.ts); every other command is main.ts's.

/**
 * The folder this runs in. A hook may be started in one that was deleted, as a worktree is after its
 * session, and Node throws then. A folder that is not there stands for it.
 */
function workingFolder(): string {
  try {
    return process.cwd();
  } catch {
    return join(homedir(), '.onebrain-deleted-folder');
  }
}

/**
 * Exits 0 at once. process.exit waits for a DNS lookup (20 s without a server), so while one runs
 * sh takes this process's place (not on Windows).
 */
function leave(): never {
  const isLookingUp = process.getActiveResourcesInfo().includes('GetAddrInfoReqWrap');
  if (isLookingUp && process.platform !== 'win32' && existsSync('/bin/sh')) {
    process.execve?.('/bin/sh', ['sh', '-c', ':'], {});
  }
  process.exit(0);
}

const heard = new Set<NodeJS.WriteStream>();

/**
 * Writes to stdout or stderr. A reader of stdout gone early (`| head`) ends the command quietly, with
 * its exit code; with only stderr gone it goes on. Other errors throw.
 */
function write(stream: NodeJS.WriteStream, out: string): void {
  if (!heard.has(stream)) {
    heard.add(stream);
    stream.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code !== 'EPIPE') throw error;
      if (stream === process.stdout) process.exit();
    });
  }
  stream.write(out);
}

if (isEntry(process.argv[1], import.meta.url)) {
  const { args, workspace } = splitGlobalFlags(process.argv.slice(2));
  const isHook = isWaitedFor(args);
  // The recall that nobody waits for: no client's limit ends it, so it sets its own end first of all,
  // outside what it does (recall-late.ts). No hook that is waited for reads that file here.
  if (isHook && args[0] === 'recall' && process.env.ONEBRAIN_RECALL_UNWAITED) {
    (await import('./recall-late.ts')).unwaited.ends();
  }
  // Whatever goes wrong in a hook, the prompt goes on: an exit code would be shown, or stop it.
  if (isHook) process.on('uncaughtException', leave);
  let stdin: Promise<string> | undefined;
  let isRead = false;
  const read = async () => {
    process.stdin.setEncoding('utf8');
    let text = '';
    for await (const chunk of process.stdin) text += chunk;
    isRead = true;
    return text;
  };
  const io = {
    stdout: (out: string) => write(process.stdout, out),
    stderr: (out: string) => write(process.stderr, out),
    // Read once: what the short way read of it is there for the long one.
    readStdin: async () => {
      if (process.stdin.isTTY) return null;
      stdin ??= read();
      return stdin;
    },
    env: process.env,
    // USERPROFILE on Windows, HOME elsewhere: the folder the One Brain app reads too.
    home: homedir(),
    cwd: workingFolder(),
    workspace,
  };
  /**
   * Before the client writes what is said: where this session starts, for a sign-in that is new here, and
   * that it is this one's from now on, where another sign-in may have noted it.
   */
  const noteStart = async () => {
    const { isAlone, isNotedFor, liveFile, startsDir, targetOf } = await import(
      './capture/target.ts'
    );
    const target = targetOf(io);
    const { connection } = target;
    if (!connection) return;
    const live = liveFile(io.home, connection);
    const isBegun = existsSync(live) && !existsSync(startsDir(io.home));
    const alone = isBegun && isAlone(io.home, target);
    // Nearly always. But a fork starts with the text of another session, which its start alone tells.
    if (alone && args[0] !== 'context') return;
    const input = await io.readStdin();
    if (!input?.includes('"transcript_path"')) return;
    if (alone && !/"source"\s*:\s*"fork"/.test(input)) return;
    if (isBegun && isNotedFor(io.home, target, input)) return;
    await (await import('./capture/early.ts')).noteEarly(args, input, io, target);
  };
  /**
   * A prompt's recall notes it once its question is on the way: on a machine that sends no sessions
   * this loads the code for sending them at every prompt, and done first it held the question back
   * 80 ms and more (DEV-35179). It is still done before the hook ends, so before the client writes.
   */
  let asked = () => {};
  const isRecall = args[0] === 'recall';
  const first = new Promise<void>((resolve) => {
    asked = resolve;
    if (!isRecall) resolve();
    // A connection that never opens sends nothing: noted meanwhile, not after the time is over.
    else if (isHook) setTimeout(resolve, noteWait.ms).unref();
  });
  const noted = isHook ? first.then(noteStart).catch(() => {}) : undefined;
  // What a prompt started to hold a connection for the next ones (KEEP in recall-line.ts).
  const isKeeper = args[0] === 'recall' && args[1] === '--keep-line';
  const quick =
    args[0] === 'recall' && !isKeeper
      ? await (await import('./recall-quick.ts')).quickRecall(
          args.slice(1),
          io,
          process.argv.slice(1),
          asked,
        )
      : null;
  // Nothing more to wait for: it asked, it asks nothing, or the long way takes over.
  asked();
  if (isKeeper) await (await import('./recall-keep.ts')).keepLine(io, args[2] ?? '');
  else if (quick !== null) {
    if (isRead) await noted; // else nobody closes stdin, and the time is over
    process.stdout.write(quick, leave); // gone once it is written
  } else {
    const code = await (await import('./main.ts')).runCommand(args, io);
    if (isRead) await noted;
    if (isHook) process.stdout.write('', leave);
    else process.exitCode = code;
  }
}
