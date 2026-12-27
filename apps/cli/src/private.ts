import { join } from 'node:path';

/**
 * The login folder and file kept to the person alone on Windows (DEV-18922), where a file's
 * privacy is its access list, not a mode: no inherited access, and full control for the current
 * user only, as the One Brain app keeps them (apps/desktop/helper/src/auth/acl.rs). It runs
 * Windows' own icacls, with no window. Elsewhere it does nothing: the modes 700 and 600 do it.
 */
export type Kind = 'folder' | 'file';

/** Runs a tool from Windows' own System32 folder and answers its stdout; throws when it fails. */
export type ToolRunner = (tool: string, args: string[]) => string;

/** A tool of Windows' own, by its full path: a bare name is looked for in the current folder first. */
export const system32 = (tool: string): string =>
  join(process.env.SystemRoot || 'C:\\Windows', 'System32', tool);

const runTool: ToolRunner = (tool, args) => {
  // By name, not with import: a prompt hook reads this file, and would wait for a module it never uses.
  const { execFileSync } = process.getBuiltinModule('node:child_process');
  return execFileSync(system32(tool), args, {
    encoding: 'latin1',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: 10_000,
  });
};

/** The current user's SID in what `whoami /user /fo csv /nh` prints: `"pc\name","S-1-5-21-..."`. */
export function sidOf(whoami: string): string | null {
  const sid = (whoami.trim().split(',').at(-1) ?? '').trim().replace(/^"|"$/g, '');
  return /^S-1-\d+(-\d+)*$/.test(sid) ? sid : null;
}

/** icacls' arguments: the inherited entries dropped, and full control for `sid` alone. */
export function icaclsArgs(path: string, sid: string, kind: Kind): string[] {
  const rights = kind === 'folder' ? '(OI)(CI)(F)' : '(F)';
  return [path, '/inheritance:r', '/grant:r', `*${sid}:${rights}`, '/q'];
}

/** Asked once per process: the user does not change while it runs. */
let mySid: string | null = null;

export type KeepOptions = {
  platform?: NodeJS.Platform;
  /** Tests replace the tools. */
  run?: ToolRunner;
  /** Where a failure is said. Default stderr. */
  warn?: (line: string) => void;
};

/**
 * Keeps `path` to the current user on Windows. A failure is said in one line and is no error:
 * what was written stays, as private as the profile folder it is in.
 */
export function keepToUser(path: string, kind: Kind, options: KeepOptions = {}): void {
  if ((options.platform ?? process.platform) !== 'win32') return;
  const run = options.run ?? runTool;
  try {
    let sid = options.run ? null : mySid;
    sid ??= sidOf(run('whoami.exe', ['/user', '/fo', 'csv', '/nh']));
    if (!sid) throw new Error('whoami did not name the user');
    if (!options.run) mySid = sid;
    run('icacls.exe', icaclsArgs(path, sid, kind));
  } catch {
    const warn = options.warn ?? ((line: string) => void process.stderr.write(line));
    warn(`warning: could not keep ${path} to your Windows user alone (icacls)\n`);
  }
}
