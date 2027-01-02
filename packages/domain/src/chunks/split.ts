export const MAX_CHUNK = 1_200;
const MAX_PREFIX = 200;
const FENCE = /^\s{0,3}(```|~~~)/;
// 1 to 6 #, a space, the title; an optional closing run of # after a space is not part of it.
const HEADING = /^\s{0,3}(#{1,6})\s+/;
const CLOSING = /(?<!\s)\s+#+$/;

/** One piece of a split text, and where the text it was made from starts and ends in the whole. */
export type Span = { text: string; start: number; end: number };
type Unit = { text: string; start: number };

/**
 * Splits Markdown at headings (outside code fences) into pieces of at most `max` characters, each
 * led by its heading path ("A > B", at most 200 characters) and a blank line. A text that is only
 * headings becomes one piece of its own text; blank text gives none.
 */
export function splitMarkdown(text: string, max = MAX_CHUNK): string[] {
  return spansOf(text, max).map((span) => span.text);
}

/**
 * splitMarkdown's pieces, each with its place in `text`: from where its first paragraph, line or
 * slice starts to where its last one ends. The headings it is led by stand before that place. A
 * read of a file's parts cuts the file at these places (files/parts.ts), so piece n here is chunk n
 * of the file (its ordinal) there too.
 */
export function spansOf(text: string, max = MAX_CHUNK): Span[] {
  const sections: { prefix: string; lines: Unit[] }[] = [{ prefix: '', lines: [] }];
  const stack: { level: number; title: string }[] = [];
  let fenced = false;
  for (const line of cut(text, /\r?\n/g)) {
    if (FENCE.test(line.text)) fenced = !fenced;
    const heading = fenced ? null : HEADING.exec(line.text);
    const title = line.text.slice(heading?.[0].length).trimEnd().replace(CLOSING, '');
    // A title is one line, also to who writes line breaks of another kind.
    if (!heading || !/^.*$/.test(title)) {
      sections[sections.length - 1]?.lines.push(line);
      continue;
    }
    const level = (heading[1] ?? '').length;
    while ((stack.at(-1)?.level ?? 0) >= level) stack.pop();
    stack.push({ level, title });
    const prefix = stack
      .map((h) => h.title)
      .join(' > ')
      .slice(0, MAX_PREFIX);
    sections.push({ prefix, lines: [] });
  }
  const spans: Span[] = [];
  for (const section of sections) {
    const joined = section.lines.map((line) => line.text).join('\n');
    const body = joined.trim();
    if (body === '') continue;
    const head = section.prefix === '' ? '' : `${section.prefix}\n\n`;
    const lead = joined.length - joined.trimStart().length;
    const place = placeIn(section.lines);
    for (const part of pack(body, max - head.length)) {
      spans.push({
        text: `${head}${part.text}`,
        start: place(lead + part.start),
        end: place(lead + part.end),
      });
    }
  }
  if (spans.length > 0 || text.trim() === '') return spans;
  const lead = text.length - text.trimStart().length;
  return pack(text.trim(), max).map((part) => ({
    text: part.text,
    start: lead + part.start,
    end: lead + part.end,
  }));
}

/** `text.split(separator)`, each piece with where it starts in the text `text` starts at `at`. */
function cut(text: string, separator: RegExp, at = 0): Unit[] {
  const out: Unit[] = [];
  let from = 0;
  for (const match of text.matchAll(separator)) {
    out.push({ text: text.slice(from, match.index), start: at + from });
    from = match.index + match[0].length;
  }
  out.push({ text: text.slice(from), start: at + from });
  return out;
}

/**
 * Where a place in these lines joined by \n is in the text they were cut from, where a line may end
 * in \r\n. Asked in rising order only: it goes through the lines once.
 */
function placeIn(lines: Unit[]): (at: number) => number {
  let i = 0;
  let from = 0;
  return (at) => {
    for (let line = lines[i] as Unit; at > from + line.text.length; line = lines[i] as Unit) {
      from += line.text.length + 1;
      i += 1;
    }
    return (lines[i] as Unit).start + at - from;
  };
}

/**
 * Greedy packing: paragraphs, then lines, then fixed slices, joined while they fit in `room`. Each
 * piece with its place in `body`.
 */
function pack(body: string, room: number): Span[] {
  const units = cut(body, /\n{2,}/g).flatMap((paragraph) =>
    paragraph.text.length <= room
      ? [paragraph]
      : cut(paragraph.text, /\n/g, paragraph.start).flatMap((line) =>
          line.text.length <= room ? [line] : slices(line, room),
        ),
  );
  const out: Span[] = [];
  for (const unit of units) {
    const end = unit.start + unit.text.length;
    const open = out.at(-1);
    const joined = open ? `${open.text}\n\n${unit.text}` : '';
    if (open && joined.length <= room) {
      open.text = joined;
      open.end = end;
    } else {
      out.push({ text: unit.text, start: unit.start, end });
    }
  }
  return out;
}

const slices = (line: Unit, size: number): Unit[] =>
  Array.from({ length: Math.ceil(line.text.length / size) }, (_, i) => ({
    text: line.text.slice(i * size, (i + 1) * size),
    start: line.start + i * size,
  }));
