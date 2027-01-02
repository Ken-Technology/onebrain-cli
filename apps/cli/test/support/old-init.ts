// A machine that `onebrain init` set up before 0.4.0: it keeps working with the hooks it has. The command
// that wrote them is gone, so the tests about such a machine write them here.
import { join } from 'node:path';
import { captureMarker, updateJson, upsertHook } from '../../src/agents/files.ts';
import { type ClientName, clients } from '../../src/agents/index.ts';
import { noteSetUp } from '../../src/capture/connection.ts';
import { beginInstead } from '../../src/capture/stop.ts';
import { settle } from '../../src/capture/whose.ts';
import type { Io } from '../../src/client.ts';
import { contextHooks, hookCommand } from '../../src/commands/init.ts';

const FILES = {
  'claude-code': ['.claude/settings.json', 'groups', 'SessionEnd'],
  codex: ['.codex/hooks.json', 'groups', 'SessionEnd'],
  cursor: ['.cursor/hooks.json', 'list', 'sessionEnd'],
  gemini: ['.gemini/settings.json', 'groups', 'SessionEnd'],
} as const;

/** The one hook it wrote that sends sessions, which runs at a session's end. */
export function endHook(home: string, name: ClientName, command: string): void {
  const [file, shape, event] = FILES[name];
  const shell = name === 'claude-code' && command.startsWith('& ') ? { shell: 'powershell' } : {};
  updateJson(join(home, file), (doc) =>
    upsertHook(doc, shape, event, command, captureMarker(name), shell),
  );
}

/**
 * What it did, its MCP server aside: it noted the set-up, then wrote the hook that sends and the
 * brief's and the prompt's. `cli`: the entry the hooks start, when it is not the sources.
 */
export async function oldInit(io: Io, names: ClientName[] = ['claude-code'], cli?: string) {
  await settle(io);
  await beginInstead(io);
  noteSetUp(io);
  const where = [process.platform, process.execPath, cli] as const;
  for (const name of names) {
    endHook(io.home, name, hookCommand(name, `init hook ${name} --share-captures`, ...where));
    clients[name].installContextHooks(io.home, contextHooks(name, ...where), io.env);
  }
}
