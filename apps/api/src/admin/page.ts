// What every screen of the admin page is made of: the frame around it, a form and a table. No
// script runs on it (the content security policy in index.ts allows none), so a screen is HTML and
// forms only. Write it with Hono's `html`, which escapes every value: never join strings into HTML,
// and never call `raw`. style.css styles plain elements, so a screen needs few classes: `hint` for
// a small line under a field, `primary` for the one main button, `badge` for a word of state.
import type { Caller } from '@onebrain/db';
import type { Ctx } from '@onebrain/domain';
import { html } from 'hono/html';
import type { HtmlEscapedString } from 'hono/utils/html';

export type Html = HtmlEscapedString | Promise<HtmlEscapedString>;

export type AdminScreen = {
  path: 'people' | 'rules' | 'decide' | 'keys' | 'status' | 'settings';
  title: string;
  /** Every person of the team opens it, not its admins alone. */
  everyone?: true;
  /** The screen's content. `c.refused` holds what the person sent when their form was refused. */
  render(c: AdminContext): Promise<Html>;
  /**
   * One handler per form: the POST path under /admin (`people/invite`) and what it does. Returns
   * the message shown after it. `show` is for what is shown once, such as a new key: it is in the
   * answer to the POST itself. A DomainError shows the screen again with its message, so throw one
   * that says what to do.
   */
  actions?: Record<string, (c: AdminContext, form: FormData) => Promise<ActionResult>>;
};
export type ActionResult = {
  message: string;
  show?: Html;
  /** It worked, and something is still missing: a neutral notice, not a green one. */
  note?: boolean;
  /** What the screen's address keeps, such as the search the form was found with. */
  query?: Record<string, string>;
};

export type AdminContext = {
  ctx: Ctx;
  /** The signed-in person: an admin, unless the screen is for everyone. */
  caller: Caller;
  workspace: { id: string; slug: string; name: string };
  url: URL;
  refused?: { form: FormData; message: string };
};

/** The address of a screen, or of a form's path, with the workspace kept. */
export function link(
  c: { workspace: { slug: string } },
  path: string,
  query: Record<string, string> = {},
): string {
  return `/admin/${path}?${new URLSearchParams({ workspace: c.workspace.slug, ...query })}`;
}

/** The path of a form under /admin: `invite` and `people/invite` both name people/invite. */
export function formPath(screen: string, action: string): string {
  return action.startsWith(`${screen}/`) ? action : `${screen}/${action}`;
}

/**
 * A form that posts to `/admin/<screen>/<action>` with the workspace in a hidden field, and in its
 * address too: a refused form leaves that in the address bar, where the pick must not be lost.
 */
export function form(
  c: AdminContext,
  action: string,
  content: Html,
  options: { danger?: boolean } = {},
): Html {
  const screen = c.url.pathname.split('/')[2] ?? '';
  return html`<form method="post" action="${link(c, formPath(screen, action))}" class="${options.danger ? 'danger' : ''}">
<input type="hidden" name="workspace" value="${c.workspace.slug}">
${content}
</form>`;
}

/** A table with a caption and column heads; an empty one says `empty`. */
export function table(options: {
  caption: string;
  heads: string[];
  rows: Html[][];
  empty: string;
}): Html {
  const { caption, heads, rows, empty } = options;
  // A wide table scrolls in its own box, which the keyboard can reach, and never the whole page. In
  // a narrow box each row is a card (style.css), where a cell shows its column's head beside it.
  return html`<div class="table" role="region" aria-label="${caption}" tabindex="0"><table>
<caption>${caption}</caption>
<thead><tr>${heads.map((head) => html`<th scope="col">${head}</th>`)}</tr></thead>
<tbody>${
    rows.length === 0
      ? html`<tr><td colspan="${heads.length}" class="hint">${empty}</td></tr>`
      : rows.map(
          (row) =>
            html`<tr>${row.map((cell, n) => html`<td data-head="${heads[n] ?? ''}">${cell}</td>`)}</tr>`,
        )
  }</tbody>
</table></div>`;
}

/** One sentence at the top of a screen: what was done, what is worth knowing, or why a form was refused. */
export const notice = (kind: 'done' | 'note' | 'refused', message: string): Html =>
  html`<p class="notice ${kind}" role="${kind === 'refused' ? 'alert' : 'status'}">${message}</p>`;

/** One Brain's mark, drawn in the text's color. */
const mark = html`<svg class="mark" viewBox="0 0 226 168" fill="none" stroke="currentColor" stroke-width="19.32" aria-hidden="true"><circle cx="84" cy="84" r="74.34"/><circle cx="141.12" cy="84" r="74.34"/></svg>`;

/** The whole document. `stylesheet` is its address; `header` holds the team and the navigation. */
export function page(options: {
  title: string;
  stylesheet: string;
  header?: Html;
  content: Html;
}): Html {
  return html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="dark light">
<title>${options.title} - One Brain</title>
<link rel="stylesheet" href="${options.stylesheet}">
<link rel="stylesheet" href="/admin/theme-style.css">
</head>
<body>
<a class="skip" href="#main">Skip to the content</a>
<header>
<p class="brand">${mark} One Brain</p>
${options.header ?? ''}
</header>
<main id="main">
<h1>${options.title}</h1>
${options.content}
</main>
</body>
</html>`;
}
