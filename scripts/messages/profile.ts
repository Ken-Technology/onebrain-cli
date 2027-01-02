// What the thread of a Node process does, for `load.ts --profile`: which functions take its time.
// The process profiles itself, from one SIGUSR2 to the next, and writes the profile into a file: an
// inspector's port would let anybody on this machine run code in it.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

export type Profile = {
  nodes: {
    id: number;
    callFrame: { functionName: string; url: string; lineNumber: number };
    children?: number[];
  }[];
  samples: number[];
  /** Microseconds, one for each sample. */
  timeDeltas: number[];
};
export type Part = { share: number; what: string; where: string };

/** The file with it. What it does itself is left out: starting a profile takes a moment. */
const HOOK = 'onebrain-profile.mjs';
/** What the process loads first (node --import). */
const inside = (file: string) => `import { renameSync, writeFileSync } from 'node:fs';
import { Session } from 'node:inspector/promises';

let session;
process.on('SIGUSR2', async () => {
  if (session) {
    const { profile } = await session.post('Profiler.stop');
    writeFileSync(${JSON.stringify(`${file}.part`)}, JSON.stringify(profile), { mode: 0o600 });
    renameSync(${JSON.stringify(`${file}.part`)}, ${JSON.stringify(file)});
    return;
  }
  session = new Session();
  session.connect();
  await session.post('Profiler.enable');
  await session.post('Profiler.start');
});
`;

/** `args` go to node before the script. `start` and `stop` take the process id it then has. */
export function profiler(folder: string) {
  const file = join(folder, 'api.cpuprofile');
  const hook = join(folder, HOOK);
  writeFileSync(hook, inside(file), { mode: 0o600 });
  return {
    file,
    args: ['--import', hook],
    start: (pid: number): void => void process.kill(pid, 'SIGUSR2'),
    stop: async (pid: number): Promise<Profile> => {
      process.kill(pid, 'SIGUSR2');
      for (let tries = 0; !existsSync(file); tries += 1) {
        if (tries === 300) throw new Error('The API did not write its profile');
        await sleep(100);
      }
      return JSON.parse(readFileSync(file, 'utf8'));
    },
  };
}

/** A path as a person looks for it: from the package on, or from the root of this repository. */
const shortOf = (url: string, root: string): string => {
  const path = decodeURIComponent(url.replace(/^file:\/\//, ''));
  const [, inPackage] = /.*\/node_modules\/(.+)$/.exec(path) ?? [];
  return inPackage ?? (path.startsWith(root) ? path.slice(root.length) : path);
};

/**
 * The functions that took the most time themselves, and the seconds the thread worked. What Node
 * does for a function (a write to a socket, a JSON.parse) is that function's: only a file of ours or
 * of a package tells where to look.
 */
export function largestParts(profile: Profile, root: string, most = 10) {
  const nodes = new Map(profile.nodes.map((node) => [node.id, node]));
  const above = new Map(
    profile.nodes.flatMap(({ id, children = [] }) => children.map((child) => [child, id] as const)),
  );
  const partOf = (id: number): string => {
    for (let at: number | undefined = id; at !== undefined; at = above.get(at)) {
      const { url, functionName, lineNumber } = nodes.get(at)?.callFrame ?? { url: '' };
      if (!url || url.startsWith('node:')) continue;
      return `${functionName || '(no name)'}\n${shortOf(url, root)}:${(lineNumber ?? 0) + 1}`;
    }
    return 'Node itself, with no file above it\n-';
  };
  const own = new Map<number, number>();
  for (const [i, id] of profile.samples.entries()) {
    own.set(id, (own.get(id) ?? 0) + Math.max(0, profile.timeDeltas[i] ?? 0) / 1e6);
  }
  const spent = new Map<string, number>();
  let worked = 0;
  for (const [id, time] of own) {
    if (nodes.get(id)?.callFrame.functionName === '(idle)') continue;
    const part = partOf(id);
    if (part.includes(`${HOOK}:`)) continue;
    worked += time;
    spent.set(part, (spent.get(part) ?? 0) + time);
  }
  const parts: Part[] = [...spent]
    .sort(([, a], [, b]) => b - a)
    .slice(0, most)
    .map(([part, time]) => {
      const [what = '', where = ''] = part.split('\n');
      return { share: time / worked, what, where };
    });
  return { worked, parts };
}
