import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import type { ClientName } from '../agents/index.ts';
import { configDir, readText } from '../config.ts';

/** The clients whose sessions the One Brain desktop app (Mac and Windows) can upload itself. */
const DESKTOP_CAPTURES: ClientName[] = ['claude-code', 'codex', 'cursor'];
/** How long the app's marker is believed after the app last wrote it. */
const DESKTOP_SEEN_MS = 7 * 24 * 3600_000;
/** `ps` gives a process's age in whole seconds: it may read as started this much after `seenAt`. */
const START_SLACK_MS = 5_000;

/** True while a process with this id runs (EPERM: it runs, as another user). */
function alive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** How long a process has run, as `ps -o etime=` prints it: `[[dd-]hh:]mm:ss`. Null otherwise. */
export function elapsedMs(etime: string): number | null {
  const match = /^(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+)$/.exec(etime.trim());
  if (!match) return null;
  const [, days = '0', hours = '0', minutes = '0', seconds = '0'] = match;
  const total = ((Number(days) * 24 + Number(hours)) * 60 + Number(minutes)) * 60 + Number(seconds);
  return total * 1000;
}

/** When the process with this id started (ms since 1970), or null when that cannot be read. */
export type StartOf = (pid: number) => number | null;

/** Runs a system tool, with no window and at most 5 s, and answers its stdout. Throws when it fails. */
const runTool = (file: string, args: string[], env?: NodeJS.ProcessEnv): string =>
  execFileSync(file, args, {
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: 5_000,
    env,
  });

/**
 * By the system's own tools (PowerShell on Windows, else `ps`). Null when that fails or is not
 * told.
 */
export const processStart: StartOf = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    if (process.platform === 'win32') {
      const root = process.env.SystemRoot || 'C:\\Windows';
      const powershell = join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      const start = `[DateTimeOffset]::new((Get-Process -Id ${pid}).StartTime).ToUnixTimeMilliseconds()`;
      const out = runTool(powershell, ['-NoProfile', '-NonInteractive', '-Command', start]);
      return /^\d+$/.test(out.trim()) ? Number(out.trim()) : null;
    }
    const out = runTool('/bin/ps', ['-o', 'etime=', '-p', String(pid)], {
      ...process.env,
      LC_ALL: 'C',
    });
    const ran = elapsedMs(out);
    return ran === null ? null : Date.now() - ran;
  } catch {
    return null;
  }
};

/**
 * True while the desktop app captures this client, by ~/.config/onebrain/desktop.json: {
 * "sessions": true, "tools": [...], "seenAt": "<time>", "pid": <n> }. A marker goes stale 7 days
 * after `seenAt`; one without it or `tools` is all three tools, stale at once. A `pid` must run and
 * have started by `seenAt` (DEV-19193), else another process got the id. An unreadable start trusts
 * the id: a wrong guess then costs an upload at the app's next start, not a double one.
 */
export function desktopCaptures(home: string, name: ClientName, startOf: StartOf): boolean {
  try {
    const marker = JSON.parse(readText(join(configDir(home), 'desktop.json'))) as {
      sessions?: unknown;
      tools?: unknown;
      seenAt?: unknown;
      pid?: unknown;
    } | null;
    if (marker?.sessions !== true) return false;
    const seenAt = typeof marker.seenAt === 'string' ? Date.parse(marker.seenAt) : Number.NaN;
    if (!(Math.abs(Date.now() - seenAt) < DESKTOP_SEEN_MS)) return false;
    const { tools } = marker;
    const listed = Array.isArray(tools) ? tools.includes(name) : true;
    if (!DESKTOP_CAPTURES.includes(name) || !listed) return false;
    if (typeof marker.pid !== 'number') return true;
    // The app's process: a marker a crash or a forced quit left behind is nobody's at once,
    // and so is one whose id another process got since.
    if (!alive(marker.pid)) return false;
    const started = startOf(marker.pid);
    return started === null || started <= seenAt + START_SLACK_MS;
  } catch {
    return false;
  }
}

/** Whether the desktop app sends the sessions of any client itself, now. */
export const appSendsSessions = (home: string): boolean =>
  DESKTOP_CAPTURES.some((name) => desktopCaptures(home, name, processStart));
