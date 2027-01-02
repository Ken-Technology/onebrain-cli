// How a person signs in, on the screen People and groups: their GitHub account and their email. The
// form that adds somebody by GitHub username (?add=github, which the screen opens with), and the part
// of a person's page that gives or takes each way. On To decide, which everyone has, a person's own: what
// opens their account, and what an admin asks them about. Only where the provider signs people in with GitHub.
import { builtInSignIn, pagesUrl } from '@onebrain/core';
import {
  answerWayIn,
  DomainError,
  githubInAddress,
  isOnPage,
  listMyWaysIn,
  type Member,
  nameGithubAccount,
  type OwnWayIn,
} from '@onebrain/domain';
import { html } from 'hono/html';
import { avatarOf, type GithubPerson, githubLogin, githubPerson } from '../../github.ts';
import { type AdminContext, form, type Html, link, notice } from '../page.ts';

/** How many logins one page asks GitHub for: of who signed in with GitHub before we kept logins. */
const NAMED_AT_ONCE = 5;

export const hasGithub = (c: AdminContext): boolean =>
  !builtInSignIn(c.ctx.env) && c.ctx.env.OIDC_GITHUB;

function picture(c: AdminContext, id: string): Html | '' {
  const src = avatarOf(c.ctx.env.GITHUB_API_URL, id);
  return src
    ? html`<img class="avatar" src="${src}" alt="" width="32" height="32" referrerpolicy="no-referrer">`
    : '';
}
/** A text field of a form, without the spaces around it. A file is none. */
const fieldOf = (form: FormData | undefined, field: string): string => {
  const value = form?.get(field);
  return typeof value === 'string' ? value.trim() : '';
};
const sent = (c: AdminContext, field: string): string => fieldOf(c.refused?.form, field);

/** Their email, or null for somebody who was added by GitHub alone. */
export const mailOf = ({ email }: Pick<Member, 'email'>): string | null =>
  githubInAddress(email) === null ? email : null;
/** An email as a page shows it: of somebody added by GitHub alone, their username there. */
export const shownEmail = (email: string): string => {
  const login = githubInAddress(email);
  return login === null ? email : `GitHub @${login}`;
};
/** What a person signs in with, as an admin tells them. */
export function signsInWith({ email, github }: Pick<Member, 'email' | 'github'>): string {
  const ways = [github && `GitHub${github.login ? ` as @${github.login}` : ''}`, mailOf({ email })];
  return ways.filter(Boolean).join(' or ');
}

/** The picture and the login of somebody with a GitHub account, for their row. */
export const githubLine = (c: AdminContext, { github }: Member): Html | '' =>
  github
    ? html`<br><span class="github">${picture(c, github.id)} ${github.login ? `@${github.login}` : 'GitHub'}</span>`
    : '';

/**
 * Asks GitHub for the logins these accounts have now and keeps them, at most once a day for each, also
 * when it gives none: its 60 answers an hour are for adding people.
 */
async function nameAccounts(c: AdminContext, people: Member[]): Promise<void> {
  await Promise.all(
    people.map(async ({ github }) => {
      if (!github || github.asked) return;
      const login = await githubLogin(c.ctx.env.GITHUB_API_URL, github.id);
      github.login = login ?? github.login;
      await nameGithubAccount(c.ctx, c.caller, { id: github.id, login });
    }),
  );
}
/** Of the whole list, those with no login yet. */
export const nameUnnamed = (c: AdminContext, people: Member[]): Promise<void> =>
  nameAccounts(
    c,
    people.filter(({ github }) => github && !github.login && !github.asked).slice(0, NAMED_AT_ONCE),
  );

const usernameField = (value: string): Html => html`<label for="github">GitHub username</label>
<input id="github" name="github" required autocomplete="off" autocapitalize="none" spellcheck="false" maxlength="100" value="${value}">`;

/** The two ways to add a person, the open one marked. */
const tabs = (c: AdminContext, open: 'github' | 'email'): Html =>
  html`<ul class="tabs">${(
    [
      ['github', 'GitHub'],
      ['email', 'Email instead'],
    ] as const
  ).map(
    ([add, words]) =>
      html`<li><a href="${link(c, 'people', { add })}#add" ${add === open ? html`aria-current="true"` : ''}>${words}</a></li>`,
  )}</ul>`;

/** The card with who GitHub says it is, and the rest of the form. */
function confirmForm(c: AdminContext, person: GithubPerson, roles: (picked: string) => Html): Html {
  const again = c.refused !== undefined;
  const name = again ? sent(c, 'name') : (person.name ?? person.login);
  return html`<p class="person">${picture(c, person.id)} <span><strong>${person.name ?? person.login}</strong><br><span class="hint">@${person.login}</span></span></p>
${form(
  c,
  'add',
  html`<input type="hidden" name="github" value="${person.login}">
<input type="hidden" name="github_id" value="${person.id}">
<label for="name">Name</label>
<input id="name" name="name" autocomplete="off" maxlength="200" value="${name}">
${roles(again ? sent(c, 'role') : 'editor')}
<label for="email">Email, if they should sign in with it too</label>
<input id="email" name="email" type="email" autocomplete="off" value="${sent(c, 'email')}">
<button class="primary">Add the person</button>`,
)}
<p><a href="${link(c, 'people', { add: 'github' })}#add">Somebody else</a></p>`;
}

/** Who a username is, or what is wrong with it. */
async function lookUp(
  c: AdminContext,
  typed: string,
): Promise<{ person?: GithubPerson; wrong?: string }> {
  if (!typed) return {};
  try {
    return { person: await githubPerson(c.ctx.env.GITHUB_API_URL, typed) };
  } catch (error) {
    if (!(error instanceof DomainError)) throw error;
    // A refused form says it at the top of the page already.
    return c.refused ? {} : { wrong: error.message };
  }
}

/** What the form has open: a username, or the tab of the two. */
function opened(c: AdminContext): { typed: string; email: boolean } {
  const query = c.url.searchParams;
  const typed = c.refused ? sent(c, 'github') : (query.get('github') ?? '');
  const email = c.refused ? c.refused.form.has('email') : query.get('add') === 'email';
  return { typed, email: email && !typed };
}

/** "Add a person" with its two tabs. `byEmail`: the form by email. */
export async function addPart(
  c: AdminContext,
  byEmail: () => Html,
  roles: (picked: string) => Html,
): Promise<Html> {
  const { typed, email } = opened(c);
  if (email) return html`<h2 id="add">Add a person</h2>${tabs(c, 'email')}${byEmail()}`;
  const { person, wrong } = await lookUp(c, typed);
  return html`<h2 id="add">Add a person</h2>${tabs(c, 'github')}
${wrong ? notice('refused', wrong) : ''}
${
  person
    ? confirmForm(c, person, roles)
    : html`<form method="get" action="/admin/people#add">
<input type="hidden" name="workspace" value="${c.workspace.slug}">
<input type="hidden" name="add" value="github">
${usernameField(typed)}
<p class="hint">They sign in with GitHub, also after they change that username.</p>
<button class="primary">Look them up</button>
</form>`
}`;
}

/** The account a form names, asked of GitHub again. The card it was on said who that is (github_id). */
export async function sentGithub(
  c: AdminContext,
  form: FormData,
): Promise<GithubPerson | undefined> {
  const typed = fieldOf(form, 'github');
  if (!typed) return undefined;
  if (!hasGithub(c)) {
    throw new DomainError('invalid_request', 'Nobody signs in with GitHub here: add them by email');
  }
  const person = await githubPerson(c.ctx.env.GITHUB_API_URL, typed);
  const shown = form.get('github_id');
  if (shown !== null && shown !== person.id) {
    throw new DomainError(
      'conflict',
      `${typed} is another account at GitHub now: look them up again`,
    );
  }
  return person;
}

/** A GitHub account or an address, as a sentence names it. */
const nameOfWay = ({ way, value, login }: Pick<OwnWayIn, 'way' | 'value' | 'login'>): string =>
  way === 'email'
    ? shownEmail(value)
    : login
      ? `GitHub @${login}`
      : `the GitHub account number ${value}`;

/** Where a person answers, as an admin sends it to them. */
const decidePage = (c: AdminContext): string =>
  new URL(link(c, 'decide'), pagesUrl(c.ctx.env)).href;

/** What an admin reads after asking for a way in that waits for the person. */
export const askedOf = (c: AdminContext, name: string): string =>
  `${name} has signed in before, so this waits for their own yes. Ask them to open ${decidePage(c)}`;

/** What waits for the person's yes, on their page. */
const waiting = (c: AdminContext, { displayName, waits = [] }: Member): Html | '' =>
  waits.length > 0
    ? html`<p class="hint">Waits for the yes of ${displayName}: ${waits.map(nameOfWay).join(' and ')}. They find the question at <code>${decidePage(c)}</code></p>`
    : '';

/** "How they sign in" on a person's page. */
export async function waysPart(c: AdminContext, person: Member): Promise<Html> {
  await nameAccounts(c, [person]); // they may have another username since
  const { principalId, displayName, github } = person;
  const mail = mailOf(person);
  const typed = (field: string, otherwise: string) =>
    c.refused?.form.has(field) ? sent(c, field) : otherwise;
  const hidden = html`<input type="hidden" name="person" value="${principalId}">`;
  const take = (action: string, words: string) =>
    form(c, action, html`${hidden}<button>${words}</button>`, { danger: true });
  return html`<h3>How they sign in</h3>
<p>Each way opens the same, with the role above.${person.joined ? html` ${displayName} has signed in before, so a new one works once they say yes to it: whoever signs in as them reads what is private to them.` : ''}</p>
${waiting(c, person)}
<h4>GitHub</h4>
${
  github
    ? html`<p class="person">${picture(c, github.id)} <span>${github.login ? `@${github.login}` : 'A GitHub account'}</span></p>`
    : html`<p class="hint">None yet.${mail ? ` A GitHub account with the verified address ${mail} signs them in too.` : ''}</p>`
}
${form(
  c,
  'github',
  html`${hidden}
${usernameField(typed('github', ''))}
<button>${github ? 'Change the GitHub account' : 'Add the GitHub account'}</button>`,
)}
${github && mail ? take('ungithub', 'Remove GitHub') : ''}
<h4>Email</h4>
${mail ? '' : html`<p class="hint">None: ${displayName} signs in with GitHub alone.</p>`}
${form(
  c,
  'email',
  html`${hidden}
<label for="email">Email</label>
<input id="email" name="email" type="email" required autocomplete="off" value="${typed('email', mail ?? '')}">
<button>${mail ? 'Change the email' : 'Add the email'}</button>`,
)}
${mail && github ? take('unemail', 'Remove the email') : ''}
<p class="hint">Changing or removing one signs them out where they came in with it.</p>`;
}

/** Whether this is the person in a session they signed in for, where GitHub is a way in. */
const ownPage = (c: AdminContext): boolean =>
  hasGithub(c) && isOnPage(c.caller) && !c.caller.machineId;

/** What an admin asks the person about, above all else on To decide. */
const asked = (c: AdminContext, one: OwnWayIn, email: boolean): Html => html`<li>
<p class="person">${one.way === 'github' ? picture(c, one.value) : ''} <span><strong>${nameOfWay(one)}</strong></span></p>
<p>${one.askedBy ?? 'An admin'} of ${one.askedIn} wants this to sign you in. Say yes only if it is yours: whoever signs in with it is you here, and reads what is private to you.${
  one.way === 'email' && email
    ? ' It takes the place of the email you have now, and you sign in again with it.'
    : ''
}</p>
${answerForm(c, one, 'yes', 'Yes, this is mine')}
${answerForm(c, one, 'no', 'No')}
</li>`;

const answerForm = (c: AdminContext, one: OwnWayIn, answer: string, words: string): Html =>
  form(
    c,
    'signin',
    html`<input type="hidden" name="way" value="${one.way}"><input type="hidden" name="value" value="${one.value}">
<input type="hidden" name="answer" value="${answer}">
<button ${answer === 'yes' ? html`class="primary"` : ''}>${words}</button>`,
    { danger: answer === 'drop' },
  );

/** The person's own ways in, for To decide: `questions` go on top of it, `list` at its end. */
export async function ownWays(c: AdminContext): Promise<{ questions: Html | ''; list: Html | '' }> {
  if (!ownPage(c)) return { questions: '', list: '' };
  const all = await listMyWaysIn(c.ctx, c.caller);
  const account = all.find((one) => !one.waits && one.way === 'github');
  // GitHub's own address for the account they have is no second way. For another account it is one.
  const second = ({ value }: OwnWayIn) =>
    githubInAddress(value) === null || !value.startsWith(`${account?.value}+`);
  const open = all.filter((one) => !one.waits && (one.way === 'github' || second(one)));
  const questions = all.filter((one) => one.waits);
  return {
    questions: questions.length
      ? html`<h2>Is this you?</h2><ul class="cards">${questions.map((one) =>
          asked(
            c,
            one,
            open.some(({ way }) => way === 'email'),
          ),
        )}</ul>`
      : '',
    list: html`<h2 id="signin">How you sign in</h2>
<p>Each of these opens your account here, with what is private to you. Remove one that is not yours.</p>
<ul>${open.map(
      (one) =>
        html`<li>${nameOfWay(one)}${open.length > 1 ? answerForm(c, one, 'drop', 'Remove') : ''}</li>`,
    )}</ul>`,
  };
}

/** The answer a person's form gives about a way in of their own. */
export async function answered(c: AdminContext, sent: FormData): Promise<string> {
  const [way, value, answer] = ['way', 'value', 'answer'].map((name) => fieldOf(sent, name));
  if (
    !value ||
    (way !== 'github' && way !== 'email') ||
    (answer !== 'yes' && answer !== 'no' && answer !== 'drop')
  ) {
    throw new DomainError('invalid_request', 'Pick an answer');
  }
  if (!hasGithub(c)) throw new DomainError('not_found', 'Nobody signs in with GitHub here');
  await answerWayIn(c.ctx, c.caller, { way, value, answer });
  if (answer === 'yes') return 'Saved. It signs you in from now on';
  return answer === 'no' ? 'Saved. It does not sign you in' : 'Removed. It no longer signs you in';
}
