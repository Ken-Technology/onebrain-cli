// What goes out of every text: the control characters but the line ends and tabs; the embeddings,
// overrides and isolates, which show text in another order than it is stored in; the characters of no
// width that no language needs (the word joiner and the invisible operators, U+2060 to U+2065, the
// deprecated format characters, U+206A to U+206F, the byte order mark, the anchors of interlinear notes
// and the musical format characters); and the tag characters (U+E0000 to U+E007F), which show nowhere
// and spell every ASCII letter, but where they are a flag's: after the black flag, the three to six
// letters and digits of a region and the tag that ends them (FLAG, the first group). The direction
// marks, the joiner and the non-joiner, the zero-width space and the variation selectors stay: Arabic,
// Hebrew, Persian, Hindi, Thai and Khmer are written with them, and emoji joined. The CLI keeps a copy
// of this rule, with each character's reason (apps/cli/src/hook.ts): the two change together.
const FLAG = /(\u{1f3f4}[\u{e0030}-\u{e0039}\u{e0061}-\u{e007a}]{3,6}\u{e007f})/u.source;
const ACTS = new RegExp(
  `${FLAG}|(?![\\t\\n]|\\r\\n)\\p{Cc}|[\\u202a-\\u202e\\u2060-\\u206f\\ufeff\\ufff9-\\ufffb\\u{1d173}-\\u{1d17a}\\u{e0000}-\\u{e007f}]`,
  'gu',
);
// Any agent's answer comes through here, on the thread every call shares. So each rule reads a long
// text once. One that looks from every opening sign for a closing one far behind it reads the text
// again from each of them: four times the text then takes sixteen times as long. A rule below that
// finds no end for what it opened takes what it read anyway and leaves it as it is: every opening
// sign in there has the same end, and fails as the first did.
const HTML_IMAGE = /<img\b[^>]*(>?)/gi;
// Where a label leads may stand on the line after it. Then only a title may follow it, as in
// Markdown: "[Alice]:" and under it "Note: we ship Friday" is a transcript, and no definition.
// Markdown takes one in a quote or a list too, so their markers may stand before it. The label ends
// at its first `]:`, also behind an escaped one, or at the first `]` that is not escaped: one reader
// knows the escape and another does not.
const REFERENCE =
  /^ {0,3}(?:(?:>|[-*+]|\d{1,9}[.)])[ \t]*)*\[(?:\\\](?!:)|[^\]])+(\]:[ \t]*(?:<?(\S+?)>?(?:[ \t]+.*)?|\n(?:[ \t]*>)*[ \t]*<?([^\s>]\S*?)>?(?:[ \t]+(?:"[^"\n]*"|'[^'\n]*'|\([^)\n]*\)))?[ \t]*)$)?/gm;
// A link, in its two halves: the label up to `](`, and where it leads up to `)`.
const LABEL = /\[([^\]]*)(\]\()?/g;
const ADDRESS = /\s*<?([^)\s>]+)(>?(?:\s+"[^"]*")?\s*\))?/y;
// What every link and image has that the rules for them do not read: the end of a label and the
// address behind it, whatever the label holds and whatever follows the address.
const LEADS = /\]\(\s*(<[^<>\n]*>|[^\s()]*)/g;
// A tag, twice. As it stands between its `<` and the next `>`, which also finds a tag inside a
// value in quotes (a page in a page) and one whose quote never closes. Then as a browser reads one:
// a value in quotes is one piece, also with a `>` in it. In a tag, what names an address that a page
// loads or goes to (LEADS_TO), each attribute with what stands before it: a browser needs no space
// there behind a `/` or a quote. That run is read from its start alone, or a long one is read again
// from each of its signs. `srcdoc` is a page of its own, written in any form: it goes whole.
const TAG_PLAIN = /<[a-z][^<>]*>/gi;
const TAG_QUOTED = /<[a-z](?:"[^"]*"|'[^']*'|[^<>"'])*>/gi;
const ATTRIBUTE = /(?<![\s/])[\s/]*([^\s"'<>/=]+)(?:\s*=\s*("[^"]*"|'[^']*'|[^\s>]*))?/g;
const LEADS_TO = new Set('href src poster data action formaction background xlink:href'.split(' '));
// The attributes that hold a list of addresses, and what an address has that names a host.
const LISTS = new Set('srcset imagesrcset ping'.split(' '));
const HOSTED = /:|[\\/]{2}/;
// The value of an attribute as a browser reads it, before anything in it is parted or looked for:
// each sign that is written by its number, or by one of the names HTML has for an ASCII sign. As
// HTML reads them and no wider: `&tab;` is no sign, a name needs its `;` but for four old ones, and
// a cut where a browser makes none hides the host that stands behind it.
const CHARACTER =
  /&(?:#[xX]([0-9a-fA-F]+)|#([0-9]+)|([A-Za-z]+)(?=;)|(amp|AMP|lt|LT|gt|GT|quot|QUOT)(?![=A-Za-z0-9]));?/g;
const NAMES =
  'excl! quot" QUOT" num# dollar$ percnt% amp& AMP& apos\' lpar( rpar) ast* midast* plus+ comma, ' +
  'period. sol/ colon: semi; lt< LT< equals= gt> GT> quest? commat@ lsqb[ lbrack[ bsol\\ rsqb] ' +
  'rbrack] Hat^ lowbar_ UnderBar_ grave` DiacriticalGrave` lcub{ lbrace{ verbar| vert| ' +
  'VerticalLine| rcub} rbrace} Tab\t NewLine\n';
const NAMED = new Map(
  NAMES.split(' ').map((pair): [string, string] => [pair.slice(0, -1), pair.slice(-1)]),
);
// The same in a style. And an address in quotes whole, as a tab or a space in it does not end it.
const STYLE_URL = /(\burl\(\s*["']?)([^"')\s]+)/gi;
const STYLE_QUOTE = /\burl\(\s*(["'])/gi;
// A style as a browser reads it: CSS takes `\2f ` for `/` and `\(` for `(`. What it may load stands
// behind `url(`, or between two quotes (`image-set("…")`). Each of the three is looked for through
// the whole style, whatever the others find: a quote before a `url(` hides nothing behind it.
const CSS_ESCAPE = /\\(?:([0-9a-f]{1,6})\s?|([^\n]))/gi;
const STYLE_PLAIN = /\burl\(\s*([^\s"')]+)/gi;
const STYLE_TEXTS = [/"([^"]*)/g, /'([^']*)/g];
const AUTOLINK = /<([a-z][a-z0-9+.-]*:[^>\s]*)(>?)/gi;
const BARE_URL = /\b(?:https?|ftp):\/\/[^\s<>()\]]+/gi;
// An address as each of its readers takes it: as it stands (a browser, for which `\` is `/`), with
// its entities read (an HTML attribute: `&#58;`, `&#058;` and `&colon;` are `:`), and with Markdown's
// escapes read too (`\:` is `:`). A tab or a line end inside it counts for nothing, and neither do
// the spaces and control signs around it. So `https&#58;//host` is that host and no relative path,
// and `https://a\@b` is the host a for one reader and b for another.
const ENTITY = /&(?:#0*(\d{1,7})|#x0*([0-9a-f]{1,6})|(colon|sol|bsol|tab|newline));?/gi;
const SIGNS: Record<string, string> = { colon: ':', sol: '/', bsol: '\\', tab: '', newline: '' };
const signOf = (code: number, or: string): string =>
  code <= 0x10ffff ? String.fromCodePoint(code) : or;
const bare = (url: string): string => {
  let [from, to] = [0, url.length];
  while (from < to && url.charCodeAt(from) <= 0x20) from += 1;
  while (to > from && url.charCodeAt(to - 1) <= 0x20) to -= 1;
  return url.slice(from, to).replace(/[\t\n\r]/g, '');
};
const readings = (url: string): Set<string> => {
  const named = url.replace(ENTITY, (all, ten?: string, sixteen?: string, name?: string) => {
    if (name) return SIGNS[name.toLowerCase()] ?? all;
    return signOf(ten ? Number(ten) : Number.parseInt(sixteen as string, 16), all);
  });
  return new Set([url, named, named.replace(/\\([!-/:-@[-`{-~])/g, '$1')].map(bare));
};
const asBrowser = (value: string): string =>
  value.replace(CHARACTER, (all, sixteen?: string, ten?: string, name?: string, old?: string) => {
    if (name ?? old) return NAMED.get(name ?? old ?? '') ?? all;
    return signOf((sixteen ? Number.parseInt(sixteen, 16) : Number(ten)) || 0xfffd, '\ufffd');
  });
// A browser resolves //host/x (and \\host/x) to that host on the page's scheme.
const PROTOCOL_RELATIVE = /^[\\/]{2}/;
// Code that a URL parser takes for a link with no host: a type or a call (url::Url), which no scheme
// starts like, and in angle brackets also a tag or a placeholder (<xs:element>, <host:port>). Names and
// the signs between them alone, so an address, a query, a number to call and a script are none.
const TYPE = /^[a-z]\w*::[\w:;<,&*'()[\]]+$/i;
const TAG = /^[a-z]\w*:[a-z_][\w:<,&*'[\]-]*\/?$/i;

// For every place in a text, where `sign` stands first, there or behind it: the text's length when
// nowhere. Written down in one walk from the end, so that asking costs nothing.
const firstOf = (text: string, sign: string): ((from: number) => number) => {
  const size = text.length;
  const first = new Int32Array(size + 1).fill(size);
  for (let at = size - 1; at >= 0; at--) {
    first[at] = text[at] === sign ? at : (first[at + 1] ?? size);
  }
  return (from) => first[from] ?? size;
};

// An image: `![`, a label, and behind it `(` to the next `)` or `[` to the next `]`. The label ends
// at its first `]`, or where its brackets close: one pair deep, or escaped (AMEM-161).
function withoutImages(text: string): string {
  if (!text.includes('![')) return text;
  const size = text.length;
  const [close, paren] = [firstOf(text, ']'), firstOf(text, ')')];
  // Where a label that starts at a place ends once its brackets close: `size` when they never do.
  const ends = new Int32Array(size + 1).fill(size);
  const closed = (from: number): number => ends[from] ?? size;
  for (let at = size - 1, bracket = size; at >= 0; at--) {
    const [sign, next] = [text[at], text[at + 1]];
    if (sign === ']') ends[at] = at;
    // A pair inside the label holds no bracket: the next one behind `[` has to close it.
    else if (sign === '[') ends[at] = text[bracket] === ']' ? closed(bracket + 1) : size;
    // `\` escapes the sign behind it, but a line end.
    else if (sign !== '\\') ends[at] = closed(at + 1);
    else if (next && !'\n\r\u2028\u2029'.includes(next)) ends[at] = closed(at + 2);
    if (sign === '[' || sign === ']') bracket = at;
  }
  // Where the image ends whose label ends at `last`, and -1 when no image follows that label.
  const behind = (last: number): number => {
    const sign = text[last + 1];
    const far = sign === '(' ? paren(last + 2) : sign === '[' ? close(last + 2) : size;
    return far < size ? far + 1 : -1;
  };
  const kept: string[] = [];
  let [from, at] = [0, text.indexOf('![')];
  while (at >= 0) {
    const first = behind(close(at + 2));
    const to = first < 0 ? behind(closed(at + 2)) : first;
    if (to >= 0) {
      kept.push(text.slice(from, at));
      from = to;
    }
    at = text.indexOf('![', to < 0 ? at + 2 : to);
  }
  return kept.join('') + text.slice(from);
}

// A link `[label](address "title")`, replaced by what `shown` makes of it. An address that nothing
// closes ends where every address ends that starts inside it, so those are not read (`open`).
function withLinks(
  text: string,
  shown: (link: string, label: string, url: string) => string,
): string {
  const kept: string[] = [];
  let [from, open] = [0, 0];
  LABEL.lastIndex = 0;
  for (let label = LABEL.exec(text); label; label = LABEL.exec(text)) {
    const at = LABEL.lastIndex;
    if (!label[2] || at < open) continue;
    ADDRESS.lastIndex = at;
    const address = ADDRESS.exec(text);
    const to = ADDRESS.lastIndex;
    if (address && !address[2]) open = to;
    if (!address?.[2]) continue;
    const link = text.slice(label.index, to);
    kept.push(text.slice(from, label.index), shown(link, label[1] ?? '', address[1] ?? ''));
    from = to;
    LABEL.lastIndex = to;
  }
  return kept.join('') + text.slice(from);
}

// `url("…")` loses what is in its quotes when that, read whole, is no address that is allowed. A
// text that stays is read on from its opening quote, and not from its closing one: what looks like
// a text in quotes may be none (in a comment), and then the next `url(` stands inside it.
function withoutQuoted(text: string, allowed: (url: string) => boolean): string {
  const kept: string[] = [];
  let from = 0;
  STYLE_QUOTE.lastIndex = 0;
  for (let found = STYLE_QUOTE.exec(text); found; found = STYLE_QUOTE.exec(text)) {
    const [opens, closes] = [
      STYLE_QUOTE.lastIndex,
      text.indexOf(found[1] ?? '', STYLE_QUOTE.lastIndex),
    ];
    if (closes < 0 || allowed(text.slice(opens, closes))) continue;
    kept.push(text.slice(from, opens));
    from = closes;
    STYLE_QUOTE.lastIndex = closes + 1;
  }
  return kept.join('') + text.slice(from);
}

/** Hosts a returned link may point to: the API's own host, then LINK_ALLOWLIST. */
export function allowedHosts(linkAllowlist: readonly string[], publicUrl: string): string[] {
  const listed = linkAllowlist
    .map((host) => host.trim().toLowerCase())
    .filter((host) => host !== '');
  return [new URL(publicUrl).hostname.toLowerCase(), ...listed];
}

/** Whether a host is one of `hosts`, or under one. */
export const isOn = (host: string, hosts: readonly string[]): boolean =>
  hosts.some((allowed) => host === allowed || host.endsWith(`.${allowed}`));

/**
 * Removes Markdown and HTML images, links to hosts that are not allowed, and characters that act on
 * what shows the text (ACTS), from text that goes back to an agent. Images can leak data the moment
 * a client renders them. The characters go first, so that none hides a link from the rest. A link in
 * a form that only LEADS, a tag's attribute or STYLE_URL reads loses its address and keeps the rest.
 * It reads Markdown, and of HTML the tags and styles a text can hold. It is no sanitizer of a web
 * page: a client that shows an answer as HTML has to clean it as one.
 */
export function cleanText(text: string, hosts: string[]): string {
  // Allowed for every reader, or for none: which one reads it is the client's to say.
  const allowed = (written: string, isCode = TYPE.test(written)): boolean =>
    [...readings(written)].every((url) => {
      let parsed: URL;
      try {
        parsed = new URL(url.replace(PROTOCOL_RELATIVE, 'https://'));
      } catch {
        return true; // a relative link stays inside the workspace
      }
      const host = parsed.hostname.toLowerCase();
      // No host has an `&` in it: it is an entity that none of the readings knows (`&quest;` is `?`),
      // and a page reads what stands before it as the host.
      if (host.includes('&')) return false;
      return host === '' ? isCode : isOn(host, hosts);
    });
  // What an attribute names, read as a browser reads it: asBrowser first, and only then its parts.
  // Every kind of attribute starts from that one reading, so a new way to write a sign is no new
  // rule. The attribute goes when it names an address that is not allowed.
  const leads = (name: string, written: string): boolean => {
    const read = asBrowser(written);
    // A style, with the escapes of CSS read too. Between two quotes a word and a colon are no
    // address (`content:'Note: a'`).
    if (name === 'style') {
      const css = read.replace(CSS_ESCAPE, (all, sixteen?: string, sign?: string) =>
        sixteen ? signOf(Number.parseInt(sixteen, 16), '') : (sign ?? all),
      );
      const each = (rule: RegExp, isText?: true): boolean =>
        [...css.matchAll(rule)].every(([, address = '']) => allowed(address, isText));
      return !(each(STYLE_PLAIN) && STYLE_TEXTS.every((rule) => each(rule, true)));
    }
    const isList = LISTS.has(name);
    if (!isList && !LEADS_TO.has(name)) return false;
    // One address is the value whole: no space and no comma parts it for a browser. In a list an
    // address is what stands between two spaces, without the commas around it.
    const parts = isList
      ? read.split(/[\t\n\f\r ]+/).map((part) => part.replace(/^,+|(?<!,),+$/g, ''))
      : [written, read];
    // With a comma inside, a second address of a list may start behind it (`1x,//host/b`), and
    // where that is depends on what stood before: such a piece stays only when nothing in it names
    // a host.
    const packed = (one: string): boolean =>
      one.includes(',') && [...readings(one)].some((each) => HOSTED.test(each));
    // The pieces at every space and comma are read as well, as before this reading: that takes out
    // more than a browser would load, and never less. Each piece once, however often it stands there.
    const pieces = [written, read].flatMap((value) => value.split(/[\s,]+/));
    const all = [...new Set([...parts, ...pieces])];
    return !all.every((one) => allowed(one)) || (isList && parts.some(packed));
  };
  const tagged = (tag: string): string =>
    tag.replace(ATTRIBUTE, (all, name: string, value?: string) => {
      const [named, written] = [name.toLowerCase(), (value ?? '').replace(/^["']|["']$/g, '')];
      return named === 'srcdoc' || leads(named, written) ? '' : all;
    });
  const plain = withoutImages(text.replace(ACTS, '$1'))
    .replace(HTML_IMAGE, (all, closed: string) => (closed ? '' : all))
    .replace(REFERENCE, (line, defined?: string, here?: string, below?: string) =>
      !defined || allowed(here ?? below ?? '') ? line : '',
    );
  const linked = withLinks(plain, (link, label, url) => (allowed(url) ? link : label))
    .replace(LEADS, (all, to: string) => (allowed(to.replace(/^<|>$/g, '')) ? all : ']('))
    .replace(TAG_PLAIN, tagged)
    .replace(TAG_QUOTED, tagged)
    .replace(STYLE_URL, (all, before: string, url: string) => (allowed(url) ? all : before));
  return withoutQuoted(linked, allowed)
    .replace(AUTOLINK, (link, url: string, closed: string) =>
      !closed || allowed(url, TYPE.test(url) || TAG.test(url)) ? link : '',
    )
    .replace(BARE_URL, (url) => (allowed(url) ? url : ''));
}

/** A link that an answer is asked for, and no part of a text somebody wrote: cleanDeep leaves it. */
export class OwnLink {
  readonly url: string;
  constructor(url: string) {
    this.url = url;
  }
  toJSON(): string {
    return this.url;
  }
}

/**
 * Cleans every string inside a JSON-like value. With `text`, that cleans each in place of cleanText,
 * and the names of the fields too: for an answer whose names somebody wrote (agent-tools.ts).
 */
export function cleanDeep<T>(value: T, hosts: string[], text?: (text: string) => string): T {
  if (value instanceof OwnLink) return value;
  if (typeof value === 'string') {
    return (text ? text(value) : cleanText(value, hosts)) as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => cleanDeep(item, hosts, text)) as T;
  }
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        text ? text(key) : key,
        cleanDeep(item, hosts, text),
      ]),
    ) as T;
  }
  return value;
}
