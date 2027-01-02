// Access rules: a sentence, and who may see what it covers. A new rule is a draft, and its page
// (?preview=) says what it would hide before it is switched on. So is a new wording of a rule that is
// on, which holds until then. The other pages: ?add=, ?draft= and ?rule= change one, ?remove= asks
// first. Their forms name the rule in a hidden field of the same name, so a refused form shows the
// page it was on.
import {
  type AccessRule,
  activateRule,
  changeAudience,
  countText,
  countUndecided,
  createRule,
  DomainError,
  EXACT_BELOW,
  expectState,
  type Group,
  getLearningState,
  getPreview,
  listGroups,
  listMembers,
  listRules,
  type Member,
  memoriesText as memories,
  type RuleAudience,
  type RulePreview,
  removeRule,
  SENTENCE_MAX,
  SENTENCE_MIN,
  startPreview,
  type UncountedRule,
  type Undecided,
} from '@onebrain/domain';
import { html } from 'hono/html';
import { type AdminContext, type AdminScreen, form, type Html, link, table } from '../page.ts';
import { providerOf } from '../signin.ts';
import { shownEmail } from './ways-in.ts';

const RELOAD_SECONDS = 5;
const NOT_YOU = html`<p><strong>You will not see what this covers.</strong></p>`;
const GONE = 'That rule is gone or was changed: open the list again';
const NOT_THERE = 'Somebody you ticked is not on the team any more, or a group is gone: tick again';
const NOBODY =
  'Tick at least one person, or a group with somebody in it: nobody would see what the rule covers';

/**
 * Who sees a memory while nothing decided about it: it waits for the model, or the model was not
 * sure. Said here alone. What a team agent saved came from no person, so it shows to the one an admin
 * picked for that agent (packages/db/sql/377-agent-person-keys.sql); with none picked, see noPerson.
 * Whoever sees it is who decides about it (packages/db/sql/375-overrule.sql), on the page theySay names.
 */
const ITS_PERSON = 'only to the person it came from, or to who looks after the agent that saved it';

/** Where that person decides. Without a provider they open it from their own computer (signin.ts). */
const theySay = (c: AdminContext): Html =>
  html`They say who else may see it on the page <a href="${link(c, 'decide')}">To decide</a>${providerOf(c.ctx) ? '' : html`, which they open with <code>onebrain page</code> on their own computer`}.`;

/** The one case where such a memory shows to nobody, and what an admin does about it. */
const noPerson = (c: AdminContext): Html =>
  html`<p class="hint">When nobody looks after the agent that saved it, nobody sees it. <a href="${link(c, 'keys')}">Pick who looks after it</a>: they see it then, if they can read its folder.</p>`;

/** What becomes of those once a rule goes. Never say that nothing opens: these may. */
const CHECKED_AGAIN =
  'Memories that nobody decided about yet are looked at again with the rules that are left, and may open to everyone who can read their folder.';

/** Why no memory is checked now, and until when. */
const WAITS = {
  off: ['Learning is off, and rules need it', 'an admin switches learning on'],
  cap: [
    "This month's spending cap is reached",
    'an admin raises the cap, or the next month starts',
  ],
  endpoint: ['The model does not answer', 'it answers again'],
} as const;

type Team = { people: Member[]; groups: Group[] };
/**
 * A rule as every page and form reads it but those that say how many memories it covers: the list,
 * the page of a rule that is on, and the page that asks before its people change. Those take an
 * AccessRule, so a page that shows a number cannot be handed rules nobody counted. Counting is most of
 * what reading the rules costs (listRules).
 */
type Rule = UncountedRule;
type All<R extends Rule = Rule> = { rules: R[]; team: Team };

async function teamOf(c: AdminContext): Promise<Team> {
  const [{ data: people }, { data: groups }] = await Promise.all([
    listMembers(c.ctx, c.caller, { groups: true }),
    listGroups(c.ctx, c.caller),
  ]);
  return { people, groups };
}
async function load<R extends Rule>(c: AdminContext, reading: Promise<R[]>): Promise<All<R>> {
  const [rules, team] = await Promise.all([reading, teamOf(c)]);
  return { rules, team };
}
const UNCOUNTED = { covered: false } as const;
const uncounted = (c: AdminContext) => load(c, listRules(c.ctx, c.caller, UNCOUNTED));
const counted = (c: AdminContext) => load(c, listRules(c.ctx, c.caller));

/** The rule a form names, while it is still in this state: a page left open may be behind. */
function ruleOf<R extends Rule>(
  { rules }: All<R>,
  sent: FormData,
  field: string,
  state: Rule['state'],
): R {
  const rule = rules.find((one) => one.id === sent.get(field));
  if (!rule) throw new DomainError('not_found', GONE);
  expectState(rule.state, state);
  return rule;
}
/** For a write that is meant for a draft: the domain looks again, under the lock of the rule. */
const STILL_DRAFT = { expected: 'draft' } as const;

/** The rule that is on and that this one takes the place of. */
const wordingBefore = (rule: Rule, rules: Rule[]) =>
  rules.find((one) => one.id === rule.replacesId && one.state === 'active');

/** A part of what a draft would hide, which is an estimate when the whole is one (EXACT_BELOW). */
const partOf = ({ hides }: RulePreview, n: number) => countText(n, hides >= EXACT_BELOW);
/** Whether a rule that is on still looks for old memories, as its preview had not ended. */
const looksOn = ({ state, previewedAt, appliedAt }: Rule) =>
  state === 'active' && previewedAt === null && appliedAt === null;
/** How many a rule that is on hides: '' while its job has not hidden one yet. */
const hiddenBy = ({ appliedAt, covered }: AccessRule) =>
  appliedAt !== null
    ? `${memories(covered)} covered`
    : covered > 0
      ? `${memories(covered)} hidden so far`
      : '';
const AND = new Intl.ListFormat('en-GB', { type: 'conjunction' });

/** "acme (2 people) and Ana", or nothing when everyone it named is gone. */
const namesOf = ({ people, groups }: Team, { principalIds, groupIds }: RuleAudience) =>
  AND.format([
    ...groups
      .filter((one) => groupIds.includes(one.id))
      .map((one) => `${one.name} (${sizeOf(one)})`),
    ...people.filter((one) => principalIds.includes(one.principalId)).map((one) => one.displayName),
  ]);
const sizeOf = ({ memberCount: n }: Group) => `${n} ${n === 1 ? 'person' : 'people'}`;
const everyoneBut = (names: string) => (names ? `everyone except ${names}` : 'everyone');

/** The people who pass, by name or through a group they are in now. */
const admitted = ({ people }: Team, { principalIds, groupIds }: RuleAudience) =>
  people.filter(
    (one) =>
      principalIds.includes(one.principalId) || one.groups?.some(({ id }) => groupIds.includes(id)),
  );
const leavesOut = (c: AdminContext, team: Team, audience: RuleAudience) =>
  !admitted(team, audience).some((one) => one.principalId === c.caller.principalId);

/** The sentence a form holds, on one line, as the model reads it. */
const sentenceOf = (sent: FormData) =>
  String(sent.get('sentence') ?? '')
    .replace(/\s+/g, ' ')
    .trim();
/** Who is ticked in a form. By the lists, so an id that is none never reaches the database. */
function picked(team: Team, sent: FormData): RuleAudience {
  const { people, groups } = team;
  const principalIds = sent.getAll('person').map(String);
  const groupIds = sent.getAll('group').map(String);
  if (
    !principalIds.every((id) => people.some((one) => one.principalId === id)) ||
    !groupIds.every((id) => groups.some((one) => one.id === id))
  ) {
    throw new DomainError('invalid_request', NOT_THERE);
  }
  const audience = { principalIds, groupIds };
  if (admitted(team, audience).length === 0) throw new DomainError('invalid_request', NOBODY);
  return audience;
}

const hidden = (name: string, value: string): Html =>
  html`<input type="hidden" name="${name}" value="${value}">`;

/** Who may see a draft as its page showed it: the switch-on form sends it back (seenOf). */
const sightOf = ({ principalIds, groupIds }: RuleAudience) =>
  `${[...principalIds].sort().join(' ')}/${[...groupIds].sort().join(' ')}`;
function seenOf(sent: FormData): RuleAudience {
  const [people = '', groups = ''] = String(sent.get('seen') ?? '').split('/');
  const ids = (list: string) => list.split(' ').filter(Boolean);
  return { principalIds: ids(people), groupIds: ids(groups) };
}
const back = (c: AdminContext, words = 'Back to all rules', query: Record<string, string> = {}) =>
  html`<p><a href="${link(c, 'rules', query)}">${words}</a></p>`;

function sentenceField(c: AdminContext, now = ''): Html {
  const value = c.refused?.form.has('sentence') ? sentenceOf(c.refused.form) : now;
  return html`<label for="sentence">What it covers, as a sentence</label>
<textarea id="sentence" name="sentence" rows="3" required minlength="${SENTENCE_MIN}" maxlength="${SENTENCE_MAX}" aria-describedby="sentence-hint">${value}</textarea>
<p class="hint" id="sentence-hint">Such as "Anything about the client Acme", or "Salaries, hiring and performance reviews".</p>`;
}

/** The groups and people to tick, with those of `now` ticked, or what a refused form had. */
function picks(c: AdminContext, { people, groups }: Team, now?: RuleAudience): Html {
  const sent = c.refused?.form.has('picks') ? c.refused.form : null;
  const box = (field: string, id: string, name: string, hint: string, ids: string[] = []) =>
    html`<label><input type="checkbox" name="${field}" value="${id}" ${(sent?.getAll(field) ?? ids).includes(id) ? 'checked' : ''}> ${name} <span class="hint">${hint}</span></label>`;
  return html`${hidden('picks', '1')}
${
  groups.length > 0
    ? html`<fieldset class="picks"><legend>Groups who may see it</legend>
${groups.map((one) => box('group', one.id, one.name, sizeOf(one), now?.groupIds))}
</fieldset>`
    : ''
}
<fieldset class="picks"><legend>People who may see it</legend>
${people.map((one) => box('person', one.principalId, one.displayName, shownEmail(one.email), now?.principalIds))}
</fieldset>
<p class="hint">Nobody else sees what the rule covers, admins included. Tick yourself if you want to see it.</p>`;
}

/** Writes a rule, or a draft anew. A draft goes back to its preview, whatever changed on it. */
const draftForm = (c: AdminContext, team: Team, draft?: Rule): Html =>
  form(
    c,
    'save',
    html`${draft ? hidden('draft', draft.id) : hidden('add', '1')}
${sentenceField(c, draft?.sentence)}
${picks(c, team, draft)}
<p class="hint">Nothing is hidden yet: the next page says what the rule would hide.</p>
<button class="primary">See what it would hide</button>`,
  );

/** What a new wording would hide, beside what the old one hides now. */
function besideOld(preview: RulePreview): string {
  const { hides, alreadyHidden } = preview;
  // An estimate asked about some of them alone: never "none" or "all" then.
  const some = hides >= EXACT_BELOW;
  if (alreadyHidden === 0) return `The old wording hides ${some ? 'hardly any' : 'none'} of them.`;
  const fresh = hides - alreadyHidden;
  if (fresh === 0) {
    if (some) return 'The old wording hides nearly all of them already.';
    return `The old wording hides ${hides === 1 ? 'it' : 'them'} already: nothing new.`;
  }
  const part = partOf(preview, fresh).replace(/^r/, 'R');
  return `${part} of them ${fresh === 1 ? 'is' : 'are'} new: the old wording hides the ${alreadyHidden === 1 ? 'other' : 'others'} already.`;
}

/** What the preview of a draft says it would hide: '' while it says nothing, or the draft is gone. */
async function wouldHide(c: AdminContext, rule: Rule, reworded: boolean): Promise<string> {
  try {
    const preview = await getPreview(c.ctx, c.caller, rule.id);
    const { ready, hides } = preview;
    if (hides === 0) return ready ? 'Would hide no memories' : '';
    return `Would hide ${memories(hides)}${ready ? '' : ' so far'}${reworded ? `, ${partOf(preview, hides - preview.alreadyHidden)} new` : ''}`;
  } catch (error) {
    if (error instanceof DomainError && error.code === 'not_found') return '';
    throw error;
  }
}

/** Whether the new wording of a rule that is on is on too, and takes its place once it is applied. */
const isGoing = (rule: Rule, rules: Rule[]) =>
  rules.some((one) => one.state === 'active' && one.replacesId === rule.id);

/** What a rule does now, in the list and on its own page. */
function stateOf(rule: Rule, rules: Rule[]): string {
  if (rule.state === 'draft') return 'Not on yet';
  if (isGoing(rule, rules)) return 'On until its new wording is applied';
  if (rule.appliedAt !== null) return 'On';
  return looksOn(rule) ? 'On, still looking at old memories' : 'Being applied to old memories';
}

async function rows(c: AdminContext, { rules, team }: All<AccessRule>): Promise<Html[][]> {
  const numbers = new Map<string, string>();
  // One after the other: a workspace has at most 30 rules, and a page takes few connections.
  for (const rule of rules) {
    numbers.set(
      rule.id,
      rule.state === 'draft'
        ? await wouldHide(c, rule, !!wordingBefore(rule, rules))
        : hiddenBy(rule),
    );
  }
  return rules.map((rule) => {
    const number = numbers.get(rule.id);
    const draft = rule.state === 'draft';
    const old = wordingBefore(rule, rules);
    const page = draft ? 'draft' : 'rule';
    return [
      html`${rule.sentence}${old ? html`<br><span class="hint">New wording of "${old.sentence}"</span>` : ''}`,
      rule.admitsNobody
        ? html`<strong>Nobody${draft ? '' : ': what it covers stays hidden'}</strong><br><a href="${link(c, 'rules', { [page]: rule.id })}">Pick people</a>`
        : html`${namesOf(team, rule)}`,
      html`<span class="badge">${stateOf(rule, rules)}</span>${number ? html`<br><span class="hint">${number}</span>` : ''}`,
      isGoing(rule, rules)
        ? html``
        : draft
          ? html`<a class="button" href="${link(c, 'rules', { preview: rule.id })}" aria-label="Look at ${rule.sentence}">Look at it</a>`
          : html`<a class="button" href="${link(c, 'rules', { rule: rule.id })}" aria-label="Change ${rule.sentence}">Change</a>`,
    ];
  });
}

/** How many memories show to one person alone now, or to nobody, and why. */
function undecidedPart(c: AdminContext, { waiting, unsure }: Undecided): Html {
  const all = waiting + unsure;
  if (all === 0) {
    return html`<p>One Brain settled who may see each memory. When it cannot tell, the memory shows ${ITS_PERSON}. ${theySay(c)}</p>
${noPerson(c)}`;
  }
  const why = [
    ...(waiting > 0 ? [`it did not read ${countText(waiting)} yet`] : []),
    ...(unsure > 0 ? [`it could not tell about ${countText(unsure)}`] : []),
  ];
  return html`<p><strong>One Brain has not settled who may see ${memories(all)}</strong>: ${AND.format(why)}. ${all === 1 ? 'It' : 'Each'} shows ${ITS_PERSON}. ${theySay(c)}</p>
${noPerson(c)}`;
}

async function listPage(c: AdminContext, all: All<AccessRule>): Promise<Html> {
  const { enabled, paused } = await getLearningState(c.ctx, c.caller);
  const undecided = await countUndecided(c.ctx, c.caller);
  // A team without a rule reads nothing of what one does. Right after the last one went, some still wait.
  const any = all.rules.length > 0;
  const waits = any && (enabled ? paused : 'off');
  const [why = '', until = ''] = waits ? WAITS[waits] : [];
  return html`${
    waits
      ? html`<p class="notice note">${why}. While a rule is on, each new memory shows ${ITS_PERSON}, until ${until}.</p>
<p><a href="${link(c, 'settings')}">Open Settings</a></p>`
      : ''
  }
<p>A rule keeps what it covers to the people you pick. Everything else shows to everyone who can read its folder.</p>
<p><a class="button primary" href="${link(c, 'rules', { add: '1' })}">Add a rule</a></p>
${table({
  caption: 'Rules',
  heads: ['Rule', 'Who may see it', 'State', 'Action'],
  rows: await rows(c, all),
  empty: 'No rules yet. Everyone sees every memory in the folders they can read.',
})}
${any || undecided.waiting + undecided.unsure > 0 ? undecidedPart(c, undecided) : ''}
${waits ? '' : html`<p class="hint">While a rule is on, One Brain reads each new memory in a shared folder and settles which rules cover it.</p>`}`;
}

/**
 * What a draft would hide, or would so far while old memories are still looked at. How many were looked
 * at for that, and what may be missing, says a note.
 */
function found(
  c: AdminContext,
  preview: RulePreview,
  { names, reworded }: { names: string; reworded: boolean },
): Html {
  const { ready, hides, unsure, opens } = preview;
  const from = `from ${everyoneBut(names)}`;
  const would = ready ? 'This would hide' : 'So far, this would hide';
  const those = unsure === 1 ? 'That one' : 'Each of those';
  return html`<p><strong>${
    hides === 0
      ? `${would} no memories. A new one that it covers will be hidden ${from}.`
      : unsure === 0
        ? `${would} ${memories(hides)} ${from}.`
        : hides === unsure
          ? `${would} ${memories(hides)}, and One Brain could not tell about ${hides === 1 ? 'it' : 'any of them'}.`
          : `${would} ${memories(hides)}: ${partOf(preview, hides - unsure)} ${from}, and ${partOf(preview, unsure)} that One Brain could not tell about.`
  }</strong>${unsure > 0 ? html` ${those} shows ${ITS_PERSON}. ${theySay(c)}` : ''}</p>
${reworded && hides > 0 ? html`<p>${besideOld(preview)}</p>` : ''}
${unsure > 0 ? noPerson(c) : ''}
${ready && opens > 0 ? html`<p>It would open ${memories(opens)} that only the old wording hides, to everyone who can read the folder.</p>` : ''}`;
}

/** What a draft would hide, and what to do with it. Its own address, as a form's answer shows it too. */
async function previewPage(c: AdminContext, { rules, team }: All, rule: Rule): Promise<Html> {
  const preview = await getPreview(c.ctx, c.caller, rule.id);
  const { started, canActivate, ready, waits, hides, unsure, examples, notes } = preview;
  // Nothing goes on before somebody does what the note says, or asks for the preview of a draft
  // written over the API without one, so there is nothing to reload for.
  const stopped = !started || waits === 'off' || waits === 'cap';
  const old = wordingBefore(rule, rules);
  const names = namesOf(team, rule);
  // The old rule's people may have changed since this was written: say what switching it on does.
  const change = old && sight(team, old, rule);
  const one = hidden('preview', rule.id);
  // Until it can be switched on, only a preview that waits says what it found.
  const soFar =
    !canActivate && waits && hides > 0 ? `It would hide ${memories(hides)} so far. ` : '';
  const goesOn = canActivate && !ready;
  return html`${ready || stopped ? '' : html`<meta http-equiv="refresh" content="${RELOAD_SECONDS};url=${link(c, 'rules', { preview: rule.id })}">`}
<h2>${rule.sentence}</h2>
<p>Who may see it: ${names || 'nobody'}.</p>
${old ? html`<p>This is a new wording of "${old.sentence}", which stays on until you switch this one on${goesOn ? ' and the look at old memories is done: nothing opens before that' : ''}.</p>${change?.moves ? change.part : ''}` : ''}
${leavesOut(c, team, rule) ? NOT_YOU : ''}
${canActivate ? found(c, preview, { names, reworded: !!old }) : ''}
${
  ready
    ? ''
    : !started
      ? html`<p role="status"><strong>This is not worked out yet.</strong> Press Work it out.</p>`
      : stopped
        ? html`<p role="status"><strong>${goesOn ? 'The look at old memories stopped.' : 'This is not worked out yet.'}</strong> ${soFar}Do what is said below, then press Check again.</p>`
        : html`<p role="status"><strong>${goesOn ? 'Still looking at old memories: more may follow.' : 'Working out what this would hide.'}</strong> ${soFar}This page reloads itself every ${RELOAD_SECONDS} seconds.</p>`
}
${
  examples.length > 0
    ? html`<h3>Some of them</h3><ul>${examples.map(({ text }) => html`<li>${text}</li>`)}</ul>`
    : ready && hides > unsure
      ? html`<p>You can read none of them yourself, so no example is shown.</p>`
      : ''
}
${notes.map((note) => html`<p class="notice note">${note}</p>`)}
${started && stopped ? html`<p><a href="${link(c, 'settings')}">Open Settings</a></p>` : ''}
<div class="row">
${canActivate ? form(c, 'on', html`${one}${hidden('seen', sightOf(rule))}<button class="primary">Switch it on</button>`) : ''}
<a class="button" href="${link(c, 'rules', { draft: rule.id })}">Change it</a>
${form(c, 'drop', html`${one}<button>Drop it</button>`, { danger: true })}
${form(c, 'again', html`${one}${started ? '' : hidden('first', '1')}<button>${started ? 'Check again' : 'Work it out'}</button>`)}
</div>
<p class="hint">Check again looks at what was saved since, and at other memories picked at random. Dropping it takes away this draft, which hides nothing yet.</p>`;
}

/** Who sees what a rule covers after a change of people and did not before, and the other way. */
function sight(team: Team, before: RuleAudience, after: RuleAudience) {
  const [had, have] = [admitted(team, before), admitted(team, after)];
  const gain = have.filter((one) => !had.includes(one));
  const lose = had.filter((one) => !have.includes(one));
  const list = (head: string, people: Member[]) => html`<h3>${head}</h3>
${people.length > 0 ? html`<ul>${people.map((one) => html`<li>${one.displayName} (${shownEmail(one.email)})</li>`)}</ul>` : html`<p>Nobody</p>`}`;
  const ids = (people: Member[]) => people.map((one) => one.principalId).join(' ');
  return {
    moves: gain.length + lose.length > 0,
    /** What the page said, to tell whether it still holds when its button is pressed. */
    seen: `${ids(gain)}/${ids(lose)}`,
    part:
      gain.length + lose.length > 0
        ? html`${list('Gains sight', gain)}${list('Loses sight', lose)}`
        : html`<p>Nobody gains or loses sight of it.</p>`,
  };
}

/** The page of a rule that is on. One that was switched on while it still looked says how far that is. */
async function rulePage(
  c: AdminContext,
  { rules, team }: All<AccessRule>,
  rule: AccessRule,
): Promise<Html> {
  const one = hidden('rule', rule.id);
  const number = hiddenBy(rule);
  const looks = looksOn(rule) ? (await getPreview(c.ctx, c.caller, rule.id)).notes : [];
  return html`<h2>${rule.sentence}</h2>
<p><span class="badge">${stateOf(rule, rules)}</span></p>
<p>${number ? `${number}. ` : ''}Who may see what it covers: ${rule.admitsNobody ? 'nobody' : namesOf(team, rule)}.</p>
${looks.map((note) => html`<p class="notice note">${note}</p>`)}
<h3>Change who may see it</h3>
${form(
  c,
  'people',
  html`${one}${picks(c, team, rule)}
<button class="primary">See who gains and who loses sight</button>`,
)}
<h3>Change what it covers</h3>
${form(
  c,
  'wording',
  html`${one}${sentenceField(c, rule.sentence)}
<p class="hint">The rule stays on as it is until you switch the new wording on.</p>
<button>See what the new wording would hide</button>`,
)}
<p><a class="button" href="${link(c, 'rules', { remove: rule.id })}">Remove the rule</a></p>`;
}

/** The page that asks before a rule that is on goes. */
async function removePage(c: AdminContext, team: Team, rule: Rule): Promise<Html> {
  const { opens } = await getPreview(c.ctx, c.caller, rule.id);
  const { waiting, unsure } = await countUndecided(c.ctx, c.caller);
  const more = waiting + unsure;
  const names = namesOf(team, rule);
  return html`<h2>Remove this rule?</h2>
<p>${rule.sentence}</p>
<p><strong>${
    opens === 0
      ? 'This opens none of the memories it covers.'
      : `This opens ${memories(opens)} to everyone who can read ${opens === 1 ? 'its folder' : 'their folders'}.`
  }</strong> ${opens > 0 ? `Now ${names ? `only ${names} may see` : 'nobody sees'} ${opens === 1 ? 'it' : 'them'}.` : ''}</p>
<p>${CHECKED_AGAIN}${more > 0 ? ` That is at most ${memories(more)} now.` : ''}</p>
<p>What another rule covers too stays hidden. This cannot be undone: the rule has to be written again.</p>
${form(
  c,
  'remove',
  html`${hidden('remove', rule.id)}
<button>Remove the rule</button>`,
  { danger: true },
)}
${back(c, 'Keep it')}`;
}

/** Writes a draft and starts its preview, which is the answer to the form. */
async function drafted(
  c: AdminContext,
  input: RuleAudience & { sentence: string; replaces?: string | undefined },
) {
  const rule = await createRule(c.ctx, c.caller, input);
  await startPreview(c.ctx, c.caller, rule.id);
  return rule;
}
const shown = async (c: AdminContext, rule: Rule) => ({
  message: 'Saved. It changes nothing until you switch it on',
  show: await previewPage(c, await uncounted(c), rule),
});

/** What the address names, or the form that was refused there. */
const at = (c: AdminContext, page: string) =>
  c.refused?.form.get(page) ?? c.url.searchParams.get(page);

/** A page that says of no rule how many memories it covers. */
type Plain<R> = { page: 'remove' | 'preview' | 'draft'; rule: R } | { page: 'add' };
/** The page an address shows: the first it names whose rule is still in the state that page is for. */
function pageOf<R extends Rule>(
  c: AdminContext,
  rules: R[],
): Plain<R> | { page: 'rule'; rule: R } | { page: 'list' } {
  const rule = (page: string, state: Rule['state']) =>
    rules.find((one) => one.id === at(c, page) && one.state === state);
  const [leaving, open, waiting, draft] = [
    rule('remove', 'active'),
    rule('rule', 'active'),
    rule('preview', 'draft'),
    rule('draft', 'draft'),
  ];
  if (leaving) return { page: 'remove', rule: leaving };
  if (open) return { page: 'rule', rule: open };
  if (waiting) return { page: 'preview', rule: waiting };
  if (draft) return { page: 'draft', rule: draft };
  return { page: at(c, 'add') ? 'add' : 'list' };
}

async function plainPage(c: AdminContext, all: All, shown: Plain<Rule>): Promise<Html> {
  if (shown.page === 'remove') return removePage(c, all.team, shown.rule);
  if (shown.page === 'preview') return html`${await previewPage(c, all, shown.rule)}${back(c)}`;
  if (shown.page === 'add') return html`<h2>Add a rule</h2>${draftForm(c, all.team)}${back(c)}`;
  return html`<h2>Change the rule</h2>
${draftForm(c, all.team, shown.rule)}
${back(c, 'Keep it as it is', { preview: shown.rule.id })}`;
}

export const rules: AdminScreen = {
  path: 'rules',
  title: 'Access rules',
  async render(c) {
    // An address that names a page without a number: the rules alone, uncounted, say whether that
    // page shows, and then only the people and groups are read. Else, and where its rule is gone,
    // switched on or dropped since, the list or the page of a rule shows, read as ever with the count.
    if (['remove', 'preview', 'draft', 'add'].some((page) => at(c, page))) {
      const rules = await listRules(c.ctx, c.caller, UNCOUNTED);
      const shown = pageOf(c, rules);
      if (shown.page !== 'rule' && shown.page !== 'list') {
        return plainPage(c, { rules, team: await teamOf(c) }, shown);
      }
    }
    const all = await counted(c);
    const shown = pageOf(c, all.rules);
    if (shown.page === 'rule') return html`${await rulePage(c, all, shown.rule)}${back(c)}`;
    return shown.page === 'list' ? listPage(c, all) : plainPage(c, all, shown);
  },
  actions: {
    async save(c, sent) {
      const all = await uncounted(c);
      const audience = picked(all.team, sent);
      const sentence = sentenceOf(sent);
      if (!sent.has('draft')) return shown(c, await drafted(c, { sentence, ...audience }));
      const draft = ruleOf(all, sent, 'draft', 'draft');
      // The people of a draft change in place. A sentence never does: every memory was judged by it.
      if (sentence === draft.sentence) {
        return shown(c, await changeAudience(c.ctx, c.caller, draft.id, audience, STILL_DRAFT));
      }
      const replaces = wordingBefore(draft, all.rules)?.id;
      const rule = await drafted(c, { sentence, ...audience, replaces });
      try {
        await removeRule(c.ctx, c.caller, draft.id, STILL_DRAFT);
      } catch (error) {
        if (!(error instanceof DomainError)) throw error;
        // Somebody switched the old draft on: it stays, and the new one goes, as nobody asked for two.
        if (error.code === 'conflict') {
          await removeRule(c.ctx, c.caller, rule.id, STILL_DRAFT);
          throw error;
        }
        // The new one is saved. An old draft that could not go hides nothing, and is in the list.
      }
      return shown(c, rule);
    },
    async wording(c, sent) {
      const all = await uncounted(c);
      const rule = ruleOf(all, sent, 'rule', 'active');
      const sentence = sentenceOf(sent);
      if (sentence === rule.sentence) {
        throw new DomainError('invalid_request', 'Write the new wording: it is the same as before');
      }
      const groupIds = rule.groupIds.filter((id) => all.team.groups.some((one) => one.id === id));
      const { principalIds, id: replaces } = rule;
      return shown(c, await drafted(c, { sentence, principalIds, groupIds, replaces }));
    },
    async people(c, sent) {
      // Counted, as its answer says how many memories the rule covers whenever it asks: at the first
      // press, and again when the page is behind. Only the rules and the people say which it is.
      const all = await counted(c);
      const rule = ruleOf(all, sent, 'rule', 'active');
      const audience = picked(all.team, sent);
      const { seen, part } = sight(all.team, rule, audience);
      if (sent.get('seen') === seen) {
        const now = await changeAudience(c.ctx, c.caller, rule.id, audience);
        return { message: `Who may see it now: ${namesOf(all.team, now)}` };
      }
      const number = hiddenBy(rule);
      // Pressed for the first time, or somebody joined, left or changed the rule since the page.
      const show = html`<h2>${rule.sentence}</h2>
<p>Who may see it then: ${namesOf(all.team, audience) || 'nobody'}. ${number ? `${number}.` : ''}</p>
${part}
${leavesOut(c, all.team, audience) ? NOT_YOU : ''}
${form(
  c,
  'people',
  html`${hidden('rule', rule.id)}${hidden('picks', '1')}${hidden('seen', seen)}
${audience.groupIds.map((id) => hidden('group', id))}${audience.principalIds.map((id) => hidden('person', id))}
<p class="hint">It counts at once, for old and new memories, in the folders each person can read.</p>
<button class="primary">Change who may see it</button>`,
)}
${back(c, 'Keep it as it is', { rule: rule.id })}`;
      return { message: 'Nothing has changed yet: look at who gains and who loses sight', show };
    },
    async on(c, sent) {
      const all = await uncounted(c);
      const rule = ruleOf(all, sent, 'preview', 'draft');
      // Somebody changed who may see it since the page: it shows them, and asks again.
      if (sent.has('seen') && sent.get('seen') !== sightOf(rule)) {
        return {
          message:
            'Nothing has changed yet: who may see it is not what the page said. Look at it again, then switch it on',
          show: await previewPage(c, all, rule),
        };
      }
      // And once more under the rule's lock, for a change after this page was read.
      const now = await activateRule(c.ctx, c.caller, rule.id, { audience: seenOf(sent) });
      return {
        message: looksOn(now)
          ? 'The rule is on. What it would hide so far is hidden in the next few minutes. The look goes on, and more may follow'
          : 'The rule is on. The old memories it covers are hidden in the next few minutes',
      };
    },
    async again(c, sent) {
      const rule = ruleOf(await uncounted(c), sent, 'preview', 'draft');
      await startPreview(c.ctx, c.caller, rule.id);
      const message = sent.has('first') ? 'Working it out' : 'Checking again';
      return { message, show: await previewPage(c, await uncounted(c), rule) };
    },
    async drop(c, sent) {
      const { id } = ruleOf(await uncounted(c), sent, 'preview', 'draft');
      await removeRule(c.ctx, c.caller, id, STILL_DRAFT);
      return { message: 'Dropped the rule. It was never on, so it hid nothing' };
    },
    async remove(c, sent) {
      const { id } = ruleOf(await uncounted(c), sent, 'remove', 'active');
      const { opened } = await removeRule(c.ctx, c.caller, id);
      const what = opened === 0 ? 'none of the memories it covered' : memories(opened, false); // counted
      return { message: `Removed the rule, which opened ${what}. ${CHECKED_AGAIN}` };
    },
  },
};
