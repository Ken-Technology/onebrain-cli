// People and groups: who is on the team, in which groups, and the links that let them in.
// A person and a group have a page of their own (?person=, ?group=), and what takes one away asks
// first (?remove=, ?delete=). Their forms name it in a hidden field of the same name, so a refused
// form shows the page it was on.
import { pagesUrl } from '@onebrain/core';
import {
  addGroupMember,
  addMember,
  createGroup,
  createInvite,
  createPageLink,
  DomainError,
  deleteGroup,
  type ErrorCode,
  type Group,
  groupRules,
  listBoardPeople,
  listGroups,
  listInvites,
  listMembers,
  type Member,
  removeGroupMember,
  removeMember,
  revokeInvite,
  setBoardGithub,
  setWayIn,
  updateGroup,
  updateMember,
} from '@onebrain/domain';
import { html } from 'hono/html';
import { AddMemberBody, CreateGroupBody, UpdateMemberBody } from '../../schemas/admin.ts';
import { type AdminContext, type AdminScreen, form, type Html, link, table } from '../page.ts';
import { providerOf } from '../signin.ts';
import {
  addPart,
  askedOf,
  githubLine,
  hasGithub,
  mailOf,
  nameUnnamed,
  sentGithub,
  signsInWith,
  waysPart,
} from './ways-in.ts';

const PER_PAGE = 50;
const CONNECT = 'npx @useonebrain/cli connect';

const ROLES = {
  // Short: a phone cuts a long one off in the list to pick from.
  admin: { name: 'Admin', a: 'an admin', does: 'also runs these pages' },
  editor: { name: 'Editor', a: 'an editor', does: 'reads and changes' },
  viewer: { name: 'Viewer', a: 'a viewer', does: 'only reads' },
} as const;

const NO_PERSON = 'That person is not on the team any more: open the list again';
const NO_GROUP = 'That group is gone: open the list again';
const NO_ROLE = 'Pick a role from the list';
const NO_LINK = 'That link does not work any more already: there is nothing to revoke';
const LAST_ADMIN =
  'A team needs an admin, and this is the only one. Make someone else an admin first';
const WHOLE_EMAIL = 'Write the whole email address, such as ana@example.com';
const NO_BOARD = 'This team has no board';
const GROUP_NAME =
  'Name the group with lowercase letters, digits and hyphens, at most 63 characters';

const DAY = new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium', timeZone: 'UTC' });
const day = (at: string): Html => html`<time datetime="${at}">${DAY.format(new Date(at))}</time>`;

/** With built-in sign-in people come by a link; with a provider there are no links. */
const hasLinks = (c: AdminContext) => providerOf(c.ctx) === null;
/** Whether the team has a board: the server's own, or the one its coding agents run on. */
const hasBoard = ({ ctx, workspace }: AdminContext) =>
  ctx.env.BOARD_URL !== undefined || ctx.env.CODING_AGENTS_WORKSPACE === workspace.id;
/** Each approved person's GitHub address, by their id. Null where the team has no board. */
type Board = Map<string, string> | null;
async function boardOf(c: AdminContext): Promise<Board> {
  if (!hasBoard(c)) return null;
  const { data } = await listBoardPeople(c.ctx, c.caller);
  return new Map(data.map((one) => [one.principalId, one.github]));
}

/** Waits for the domain, and says a refusal in words that tell an admin what to do. */
function said<T>(work: Promise<T>, words: Partial<Record<ErrorCode, string>>): Promise<T> {
  return work.catch((error) => {
    const message = error instanceof DomainError && words[error.code];
    throw message ? new DomainError(error.code, message) : error;
  });
}

const text = (sent: FormData, field: string) => String(sent.get(field) ?? '').trim();

/** The member a form names. By the list, so an id that is none never reaches the database. */
async function memberOf(c: AdminContext, sent: FormData, field: string): Promise<Member> {
  const { data } = await listMembers(c.ctx, c.caller, { github: true });
  const member = data.find((one) => one.principalId === sent.get(field));
  if (!member) throw new DomainError('not_found', NO_PERSON);
  return member;
}
async function groupOf(c: AdminContext, sent: FormData, field = 'group'): Promise<Group> {
  const { data } = await listGroups(c.ctx, c.caller);
  const group = data.find((one) => one.id === sent.get(field));
  if (!group) throw new DomainError('not_found', NO_GROUP);
  return group;
}
function groupName(sent: FormData): string {
  const { data } = CreateGroupBody.safeParse({ name: text(sent, 'group_name') });
  if (!data) throw new DomainError('invalid_request', GROUP_NAME);
  return data.name;
}
const taken = (name: string) => `There is a group called ${name} already: pick another name`;

const who = (person: Pick<Member, 'displayName' | 'email'>): Html =>
  html`${person.displayName}<br><span class="hint">${mailOf(person) ? emailOf(person) : 'Signs in with GitHub'}</span>`;
/** An email that a narrow column breaks after its @, not in a word. */
const emailOf = ({ email }: Pick<Member, 'email'>): Html => {
  const at = email.lastIndexOf('@') + 1;
  return html`${email.slice(0, at)}<wbr>${email.slice(at)}`;
};
const lastAdmin = (person: Member, people: Member[]) =>
  person.role === 'admin' && people.filter((one) => one.role === 'admin').length === 1;
/**
 * What an admin sees who just took the page from themselves. In the answer to the form, as the list
 * a redirect leads to would refuse them, and a change that worked would look like one that did not.
 */
const lockedOut = (c: AdminContext, changed: string, how: string): { show?: Html } =>
  changed === c.caller.principalId
    ? {
        show: html`<p>This page does not open for you any more, until another admin ${how} again.</p>`,
      }
    : {};
const back = (c: AdminContext, words: string): Html =>
  html`<p><a href="${link(c, 'people')}">${words}</a></p>`;

function roleSelect(picked: string): Html {
  return html`<label for="role">Role</label>
<select id="role" name="role">${Object.entries(ROLES).map(
    ([role, { name, does }]) =>
      html`<option value="${role}" ${role === picked ? 'selected' : ''}>${name} - ${does}</option>`,
  )}</select>`;
}

/** What a new link is and what to do with it. Shown once: only its hash is kept. */
async function connectLink(c: AdminContext, { principalId, displayName }: Member): Promise<Html> {
  const made = await said(createInvite(c.ctx, c.caller, { principalId }), { not_found: NO_PERSON });
  return html`<p><strong>Whoever opens this link becomes ${displayName}. Send it only to ${displayName}.</strong></p>
<p><code>${made.link}</code></p>
<p>Or send the whole line, to run in a terminal on their machine:</p>
<p><code>${CONNECT} ${made.link}</code></p>
<p class="hint">It works once, until ${day(made.expiresAt)}, and is not shown again. It opens everything ${displayName} can see, private memories included.</p>`;
}

/** The people that match the search, 50 to a page. */
function peopleTable(c: AdminContext, people: Member[], board: Board): Html {
  const query = c.url.searchParams;
  const q = (query.get('q') ?? '').trim();
  const found = people.filter((one) =>
    `${one.displayName}\n${mailOf(one) ?? ''}\n${one.github?.login ?? ''}`
      .toLowerCase()
      .includes(q.toLowerCase().replace(/^@/, '')),
  );
  const pages = Math.max(1, Math.ceil(found.length / PER_PAGE));
  const page = Math.min(pages, Math.max(1, Number.parseInt(query.get('page') ?? '', 10) || 1));
  const from = (page - 1) * PER_PAGE;
  const shown = found.slice(from, from + PER_PAGE);
  const to = (n: number, words: string) =>
    html`<a class="button" href="${link(c, 'people', { ...(q ? { q } : {}), page: String(n) })}">${words}</a>`;
  return html`<form method="get" action="/admin/people" role="search">
<input type="hidden" name="workspace" value="${c.workspace.slug}">
<label for="q">Find a person by name${hasGithub(c) ? ', email or GitHub username' : ' or email'}</label>
<input id="q" name="q" type="search" value="${q}">
<button>Search</button>
</form>
${table({
  caption: 'People',
  heads: ['Person', 'Role', 'Groups', 'Last active', 'Action'],
  rows: shown.map((one) => [
    html`${who(one)}${githubLine(c, one)}`,
    html`${ROLES[one.role].name}${
      board?.has(one.principalId) ? html`<br><span class="hint">Acts on the board</span>` : ''
    }`,
    html`${one.groups?.map(({ name }) => name).join(', ') || 'None'}`,
    // The newest events only are looked through, so somebody quiet for long has no day.
    one.lastActiveAt ? day(one.lastActiveAt) : html`${one.joined ? 'A while ago' : 'Never'}`,
    html`<a class="button" href="${link(c, 'people', { person: one.principalId })}" aria-label="Change ${one.displayName}">Change</a>`,
  ]),
  empty: `Nobody matches "${q}"`,
})}
<p class="row">${page > 1 ? to(page - 1, 'Previous') : ''}
${found.length > 0 ? html`<span>${from + 1} to ${from + shown.length} of ${found.length} people</span>` : ''}
${page < pages ? to(page + 1, 'Next') : ''}
${q ? html`<a href="${link(c, 'people')}">Show everyone</a>` : ''}</p>`;
}

/** What the form to add a person says. The email is empty only for somebody with a GitHub account. */
function newMember(sent: FormData, hasAccount: boolean) {
  const name = text(sent, 'name');
  // Postgres keeps no NUL in a text. No field of a browser sends one.
  if (name.includes('\0')) {
    throw new DomainError(
      'invalid_request',
      'Write the name again: it holds a character that cannot be saved',
    );
  }
  const typed = text(sent, 'email');
  const Body = hasAccount && !typed ? AddMemberBody.partial({ email: true }) : AddMemberBody;
  const parsed = Body.safeParse({
    email: typed || undefined,
    role: sent.get('role'),
    displayName: name || undefined,
  });
  if (parsed.success) return { ...parsed.data, email: parsed.data.email ?? '' };
  const wrong: Record<string, string> = { email: WHOLE_EMAIL, role: NO_ROLE };
  throw new DomainError(
    'invalid_request',
    wrong[String(parsed.error.issues[0]?.path[0])] ??
      'Write a shorter name, at most 200 characters',
  );
}

/** What a person who was added does next. */
const tell = (
  person: Member,
): Html => html`<p>Tell ${person.displayName} to sign in with ${signsInWith(person)} and run this line in a terminal on their machine:</p>
<p><code>${CONNECT}</code></p>`;

/** The form that adds a person by email. */
function emailForm(c: AdminContext): Html {
  // Only what this form sent: no other form of the screen has an email.
  const sent = c.refused?.form.has('email') ? c.refused.form : null;
  return form(
    c,
    'add',
    html`<label for="email">Email</label>
<input id="email" name="email" type="email" required autocomplete="off" value="${sent ? text(sent, 'email') : ''}">
<label for="name">Name</label>
<input id="name" name="name" autocomplete="off" maxlength="200" value="${sent ? text(sent, 'name') : ''}">
${roleSelect(sent ? text(sent, 'role') : 'editor')}
<p class="hint">${
      hasLinks(c)
        ? 'The next page shows a link to send them, once.'
        : html`They sign in with this email, and run <code>${CONNECT}</code> on their machine.`
    }</p>
<button class="primary">Add the person</button>`,
  );
}

/** The open connect links, each with who made it. */
async function invites(c: AdminContext, people: Member[]): Promise<Html> {
  const open = await listInvites(c.ctx, c.caller);
  const emailFor = (id: string) => people.find((one) => one.principalId === id)?.email ?? '';
  return html`${table({
    caption: 'Open connect links',
    heads: ['For', 'Made by', 'Made', 'Ends', 'Action'],
    rows: open.map((one) => [
      who({ displayName: one.name, email: emailFor(one.principalId) }),
      html`${one.madeBy ?? 'The server'}`,
      day(one.createdAt),
      day(one.expiresAt),
      form(
        c,
        'revoke',
        html`<input type="hidden" name="invite" value="${one.id}">
<button aria-label="Revoke the link for ${one.name}">Revoke</button>`,
        { danger: true },
      ),
    ]),
    empty: 'None. A link is listed here until it is used, revoked or over.',
  })}`;
}

/** A page link signs in the admin who makes it, and nobody else (380-invites.sql). */
function pageLinkForm(c: AdminContext): Html {
  return html`<h2>Open this page in another browser</h2>
${form(
  c,
  'page',
  html`<p class="hint">Makes a link that signs you in there, to these pages and to what waits for you on To decide. It is for you alone: for another admin, press Change beside their name.</p>
<button>Make a page link</button>`,
)}`;
}

/** One word of a shell command: an email may hold a quote, a backtick or an ampersand. */
const shellWord = (value: string) =>
  /^[\w.+@-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;

/** How another admin gets a page link: the server makes it, as this screen may not. */
const serverLink = ({ displayName, email }: Member): Html => html`<h3>Open the admin page</h3>
<p>For a link that signs ${displayName} in to this page, run this on the server. Send the link only to ${displayName}.</p>
<p><code>onebrain server link --email ${shellWord(email)}</code></p>`;

/** How somebody who is no admin opens the one page they have. */
const toDecide = (c: AdminContext, person: Member): Html => html`<h3>To decide</h3>
<p>When One Brain cannot tell who may see something ${person.displayName} saved, it asks ${person.displayName} on the page To decide. ${
  hasLinks(c)
    ? html`To open it, they run <code>onebrain page</code> on their own computer`
    : html`They sign in with ${signsInWith(person)} at <code>${new URL('/admin', pagesUrl(c.ctx.env)).href}</code>`
}, and see that page alone.</p>`;

function groupsPart(c: AdminContext, groups: Group[]): Html {
  const again = c.refused?.form.has('group_name') ? text(c.refused.form, 'group_name') : '';
  return html`${table({
    caption: 'Groups',
    heads: ['Group', 'People', 'Action'],
    rows: groups.map((one) => [
      html`${one.name}`,
      html`${one.memberCount}`,
      html`<a class="button" href="${link(c, 'people', { group: one.id })}" aria-label="Change ${one.name}">Change</a>`,
    ]),
    empty: 'None yet. A folder or an access rule can name a group instead of each person.',
  })}
<h2>Make a group</h2>
${form(
  c,
  'group',
  html`${nameField(again)}
<button>Make the group</button>`,
)}`;
}

const nameField = (value: string): Html => html`<label for="group_name">Group name</label>
<input id="group_name" name="group_name" required maxlength="63" autocomplete="off" aria-describedby="group-hint" value="${value}">
<p class="hint" id="group-hint">Lowercase letters, digits and hyphens, such as finance.</p>`;

/** The account an approved person comes to the board with: the one they have here, or the address. */
const boardName = ({ github }: Member, address: string): string =>
  [github?.login && `@${github.login}`, mailOf({ email: address })].filter(Boolean).join(' or ') ||
  'the account above';

/** Whether a person acts on the board, and the form that approves them or takes it back. */
function boardPart(c: AdminContext, person: Member, github?: string) {
  const { principalId, displayName, email } = person;
  const hidden = html`<input type="hidden" name="person" value="${principalId}">`;
  if (github) {
    return html`<h3>The board</h3>
<p>${displayName} acts on the board when they sign in there with GitHub as ${boardName(person, github)}.</p>
${form(
  c,
  'unboard',
  html`${hidden}
<p class="hint">It ends within a minute, also in a tab that is open.</p>
<button>Take it back</button>`,
  { danger: true },
)}`;
  }
  const typed = c.refused?.form.has('board_github') ? text(c.refused.form, 'board_github') : email;
  // Needed until the board goes by the number of an account (board-people.ts), and for an account that
  // One Brain does not know. Left empty, it is the address One Brain has.
  const known = person.github !== undefined;
  const ask = html`<label for="board_github">The address of their GitHub account${known ? ', if the board asks for it' : ''}</label>
<input id="board_github" name="board_github" type="email" ${known ? '' : html`required`} autocomplete="off" aria-describedby="board-hint" value="${mailOf({ email: typed }) ?? ''}">
<p class="hint" id="board-hint">${known ? 'The board goes by the GitHub account above, and a board older than this server by this address.' : 'The main address of that account, if it is another one.'}</p>`;
  return html`<h3>The board</h3>
<p>Once approved, ${displayName} answers agents, starts them and changes things on the board, by signing in there with GitHub. That is more than any role gives in the memory: agents run with the board's own access.</p>
${form(
  c,
  'board',
  html`${hidden}
${ask}
<button>Approve for the board</button>`,
)}`;
}

async function personPage(
  c: AdminContext,
  person: Member,
  people: Member[],
  board: Board,
): Promise<Html> {
  const { principalId, displayName, role, groups = [] } = person;
  const ways = hasGithub(c) ? await waysPart(c, person) : '';
  const hidden = html`<input type="hidden" name="person" value="${principalId}">`;
  const self = principalId === c.caller.principalId;
  const only = lastAdmin(person, people);
  return html`<h2>${displayName}</h2>
<p>${signsInWith(person)}${groups.length > 0 ? `, in ${groups.map(({ name }) => name).join(', ')}` : ''}</p>
${
  only
    ? html`<p>${LAST_ADMIN}, then this role can change.</p>`
    : form(
        c,
        'role',
        html`${hidden}
${roleSelect(role)}
${self ? html`<p class="hint">This is you: with another role you can no longer open this page.</p>` : ''}
<button class="primary">Save the role</button>`,
      )
}
${ways}
${board ? boardPart(c, person, board.get(principalId)) : ''}
<h3>Connect a machine</h3>
${
  hasLinks(c)
    ? form(
        c,
        'link',
        html`${hidden}
<p class="hint">Makes a new link for ${displayName}, for one more machine or when the last link is over.</p>
<button>Make a connect link</button>`,
      )
    : html`<p>${displayName} signs in with ${signsInWith(person)} and runs <code>${CONNECT}</code> on the machine.</p>`
}
${hasLinks(c) && role === 'admin' && !self ? serverLink(person) : ''}
${role === 'admin' ? '' : toDecide(c, person)}
${only ? '' : html`<p><a class="button" href="${link(c, 'people', { remove: principalId })}">Remove from the team</a></p>`}
${back(c, 'Back to everyone')}`;
}

/** The page that asks before a person is removed. */
function removePage(c: AdminContext, person: Member, people: Member[]): Html {
  if (lastAdmin(person, people)) return html`<p>${LAST_ADMIN}.</p>${back(c, 'Back to everyone')}`;
  const { principalId, displayName } = person;
  return html`<h2>Remove ${displayName} from the team?</h2>
<p>${signsInWith(person)}</p>
<ul>
<li>Their machines lose access at once, and they are signed out everywhere.</li>
<li>They leave their groups, and lose the folders that were shared with them.</li>
<li>Their private memories are not deleted and stay theirs: nobody else can read them, and they are back if you add ${mailOf(person) ? 'this email' : 'this GitHub account'} again.</li>
<li>What they saved for the team stays.</li>
${principalId === c.caller.principalId ? html`<li>This is you: you can no longer open this page.</li>` : ''}
</ul>
${form(
  c,
  'remove',
  html`<input type="hidden" name="remove" value="${principalId}">
<button>Remove ${displayName}</button>`,
  { danger: true },
)}
${back(c, 'Keep them')}`;
}

/** Who is in a group, and the forms that change it. */
function groupPage(c: AdminContext, group: Group, people: Member[]): Html {
  const hidden = html`<input type="hidden" name="group" value="${group.id}">`;
  const isIn = (one: Member) => one.groups?.some(({ id }) => id === group.id) === true;
  const others = people.filter((one) => !isIn(one));
  const again = c.refused?.form.get('group_name');
  return html`<h2>The group ${group.name}</h2>
${table({
  caption: `People in ${group.name}`,
  heads: ['Person', 'Action'],
  rows: people.filter(isIn).map((one) => [
    who(one),
    form(
      c,
      'leave',
      html`${hidden}<input type="hidden" name="member" value="${one.principalId}">
<button aria-label="Remove ${one.displayName} from ${group.name}">Remove</button>`,
    ),
  ]),
  empty: 'Nobody yet. Add the first person below.',
})}
${
  others.length === 0
    ? html`<p>Everyone on the team is in it.</p>`
    : form(
        c,
        'join',
        html`${hidden}
<label for="member">Add a person</label>
<select id="member" name="member">${others.map(
          (one) =>
            html`<option value="${one.principalId}">${one.displayName} (${signsInWith(one)})</option>`,
        )}</select>
<button class="primary">Add to the group</button>`,
      )
}
<h3>Rename it</h3>
${form(
  c,
  'rename',
  html`${hidden}
${nameField(String(again ?? group.name))}
<button>Save the name</button>`,
)}
<p><a class="button" href="${link(c, 'people', { delete: group.id })}">Delete the group</a></p>`;
}

const COUNTS = 'No One Two Three Four Five Six Seven Eight Nine'.split(' ');

/**
 * Says what the access rules that use a group will do without it, or nothing when none does: some
 * then let nobody in, and some still let in others they name (groupRules).
 */
function ruleWarning({ nobody, others }: { nobody: number; others: number }): string {
  const count = nobody + others;
  if (count === 0) return '';
  const number = (n: number) => COUNTS[n] ?? String(n);
  const use = `${number(count)} ${count === 1 ? 'rule uses' : 'rules use'} this group.`;
  const until = (n: number, which: string) =>
    n === 1 ? `${which} covers until you change it.` : `${which} cover until you change them.`;
  const they = count === 1 ? 'it' : 'they';
  if (others === 0) return `${use} Nobody will see what ${until(count, they)}`;
  if (nobody === 0) {
    const name = count === 1 ? 'names' : 'name';
    return `${use} Only the others ${they} ${name} will see what ${until(count, they)}`;
  }
  const rest =
    others === 1
      ? 'The other one lets in only the others it names.'
      : `The other ${number(others).toLowerCase()} let in only the others they name.`;
  return `${use} Nobody will see what ${until(nobody, `${number(nobody).toLowerCase()} of them`)} ${rest}`;
}

/** The page that asks before a group is deleted. */
async function deletePage(c: AdminContext, group: Group): Promise<Html> {
  const warning = ruleWarning(await groupRules(c.ctx, c.caller, { id: group.id }));
  return html`<h2>Delete the group ${group.name}?</h2>
${warning ? html`<p><strong>${warning}</strong></p>` : ''}
<p>Its people stay on the team. Folders shared with the group close for them, unless they are shared with them another way. This cannot be undone.</p>
${form(
  c,
  'delete',
  html`<input type="hidden" name="delete" value="${group.id}">
<button>Delete ${group.name}</button>`,
  { danger: true },
)}
${back(c, 'Keep it')}`;
}

/** The group's page as the answer to a form on it, so the next person is one step away. */
async function changedGroup(c: AdminContext, id: string): Promise<Html> {
  const [people, groups] = await Promise.all([
    listMembers(c.ctx, c.caller, { groups: true, github: true }),
    listGroups(c.ctx, c.caller),
  ]);
  const group = groups.data.find((one) => one.id === id);
  return group ? groupPage(c, group, people.data) : html`<p>${NO_GROUP}</p>`;
}

export const people: AdminScreen = {
  path: 'people',
  title: 'People and groups',
  async render(c) {
    const at = (page: string) => c.refused?.form.get(page) ?? c.url.searchParams.get(page);
    const asked = ['remove', 'person', 'delete', 'group'].some(at);
    // Last active reads the audit log, so only the list asks for it.
    const members = (activity: boolean) =>
      listMembers(c.ctx, c.caller, { groups: true, github: true, activity });
    const [{ data: everyone }, { data: groups }, board] = await Promise.all([
      members(!asked),
      listGroups(c.ctx, c.caller),
      boardOf(c),
    ]);
    const person = (page: string) => everyone.find((one) => one.principalId === at(page));
    const group = (page: string) => groups.find((one) => one.id === at(page));
    const [leaving, open, ending, changing] = [
      person('remove'),
      person('person'),
      group('delete'),
      group('group'),
    ];
    if (leaving) return removePage(c, leaving, everyone);
    if (open) return personPage(c, open, everyone, board);
    if (ending) return deletePage(c, ending);
    if (changing) return html`${groupPage(c, changing, everyone)}${back(c, 'Back to all groups')}`;
    // A page of someone or a group that is gone is the list too, and was read without last active.
    const listed = asked ? (await members(true)).data : everyone;
    const links = hasLinks(c);
    await nameUnnamed(c, listed);
    return html`<p class="row"><a href="#add">Add a person</a> <a href="#groups">Groups</a></p>
${peopleTable(c, listed, board)}
${hasGithub(c) ? await addPart(c, () => emailForm(c), roleSelect) : html`<h2 id="add">Add a person</h2>${emailForm(c)}`}
${links ? await invites(c, everyone) : ''}
<div id="groups">${groupsPart(c, groups)}</div>
${links ? pageLinkForm(c) : ''}`;
  },
  actions: {
    async add(c, sent) {
      const github = await sentGithub(c, sent);
      const { email, role, displayName } = newMember(sent, github !== undefined);
      const named = { role, ...(displayName ? { displayName } : {}) };
      const added = github
        ? await addMember(
            c.ctx,
            c.caller,
            email ? { ...named, email, github } : { ...named, github },
          )
        : await said(addMember(c.ctx, c.caller, { ...named, email }), {
            conflict: `${email} is on the team already: find them in the list to change their role`,
          });
      const message = `Added ${added.displayName} as ${ROLES[added.role].a}`;
      if (hasLinks(c)) return { message, show: await connectLink(c, added) };
      if (added.waits) {
        return { message, show: html`${tell(added)}<p>${askedOf(c, added.displayName)}</p>` };
      }
      return {
        message,
        show: tell(github ? { ...added, github: { ...github, asked: true } } : added),
      };
    },
    async role(c, sent) {
      const { data: body } = UpdateMemberBody.safeParse({ role: sent.get('role') });
      if (!body) throw new DomainError('invalid_request', NO_ROLE);
      const { principalId } = await memberOf(c, sent, 'person');
      const { displayName, role } = await said(
        updateMember(c.ctx, c.caller, { principalId, ...body }),
        { conflict: LAST_ADMIN, not_found: NO_PERSON },
      );
      return {
        message: `${displayName} is now ${ROLES[role].a}`,
        ...(role === 'admin' ? {} : lockedOut(c, principalId, 'makes you an admin')),
      };
    },
    async github(c, sent) {
      const { principalId, displayName } = await memberOf(c, sent, 'person');
      const github = await sentGithub(c, sent);
      if (!github) throw new DomainError('invalid_request', 'Write their GitHub username');
      const { waits } = await setWayIn(c.ctx, c.caller, { principalId, github });
      return {
        message: waits
          ? askedOf(c, displayName)
          : `${displayName} signs in with GitHub as @${github.login}`,
        note: waits,
        query: { person: principalId },
      };
    },
    async ungithub(c, sent) {
      const { principalId, displayName } = await memberOf(c, sent, 'person');
      await setWayIn(c.ctx, c.caller, { principalId, github: null });
      return {
        message: `Removed the GitHub account of ${displayName}`,
        query: { person: principalId },
      };
    },
    async email(c, sent) {
      const { principalId, displayName } = await memberOf(c, sent, 'person');
      const { data } = AddMemberBody.shape.email.safeParse(text(sent, 'email'));
      if (!data) throw new DomainError('invalid_request', WHOLE_EMAIL);
      const { waits } = await setWayIn(c.ctx, c.caller, { principalId, email: data });
      return {
        message: waits ? askedOf(c, displayName) : `${displayName} signs in with ${data}`,
        note: waits,
        query: { person: principalId },
      };
    },
    async unemail(c, sent) {
      const { principalId, displayName } = await memberOf(c, sent, 'person');
      await setWayIn(c.ctx, c.caller, { principalId, email: null });
      return {
        message: `Removed the email of ${displayName}`,
        query: { person: principalId },
      };
    },
    async board(c, sent) {
      // A form can be sent by hand, so the missing part of the page is no guard.
      if (!hasBoard(c)) throw new DomainError('not_found', NO_BOARD);
      const { principalId, displayName, email } = await memberOf(c, sent, 'person');
      // With no address, their own: the board goes by their GitHub account first (board-people.ts).
      const github = text(sent, 'board_github') || email;
      await said(setBoardGithub(c.ctx, c.caller, { principalId, github }), {
        invalid_request: 'Write the whole address of their GitHub account, such as ana@example.com',
        conflict: `Another person is approved with ${github.toLowerCase()} already: take it back there first`,
        not_found: NO_PERSON,
      });
      return { message: `Approved ${displayName} for the board` };
    },
    async unboard(c, sent) {
      if (!hasBoard(c)) throw new DomainError('not_found', NO_BOARD);
      const { principalId, displayName } = await memberOf(c, sent, 'person');
      await said(setBoardGithub(c.ctx, c.caller, { principalId, github: null }), {
        not_found: NO_PERSON,
      });
      return { message: `${displayName} no longer acts on the board` };
    },
    async link(c, sent) {
      const person = await memberOf(c, sent, 'person');
      const show = await connectLink(c, person);
      return { message: `Made a connect link for ${person.displayName}`, show };
    },
    async remove(c, sent) {
      const { principalId, displayName } = await memberOf(c, sent, 'remove');
      await said(removeMember(c.ctx, c.caller, { principalId }), {
        invalid_request: LAST_ADMIN,
        not_found: NO_PERSON,
      });
      return {
        message: `Removed ${displayName} from the team`,
        ...lockedOut(c, principalId, 'adds you'),
      };
    },
    async revoke(c, sent) {
      const open = await listInvites(c.ctx, c.caller);
      const invite = open.find((one) => one.id === sent.get('invite'));
      if (!invite) throw new DomainError('not_found', NO_LINK);
      await said(revokeInvite(c.ctx, c.caller, invite.id), { not_found: NO_LINK });
      return { message: `Revoked the link for ${invite.name}` };
    },
    async page(c) {
      const made = await createPageLink(c.ctx, c.caller);
      const minutes = Math.round((Date.parse(made.expiresAt) - Date.now()) / 60_000);
      return {
        message: 'Made a page link. Copy it now: it is not shown again.',
        show: html`<p><strong>Whoever opens this link is signed in as you. Send it to nobody.</strong></p>
<p><code>${made.link}</code></p>
<p class="hint">It works once, for the next ${minutes} minutes.</p>`,
      };
    },
    async group(c, sent) {
      const name = groupName(sent);
      await said(createGroup(c.ctx, c.caller, { name }), { conflict: taken(name) });
      return { message: `Made the group ${name}` };
    },
    async rename(c, sent) {
      const { id, name: old } = await groupOf(c, sent);
      const name = groupName(sent);
      await said(updateGroup(c.ctx, c.caller, { id, name }), {
        conflict: taken(name),
        not_found: NO_GROUP,
      });
      return { message: `${old} is now called ${name}` };
    },
    async join(c, sent) {
      const { id, name } = await groupOf(c, sent);
      const { displayName, email } = await memberOf(c, sent, 'member');
      await said(addGroupMember(c.ctx, c.caller, { id, email }), {
        conflict: `${displayName} is in ${name} already`,
        invalid_request: NO_PERSON,
        not_found: NO_GROUP,
      });
      return { message: `Added ${displayName} to ${name}`, show: await changedGroup(c, id) };
    },
    async leave(c, sent) {
      const { id, name } = await groupOf(c, sent);
      const { principalId, displayName } = await memberOf(c, sent, 'member');
      await said(removeGroupMember(c.ctx, c.caller, { id, principalId }), {
        not_found: `${displayName} is not in ${name} any more`,
      });
      return { message: `Took ${displayName} out of ${name}`, show: await changedGroup(c, id) };
    },
    async delete(c, sent) {
      const { id, name } = await groupOf(c, sent, 'delete');
      await said(deleteGroup(c.ctx, c.caller, { id }), { not_found: NO_GROUP });
      return { message: `Deleted the group ${name}` };
    },
  },
};
