// The look of the admin page, from its files alone: its colors are the design system's, no text is
// under 13px, and every pair of text and ground can be read, dark and light.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('../../../../', import.meta.url));
const read = (path: string) => readFileSync(`${root}${path}`, 'utf8');
const admin = (name: string) => read(`apps/api/src/admin/${name}`);

type Theme = Record<string, string>;
const valuesOf = (css: string): Theme =>
  Object.fromEntries([...css.matchAll(/^ {2}--([\w-]+): (.+);$/gm)].map((m) => [m[1], m[2]]));
const dark = valuesOf(admin('tokens.css'));
const light: Theme = { ...dark, ...valuesOf(admin('light.css')) };

/** Red, green and blue of a color laid over another one: #rrggbb, or #rrggbbaa for a wash. */
const channels = (color: string, under = '#000000'): number[] => {
  const [, r = '', g = '', b = '', a = 'ff'] =
    /^#(..)(..)(..)(..)?$/.exec(color) ?? expect.fail(`${color} is no color`);
  const alpha = Number.parseInt(a, 16) / 255;
  const below = alpha < 1 ? channels(under) : [0, 0, 0];
  return [r, g, b].map(
    (part, n) => Number.parseInt(part, 16) * alpha + (below[n] ?? 0) * (1 - alpha),
  );
};
const luminance = (rgb: number[]) => {
  const [r = 0, g = 0, b = 0] = rgb
    .map((value) => value / 255)
    .map((value) => (value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
/** WCAG's contrast of a color on a ground, with a wash between them if one is given. */
function contrast(theme: Theme, color: string, ground: string, wash?: string): number {
  const at = (name: string) => theme[name] ?? expect.fail(`there is no --${name}`);
  const behind = wash ? channels(at(wash), at(ground)) : channels(at(ground));
  const [high = 0, low = 0] = [luminance(channels(at(color))), luminance(behind)].sort(
    (a, b) => b - a,
  );
  return (high + 0.05) / (low + 0.05);
}

/** What the stylesheet says of an element: its wide rules, then a phone's over them. */
function declared(selector: string, phone: boolean): Record<string, string> {
  const css = admin('style.css').replace(/\/\*[\s\S]*?\*\//g, '');
  const [wide = '', narrow = ''] = css.split('@media (max-width: 720px)');
  return Object.fromEntries(
    [...(phone ? wide + narrow : wide).matchAll(/([^{}]+)\{([^{}]*)\}/g)]
      .filter(([, names = '']) => names.split(',').some((name) => name.trim() === selector))
      .flatMap(([, , body = '']) => [...body.matchAll(/([\w-]+): ([^;]+);/g)])
      .map(([, property, value]) => [property, value]),
  );
}
/** How high one line of it is, in px: its least height, or its text and its padding. */
function heightOf(theme: Theme, selector: string, phone = false): number {
  const own = declared(selector, phone);
  const px = (value = '0') =>
    Number.parseFloat(value.replace(/var\(--([\w-]+)\)/, (_, name: string) => theme[name] ?? ''));
  const type = /--(type-\w+)/.exec(own.font ?? declared('body', phone).font ?? '')?.[1] ?? '';
  const line = Number.parseInt(theme[type]?.split('/')[1] ?? '', 10);
  return Math.max(px(own['min-height']), line + 2 * px(own.padding?.split(' ')[0]));
}

describe('the look of the admin page', () => {
  it('writes only those colors out in the page a link opens, which loads no file', () => {
    const known = Object.values(dark);
    for (const color of admin('enter.ts').match(/#[0-9a-f]{6}\b/g) ?? []) {
      expect(known, color).toContain(color);
    }
  });

  it('sets no text under 13px, and every size by its name', () => {
    const sizes = Object.entries(dark).filter(([name]) => name.startsWith('type-'));
    expect(sizes.length).toBeGreaterThan(0);
    for (const [name, value] of sizes) {
      expect(Number.parseInt(value, 10), name).toBeGreaterThanOrEqual(13);
    }
    const set = [...admin('style.css').matchAll(/^\s+font(?:-size)?: (.+);$/gm)].map((m) => m[1]);
    expect(set.length).toBeGreaterThan(10);
    for (const value of set) {
      // 16px: a phone zooms into a field with a smaller one.
      expect(value).toMatch(/^(inherit|16px|\d{3} var\(--type-\w+\) var\(--font-(sans|mono)\))$/);
    }
  });

  it.each([
    ['dark', dark],
    ['light', light],
  ])(
    'gives the links beside a screen, and "Show all of it", the height of a control: %s',
    (_, theme) => {
      for (const selector of ['nav a', 'summary']) {
        expect(heightOf(theme, selector), selector).toBeGreaterThanOrEqual(32);
        expect(heightOf(theme, selector, true), `${selector} on a phone`).toBeGreaterThanOrEqual(
          44,
        );
      }
    },
  );

  it('uses only names that are there, and mixes no color behind a text', () => {
    const css = admin('style.css');
    for (const [, name = ''] of css.matchAll(/var\(--([\w-]+)\)/g)) {
      expect(dark, name).toHaveProperty(name);
    }
    expect(css).not.toMatch(/color-mix|oklch/);
    expect(css.replace(/^@font-face[\s\S]*?^}/gm, '')).not.toMatch(/#[0-9a-f]{3,8}\b/i);
  });

  it.each([
    ['dark', dark],
    ['light', light],
  ])('can be read: %s', (_, theme) => {
    const grounds = ['bg', 'bg-sunken', 'surface', 'field'];
    for (const ground of grounds) {
      for (const color of ['text', 'text-soft', 'text-muted']) {
        expect(contrast(theme, color, ground), `${color} on ${ground}`).toBeGreaterThanOrEqual(4.5);
      }
      for (const wash of ['fill', 'fill-hover', 'hover', 'marked']) {
        for (const color of ['text', 'text-soft']) {
          const pair = `${color} on ${wash} on ${ground}`;
          expect(contrast(theme, color, ground, wash), pair).toBeGreaterThanOrEqual(4.5);
        }
      }
      for (const edge of ['line-strong', 'focus', 'accent']) {
        expect(contrast(theme, edge, ground), `${edge} on ${ground}`).toBeGreaterThanOrEqual(3);
      }
    }
    for (const [color, ground] of [
      ['on-action', 'action'],
      ['on-action', 'action-hover'],
      ['accent', 'accent-soft'],
      ['danger', 'danger-soft'],
      ['danger', 'danger-hover'],
    ] as const) {
      expect(contrast(theme, color, ground), `${color} on ${ground}`).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('gives a table more room than the text, which keeps its line length', () => {
    const px = (value = '') => Number.parseInt(value, 10);
    const { 'max-width': room, padding: sides = '' } = declared('main', false);
    expect(sides).toContain('var(--space-8)');
    const table = px(room) - 2 * px(dark['space-8']);
    const others = declared(':where(main > :not(.table):not(:has(.table)))', false);
    expect(table).toBeGreaterThan(px(others['max-width']));
    for (const words of ['p', 'form']) {
      expect(declared(words, false)['max-width'], words).toBe('var(--size-measure)');
    }
  });

  it('keeps a date in a table on one line, and lets a long value in a card break', () => {
    const css = admin('style.css');
    const cards = /^@container \(max-width[\s\S]*?^}/m.exec(css)?.[0] ?? '';
    expect(css.replace(cards, '')).toMatch(/^td time \{\s*white-space: nowrap;/m);
    expect(cards).toMatch(/^ {2}td \{[^}]*overflow-wrap: anywhere;/m);
    // In a card a date moves to the next line whole, and breaks only where no line has room for it.
    expect(cards).toMatch(/^ {2}td time \{\s*display: inline-block;\s*white-space: normal;/m);
    // The box of a wide table says so, and the rule for cards asks.
    const flag = /style\((--[\w-]+: 1)\)/.exec(cards)?.[1] ?? expect.fail('no table is wide');
    expect(css).toMatch(new RegExp(`^\\.table:has\\([^{]*\\{\\s*${flag};`, 'm'));
  });

  it('names a column by a head that a screen has', () => {
    const heads = [...admin('style.css').matchAll(/\[data-head="([^"]+)"\]/g)].map((m) => m[1]);
    expect(heads).toEqual(['Can', 'Last full backup', 'Last session sent']);
    const screens = admin('screens/keys.ts') + admin('screens/status.ts');
    for (const head of heads) expect(screens, head).toContain(`'${head}'`);
  });

  it('names a font file that is there for every face, with its licence', () => {
    const named = [...admin('style.css').matchAll(/url\("\/admin\/fonts\/([^"]+)"\)/g)].map(
      (m) => m[1],
    );
    expect(named).toHaveLength(6);
    for (const name of named) expect(admin(`fonts/${name}`).slice(0, 4), name).toBe('wOF2');
    for (const name of ['OFL-inter.txt', 'OFL-jetbrains-mono.txt']) {
      expect(admin(`fonts/${name}`)).toContain('SIL Open Font License');
    }
  });
});
