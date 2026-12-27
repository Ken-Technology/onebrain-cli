import { existsSync, type FSWatcher, mkdirSync, rmSync, watch, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { ClientName } from '../agents/index.ts';
import { getClient } from '../client.ts';
import { TOLD } from './hooks.ts';
import { asideRoot, bringBack, isPlain, makeMail, writeWhole } from './mail.ts';
import { pointerOf, SESSION, writePointer } from './moved.ts';
import { INTRO } from './show.ts';
import { STATE, TASK, wordsIn } from './wake.ts';

/** Between two looks at the file: a watcher can miss a change. */
const LOOK_MS = 10_000;
/** What the question to the server may take. */
const ASK_MS = 10_000;

/**
 * Messages went off while these sessions were open (DEV-33603). Their folders are put aside
 * (putAside in mail.ts), their hooks end at the first test and nobody asks the server. Only the next
 * prompt of the person can tell: its hook writes into the file `.<process id of the client>` that
 * stands beside the folders, and then this asks once whether messages are on again.
 *
 * True once they are, with the folders back where the hooks look. False at the signal.
 */
export async function onAgain(options: {
  client: ClientName;
  env: Record<string, string | undefined>;
  home: string;
  signal: AbortSignal;
  /** The folders of these sessions, as they were called. */
  folders: string[];
  fetch?: typeof fetch;
  /** The client's process. */
  pid?: number;
}): Promise<boolean> {
  const { client, env, home, signal, folders, pid = process.ppid } = options;
  if (folders.length === 0) return false;
  const root = join(asideRoot(home), client);
  const file = `.${pid}`;

  const isOn = async (): Promise<boolean> => {
    const limit = AbortSignal.any([signal, AbortSignal.timeout(ASK_MS)]);
    const send = (input: string | URL | Request, init?: RequestInit) =>
      (options.fetch ?? fetch)(input, init?.signal ? init : { ...init, signal: limit });
    const { api, workspace } = await getClient({
      ...{ env, home, signal: limit, retryBusy: false, retryLookup: false },
      fetch: send as typeof fetch,
    });
    const { response } = await api.GET('/v1/workspaces/{workspace}/agent-sessions', {
      params: { path: { workspace } },
    });
    if (response.status >= 500) throw new Error(`HTTP ${response.status}`);
    return response.ok;
  };

  let watcher: FSWatcher | undefined;
  try {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    writeFileSync(join(root, file), '', { mode: 0o600 });
    for (;;) {
      await new Promise<void>((resolve) => {
        const look = () => {
          if (!signal.aborted && wordsIn(root, file) === null) return;
          clearInterval(looking);
          watcher?.close();
          signal.removeEventListener('abort', look);
          resolve();
        };
        const looking = setInterval(look, LOOK_MS);
        signal.addEventListener('abort', look);
        try {
          watcher = watch(join(root, file), { persistent: false }, look).on('error', () => {});
        } catch {} // the look every 10 seconds finds it too
        look();
      });
      if (signal.aborted) return false;
      // Where the server cannot be reached too, the next prompt asks again: nothing asks without one.
      if (await isOn().catch(() => false)) break;
      writeFileSync(join(root, file), '');
    }
    const session = wordsIn(root, file) ?? '';
    rmSync(join(root, file), { force: true });
    makeMail(home, client);
    for (const before of folders) {
      // After a /clear Claude Code is in another session, and what the agent knew is gone (moved.ts).
      const moves = client === 'claude-code' && isPlain(session) && session !== basename(before);
      const dir = moves ? join(dirname(before), session) : before;
      if (!bringBack(dir, before)) continue;
      if (moves) {
        if (!existsSync(join(dir, SESSION))) writeWhole(dir, SESSION, `${basename(before)}\n`);
        for (const name of [TASK, INTRO, TOLD]) rmSync(join(dir, name), { force: true });
      }
      writeWhole(dir, STATE, 'working\n');
      const pointer = client === 'claude-code' ? pointerOf(home, pid) : null;
      if (pointer) writePointer(pointer, dir, process.pid);
    }
    return true;
  } catch {
    return false; // the disk is full, say: the next `onebrain mcp` brings them back
  } finally {
    watcher?.close();
    rmSync(join(root, file), { force: true });
  }
}
