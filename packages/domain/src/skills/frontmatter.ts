import { parse } from 'yaml';
import { DomainError } from '../errors.ts';

const NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const text = (value: unknown) =>
  typeof value === 'string' && value.trim() !== '' ? value.trim() : null;

/** name and description from a frontmatter block. The block itself is stored verbatim, never re-serialized. */
export function parseFrontmatter(raw: string) {
  let data: unknown;
  try {
    data = parse(raw);
  } catch {
    throw new DomainError('invalid_request', 'SKILL.md frontmatter is not valid YAML');
  }
  const fields = data !== null && typeof data === 'object' ? (data as Record<string, unknown>) : {};
  return { name: text(fields.name), description: text(fields.description) };
}

/** The block between the leading --- lines, kept verbatim, and the two keys core checks. */
export function readFrontmatter(body: string) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?(?:\n|$)/.exec(body);
  if (!match) return null;
  const raw = match[1] ?? '';
  return { raw, ...parseFrontmatter(raw) };
}

export function checkSkill(folderName: string, frontmatter: ReturnType<typeof readFrontmatter>) {
  const fail = (message: string) => new DomainError('invalid_request', message);
  if (!frontmatter) throw fail('SKILL.md must start with frontmatter between --- lines');
  const { name, description } = frontmatter;
  if (!name) throw fail('SKILL.md frontmatter needs a name');
  if (name !== folderName) throw fail('The skill name must equal its folder name');
  if (name.length > 64 || !NAME.test(name)) {
    throw fail('A skill name is at most 64 lowercase letters, digits and single hyphens');
  }
  if (!description) throw fail('SKILL.md frontmatter needs a description');
  if (description.length > 1024) throw fail('A skill description is at most 1,024 characters');
  return { name, description };
}
