import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/** `args` without `--` and what stands behind it: those are words, also where they look like a flag. */
export function beforeWords(args: string[]): string[] {
  const at = args.indexOf('--');
  return at < 0 ? args : args.slice(0, at);
}

/** Takes the global `--workspace <slug>` / `--workspace=<slug>` flag out of `argv`, up to a `--`. */
export function splitGlobalFlags(argv: string[]): { args: string[]; workspace: string | null } {
  const args: string[] = [];
  let workspace: string | null = null;
  const flags = beforeWords(argv).length;
  for (let i = 0; i < flags; i++) {
    const arg = argv[i] as string;
    if (arg === '--workspace') {
      workspace = argv[++i] ?? null;
    } else if (arg.startsWith('--workspace=')) {
      workspace = arg.slice('--workspace='.length);
    } else {
      args.push(arg);
    }
  }
  return { args: [...args, ...argv.slice(flags)], workspace };
}

/**
 * True when Node runs this file as the program (not imported by a test). Real paths, compared
 * without case on Windows. False when one cannot be resolved.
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
