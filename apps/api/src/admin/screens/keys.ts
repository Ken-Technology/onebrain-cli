// Agents and keys: the machines people connected and the agents of the whole team, listed apart. An
// admin makes keys for the team's agents only, because a machine's key acts as its owner.

import { AGENT_SCOPES } from '@onebrain/db';
import {
  type Agent,
  countText,
  createAgent,
  createKey,
  DomainError,
  isRuleOn,
  listAgents,
  listAllKeys,
  listMembers,
  normalizePath,
  resumeKey,
  revokeKey,
  setAgentPerson,
  type WorkspaceKey,
} from '@onebrain/domain';
import { html } from 'hono/html';
import { CreateAgentBody } from '../../schemas/admin.ts';
import { type AdminContext, type AdminScreen, form, type Html, link, table } from '../page.ts';
import { AGENT_SCOPE_WORDS } from '../scope-words.ts';
import { providerOf } from '../signin.ts';
import { shownEmail } from './ways-in.ts';

/** What a key for a team agent can do. None over the coding agents: that needs an agent with an owner. */
const SCOPES = [
  ['read', 'Search and read'],
  ['remember', 'Save memories and sessions'],
  ['write', 'Change files and folders'],
] as const;
/** What a new key starts with: the least it needs. */
const FIRST_SCOPES: readonly string[] = ['read', 'remember'];

/** What a key can do, in the words of the form that makes one. No "and" between them: each has its own. */
const canDo = (key: WorkspaceKey) =>
  [...SCOPES, ...AGENT_SCOPES.map((scope) => [scope, AGENT_SCOPE_WORDS[scope][0]] as const)]
    .filter(([scope]) => key.scopes.includes(scope))
    .map(([, does]) => does.toLowerCase())
    .join(', ');

/** The name of the agent that learning makes and saves as (ensure_loop_agent, 72-loop-agent.sql). */
const ONE_BRAIN = 'one-brain';

const DAY = new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium', timeZone: 'UTC' });
const day = (at: string | null, none: string): Html =>
  at ? html`<time datetime="${at}">${DAY.format(new Date(at))}</time>` : html`${none}`;

/** What a key that does less than its row says is, or nothing. An ended one stays ended when resumed. */
function halted({ pausedAt, expiresAt }: WorkspaceKey): 'Ended' | 'Paused' | '' {
  const ended = expiresAt !== null && Date.parse(expiresAt) <= Date.now();
  return ended ? 'Ended' : pausedAt ? 'Paused' : '';
}
function badge(key: WorkspaceKey): Html | string {
  const word = halted(key);
  return word && html` <span class="badge">${word}</span>`;
}

/** What the screen calls an agent. A deleted one is listed while it has a person or stuck memories. */
const nameOf = ({ name, deleted }: Pick<Agent, 'name' | 'deleted'>) =>
  deleted ? `${name} (deleted)` : name;

/** The owner of a machine, or `left`: a person who left the team is not named to it any more. */
const ownerOf = ({ owner }: Agent, left = 'someone who left') =>
  owner ? shownEmail(owner.email) : left;

/** The workspace's agents, and its keys that nobody revoked, newest first. */
async function load(c: AdminContext): Promise<{ agents: Agent[]; keys: WorkspaceKey[] }> {
  const [agents, keys] = await Promise.all([
    listAgents(c.ctx, c.caller),
    listAllKeys(c.ctx, c.caller),
  ]);
  return { agents: agents.data, keys: keys.data.filter((key) => key.revokedAt === null) };
}

/** What an admin can do with a key, in its row. */
function actions(c: AdminContext, { name }: Agent, key: WorkspaceKey): Html {
  const revoke = html`<a class="button" href="${link(c, 'keys', { revoke: key.keyId })}" aria-label="Revoke key ${key.keyId} of ${name}">Revoke</a>`;
  if (halted(key) !== 'Paused') return revoke;
  return html`<span class="row"><a class="button" href="${link(c, 'keys', { resume: key.keyId })}" aria-label="Resume key ${key.keyId} of ${name}">Resume</a> ${revoke}</span>`;
}

/**
 * One row for each key of the agents, and one for an agent that has none. `ruleOn`: a team agent
 * needs somebody to look after it only while an access rule is on, so before that "Nobody" would read
 * like a fault beside every one of them.
 */
function rows(c: AdminContext, agents: Agent[], keys: WorkspaceKey[], ruleOn: boolean): Html[][] {
  // One pass over the keys, in the order they came: a filter of all of them for each agent is agents
  // times keys (DEV-35560).
  const keysOf = new Map<string, WorkspaceKey[]>();
  for (const key of keys) {
    const own = keysOf.get(key.agent.id);
    if (own) own.push(key);
    else keysOf.set(key.agent.id, [key]);
  }
  return agents.flatMap((agent) => {
    const pick = agent.person ? ['Change', 'who looks'] : ['Pick somebody', 'to look'];
    const change = html`<br><a href="${link(c, 'keys', { person: agent.id })}" aria-label="${pick.join(' ')} after ${nameOf(agent)}">${pick[0]}</a>`;
    const nobody =
      ruleOn || agent.stuck ? 'Nobody' : html`<span class="hint">Not needed yet</span>`;
    // Only a team agent without a person has any (agents_stuck, 377-agent-person-keys.sql).
    const stuck = agent.stuck
      ? html`<br><span class="hint">Nobody can see ${countText(agent.stuck)} of its memories: pick somebody</span>`
      : '';
    const person =
      agent.ownerKind === 'user'
        ? html`${ownerOf(agent, 'Someone who left')}`
        : agent.name === ONE_BRAIN
          ? html`One Brain itself`
          : html`${agent.person ? shownEmail(agent.person.email) : nobody}${stuck}${change}`;
    const own = keysOf.get(agent.id) ?? [];
    if (own.length === 0) {
      const none =
        agent.name === ONE_BRAIN
          ? 'Saves what it learns from sessions, and needs no key'
          : 'No key';
      return [
        [
          html`${nameOf(agent)}`,
          person,
          html`<span class="hint">${none}</span>`,
          html``,
          html``,
          html``,
        ],
      ];
    }
    return own.map((key) => [
      html`${agent.name}${badge(key)}<br><span class="hint">Key ${key.keyId}</span>`,
      person,
      html`${canDo(key)}${key.pathPrefix ? html`<br><span class="hint">Only in ${key.pathPrefix}</span>` : ''}`,
      day(key.lastUsedAt, 'Never'),
      day(key.expiresAt, 'Never'),
      actions(c, agent, key),
    ]);
  });
}

const heads = (person: string) => [person, 'Can', 'Last used', 'Ends', 'Action'];

function makeForm(c: AdminContext): Html {
  // Only what this form sent: the other forms of the screen have no name.
  const sent = c.refused?.form.has('name') ? c.refused.form : null;
  const value = (field: string) => String(sent?.get(field) ?? '');
  const scopes = sent ? sent.getAll('scopes') : FIRST_SCOPES;
  return html`<h2>Make a key for a team agent</h2>
${form(
  c,
  'make',
  html`<label for="name">Name</label>
<input id="name" name="name" required maxlength="63" autocomplete="off" aria-describedby="name-hint" value="${value('name')}">
<p class="hint" id="name-hint">Lowercase letters, digits and hyphens, such as release-bot. The name of a team agent in the list makes one more key for it.</p>
<fieldset><legend>What it can do</legend>
${SCOPES.map(
  ([scope, does]) =>
    html`<label><input type="checkbox" name="scopes" value="${scope}" ${scopes.includes(scope) ? 'checked' : ''}> ${does} <span class="hint">(${scope})</span></label>`,
)}
<p class="hint">Coding agents take only a key of somebody's own agent. Its owner makes that one with <code>onebrain admin keys create &lt;agent&gt; --scope agents:read</code>.</p>
</fieldset>
<label for="folder">Only in folder</label>
<input id="folder" name="folder" autocomplete="off" aria-describedby="folder-hint" value="${value('folder')}">
<p class="hint" id="folder-hint">Leave it empty for no limit.</p>
<label for="ends">Last day</label>
<input id="ends" name="ends" type="date" aria-describedby="ends-hint" value="${value('ends')}">
<p class="hint" id="ends-hint">The key stops at the end of this day (UTC). Leave it empty for a key with no end.</p>
<button class="primary">Make the key</button>`,
)}`;
}

const holderOf = (agent: Agent): Html =>
  agent.ownerKind === 'user'
    ? html`<strong>${agent.name}</strong>, a machine of ${ownerOf(agent)}`
    : html`<strong>${agent.name}</strong>, an agent of the team`;

/** The page that asks before a key the large-deletion guard paused (files/guard.ts) works again. */
function resumePage(c: AdminContext, agent: Agent, key: WorkspaceKey): Html {
  return html`<h2>Resume this key?</h2>
<p>It is key <code>${key.keyId}</code> of ${holderOf(agent)}.</p>
<p>One Brain paused it on ${day(key.pausedAt, 'an unknown day')}, after it deleted a lot in a short time. It can still search and read. Find out what it deleted first: once resumed, it can save and delete again at once.</p>
${form(
  c,
  'resume',
  html`<input type="hidden" name="key" value="${key.keyId}">
<button class="primary">Resume the key</button>`,
)}
<p><a href="${link(c, 'keys')}">Keep it paused</a></p>`;
}

/** The page that asks before a key is revoked. */
function revokePage(c: AdminContext, agent: Agent, key: WorkspaceKey): Html {
  return html`<h2>Revoke this key?</h2>
<p>It is key <code>${key.keyId}</code> of ${holderOf(agent)}.</p>
<p>What uses it loses access at once, and what it saved stays. This cannot be undone: it needs a new key to come back.</p>
${form(
  c,
  'revoke',
  html`<input type="hidden" name="key" value="${key.keyId}">
<button>Revoke the key</button>`,
  { danger: true },
)}
<p><a href="${link(c, 'keys')}">Keep it</a></p>`;
}

/** The page that picks who looks after a team agent. */
async function personPage(c: AdminContext, agent: Agent): Promise<Html> {
  const { data } = await listMembers(c.ctx, c.caller);
  const byLink = !providerOf(c.ctx);
  return html`<h2>Who looks after ${nameOf(agent)}?</h2>
${form(
  c,
  'person',
  html`<input type="hidden" name="agent" value="${agent.id}">
<label for="person">Person</label>
<select id="person" name="person" aria-describedby="person-hint">
<option value="">Nobody</option>
${data.map(
  (one) =>
    html`<option value="${one.principalId}" ${one.principalId === agent.person?.id ? 'selected' : ''}>${one.displayName} (${shownEmail(one.email)})</option>`,
)}
</select>
<div class="hint" id="person-hint">
<p>They answer for this agent. While an access rule is on, they see its sessions, and what it saved that One Brain could not settle: with nobody picked, nobody sees that.</p>
<p>They say who else may see a memory it saved, on the page To decide.${byLink ? html` To open it, they run <code>onebrain page</code> on their own computer.` : ''}</p>
<p>The agent's key does not act as them. But their own agents and this one can write to each other, so it may be told what it could not read itself. A session in a folder they marked private stays closed to it: it does not see that one, and no message goes between the two.</p>
</div>
<button class="primary">Save</button>`,
)}
<p><a href="${link(c, 'keys')}">Back to all agents</a></p>`;
}

export const keys: AdminScreen = {
  path: 'keys',
  title: 'Agents and keys',
  async render(c) {
    const { agents, keys } = await load(c);
    const query = c.url.searchParams;
    const asked = (what: string) => {
      const key = keys.find((one) => one.keyId === query.get(what));
      const holder = agents.find((agent) => agent.id === key?.agent.id);
      return key && holder ? { key, holder } : null;
    };
    const revoke = asked('revoke');
    if (revoke) return revokePage(c, revoke.holder, revoke.key);
    const resume = asked('resume');
    // An old link to a key that works again leads to the list.
    if (resume?.key.pausedAt) return resumePage(c, resume.holder, resume.key);
    const team = agents.filter((agent) => agent.ownerKind === 'workspace');
    const picked = team.find(
      (agent) => agent.id === query.get('person') && agent.name !== ONE_BRAIN,
    );
    if (picked) return personPage(c, picked);
    const machines = agents.filter((agent) => agent.ownerKind === 'user');
    const ruleOn = await isRuleOn(c.ctx, c.caller);
    return html`<p>A team agent works for everyone, such as a build job or a support bot, and needs somebody to look after it once an access rule is on. A machine works for the one person who connected it, and sees what they see.</p>
${table({
  caption: 'Team agents',
  heads: ['Agent', ...heads('Looked after by')],
  rows: rows(c, team, keys, ruleOn),
  empty: 'None yet. Make a key below for the first one.',
})}
${table({
  caption: 'Machines',
  heads: ['Machine', ...heads('Owner')],
  rows: rows(c, machines, keys, ruleOn),
  empty: 'None yet. A machine is listed here once its owner connects it.',
})}
${makeForm(c)}`;
  },
  actions: {
    async make(c, sent) {
      const { data: body } = CreateAgentBody.pick({ name: true }).safeParse({
        name: String(sent.get('name') ?? '').trim(),
      });
      if (!body) {
        throw new DomainError(
          'invalid_request',
          'Give the agent a name of lowercase letters, digits and hyphens, at most 63 characters',
        );
      }
      // An agent of the team with this name would stop learning from being switched on.
      if (body.name === ONE_BRAIN) {
        throw new DomainError(
          'conflict',
          `${ONE_BRAIN} is the name of One Brain itself: pick another name for the team's agent`,
        );
      }
      const scopes = SCOPES.map(([scope]) => scope).filter((one) =>
        sent.getAll('scopes').includes(one),
      );
      if (scopes.length === 0) {
        throw new DomainError('invalid_request', 'Pick at least one thing the key can do');
      }
      const ends = String(sent.get('ends') ?? '');
      const expiresAt = ends && `${ends}T23:59:59.999Z`;
      // Not `<=`: a date that is none is NaN, and no comparison with it is true.
      if (expiresAt && !(Date.parse(expiresAt) > Date.now())) {
        throw new DomainError('invalid_request', 'Pick a last day that is today or later');
      }
      // Here too, before the agent is made: a refused folder must not leave one with no key.
      const pathPrefix = normalizePath(String(sent.get('folder') ?? ''));
      const { data: agents } = await listAgents(c.ctx, c.caller);
      const there = agents.find((agent) => agent.name === body.name && !agent.deleted);
      if (there?.ownerKind === 'user') {
        throw new DomainError(
          'conflict',
          `${there.name} is a machine of ${ownerOf(there)}: pick another name for the team's agent`,
        );
      }
      const agent = there ?? (await createAgent(c.ctx, c.caller, body));
      const { key } = await createKey(c.ctx, c.caller, {
        agentId: agent.id,
        scopes,
        ...(pathPrefix ? { pathPrefix } : {}),
        ...(expiresAt ? { expiresAt } : {}),
      });
      return {
        message: `Made a key for ${agent.name}. Copy it now: it is not shown again.`,
        show: html`<p><code>${key}</code></p>
<p>Put it where ${agent.name} runs, as the environment variable <code>ONEBRAIN_API_KEY</code> of the onebrain command. Whoever has it acts as ${agent.name}, so keep it as you keep a password.</p>`,
      };
    },
    async person(c, sent) {
      const agent = await setAgentPerson(c.ctx, c.caller, {
        agentId: String(sent.get('agent') ?? ''),
        personId: String(sent.get('person') ?? '') || null,
      });
      return {
        message: agent.person
          ? `${shownEmail(agent.person.email)} now looks after ${nameOf(agent)}`
          : `Nobody looks after ${nameOf(agent)} now`,
      };
    },
    async revoke(c, sent) {
      const { keys } = await load(c);
      const key = keys.find((one) => one.keyId === sent.get('key'));
      if (!key) throw new DomainError('not_found', 'That key is revoked already');
      await revokeKey(c.ctx, c.caller, { agentId: key.agent.id, keyId: key.keyId });
      return { message: `Revoked key ${key.keyId} of ${key.agent.displayName}` };
    },
    async resume(c, sent) {
      const { keys } = await load(c);
      const key = keys.find((one) => one.keyId === sent.get('key'));
      if (!key) throw new DomainError('not_found', 'That key is revoked');
      await resumeKey(c.ctx, c.caller, { agentId: key.agent.id, keyId: key.keyId });
      return { message: `Resumed key ${key.keyId} of ${key.agent.displayName}` };
    },
  },
};
