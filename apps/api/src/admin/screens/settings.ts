// Settings: one small form for each, so a save changes only what its button stands under, and an old
// page left open cannot switch back what another admin changed since.
import {
  createFolder,
  DomainError,
  findEndpoint,
  getCaptureConfig,
  getLearningState,
  getLoopSettings,
  getWorkspace,
  isRuleOn,
  type LoopSettings,
  type LoopSettingsInput,
  putLoopSettings,
  refusedEndpoint,
  updateWorkspace,
} from '@onebrain/domain';
import { html } from 'hono/html';
import { type AdminContext, type AdminScreen, form, type Html, notice } from '../page.ts';

const dollars = (cents: number) =>
  (cents / 100).toLocaleString('en-US', { style: 'currency', currency: 'USD' });

const PAUSED = {
  cap: 'Paused: the cap of this month is reached',
  endpoint: 'Paused: the model does not answer',
};

/** Which sessions a machine sends, as a person picks it. */
const SESSIONS = { person: 'Only those a person drove', all: 'Automated runs too' };

/** What a new memory shows while an access rule is on and nothing can settle who may see it. */
const ALONE =
  'every new memory in a shared folder shows only to the person it came from, or to who looks after the agent that saved it';

type Endpoint = LoopSettings['endpoints'][number];

const NOT_ALLOWED = 'not allowed on this server';
/** Why this server cannot call a model on its list, or nothing when it can. */
function trouble({ ctx }: AdminContext, one: Endpoint, { endpoint, hasKey }: LoopSettings) {
  const entry = findEndpoint(ctx.env, one.name);
  if (entry && refusedEndpoint(ctx.env, entry)) return NOT_ALLOWED;
  return one.hasServerKey || (hasKey && one.name === endpoint) ? '' : 'has no key';
}

/** What learning needs and does not have. */
function missing(c: AdminContext, now: LoopSettings): string[] {
  const works = now.endpoints.filter((one) => !trouble(c, one, now)).map((one) => one.name);
  const needs = now.monthlyCapCents === null ? ['a monthly cap: set one below'] : [];
  if (!(now.endpoint ? [now.endpoint] : now.defaultChain).some((name) => works.includes(name))) {
    const keyButNotAllowed = now.endpoints.some((one) => one.hasServerKey);
    needs.push(
      works.length > 0
        ? 'a model this server can call: pick another one below'
        : keyButNotAllowed
          ? 'a model this server may call: whoever runs it adds one to MODEL_ENDPOINTS, or allows OpenAI and Anthropic with MODEL_ALLOW_OPENAI_ANTHROPIC'
          : 'a model: whoever runs this server adds one, with its key, to MODEL_ENDPOINTS',
    );
  }
  return needs;
}

/**
 * Saves one setting of learning, unless learning would then be on without something it needs. That
 * is said here, as putLoopSettings, which has the last word, says it in the words of the API.
 */
async function save(
  c: AdminContext,
  change: Pick<LoopSettingsInput, 'enabled' | 'monthlyCapCents' | 'endpoint'>,
  refusal: string,
): Promise<void> {
  const now = await getLoopSettings(c.ctx, c.caller);
  const next = { ...now, ...change };
  // The team's own key goes with the model it is for.
  next.hasKey = now.hasKey && next.endpoint === now.endpoint;
  const needs = next.enabled ? missing(c, next) : [];
  if (needs.length > 0) {
    throw new DomainError('invalid_request', `${refusal} ${needs.join('; and ')}`);
  }
  await putLoopSettings(c.ctx, c.caller, change);
}

function models(c: AdminContext, now: LoopSettings) {
  const { endpoint, endpoints, defaultChain, hasKey } = now;
  const picked = String(c.refused?.form.get('model') ?? endpoint ?? '');
  // Never disabled while it is the one picked: a browser would leave it out, which picks the server's.
  const option = (value: string, text: string, closed = false) =>
    html`<option value="${value}" ${value === picked ? 'selected' : closed ? 'disabled' : ''}>${text}</option>`;
  const servers = defaultChain.join(', then ');
  const gone = endpoint !== null && !endpoints.some((one) => one.name === endpoint);
  return form(
    c,
    'model',
    html`<label for="model">Model</label>
<select id="model" name="model" aria-describedby="model-now model-hint">
${option('', 'Whatever the server picks')}
${gone ? option(endpoint, `${endpoint} (no longer on this server)`) : ''}
${endpoints.map((one) => {
  const why = trouble(c, one, now);
  return option(one.name, `${one.name} (${one.model})${why && ` - ${why}`}`, why === NOT_ALLOWED);
})}
</select>
<p id="model-now">${
      endpoint
        ? `Set now: ${endpoint}, picked here`
        : `Set now: whatever the server picks, which is ${servers || 'none yet'}`
    }</p>
<p class="hint" id="model-hint">It reads the team's sessions and picks out what to remember.${
      hasKey
        ? ` The team has a key of its own for ${endpoint}: picking another model removes that key.`
        : ''
    }</p>
<button>Save the model</button>`,
  );
}

/** A form of one text field and the sentence under it. */
function field(
  c: AdminContext,
  name: string,
  label: string,
  input: Html,
  hint: Html | string,
): Html {
  return form(
    c,
    name,
    html`<label for="${name}">${label}</label>
${input}
<p class="hint" id="${name}-hint">${hint}</p>
<button>Save the ${label.toLowerCase()}</button>`,
  );
}

export const settings: AdminScreen = {
  path: 'settings',
  title: 'Settings',
  async render(c) {
    const [workspace, loop, { paused, costCents, inFlightCents }, rule] = await Promise.all([
      getWorkspace(c.ctx, c.caller),
      getLoopSettings(c.ctx, c.caller),
      getLearningState(c.ctx, c.caller),
      isRuleOn(c.ctx, c.caller),
    ]);
    const sent = (name: string, now: string) => String(c.refused?.form.get(name) ?? now);
    const cap = loop.monthlyCapCents === null ? '' : (loop.monthlyCapCents / 100).toFixed(2);
    return html`${field(
      c,
      'name',
      'Team name',
      html`<input id="name" name="name" required maxlength="200" aria-describedby="name-hint" value="${sent('name', workspace.name)}">`,
      'People see it here and wherever they pick a team.',
    )}
<h2>Learning from sessions <span class="badge">${loop.enabled ? 'On' : 'Off'}</span></h2>
${paused ? html`<p>${PAUSED[paused]}</p>` : ''}
${form(
  c,
  'learning',
  html`<input type="hidden" name="learning" value="${loop.enabled ? 'off' : 'on'}">
<p class="hint">When it is on, a model reads new sessions and saves the facts, decisions and preferences in them; when it is off, only what agents save themselves is kept.</p>
${rule ? notice('note', loop.enabled ? `An access rule is on. Once learning is off, ${ALONE}, until you switch it on again.` : `An access rule is on and learning is off, so ${ALONE}.`) : ''}
<button>Switch learning ${loop.enabled ? 'off' : 'on'}</button>`,
)}
${field(
  c,
  'cap',
  'Monthly cap',
  html`<input id="cap" name="cap" type="number" required min="0" max="100000" step="0.01" inputmode="decimal" aria-describedby="cap-hint cap-spent" value="${sent('cap', cap)}">
<p id="cap-spent">${dollars(costCents)} spent this month${inFlightCents > 0 ? `, and about ${dollars(inFlightCents)} in work that still runs` : ''}</p>`,
  `In US dollars: learning stops for the rest of the month when it has cost this much, and search keeps working.${rule ? ` An access rule is on, so from then on ${ALONE}.` : ''}`,
)}
${models(c, loop)}
${field(
  c,
  'folder',
  'Folder for shared sessions',
  html`<input id="folder" name="folder" autocomplete="off" aria-describedby="folder-hint" value="${sent('folder', workspace.captureFolder ?? '')}">
<label><input type="checkbox" name="make" ${c.refused?.form.has('make') ? 'checked' : ''}> Make this folder if there is none yet</label>`,
  "Sessions go here, where everyone who can read the folder can read them; with no folder, or one that does not exist, each person's sessions stay private.",
)}
${field(
  c,
  'sessions',
  'Sessions to send',
  html`<select id="sessions" name="sessions" aria-describedby="sessions-hint">
${(['person', 'all'] as const).map(
  (value) =>
    html`<option value="${value}" ${value === sent('sessions', workspace.captureSessions ?? 'person') ? 'selected' : ''}>${SESSIONS[value]}</option>`,
)}
</select>`,
  "An automated run is one that a script or a schedule started, and sessions another program started through the Agent SDK, for example in the editor Zed, count as automated; if you send automated runs too, those of the last 30 days that are still on a machine go up as well; each person's machine follows a change here within about ten minutes.",
)}
${field(
  c,
  'quiet',
  'Quiet minutes',
  html`<input id="quiet" name="quiet" type="number" min="1" max="43200" step="1" inputmode="numeric" autocomplete="off" aria-describedby="quiet-hint" value="${sent('quiet', String(workspace.captureQuietMinutes ?? ''))}">`,
  'A session goes up once nothing was added to it for this long, or when it ends; empty means half a minute, so that it can be searched within two minutes.',
)}
<h2>Agent messages <span class="badge">${workspace.agentMessages ? 'On' : 'Off'}</span></h2>
${form(
  c,
  'messages',
  html`<input type="hidden" name="messages" value="${workspace.agentMessages ? 'off' : 'on'}">
<p class="hint">When it is on, the team's AI agents can write to each other, and the team reads along in the One Brain app, under Messages; afterwards each person has to run onebrain connect once on each machine.</p>
<button>Switch agent messages ${workspace.agentMessages ? 'off' : 'on'}</button>`,
)}`;
  },
  actions: {
    async name(c, sent) {
      const { name } = await updateWorkspace(c.ctx, c.caller, {
        name: String(sent.get('name') ?? ''),
      });
      return { message: `The team is now called ${name}` };
    },
    async learning(c, sent) {
      const enabled = sent.get('learning') === 'on';
      await save(c, { enabled }, 'Learning is still off. It needs');
      return { message: enabled ? 'Learning is on' : 'Learning is off' };
    },
    async messages(c, sent) {
      const { agentMessages } = await updateWorkspace(c.ctx, c.caller, {
        agentMessages: sent.get('messages') === 'on',
      });
      return { message: agentMessages ? 'Agent messages are on' : 'Agent messages are off' };
    },
    async cap(c, sent) {
      const [, whole, cents = ''] =
        /^(\d{1,6})(?:\.(\d{1,2}))?$/.exec(String(sent.get('cap') ?? '').trim()) ?? [];
      const monthlyCapCents = Number(whole) * 100 + Number(cents.padEnd(2, '0'));
      if (!whole || monthlyCapCents > 100_000_00) {
        throw new DomainError(
          'invalid_request',
          'Write the cap in dollars, from 0 to 100000, such as 25 or 12.50',
        );
      }
      await save(c, { monthlyCapCents }, 'The cap is as it was. Learning is on, and it needs');
      return { message: `The cap is now ${dollars(monthlyCapCents)} a month` };
    },
    async model(c, sent) {
      const endpoint = String(sent.get('model') ?? '') || null;
      await save(c, { endpoint }, 'The model is as it was. Learning is on, and it needs');
      return { message: endpoint ? `The model is now ${endpoint}` : 'The server picks the model' };
    },
    async folder(c, sent) {
      const { captureFolder } = await updateWorkspace(c.ctx, c.caller, {
        captureFolder: String(sent.get('folder') ?? '').trim() || null,
      });
      if (!captureFolder) return { message: "Each person's sessions now stay private" };
      // Where a session lands now: the setting may name a folder that nobody made yet.
      const landing = async () => (await getCaptureConfig(c.ctx, c.caller)).captureFolder;
      const before = await landing();
      if (before) return { message: `Shared sessions now go to ${before}` };
      const none = `Saved, but there is no folder ${captureFolder} yet: sessions stay private until there is one`;
      if (!sent.has('make')) {
        return {
          note: true,
          message: `${none}. To make it, tick the box under its name and save again`,
        };
      }
      // Refused where a file has that name, say: the setting is saved, and what `none` says holds.
      const refusal = await createFolder(c.ctx, c.caller, { path: captureFolder }).then(
        () => '',
        (error) => {
          if (!(error instanceof DomainError)) throw error;
          // A 404 is something there that this admin cannot see: no word of it.
          return error.code === 'not_found' ? '' : `. It could not be made: ${error.message}`;
        },
      );
      const made = await landing();
      return made
        ? { message: `Made the folder ${made}: shared sessions now go there` }
        : { note: true, message: `${none}${refusal}` };
    },
    async sessions(c, sent) {
      const captureSessions = sent.get('sessions') === 'all' ? 'all' : 'person';
      await updateWorkspace(c.ctx, c.caller, { captureSessions });
      return {
        message:
          captureSessions === 'all'
            ? 'Automated runs are now sent too'
            : 'Only sessions a person drove are now sent',
      };
    },
    async quiet(c, sent) {
      const given = String(sent.get('quiet') ?? '').trim();
      if (given !== '' && !/^\d{1,5}$/.test(given)) {
        throw new DomainError(
          'invalid_request',
          'Write the quiet minutes as a whole number from 1 to 43200, or leave it empty',
        );
      }
      const captureQuietMinutes = given === '' ? null : Number(given);
      await updateWorkspace(c.ctx, c.caller, { captureQuietMinutes });
      return {
        message:
          captureQuietMinutes === null
            ? 'A session now goes up after half a minute of quiet'
            : `A session now goes up after ${captureQuietMinutes} quiet ${captureQuietMinutes === 1 ? 'minute' : 'minutes'}`,
      };
    },
  },
};
