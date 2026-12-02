import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { configDir } from '../config.ts';

/** roots: the skills folders it wrote the skill to, as absolute paths. */
export type Manifest = {
  version: 1;
  skills: Record<string, { version: number; roots: string[] }>;
};

const file = (home: string) => join(configDir(home), 'skills.json');
// Before CLAUDE_CONFIG_DIR was followed, a root was one of these names, of a folder under home.
const NAMED = new Map([
  ['agents', '.agents/skills'],
  ['claude', '.claude/skills'],
]);

/** What `skills sync` wrote before. Missing or unreadable means nothing, so nothing gets deleted. */
export function readManifest(home: string): Manifest {
  try {
    const parsed = JSON.parse(readFileSync(file(home), 'utf8')) as Partial<Manifest>;
    if (parsed.version === 1 && parsed.skills && typeof parsed.skills === 'object') {
      const skills: Manifest['skills'] = {};
      for (const [name, entry] of Object.entries(parsed.skills)) {
        const roots = (Array.isArray(entry?.roots) ? entry.roots : [])
          .map((root) => {
            const named = NAMED.get(root);
            return named ? join(home, named) : root;
          })
          .filter((root) => typeof root === 'string' && isAbsolute(root));
        skills[name] = { version: entry.version, roots };
      }
      return { version: 1, skills };
    }
  } catch {}
  return { version: 1, skills: {} };
}

export function writeManifest(home: string, manifest: Manifest): void {
  mkdirSync(configDir(home), { recursive: true });
  writeFileSync(file(home), `${JSON.stringify(manifest, null, 2)}\n`);
}
