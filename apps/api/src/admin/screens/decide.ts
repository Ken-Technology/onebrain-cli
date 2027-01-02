// To decide: what came from the person who looks, or from a team agent they look after, and shows to
// nobody else until somebody says who may see it. The one screen that everyone on the team opens. It
// says nothing of other people's memories, and nothing of a rule that does not let them in, so it never
// speaks of rules at all: it names people.
import {
  type Circle,
  DomainError,
  decideMemory,
  EVERYONE,
  listToDecide,
  type ToDecide,
} from '@onebrain/domain';
import { html } from 'hono/html';
import { type AdminContext, type AdminScreen, form, type Html, link, notice } from '../page.ts';
import { answered, ownWays, shownEmail } from './ways-in.ts';

/** A longer memory is cut here, and opens in full: twenty of them still make a page. */
const LONG = 400;
/** Named one by one; the others are a number. */
const MOST_NAMES = 6;
const GONE =
  'That memory is not there any more, or it is not yours to decide about now. Nothing was saved';

/** A page with none on it, and more to look at after it. */
const NOT_HERE = 'Nothing on this page. Look at the next one.';

const DAY = new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium', timeZone: 'UTC' });
const AND = new Intl.ListFormat('en-GB', { type: 'conjunction' });

/** "you, finance (3 people) and Ana": `most` names, and with `emails` who each person is for sure. */
function named({ me, people, groups }: Circle, most: number, emails: boolean): string {
  const names = [
    ...(me ? ['you'] : []),
    ...groups.map(({ name, size }) => `${name} (${size} ${size === 1 ? 'person' : 'people'})`),
    ...people.map(({ name, email }) => (emails && email ? `${name} (${shownEmail(email)})` : name)),
  ];
  if (names.length <= most) return AND.format(names);
  const shown = names.slice(0, most - 1);
  return AND.format([...shown, `${names.length - shown.length} more`]);
}

/** A circle as short as it can be said and still not read as another one of `all`. */
function namesOf(circle: Circle, all: Circle[]): string {
  const others = all.filter(({ key }) => key !== circle.key);
  const ways = [
    (one: Circle) => named(one, MOST_NAMES, false),
    (one: Circle) => named(one, Number.POSITIVE_INFINITY, false),
  ];
  const way = ways.find((say) => others.every((other) => say(other) !== say(circle)));
  return way ? way(circle) : named(circle, Number.POSITIVE_INFINITY, true);
}

/** Who sees it now, as a sentence. */
function seenBy({ sees, agent, folder, within }: ToDecide, circles: Circle[]): string {
  if (sees === 'you') {
    return `Only you${agent ? ` and ${agent}` : ''} can see it now. Nobody decided about it yet.`;
  }
  if (sees === 'everyone') return `Everyone who can read ${folder} can see it now.`;
  const [first, ...more] = within.map((circle) => namesOf(circle, circles));
  return more.length === 0
    ? `Only ${first} can see it now.`
    : `Only who is in each of these can see it now: ${[first, ...more].join('; ')}.`;
}

function textOf(text: string): Html {
  if (text.length <= LONG) return html`<p class="said">${text}</p>`;
  return html`<p class="said">${text.slice(0, LONG).trimEnd()}...</p>
<details><summary>Show all of it</summary><p class="said">${text}</p></details>`;
}

const hidden = (name: string, value: string): Html =>
  html`<input type="hidden" name="${name}" value="${value}">`;

/** Where the person is on the page. A form carries it too, as a refused one shows the page again. */
const placeOf = (c: AdminContext) => {
  // Postgres keeps no NUL in a text. No field of a browser sends one.
  const at = (name: string) =>
    String(c.refused?.form.get(name) ?? c.url.searchParams.get(name) ?? '')
      .replaceAll('\0', '')
      .trim();
  return { q: at('q'), after: at('after') };
};
/** Only what is set, for an address. */
const kept = (place: Record<string, string>) =>
  Object.fromEntries(Object.entries(place).filter(([, value]) => value !== ''));

function card(c: AdminContext, one: ToDecide, circles: Circle[]): Html {
  const { q, after } = placeOf(c);
  const day = html`<time datetime="${one.at}">${DAY.format(new Date(one.at))}</time>`;
  const choice = (value: string, words: string) =>
    html`<label><input type="radio" name="choice" value="${value}" required> ${words}</label>`;
  return html`<li>
${textOf(one.text)}
<p class="hint">From ${one.agent ?? 'you'}, in ${one.folder}, ${q ? 'saved' : 'waiting since'} ${day}</p>
${q ? html`<p>${seenBy(one, circles)}</p>` : ''}
${form(
  c,
  'save',
  html`${hidden('id', one.id)}${hidden('version', one.version)}${hidden('q', q)}${hidden('after', after)}
<fieldset><legend>Who may see it</legend>
${choice(EVERYONE, `Everyone who can read ${one.folder}`)}
${circles.map((circle) => choice(circle.key, `Only ${namesOf(circle, circles)}`))}
</fieldset>
<button class="primary">Save</button>`,
)}
</li>`;
}

const search = (c: AdminContext, q: string): Html => html`<h2>Find a memory</h2>
<form method="get" action="/admin/decide" role="search">
${hidden('workspace', c.workspace.slug)}
<label for="q">Words in it, or its id</label>
<input id="q" name="q" type="search" value="${q}" aria-describedby="q-hint">
<p class="hint" id="q-hint">Finds what came from you, or from an agent you look after, also when it is decided already.</p>
<button>Search</button>
</form>`;

export const decide: AdminScreen = {
  path: 'decide',
  title: 'To decide',
  everyone: true,
  async render(c) {
    const { q, after } = placeOf(c);
    const { data, circles, next } = await listToDecide(c.ctx, c.caller, { find: q, after });
    const cards = html`<ul class="cards">${data.map((one) => card(c, one, circles))}</ul>`;
    if (q) {
      return html`${search(c, q)}
<p><a href="${link(c, 'decide')}">Back to what waits for you</a></p>
${
  data.length === 0
    ? html`<p>Nothing that came from you matches "${q}". Try other words, or its id.</p>`
    : html`<p>${circles.length > 0 ? 'Whoever you pick also has to be able to read the folder.' : ''} The best matches come first, at most 20.</p>${cards}`
}`;
    }
    const nothing = after ? 'Nothing more waits for you.' : 'Nothing waits for you.';
    const own = await ownWays(c);
    return html`${own.questions}
${data.length === 0 && !own.questions ? notice('done', next ? NOT_HERE : nothing) : ''}
<p>${
      data.length === 0
        ? 'When One Brain cannot tell who may see something that you or an agent you look after saved, it asks you here.'
        : 'These came from you, or from an agent you look after. Nobody else can see them yet: say who may. One Brain still reads the newest ones and may settle those by itself.'
    }</p>
${data.length > 0 ? cards : ''}
${
  after || next
    ? html`<p class="row">${after ? html`<a class="button" href="${link(c, 'decide')}">Back to the oldest</a>` : ''}
${next ? html`<a class="button" href="${link(c, 'decide', { after: next })}">Show the next 20</a>` : ''}</p>`
    : ''
}
${search(c, q)}
${own.list}`;
  },
  actions: {
    async signin(c, sent) {
      return { message: await answered(c, sent) };
    },
    async save(c, sent) {
      const text = (name: string) => String(sent.get(name) ?? '');
      const choice = text('choice');
      if (!choice) throw new DomainError('invalid_request', 'Pick who may see it, then save');
      const input = { id: text('id'), version: text('version'), choice };
      const { folder, circle, circles } = await decideMemory(c.ctx, c.caller, input).catch(
        (error) => {
          const gone = error instanceof DomainError && error.code === 'not_found';
          throw gone ? new DomainError('not_found', GONE) : error;
        },
      );
      return {
        message: circle
          ? `Saved. Of those who can read ${folder}, only ${namesOf(circle, circles)} can see it now`
          : `Saved. Everyone who can read ${folder} can see it now`,
        query: kept({ q: text('q'), after: text('after') }),
      };
    },
  },
};
