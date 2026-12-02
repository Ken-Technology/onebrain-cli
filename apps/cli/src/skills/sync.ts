import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { claudeFolder } from '../agents/claude-code.ts';
import { type Io, unwrap } from '../client.ts';
import { readManifest, writeManifest } from './manifest.ts';

export type SyncResult = {
  added: string[];
  updated: string[];
  unchanged: string[];
  removed: string[];
  failed: string[];
};

/** Where clients read a person's skills: ~/.agents/skills (Codex reads it whatever CODEX_HOME says), and Claude Code's folder. */
const folders = (io: Io) => [
  join(io.home, '.agents/skills'),
  join(claudeFolder(io.home, io.env), 'skills'),
];

// One path segment by the API's rule, so join(root, name) stays inside root. Case is kept.
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const safeFile = (path: string) =>
  path.length > 0 &&
  !path.startsWith('/') &&
  !path.includes('\\') &&
  !path.split('/').includes('..');

/** Writes every skill the caller may read, removes the ones it wrote that are gone, and leaves other folders alone. */
export async function syncSkills(io: Io): Promise<SyncResult> {
  const { api, workspace } = await io.client();
  const listed = unwrap(
    await api.GET('/v1/workspaces/{workspace}/skills', { params: { path: { workspace } } }),
  ).data;
  const manifest = readManifest(io.home);
  const result: SyncResult = { added: [], updated: [], unchanged: [], removed: [], failed: [] };
  const targets = folders(io);

  for (const skill of listed) {
    if (!NAME.test(skill.name)) {
      io.stderr(`skipped ${skill.name}: not a valid skill name\n`);
      result.failed.push(skill.name);
      continue;
    }
    const known = manifest.skills[skill.name];
    const wrote = known?.roots ?? [];
    // Also every other folder it wrote the skill to that still holds it, so each Claude Code
    // folder a person switches between (CLAUDE_CONFIG_DIR) stays current.
    const still = wrote.filter((root) => existsSync(join(root, skill.name)));
    const roots = [...new Set([...targets, ...still])].filter((root) => {
      if (wrote.includes(root) || !existsSync(join(root, skill.name))) return true;
      io.stderr(`skipped ${skill.name} in ${join(root, skill.name)}: onebrain did not write it\n`);
      return false;
    });
    if (roots.length === 0) continue;
    if (
      known?.version === skill.version &&
      roots.every((root) => wrote.includes(root) && existsSync(join(root, skill.name)))
    ) {
      result.unchanged.push(skill.name);
      manifest.skills[skill.name] = { version: skill.version, roots };
      continue;
    }
    const detail = unwrap(
      await api.GET('/v1/workspaces/{workspace}/skills/{name}', {
        params: { path: { workspace, name: skill.name } },
      }),
    );
    if (!detail.files.every((file) => safeFile(file.path))) {
      io.stderr(`skipped ${skill.name}: a file path leaves the skill folder\n`);
      result.failed.push(skill.name);
      continue;
    }
    for (const root of roots) {
      rmSync(join(root, skill.name), { recursive: true, force: true });
      for (const file of detail.files) {
        const target = join(root, skill.name, file.path);
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, file.body);
      }
    }
    (known ? result.updated : result.added).push(skill.name);
    manifest.skills[skill.name] = { version: skill.version, roots };
  }

  const readable = new Set(listed.map((skill) => skill.name));
  for (const [name, entry] of Object.entries(manifest.skills)) {
    if (readable.has(name) || !NAME.test(name)) continue;
    for (const root of entry.roots) rmSync(join(root, name), { recursive: true, force: true });
    result.removed.push(name);
  }
  const kept = Object.entries(manifest.skills).filter(([name]) => !result.removed.includes(name));
  writeManifest(io.home, { version: 1, skills: Object.fromEntries(kept) });
  return result;
}

/** The stdout lines `skills sync` and `init` print for a result. */
export function syncLines(result: SyncResult): string[] {
  const lines = [
    ...result.added.map((n) => `added ${n}`),
    ...result.updated.map((n) => `updated ${n}`),
    ...result.removed.map((n) => `removed ${n}`),
  ];
  const total = result.added.length + result.updated.length + result.unchanged.length;
  lines.push(
    `Synced ${total} skills: ${result.added.length} added, ${result.updated.length} updated, ${result.unchanged.length} unchanged, ${result.removed.length} removed.`,
  );
  return lines;
}
