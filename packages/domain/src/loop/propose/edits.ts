import type { DraftEdit, Edit } from '../prompts/draft.ts';
import { addsLinkMark } from '../strip.ts';

// The block skills/frontmatter.ts reads: from a first line --- to the next line ---.
const FRONTMATTER = /^---\r?\n[\s\S]*?\r?\n---\r?(?:\n|$)/;
const HEADING = /^#{1,6}\s/;
const FENCE = /^\s*(?:```|~~~)/;

/** The heading lines of a Markdown text from line `skip` on, outside fenced code. */
function headingLines(lines: string[], skip: number): number[] {
  const found: number[] = [];
  let fenced = false;
  for (let i = skip; i < lines.length; i++) {
    const line = lines[i] as string;
    if (FENCE.test(line)) fenced = !fenced;
    else if (!fenced && HEADING.test(line)) found.push(i);
  }
  return found;
}

/** `find` must be in the body exactly once, and not start before `guard` (the end of a skill's frontmatter). */
function replace(body: string, find: string, text: string, guard: number): string | null {
  if (find === '') return null;
  const at = body.indexOf(find);
  if (at === -1 || body.indexOf(find, at + 1) !== -1 || at < guard) return null;
  return body.slice(0, at) + text + body.slice(at + find.length);
}

/**
 * `afterHeading` must be exactly one heading line. The text goes at the end of that section's own
 * text: before the next heading of any level, or at the end of the file, one blank line apart.
 * A file with no heading line has no section to name, and an empty one no passage to replace
 * either: there `afterHeading` is '' and the text goes at the end of the file.
 */
function insert(
  body: string,
  afterHeading: string,
  text: string,
  frontmatter: number,
): string | null {
  const block = text.replace(/^(?:[ \t]*\n)+|\s+$/g, '');
  if (block === '') return null;
  const lines = body.split('\n');
  const skip = frontmatter === 0 ? 0 : body.slice(0, frontmatter).split('\n').length - 1;
  const headings = headingLines(lines, skip);
  const wanted = afterHeading.trim();
  if (wanted === '') {
    if (headings.length > 0) return null;
    const kept = body.replace(/\s+$/, '');
    return kept === '' ? `${block}\n` : `${kept}\n\n${block}\n`;
  }
  const matches = headings.filter((i) => (lines[i] as string).trimEnd() === wanted);
  if (matches.length !== 1) return null;
  const start = matches[0] as number;
  let end = headings.find((i) => i > start) ?? lines.length;
  while (end > start + 1 && (lines[end - 1] as string).trim() === '') end--;
  const after = lines[end];
  lines.splice(
    end,
    0,
    '',
    ...block.split('\n'),
    ...(after !== undefined && after.trim() !== '' ? [''] : []),
  );
  return lines.join('\n');
}

/**
 * Applies a model's edits to a file, in order, each to the result of the one before, and counts
 * what it dropped. Dropped: a replace whose passage is not in the body exactly once; an insert
 * whose heading is not exactly one heading line (or is '' in a file that has a heading); an edit that starts inside a skill's
 * frontmatter; an edit that changes nothing or would empty the file; and an edit after which the
 * file holds a link, an image, a tag, an address, a `<word>` or `a[i][j]` it did not hold before,
 * written the same way (addsLinkMark, blind to code). Those last ones are also counted in `marks`.
 * `kept` holds the edits that were applied, in order, as the objects that were passed in.
 */
export function applyEdits(
  body: string,
  edits: Edit[],
  rules: { isSkill: boolean },
): { body: string; applied: number; dropped: number; marks: number; kept: Edit[] } {
  let current = body;
  let applied = 0;
  let marks = 0;
  const kept: Edit[] = [];
  for (const edit of edits) {
    const text = edit.op === 'replace' ? edit.with : edit.text;
    const frontmatter = FRONTMATTER.exec(current)?.[0].length ?? 0;
    const next =
      edit.op === 'replace'
        ? replace(current, edit.find, text, rules.isSkill ? frontmatter : 0)
        : insert(current, edit.afterHeading, text, frontmatter);
    if (next === null || next === current || next.trim() === '') continue;
    if (addsLinkMark(current, next)) {
      marks++;
      continue;
    }
    current = next;
    applied++;
    kept.push(edit);
  }
  return { body: current, applied, dropped: edits.length - applied, marks, kept };
}

/**
 * An edit must rest on evidence (the spec, "Additions of 14 Nov", 4). Turns the numbers each edit
 * names into memory ids and drops an edit that names no memory, or anything that is not a whole
 * number from 1 to offered.length. `offered` is the prompt's list in its order: number n is
 * offered[n - 1]. One number that was not given drops the edit, whatever its other numbers are.
 */
export function editsWithEvidence(
  edits: DraftEdit[],
  offered: string[],
): { edits: Edit[]; dropped: number } {
  const kept: Edit[] = [];
  for (const edit of edits) {
    const named = [...new Set(edit.memories)].sort((a, b) => a - b);
    const given = named.every((n) => Number.isInteger(n) && n >= 1 && n <= offered.length);
    if (named.length === 0 || !given) continue;
    const memories = named.map((n) => offered[n - 1] as string);
    kept.push(
      edit.op === 'replace'
        ? { op: 'replace', find: edit.find, with: edit.with, memories }
        : { op: 'insert', afterHeading: edit.afterHeading, text: edit.text, memories },
    );
  }
  return { edits: kept, dropped: edits.length - kept.length };
}
