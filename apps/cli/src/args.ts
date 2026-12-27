import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/** Takes the global `--workspace <slug>` / `--workspace=<slug>` flag out of `argv`. */
export function splitGlobalFlags(argv: string[]): { args: string[]; workspace: string | null } {
  const args: string[] = [];
  let workspace: string | null = null;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    if (arg === '--workspace') {
      workspace = argv[++i] ?? null;
    } else if (arg.startsWith('--workspace=')) {
      workspace = arg.slice('--workspace='.length);
    } else {
      args.push(arg);
    }
  }
  return { args, workspace };
}

/**
 * True when Node started this file as the program (`node <path>`, an npm bin shim, a hook), not
 * when a test imports it. Both paths go through the same native realpath, which on Windows gives
 * each name as the disk spells it (a drive letter's case, a short name such as CRIST~1, a
 * junction), and on Windows they are compared as Windows compares names, ignoring case. False
 * when either cannot be resolved.
 */
export function isEntry(
  argv1: string | undefined,
  moduleUrl: string,
  options: { platform?: NodeJS.Platform; realpath?: (path: string) => string } = {},
): boolean {
  if (!argv1) return false;
  const windows = (options.platform ?? process.platform) === 'win32';
  const realpath = options.realpath ?? realpathSync.native;
  try {
    const started = realpath(argv1);
    const self = realpath(fileURLToPath(moduleUrl, { windows }));
    return windows ? started.toLowerCase() === self.toLowerCase() : started === self;
  } catch {
    return false;
  }
}
