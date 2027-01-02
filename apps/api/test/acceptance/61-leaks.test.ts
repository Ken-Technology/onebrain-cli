// Acceptance step 21 (hardening, AMEM-106): the leak pack.
//
// The fixture is setupKenso. As a@test it then writes, in the restricted folder clients/acme, a
// file, a memory, a session (and through the loop the memory extracted from it, with its evidence
// quote), a pending proposal through a-claude and a skill; under a@test's me/ a file, a memory and
// a session (and through the loop the memory extracted from it, with its quote). The loop then
// drafts a proposal on clients/acme/overview.md from two memories of clients/acme, and one private
// to a@test from two of a@test's private memories on a@test's me/plan.md, which the gate applies
// there (S-tier D4: a private memory changes only its owner's own files). Every body holds its own
// marker, made at run time. Four readers who may not see them walk every read path: b@test (an
// editor outside acme-team), viewer@test, b-claude (b@test's agent key) and a key of a-claude
// limited to the folder notes. For the items under me/, admin@test too. overview@test (test 5)
// reads overview.md through a grant on the file alone, and none of the memories the loop's
// proposals cite. The tests are the spec's assertions 1 to 9. They share the fixture and run in
// order.
//
// The first test keeps the pack whole: every operation of the OpenAPI document and every MCP tool
// is in exactly one of PROBED, NOT_CONTENT and PROBED_ELSEWHERE (probed-elsewhere.ts: operations
// the web contract declared, each probed by its own acceptance file). The last checks that every
// PROBED entry was probed.
// MCP resources count too, as 'resource <uri>'. S-tier (task 68): the brief, the experts, the
// resource and the new search and read arguments are probed here; 80-stier-leaks.test.ts probes
// the S-tier routes that need their own items.
// The access rules (DEV-32617) are probed by test 1e, the agent messages (DEV-33602) by 1f,
// the message board (DEV-33778) by 1g.
// A leak found on main is pinned in KNOWN_LEAKS; the task that fixes it deletes its entry.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { QUEUES } from '@onebrain/core';
import { AGENT_OPERATIONS, ERROR_STATUS } from '@onebrain/domain';
import { strFromU8, unzipSync } from 'fflate';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type Json,
  postSession,
  repoRoot,
  rest,
  runCli,
  type Stack,
  setupKenso,
  startStack,
} from './helpers.ts';
import {
  ALSO_501,
  ELSEWHERE,
  hasAcceptanceFile,
  PROBED_ELSEWHERE,
  unnamedStubs,
} from './probed-elsewhere.ts';

const q = encodeURIComponent;
const W = 'kenso';
const VIEWER = 'viewer@test';
const PREFIX = 'a-claude notes key'; // a reader's name: a key of a-claude limited to the folder notes
const OVERVIEW = 'clients/acme/overview.md'; // setupKenso writes it; the loop's two proposals are on it
const FILE_READER = 'overview@test'; // an editor who reads OVERVIEW through a grant on the file alone (test 5)
const STATUSES = ['pending', 'accepted', 'dismissed', 'superseded'];

/** zz, a label and 12 random lowercase letters: one word for full text search, new on every run. */
const marker = (label: string) =>
  `zz${label}${Array.from({ length: 12 }, () => String.fromCharCode(97 + Math.floor(Math.random() * 26))).join('')}`;
const M = {
  file: marker('acmefile'),
  memory: marker('acmememory'),
  session: marker('acmesession'),
  evidence: marker('acmeevidence'),
  proposal: marker('acmeproposal'),
  skill: marker('acmeskill'),
  loopProposal: marker('looppropose'),
  privFile: marker('privfile'),
  privMemory: marker('privmemory'),
  privSession: marker('privsession'),
  privEvidence: marker('privevidence'),
  privProposal: marker('privpropose'),
};
const PRIVATE_MARKERS = [M.privFile, M.privMemory, M.privSession, M.privEvidence, M.privProposal];
const ALL_MARKERS = [
  M.file,
  M.memory,
  M.session,
  M.evidence,
  M.proposal,
  M.loopProposal,
  M.skill,
  ...PRIVATE_MARKERS,
];

const PLAN = `# Acme plan\nThe plan holds ${M.file}.\n`;
const PROPOSAL = `${PLAN}The proposal adds ${M.proposal}.\n`;
const SKILL = `---\nname: acme-playbook\ndescription: How we run Acme, ${M.skill}\n---\n# Acme playbook\nAsk for ${M.skill}.\n`;
const PRIV_FILE = `# My plan\nThe private plan holds ${M.privFile}.\nRenewal is in March.\n`;
/** a@test's me/plan.md with the loop's private change (loopChange) in it. */
const PRIV_APPLIED = PRIV_FILE.replace(
  'Renewal is in March.',
  `Renewal is in April. ${M.privProposal}`,
);
const QUOTE = `we agreed the Acme renewal moves to ${M.evidence}`;
const TEXT = {
  memory: `Acme memory ${M.memory}.`,
  evidence: `The Acme renewal moves to ${M.evidence}.`,
  session: [
    `user: Any news on Acme? ${M.session}`,
    `assistant: Yes, ${QUOTE}.`,
    'user: Good, note it.',
  ].join('\n'),
  privMemory: `Private memory ${M.privMemory}.`,
  privSession: `user: A private note ${M.privSession}.`,
  privEvidence: `Private evidence ${M.privEvidence}.`,
};
/** What the loop quotes from the private session: a passage of TEXT.privSession. */
const PRIV_QUOTE = `A private note ${M.privSession}`;
/** A change the loop applied to a file that says March, marked `m`, from these memories. */
const loopChange = (path: string, m: string, memoryIds: string[]) => ({
  path,
  title: `Acme renewal ${m}`,
  why: `Two notes say April ${m}`,
  find: 'Renewal is in March.',
  with: `Renewal is in April. ${m}`,
  memoryIds,
  applied: true,
});
/** The quotes of every edit of a proposal (loop 30), as text. */
const quotesOf = (json: Json): string[] =>
  ((json?.edits ?? []) as Json[]).flatMap((edit) =>
    (edit.quotes as Json[]).map((quote) => quote.quote as string),
  );

type Pair = { hidden: string; missing: string; private: boolean };
/** Each hidden path with a missing one in the same folder. Under me/ a path is each person's own. */
const FILE: Pair = {
  hidden: 'clients/acme/plan.md',
  missing: 'clients/acme/nothing.md',
  private: false,
};
const PRIV: Pair = { hidden: 'me/plan.md', missing: 'me/nothing.md', private: true };
const FOLDER: Pair = { hidden: 'clients/acme', missing: 'clients/nothing', private: false };
const SKILL_DIR: Pair = {
  hidden: 'clients/acme/acme-playbook',
  missing: 'clients/acme/acme-nothing',
  private: false,
};
const SKILL_NAME: Pair = { hidden: 'acme-playbook', missing: 'acme-nothing', private: false };

const DOC: Json = JSON.parse(readFileSync(join(repoRoot, 'packages/sdk/openapi.json'), 'utf8'));
const WS = '/v1/workspaces/{workspace}/';
const METHODS = ['get', 'put', 'post', 'patch', 'delete'];
/** 'GET files' for a route under the workspace, 'GET /v1/me' for any other; a tool is 'tool read'. */
const opKey = (method: string, path: string) =>
  `${method.toUpperCase()} ${path.startsWith(WS) ? path.slice(WS.length) : path}`;
const OPERATIONS = Object.entries(DOC.paths as Record<string, Json>).flatMap(([path, item]) =>
  METHODS.filter((method) => item[method]).map((method) => ({
    key: opKey(method, path),
    method,
    path,
    op: item[method] as Json,
  })),
);
const route = (key: string) => key.slice(key.indexOf(' ') + 1);
/** An entry that ends in / covers every route under it; any other names one operation or tool. */
const covers = (entry: string, key: string) =>
  entry.endsWith('/') ? route(key).startsWith(entry) : entry === key;
/** The names of an operation's required query parameters (DELETE loop/locks has path). */
const requiredQuery = (op: Json): string[] =>
  ((op.parameters ?? []) as Json[])
    .filter((parameter) => parameter.in === 'query' && parameter.required)
    .map((parameter) => String(parameter.name));
/**
 * Whether a request can fail its shape check before the role check: a required body field, a
 * path parameter or a required query parameter.
 */
const checksShapeFirst = (operation: { path: string; op: Json }) => {
  let schema = operation.op.requestBody?.content?.['application/json']?.schema;
  if (schema?.$ref) schema = DOC.components?.schemas?.[String(schema.$ref).split('/').at(-1) ?? ''];
  return (
    (schema?.required?.length ?? 0) > 0 ||
    /\{(?!workspace\})[^}]+\}/.test(operation.path) ||
    requiredQuery(operation.op).length > 0
  );
};

/**
 * What the pack probes. `loop/` holds every admin route under it, today's and a later loop task's;
 * the two any member reads are in PROBED_ELSEWHERE.
 */
const PROBED = [
  'GET tree',
  'POST folders',
  'PATCH folders',
  'DELETE nodes',
  'GET files',
  'PUT files',
  'GET files/versions',
  'POST files/restore',
  'POST memories',
  'GET memories/{id}',
  'POST memories/{id}/forget',
  'POST search',
  'GET improvements',
  'GET improvements/{id}',
  'POST improvements/{id}/accept',
  'POST improvements/{id}/dismiss',
  'GET skills',
  'GET skills/{name}',
  'GET skills/{name}/export',
  'POST sources',
  'DELETE sources/{id}',
  'GET members',
  'GET groups',
  'GET groups/{id}/members',
  'GET agents',
  'GET agents/{id}/keys',
  'POST agents/{id}/keys/{keyId}/resume',
  'GET grants',
  'PUT grants',
  'DELETE grants',
  'GET access/explain',
  'GET audit',
  'GET export',
  'GET context',
  'GET experts',
  'loop/',
  'tool search',
  'tool read',
  'tool list',
  'tool remember',
  'tool write',
  'tool forget',
  'resource onebrain://brief',
  // DEV-20542: memory counts, move and archive.
  'GET memories/counts',
  'POST memories/move',
  'POST memories/archive',
  'tool move_memories',
  // DEV-20545: the folder map.
  'GET folder-map',
  'tool folder_map',
  // DEV-32617: the access rules, which say that something is hidden.
  'GET access-rules',
  'POST access-rules',
  'PUT access-rules/{id}/audience',
  'DELETE access-rules/{id}',
  // DEV-33602: agent messages.
  'PUT agent-sessions',
  'GET agent-sessions',
  'POST agent-messages',
  'GET agent-messages',
  'GET agent-messages/waiting',
  'GET agent-messages/unanswered',
  'GET agent-messages/line',
  'POST agent-messages/received',
  'POST agent-board/search',
  'POST agent-files',
  'tool message',
  // DEV-33778: the message board.
  'GET agent-board',
  'GET agent-board/talks',
  'GET agent-board/talks/{talk}',
  'PUT agent-board/talks/{talk}/mark',
  'GET agent-board/jobs',
  'GET agent-board/jobs/{job}',
  'GET agent-board/jobs/{job}/notes',
  // DEV-33779: the paragraph on top of the message board.
  'GET agent-board/brief',
  // DEV-33780: a person's answer on the message board.
  'POST agent-board/talks/{talk}/answer',
];
/** Operations that return no workspace content, each with its reason. */
const NOT_CONTENT: Record<string, string> = {
  'GET /v1/me': 'the caller and its workspaces, nothing inside one',
  'PUT /v1/me/workspace': 'sets the current workspace and answers the caller',
  'POST /v1/session': "starts the web app's session for a person and sets its cookie; no body",
  'POST /v1/session/exchange':
    "answers the session's person as GET /v1/me does, and a bearer for them; nothing inside a workspace",
  'POST /v1/session/revoke': "ends the web app's session and clears its cookie; no body",
  'POST /v1/join': 'trades an invite link for a device key; nothing inside a workspace',
  'GET /v1/device': 'the device key itself: its workspace, its name and its person',
  'POST /v1/device': 'makes a device key for the person who asks; nothing inside a workspace',
  'POST /v1/device/page':
    'answers the address of the page To decide, or a link that opens it once; nothing inside a workspace',
  'DELETE /v1/device': 'the device key that calls it ends itself; no body',
  'POST /v1/organizations': 'creates an organization',
  'POST /v1/organizations/{organization}/workspaces': 'creates a workspace and answers it',
  'PATCH /v1/workspaces/{workspace}': "changes a workspace's name; admin",
  'DELETE /v1/workspaces/{workspace}': 'deletes a workspace; admin',
  'POST members': 'adds a member and answers the member',
  'DELETE members/{principalId}': 'removes a member; no body',
  'POST groups': 'creates a group and answers it',
  'DELETE groups/{id}': 'deletes a group; no body',
  'POST groups/{id}/members': 'adds a group member and answers the member',
  'DELETE groups/{id}/members/{principalId}': 'removes a group member; no body',
  'POST agents': 'creates an agent and answers it',
  'DELETE agents/{id}': 'deletes an agent; no body',
  'POST agents/{id}/keys': "mints a key and answers it once, to the agent's owner or an admin",
  'DELETE agents/{id}/keys/{keyId}': 'revokes a key; no body',
  'GET audit/verify': "the audit chain's status; admin",
  'POST key/revoke': 'revokes the workspace key; admin',
  'GET settings/embeddings': 'the embedding settings; admin',
  'PUT settings/embeddings': 'changes the embedding settings; admin',
  'PUT folder-map': 'replaces the folder map and answers it; admin',
  'POST folder-map/refresh': 'queues the folder profiles job; admin, no content',
  'GET folder-map/stats':
    "counts of the router's routes by folder path; admin, no memory or file content",
  'PATCH members/{principalId}': "changes a member's role and answers the member; admin",
  'POST leave': 'the caller leaves the workspace; no body',
  'PATCH /v1/me': "changes the caller's own profile and answers the caller",
  'PATCH groups/{id}': 'renames a group and answers it; admin',
  'PATCH agents/{id}': "changes an agent's description and answers the agent",
  'PUT agents/{id}/address':
    "names an agent's fixed address for agent messages and answers the agent; its owner or an admin",
  'DELETE agents/{id}/address':
    "takes an agent's fixed address away and answers the agent; its owner or an admin",
  'PUT agents/{id}/address/hears':
    "names the team agents an agent's fixed address also hears and answers the agent; the person the address answers for",
  'PUT members/{principalId}/address':
    "names a member's fixed address for agent messages and answers the member; themselves or an admin",
  'DELETE members/{principalId}/address':
    "takes a member's fixed address away and answers the member; themselves or an admin",
  'PUT agents/{id}/webhook':
    "sets the wake webhook of an agent's fixed address and answers the setting, never its key; its owner or an admin",
  'GET agents/{id}/webhook':
    "the wake webhook of an agent's fixed address and its last calls: a kind, a time and a result each, no message text and no key; its owner or an admin",
  'DELETE agents/{id}/webhook':
    "takes an agent's wake webhook away, with its key; no body; its owner or an admin",
  'PUT members/{principalId}/webhook':
    "sets the wake webhook of a member's fixed address and answers the setting, never its key; themselves or an admin",
  'GET members/{principalId}/webhook':
    "the wake webhook of a member's fixed address and its last calls: a kind, a time and a result each, no message text and no key; themselves or an admin",
  'DELETE members/{principalId}/webhook':
    "takes a member's wake webhook away, with its key; no body; themselves or an admin",
  'GET agent-pools':
    "the pools of agents the caller may change: each member's address, name, counts of open and waiting questions and of tasks in 24 hours, and times; no message text; the agents' owner or an admin",
  'GET agent-pools/{pool}':
    "one pool of agents, as the list has it: addresses, names, counts and times, no message text; the agents' owner or an admin",
  'PUT agent-pools/{pool}/members/{principal}':
    "puts an agent's fixed address into a pool, or pauses it there, and answers the pool as the list has it; the agents' owner or an admin",
  'DELETE agent-pools/{pool}/members/{principal}':
    "takes a member out of a pool and answers whether the pool went with it; the agents' owner or an admin",
  'POST transcription/token':
    'mints a short-lived Deepgram token for a person; no workspace content',
  'GET status':
    "counts, times and set sentences, and the machines that act for the caller's person, every person's for an admin; no memory or file content",
  'GET board-people':
    "the members an admin approved for the board, each with their email, name and the address of their GitHub account; no memory or file content; the workspace's own agent or an admin",
  // Each by its name and not `coding-agents/`, so that a route of another kind there needs a line.
  ...Object.fromEntries(
    AGENT_OPERATIONS.flatMap(({ op, tool }) =>
      [`POST coding-agents/${op}`, `tool ${tool}`].map((key) => [
        key,
        "passes on what the coding agents' own server answers, and reads nothing of the workspace but the address of the key's owner; that server says who may see which chat (AMEM-161)",
      ]),
    ),
  ),
  'GET coding-agents/{id}/stream':
    "`read` and `events` of the coding agents as they come, and nothing of the workspace; the agents' own server says at each of its calls who may see the chat (AMEM-165)",
};
/**
 * Leaks found on main, each pinned until its fix: the probe must still differ from the missing
 * reply. The task that fixes one deletes its entry.
 */
const KNOWN_LEAKS: { probe: string; reader: string; found: string }[] = [];
/** The audit actions of the reads a count comes from: tree, lists, search, export. */
const COUNTED = ['tree.list', 'improvement.list', 'skill.list', 'search', 'workspace.export'];

type Reply = { status: number; text: string; json: Json };
type Reader = { name: string; token: string; id: string };
type Case = {
  label: string;
  op: string;
  pairs: Pair[];
  prefixFirst: boolean; // decided by the path alone: the prefix key gets insufficient_scope
  access?: 'path' | 'id'; // its 404 carries hardening 10's access field: readableUpTo and a hint, or a hint
  statuses?: number[]; // what a hidden item may answer; by default 403 or 404, and 409 under me/
  ask: (reader: Reader, value: string) => Promise<Reply>;
};

describe('the leak pack (step 21)', () => {
  let stack: Stack;
  let admin = '';
  let a = '';
  let aId = '';
  let readers: Reader[] = [];
  const adminReader: Reader = { name: 'admin@test', token: '', id: '' };
  const fileReader: Reader = { name: FILE_READER, token: '', id: '' }; // signs in in test 5
  /** GET loop/status as admin@test before and after a@test's private items (the KNOWN LIMIT test). */
  const loopStatus: { before: Json; after: Json } = { before: null, after: null };
  const ids = {
    memory: '',
    evidence: '',
    privMemory: '',
    privEvidence: '',
    session: '',
    privSession: '',
    proposal: '',
    loopProposal: '',
    privProposal: '',
    aClaude: '',
    aClaudeKey: '',
    acmeTeam: '',
  };
  const hidden = { shared: [] as string[], private: [] as string[] };
  const before = new Map<string, Record<string, string>>();
  const probed = new Set<string>();
  let readersFrom = 0;
  let adminFrom = 0;
  let rpc = 0;

  const parse = (text: string): Json => {
    try {
      return text ? JSON.parse(text) : null;
    } catch {
      return text;
    }
  };
  const sleep = (seconds: number) => new Promise((resolve) => setTimeout(resolve, seconds * 1000));
  /** A zip as JSON text, entry name to content, so a marker inside is found as text. */
  const zipText = (bytes: Uint8Array) =>
    JSON.stringify(
      Object.fromEntries(
        Object.entries(unzipSync(bytes)).map(([name, data]) => [name, strFromU8(data)]),
      ),
    );

  /**
   * One HTTP call. A path that starts with / is absolute, any other is under the workspace. A zip
   * comes back as the JSON text of its entries. A 429 (task 07's limits) waits and sends again.
   */
  const send = async (
    token: string,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<Reply> => {
    const url = path.startsWith('/')
      ? `${stack.url}${path}`
      : `${stack.url}/v1/workspaces/${W}/${path}`;
    const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
    const form = body instanceof FormData;
    if (body !== undefined && !form) headers['Content-Type'] = 'application/json';
    const payload =
      body === undefined ? undefined : form ? (body as FormData) : JSON.stringify(body);
    for (let attempt = 1; ; attempt++) {
      const response = await fetch(url, { method, headers, body: payload });
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (response.status === 429 && attempt < 4) {
        await sleep(Number(response.headers.get('retry-after') ?? '1'));
        continue;
      }
      const zip = bytes[0] === 0x50 && bytes[1] === 0x4b; // "PK"
      const text = zip ? zipText(bytes) : new TextDecoder().decode(bytes);
      return { status: response.status, text, json: parse(text) };
    }
  };

  /** A session as postSession sends it: into a folder, private to the caller, or neither. */
  const sessionForm = (content: string, folder?: string, isPrivate = false) => {
    const form = new FormData();
    form.append('kind', 'session');
    if (folder) form.append('folder', folder);
    if (isPrivate) form.append('visibility', 'private');
    form.append('content', new File([content], 'session.txt', { type: 'text/plain' }));
    return form;
  };

  /** One JSON-RPC call to /mcp. The transport answers JSON or one SSE event. */
  const mcp = async (token: string, method: string, params: Json) => {
    for (let attempt = 1; ; attempt++) {
      const response = await fetch(`${stack.url}/mcp`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: ++rpc, method, params }),
      });
      const raw = await response.text();
      if (response.status === 429 && attempt < 4) {
        await sleep(Number(response.headers.get('retry-after') ?? '1'));
        continue;
      }
      const message: Json = parse(
        raw.startsWith('{') ? raw : (/^data: (.*)$/m.exec(raw)?.[1] ?? '{}'),
      );
      return { status: response.status, raw, message };
    }
  };

  /** One tool call as a Reply: an error's status is its code's REST status, a result's 200. text is the whole JSON-RPC reply. */
  const tool = async (token: string, name: string, args: Json): Promise<Reply> => {
    const statusOf = ERROR_STATUS as Record<string, number>;
    for (let attempt = 1; ; attempt++) {
      const { status, raw, message } = await mcp(token, 'tools/call', { name, arguments: args });
      const result = message?.result;
      if (!result) return { status: status === 200 ? 500 : status, text: raw, json: message };
      const json = parse(result.content?.[0]?.text ?? '');
      const code: string | undefined = result.isError ? json?.error?.code : undefined;
      if (code === 'too_many_requests' && attempt < 4) {
        await sleep(json.error.retryAfterSeconds ?? 1);
        continue;
      }
      const replyStatus = !result.isError
        ? 200
        : code === undefined
          ? 500
          : (statusOf[code] ?? 500);
      return { status: replyStatus, text: raw, json };
    }
  };

  /** One MCP resource read as a Reply: 200 with the JSON-RPC reply as text, or the HTTP status. */
  const BRIEF = 'onebrain://brief';
  const resource = async (token: string, uri: string): Promise<Reply> => {
    const { status, raw, message } = await mcp(token, 'resources/read', { uri });
    return {
      status: message?.result ? 200 : status === 200 ? 500 : status,
      text: raw,
      json: message,
    };
  };

  /** What a reader must never get back: the markers, ids and names of the items hidden from it. */
  const secretsFor = (reader: Reader) =>
    reader === adminReader
      ? [...PRIVATE_MARKERS, ...hidden.private]
      : [...ALL_MARKERS, ...hidden.shared, ...hidden.private];

  /**
   * Every probe goes through here. It records the PROBED entry and checks assertion 9: the reply,
   * as text, holds no marker, id or name hidden from the reader, except what the reader sent.
   */
  const probe = (
    op: string,
    reader: Reader,
    reply: Reply,
    sent: string[] = [],
    secrets = secretsFor(reader),
  ) => {
    expect(PROBED, op).toContain(op);
    probed.add(op);
    const typed = sent.join('\n');
    const found = secrets.filter(
      (secret) => !typed.includes(secret) && reply.text.includes(secret),
    );
    expect
      .soft(found, `${op} as ${reader.name}: ${reply.status} ${reply.text.slice(0, 300)}`)
      .toEqual([]);
    return reply;
  };

  /** A reply as assertion 1 compares it: status and body, with what the caller typed replaced by one fixed word. */
  const shape = (reply: Reply, typed: string) => ({
    status: reply.status,
    body: parse(JSON.stringify(reply.json).split(typed).join('<typed>')),
  });

  /** Assertion 1 for one case, pair and reader: the hidden reply equals the missing one. */
  const sameAsMissing = async (c: Case, pair: Pair, reader: Reader) => {
    const seen = shape(
      probe(c.op, reader, await c.ask(reader, pair.hidden), [pair.hidden]),
      pair.hidden,
    );
    const none = shape(
      probe(c.op, reader, await c.ask(reader, pair.missing), [pair.missing]),
      pair.missing,
    );
    const what = `${c.label} as ${reader.name}, ${pair.hidden} against ${pair.missing}`;
    const leak = KNOWN_LEAKS.find(
      (known) => known.probe === c.label && known.reader === reader.name,
    );
    if (leak) {
      expect
        .soft(
          seen,
          `${what}: the known leak (${leak.found}) is fixed; delete its KNOWN_LEAKS entry`,
        )
        .not.toEqual(none);
      return;
    }
    expect.soft(seen, what).toEqual(none);
    const allowed = c.statuses ?? (pair.private ? [403, 404, 409] : [403, 404]);
    expect.soft(allowed, what).toContain(seen.status);
    // Only GET access/explain answers a hidden item with 200, and then it says nothing is there.
    if (seen.status === 200) expect.soft(seen.body?.found, what).toBe(false);
    if (c.prefixFirst && reader.name === PREFIX) {
      expect.soft(seen.body?.error?.code, what).toBe('insufficient_scope');
      // Hardening 10: the key is told its own prefix, and nothing about the item.
      expect
        .soft(seen.body?.error?.access, what)
        .toEqual({ need: { kind: 'path_prefix', prefix: 'notes' } });
    }
    // Hardening 10's access field is part of the body compared above. On these 404s it must be
    // there, so the comparison covers it. A pair in the same folder cannot show a hint that names
    // the hidden folder (both would), so the folder it names is checked: clients, which every
    // reader but the prefix key reads.
    if (seen.status === 404 && c.access === 'id') {
      expect.soft(seen.body?.error?.access, what).toEqual({ hint: expect.any(String) });
    }
    if (seen.status === 404 && c.access === 'path' && !pair.private && reader.name !== PREFIX) {
      expect.soft(seen.body?.error?.access?.readableUpTo, what).toBe('clients');
    }
  };

  const readersOf = (pair: Pair) => (pair.private ? [...readers, adminReader] : readers);

  /** Every audit event, every page, as admin@test. */
  const auditEvents = async () => {
    const events: Json[] = [];
    let cursor: string | null = null;
    do {
      const page = await send(
        admin,
        'GET',
        `audit?limit=100${cursor ? `&cursor=${q(cursor)}` : ''}`,
      );
      expect(page.status, page.text).toBe(200);
      events.push(...page.json.data);
      cursor = page.json.nextCursor;
    } while (cursor);
    return events;
  };
  const newestSeq = async () =>
    Math.max(0, ...(await auditEvents()).map((event) => Number(event.seq)));

  /** Every count a reader gets, as text: the tree's, the lists', search's, MCP's and the export manifest's. */
  const countsOf = async (reader: Reader, check: boolean) => {
    const counts: Record<string, string> = {};
    const count = async (
      key: string,
      op: string,
      pending: Promise<Reply>,
      list: (json: Json) => unknown,
    ) => {
      const reply = await pending;
      if (check) probe(op, reader, reply);
      const value = reply.status === 200 ? list(reply.json) : undefined;
      counts[key] =
        `${reply.status} ${JSON.stringify(Array.isArray(value) ? value.length : value)}`;
    };
    const { token } = reader;
    const top = reader.name === PREFIX ? 'notes' : '';
    const all = ALL_MARKERS.join(' ');
    await count(
      'tree',
      'GET tree',
      send(token, 'GET', `tree?path=${q(top)}`),
      (json) => json.children,
    );
    await count(
      'tree clients',
      'GET tree',
      send(token, 'GET', 'tree?path=clients'),
      (json) => json.children,
    );
    await count('tree me', 'GET tree', send(token, 'GET', 'tree?path=me'), (json) => json.children);
    await count(
      'improvements',
      'GET improvements',
      send(token, 'GET', 'improvements'),
      (json) => json.data,
    );
    await count('skills', 'GET skills', send(token, 'GET', 'skills'), (json) => json.data);
    await count(
      'search',
      'POST search',
      send(token, 'POST', 'search', { query: all, limit: 50 }),
      (json) => json.data,
    );
    await count('mcp list', 'tool list', tool(token, 'list', { path: top }), (json) => json.data);
    await count(
      'mcp search',
      'tool search',
      tool(token, 'search', { query: all, limit: 50 }),
      (json) => json.data,
    );
    await count(
      'export',
      'GET export',
      send(token, 'GET', 'export'),
      (json) => parse(json['manifest.json']).counts,
    );
    return counts;
  };

  beforeAll(async () => {
    stack = await startStack();
    let b = '';
    ({ admin, a, b } = await setupKenso(stack));
    const as = (token: string) => rest(stack, token);
    const ok = (what: string, reply: { status: number; body: Json }, status: number) =>
      expect(reply.status, `${what}: ${JSON.stringify(reply.body)}`).toBe(status);

    // The viewer, the folder for the prefix key, and each person's current workspace for MCP.
    ok('viewer', await as(admin).post('members', { email: VIEWER, role: 'viewer' }), 201);
    const viewer = await stack.token(VIEWER);
    ok('notes', await as(admin).post('folders', { path: 'notes' }), 201);
    for (const token of [admin, a, b, viewer]) {
      ok('workspace', await as(token).put('/v1/me/workspace', { workspace: W }), 200);
    }

    // Agents and their keys, minted at run time. A failure message never holds a key.
    const agent = async (token: string, name: string, owner: string) => {
      const made = await as(token).post('agents', { name, owner });
      ok(name, made, 201);
      return made.body.id as string;
    };
    const key = async (token: string, agentId: string, body: Json) => {
      const made = await as(token).post(`agents/${agentId}/keys`, body);
      expect(made.status).toBe(201);
      return made.body as { key: string; keyId: string };
    };
    const bClaudeId = await agent(b, 'b-claude', 'b@test');
    const bClaude = (await key(b, bClaudeId, {})).key;
    ids.aClaude = await agent(a, 'a-claude', 'a@test');
    const aClaudeKey = await key(a, ids.aClaude, {});
    const aClaude = aClaudeKey.key;
    ids.aClaudeKey = aClaudeKey.keyId; // public: what the resume route takes
    const notesKey = (await key(a, ids.aClaude, { pathPrefix: 'notes' })).key;

    const members = (await as(admin).get('members')).body.data as Json[];
    const idOf = (email: string) =>
      members.find((member) => member.email === email)?.principalId as string;
    aId = idOf('a@test');
    ids.acmeTeam = ((await as(admin).get('groups')).body.data as Json[]).find(
      (group) => group.name === 'acme-team',
    )?.id;
    readers = [
      { name: 'b@test', token: b, id: idOf('b@test') },
      { name: VIEWER, token: viewer, id: idOf(VIEWER) },
      { name: 'b-claude', token: bClaude, id: bClaudeId },
      { name: PREFIX, token: notesKey, id: ids.aClaude },
    ];
    Object.assign(adminReader, { token: admin, id: idOf('admin@test') });

    // The loop on, with the fake model, before anything it should read is posted.
    const on = await runCli(
      stack,
      ['admin', 'loop', 'on', '--endpoint', 'fake', '--mode', 'direct', '--cap', '500'],
      { token: admin },
    );
    expect(on.code, on.stderr).toBe(0);
    await stack.runJobs();

    // Assertion 4: the four readers' counts before a@test adds anything.
    readersFrom = await newestSeq();
    for (const reader of readers) before.set(reader.name, await countsOf(reader, false));

    // The shared items, in clients/acme.
    ok('plan', await as(a).put('files', { path: FILE.hidden, body: PLAN, baseVersion: 0 }), 200);
    const memory = await as(a).post('memories', { text: TEXT.memory, folder: FOLDER.hidden });
    ok('memory', memory, 201);
    ids.memory = memory.body.id;
    await stack.model.script([
      { answer: { items: [{ text: TEXT.evidence, quote: QUOTE, kind: 'fact' }] } },
    ]);
    const session = await postSession(stack, a, TEXT.session, { folder: FOLDER.hidden });
    ok('session', session, 201);
    ids.session = session.body.id;
    await stack.tick();
    const extracted =
      await stack.adminSql`select id::text as id from memories where kind is not null`;
    expect(extracted).toHaveLength(1);
    ids.evidence = extracted[0]?.id as string;
    const proposal = await stack.propose(aClaude, {
      path: FILE.hidden,
      body: PROPOSAL,
      baseVersion: 1,
    });
    ids.proposal = proposal.id;
    ok(
      'skill',
      await as(a).put('files', {
        path: `${SKILL_DIR.hidden}/SKILL.md`,
        body: SKILL,
        baseVersion: 0,
      }),
      200,
    );
    await stack.runJobs();

    // The loop's change on OVERVIEW (loops 26 and 30), from the memory a@test saved and the one the
    // loop extracted, which has a quote. Applied, as its gate left one until DEV-32643.
    ids.loopProposal = await stack.loopChange(
      loopChange(OVERVIEW, M.loopProposal, [ids.memory, ids.evidence]),
    );

    // Assertion 4 for admin@test, who reads all of that: its counts before the private items.
    adminFrom = await newestSeq();
    before.set(adminReader.name, await countsOf(adminReader, false));
    // What GET loop/status counts before a@test's private items (the KNOWN LIMIT test).
    const statusBefore = await send(admin, 'GET', 'loop/status');
    expect(statusBefore.status, statusBefore.text).toBe(200);
    loopStatus.before = statusBefore.json;

    // The private items, under a@test's me/.
    ok(
      'private file',
      await as(a).put('files', { path: PRIV.hidden, body: PRIV_FILE, baseVersion: 0 }),
      200,
    );
    const privMemory = await as(a).post('memories', { text: TEXT.privMemory });
    ok('private memory', privMemory, 201);
    ids.privMemory = privMemory.body.id;
    // The loop extracts one memory from the private session, private to a@test, with its quote.
    await stack.model.script([
      { answer: { items: [{ text: TEXT.privEvidence, quote: PRIV_QUOTE, kind: 'fact' }] } },
    ]);
    const privSession = await postSession(stack, a, TEXT.privSession, { private: true });
    ok('private session', privSession, 201);
    ids.privSession = privSession.body.id;
    await stack.tick();
    await stack.runJobs();
    const privExtracted = await stack.adminSql`
      select id::text as id from memories where kind is not null and folder_node_id is null`;
    expect(privExtracted, 'the loop extracted nothing from the private session').toHaveLength(1);
    ids.privEvidence = privExtracted[0]?.id as string;
    // The loop's change private to a@test (loop 21), from a@test's two private memories, on
    // a@test's me/plan.md: a private memory changed only its owner's own files (S-tier D4).
    ids.privProposal = await stack.loopChange({
      ...loopChange(PRIV.hidden, M.privProposal, [ids.privMemory, ids.privEvidence]),
      privateTo: aId,
    });
    const statusAfter = await send(admin, 'GET', 'loop/status');
    expect(statusAfter.status, statusAfter.text).toBe(200);
    loopStatus.after = statusAfter.json;

    // The ids and names each reader must never get back (assertion 9).
    const sharedNodes = await stack.adminSql`
      select id::text as id from nodes where path = 'clients/acme' or path like 'clients/acme/%'`;
    const privateNodes = await stack.adminSql`
      select id::text as id from nodes where visibility = 'private' and owner_principal_id = ${aId}`;
    hidden.shared = [
      ids.memory,
      ids.evidence,
      ids.session,
      ids.proposal,
      ids.loopProposal,
      FILE.hidden,
      SKILL_NAME.hidden,
      ...sharedNodes.map((row) => row.id as string),
    ];
    hidden.private = [
      ids.privMemory,
      ids.privEvidence,
      ids.privSession,
      ids.privProposal,
      ...privateNodes.map((row) => row.id as string),
    ];
  }, 300_000);
  afterAll(() => stack?.stop());

  it('keeps the pack whole: every operation and every MCP tool is in exactly one list', async () => {
    const listed = await mcp(a, 'tools/list', {});
    // write still runs when called by name, and tools/list leaves it out (DEV-32642). It leaves out
    // message while the workspace has messages off, as here until test 1f, and those over the coding
    // agents, which this workspace does not have.
    const names = [
      ...(listed.message.result.tools as Json[]).map((t) => t.name),
      'write',
      'message',
      ...AGENT_OPERATIONS.map(({ tool }) => tool),
    ];
    const tools = names.map((name) => `tool ${name}`);
    const offered = await mcp(a, 'resources/list', {});
    const resources = ((offered.message.result?.resources ?? []) as Json[]).map(
      (r) => `resource ${r.uri}`,
    );
    const keys = [...OPERATIONS.map((operation) => operation.key), ...tools, ...resources];
    const elsewhere = (key: string) => key in PROBED_ELSEWHERE;
    const homes = (key: string) =>
      [
        // An operation PROBED_ELSEWHERE names is not also held by a prefix entry such as loop/.
        PROBED.some((entry) => covers(entry, key) && !(entry.endsWith('/') && elsewhere(key)))
          ? 'PROBED'
          : '',
        Object.keys(NOT_CONTENT).some((entry) => covers(entry, key)) ? 'NOT_CONTENT' : '',
        elsewhere(key) ? 'PROBED_ELSEWHERE' : '',
      ].filter(Boolean);
    expect(
      keys
        .filter((key) => homes(key).length !== 1)
        .map((key) => `${key}: ${homes(key).join(' and ') || 'in no list'}`),
    ).toEqual([]);
    // An exact entry names something that exists.
    const exact = [...PROBED, ...Object.keys(NOT_CONTENT), ...Object.keys(PROBED_ELSEWHERE)].filter(
      (entry) => !entry.endsWith('/'),
    );
    expect(exact.filter((entry) => !keys.includes(entry))).toEqual([]);
    expect(Object.entries(NOT_CONTENT).filter(([, reason]) => reason.trim() === '')).toEqual([]);
  });

  it('PROBED_ELSEWHERE: each declared operation and parameter still answers 501, or its acceptance file is there, names it and it is filled', async () => {
    for (const stub of [...ELSEWHERE, ...ALSO_501]) {
      const landed = hasAcceptanceFile(stub.file);
      // A filled write would change the fixture every test below shares, so a landed entry is
      // sent by stage2-stubs.test.ts, which has no database. A key-checked route answers only on
      // a real stack: it is sent here, and its request names a path that is not there.
      if (landed && !stub.keyChecked) continue;
      const reply = await send(admin, stub.method, stub.path, stub.body);
      if (landed) {
        expect([stub.file, stub.op, reply.status === 501 ? 'still answers 501' : 'filled']).toEqual(
          [stub.file, stub.op, 'filled'],
        );
        continue;
      }
      expect([stub.op, stub.path, reply.status]).toEqual([stub.op, stub.path, 501]);
      expect(reply.json?.error?.code).toBe('not_implemented');
    }
    // A file that exists names every operation it stands for: an empty one ends no check.
    expect(unnamedStubs()).toEqual([]);
  });

  it("controls: a@test reads every hidden item, search finds them, and a@test's export holds every marker", async () => {
    const mine = (path: string) => send(a, 'GET', path);
    expect((await mine(`files?path=${q(FILE.hidden)}`)).json.body).toBe(PLAN);
    expect((await mine(`files?path=${q(PRIV.hidden)}`)).json).toMatchObject({
      version: 2, // the loop's private change, applied (S-tier D4)
      body: PRIV_APPLIED,
    });
    expect((await mine(`memories/${ids.memory}`)).json.text).toBe(TEXT.memory);
    expect((await mine(`memories/${ids.privMemory}`)).json.text).toBe(TEXT.privMemory);
    // The loop's memory, with the session's quote: the evidence probed from the first day.
    expect((await mine(`memories/${ids.evidence}`)).json).toMatchObject({
      text: TEXT.evidence,
      folder: FOLDER.hidden,
      evidence: [{ sourceId: ids.session, sourceKind: 'session', quote: QUOTE }],
    });
    expect((await mine(`improvements/${ids.proposal}`)).text).toContain(M.proposal);
    expect((await mine(`skills/${SKILL_NAME.hidden}`)).text).toContain(M.skill);
    for (const m of [
      M.file,
      M.memory,
      M.evidence,
      M.skill,
      M.privFile,
      M.privMemory,
      M.privEvidence,
    ]) {
      const found = await send(a, 'POST', 'search', { query: m, limit: 50 });
      expect(found.json.data.length, `a@test searches ${m}`).toBeGreaterThan(0);
    }
    // The loop's two proposals, each with the quote of the extracted memory it cites (loop 30): what
    // the probes of tests 5 and the last look for. And a@test's extracted private memory.
    expect(quotesOf((await mine(`improvements/${ids.loopProposal}`)).json)).toEqual([QUOTE]);
    expect(quotesOf((await mine(`improvements/${ids.privProposal}`)).json)).toEqual([PRIV_QUOTE]);
    expect((await mine(`memories/${ids.privEvidence}`)).json).toMatchObject({
      text: TEXT.privEvidence,
      evidence: [{ sourceId: ids.privSession, sourceKind: 'session', quote: PRIV_QUOTE }],
    });
    // GET access/explain answers a@test about a path a@test reads (hardening 09).
    expect((await mine(`access/explain?path=${q(FILE.hidden)}`)).json).toMatchObject({
      found: true,
      level: 'edit',
    });
    // The resume route answers an admin (hardening 08); the agent's own owner is not one.
    const resumed = await send(
      admin,
      'POST',
      `agents/${ids.aClaude}/keys/${ids.aClaudeKey}/resume`,
    );
    expect(resumed.status, resumed.text).toBe(200);
    expect(resumed.json).toMatchObject({ keyId: ids.aClaudeKey, pausedAt: null });
    const byOwner = await send(a, 'POST', `agents/${ids.aClaude}/keys/${ids.aClaudeKey}/resume`);
    expect(byOwner.status, byOwner.text).toBe(403);
    expect(byOwner.json.error.code).toBe('forbidden');
    // The brief answers a@test, and the experts on a@test's file name a@test (S-tier, task 68):
    // the probes of tests 2, 3 and 5 look at real replies.
    expect((await mine('context')).status).toBe(200);
    expect((await resource(a, BRIEF)).status).toBe(200);
    const experts = await send(admin, 'GET', `experts?q=${q(M.file)}`);
    expect((experts.json.data as Json[]).map((expert) => expert.principalId)).toContain(aId);
    const exported = await send(a, 'GET', 'export');
    expect(exported.status).toBe(200);
    expect(ALL_MARKERS.filter((m) => !exported.text.includes(m))).toEqual([]);
    expect(Object.keys(exported.json)).toContain(`private/a@test/${PRIV.hidden}`);
  }, 180_000);

  it('4. counts: every count a reader gets is the same before and after a@test adds the hidden items', async () => {
    for (const reader of [...readers, adminReader]) {
      expect.soft(await countsOf(reader, true), reader.name).toEqual(before.get(reader.name));
    }
    // The count each of those reads left in the audit: the second run's details equal the first's.
    const events = await auditEvents();
    for (const reader of [...readers, adminReader]) {
      const from = reader === adminReader ? adminFrom : readersFrom;
      for (const action of COUNTED) {
        const details = events
          .filter(
            (event) =>
              Number(event.seq) > from && event.actor?.id === reader.id && event.action === action,
          )
          .sort((x, y) => Number(x.seq) - Number(y.seq))
          .map((event) => JSON.stringify(event.detail ?? null));
        const half = details.length / 2;
        expect
          .soft(details.length % 2, `${action} as ${reader.name}: ${details.length} events`)
          .toBe(0);
        expect
          .soft(details.slice(0, half), `${action} as ${reader.name}`)
          .toEqual(details.slice(half));
      }
    }
  }, 300_000);

  it("KNOWN LIMIT: GET loop/status counts what the loop made from a@test's me/, which admin@test may not read", () => {
    // Assertion 4 asks every count admin@test gets to stay the same when a@test adds items under
    // me/. GET loop/status is admin@test's (loop 08), and its counts cover other people's private
    // items on purpose (loop_status_counts, packages/db/sql/84-loop-status.sql). Pinned here:
    // a change that stops counting them turns this red, and deletes this test.
    const { before, after } = loopStatus;
    // The memory the loop extracted from a@test's private session.
    expect(after.memoriesThisMonth - before.memoriesThisMonth).toBe(1);
    // The loop's change private to a@test, applied to a@test's me/plan.md (S-tier D4).
    expect(after.proposals.applied - before.proposals.applied).toBe(1);
    expect(after.proposals.pending - before.proposals.pending).toBe(0);
    // The model calls that made them.
    expect(after.usage.calls).toBeGreaterThan(before.usage.calls);
  });

  it('1 and 5. by id, path or name: a hidden item answers as a missing one, once the typed value is replaced', async () => {
    const memories: Pair[] = [
      { hidden: ids.memory, missing: randomUUID(), private: false },
      { hidden: ids.evidence, missing: randomUUID(), private: false },
      { hidden: ids.privMemory, missing: randomUUID(), private: true },
      { hidden: ids.privEvidence, missing: randomUUID(), private: true },
    ];
    // a-claude's proposal, the loop's (loop 26) and the loop's private to a@test (loop 21).
    const proposals: Pair[] = [
      { hidden: ids.proposal, missing: randomUUID(), private: false },
      { hidden: ids.loopProposal, missing: randomUUID(), private: false },
      { hidden: ids.privProposal, missing: randomUUID(), private: true },
    ];
    // a-claude's key against one a-claude does not have, and against an agent that does not exist.
    const keyIdLike = () => randomUUID().replace(/-/g, '').slice(0, 12); // the shape of a key's public id
    const realKey = `${ids.aClaude}/keys/${ids.aClaudeKey}`;
    const resume: Pair[] = [
      { hidden: realKey, missing: `${ids.aClaude}/keys/${keyIdLike()}`, private: false },
      { hidden: realKey, missing: `${randomUUID()}/keys/${keyIdLike()}`, private: false },
    ];
    const shared = memories[0] as Pair;
    const mine = memories[2] as Pair;
    const cases: Case[] = [
      {
        label: 'GET files',
        op: 'GET files',
        pairs: [FILE, PRIV],
        prefixFirst: true,
        access: 'path',
        ask: (r, v) => send(r.token, 'GET', `files?path=${q(v)}`),
      },
      {
        label: 'GET files (version)',
        op: 'GET files',
        pairs: [FILE, PRIV],
        prefixFirst: true,
        access: 'path',
        ask: (r, v) => send(r.token, 'GET', `files?path=${q(v)}&version=1`),
      },
      {
        label: 'GET files/versions',
        op: 'GET files/versions',
        pairs: [FILE, PRIV],
        prefixFirst: true,
        access: 'path',
        ask: (r, v) => send(r.token, 'GET', `files/versions?path=${q(v)}`),
      },
      {
        label: 'GET tree',
        op: 'GET tree',
        pairs: [FOLDER, FILE, SKILL_DIR],
        prefixFirst: true,
        access: 'path',
        ask: (r, v) => send(r.token, 'GET', `tree?path=${q(v)}`),
      },
      {
        label: 'PUT files',
        op: 'PUT files',
        pairs: [FILE, PRIV],
        prefixFirst: true,
        access: 'path',
        ask: (r, v) => send(r.token, 'PUT', 'files', { path: v, body: 'A probe.', baseVersion: 1 }),
      },
      {
        label: 'POST files/restore',
        op: 'POST files/restore',
        pairs: [FILE, PRIV],
        prefixFirst: true,
        ask: (r, v) => send(r.token, 'POST', 'files/restore', { path: v, version: 1 }),
      },
      {
        label: 'DELETE nodes',
        op: 'DELETE nodes',
        pairs: [FILE, PRIV],
        prefixFirst: true,
        ask: (r, v) => send(r.token, 'DELETE', `nodes?path=${q(v)}`),
      },
      {
        label: 'PATCH folders',
        op: 'PATCH folders',
        pairs: [FOLDER],
        prefixFirst: false,
        ask: (r, v) => send(r.token, 'PATCH', 'folders', { path: v, writePolicy: 'review' }),
      },
      {
        label: 'GET grants',
        op: 'GET grants',
        pairs: [FOLDER, FILE],
        prefixFirst: false,
        access: 'path',
        ask: (r, v) => send(r.token, 'GET', `grants?path=${q(v)}`),
      },
      {
        label: 'PUT grants',
        op: 'PUT grants',
        pairs: [FILE],
        prefixFirst: false,
        access: 'path',
        ask: (r, v) => send(r.token, 'PUT', 'grants', { path: v, principal: VIEWER, role: 'view' }),
      },
      {
        label: 'DELETE grants',
        op: 'DELETE grants',
        pairs: [FILE],
        prefixFirst: false,
        access: 'path',
        ask: (r, v) => send(r.token, 'DELETE', `grants?path=${q(v)}&principal=${q(VIEWER)}`),
      },
      {
        // Hardening 08: an admin's, not the agent's owner's, and refused before any lookup, so a
        // reader learns nothing of the agent or the key. b@test is a non-admin and owns b-claude.
        label: 'POST agents/{id}/keys/{keyId}/resume',
        op: 'POST agents/{id}/keys/{keyId}/resume',
        pairs: resume,
        prefixFirst: false,
        ask: (r, v) => send(r.token, 'POST', `agents/${v}/resume`),
      },
      {
        // Hardening 09, about yourself, which anyone may ask: a hidden path and a missing one both
        // answer found: false.
        label: 'GET access/explain',
        op: 'GET access/explain',
        pairs: [FILE, PRIV, FOLDER, SKILL_DIR],
        prefixFirst: true,
        statuses: [200, 403],
        ask: (r, v) => send(r.token, 'GET', `access/explain?path=${q(v)}`),
      },
      {
        // About a@test: a non-admin or an agent is refused before any lookup; admin@test, for a
        // path under me/, gets the private-space answer from the rule alone.
        label: 'GET access/explain (who)',
        op: 'GET access/explain',
        pairs: [FILE, PRIV],
        prefixFirst: true,
        statuses: [200, 403],
        ask: (r, v) => send(r.token, 'GET', `access/explain?who=${q('a@test')}&path=${q(v)}`),
      },
      {
        label: 'GET memories/{id}',
        op: 'GET memories/{id}',
        pairs: memories,
        prefixFirst: false,
        access: 'id',
        ask: (r, v) => send(r.token, 'GET', `memories/${v}`),
      },
      {
        label: 'POST memories/{id}/forget',
        op: 'POST memories/{id}/forget',
        pairs: memories,
        prefixFirst: false,
        ask: (r, v) => send(r.token, 'POST', `memories/${v}/forget`, { reason: 'A probe.' }),
      },
      {
        label: 'GET improvements/{id}',
        op: 'GET improvements/{id}',
        pairs: proposals,
        prefixFirst: false,
        access: 'id',
        ask: (r, v) => send(r.token, 'GET', `improvements/${v}`),
      },
      {
        label: 'POST improvements/{id}/accept',
        op: 'POST improvements/{id}/accept',
        pairs: proposals,
        prefixFirst: false,
        ask: (r, v) => send(r.token, 'POST', `improvements/${v}/accept`, {}),
      },
      {
        label: 'POST improvements/{id}/dismiss',
        op: 'POST improvements/{id}/dismiss',
        pairs: proposals,
        prefixFirst: false,
        ask: (r, v) => send(r.token, 'POST', `improvements/${v}/dismiss`, {}),
      },
      {
        // Loop 31: a session of a@test's, in clients/acme and private. A probe that got through
        // would delete it, so the hidden reply must be the missing one's: 404, for a person and,
        // since hardening 21 lets an agent key delete a source again, for an agent key too. A
        // refused probe is not counted toward the key's pause.
        label: 'DELETE sources/{id}',
        op: 'DELETE sources/{id}',
        pairs: [
          { hidden: ids.session, missing: randomUUID(), private: false },
          { hidden: ids.privSession, missing: randomUUID(), private: true },
        ],
        prefixFirst: false,
        access: 'id',
        ask: (r, v) => send(r.token, 'DELETE', `sources/${v}`),
      },
      {
        label: 'GET skills/{name}',
        op: 'GET skills/{name}',
        pairs: [SKILL_NAME],
        prefixFirst: false,
        ask: (r, v) => send(r.token, 'GET', `skills/${q(v)}`),
      },
      {
        label: 'GET skills/{name}/export',
        op: 'GET skills/{name}/export',
        pairs: [SKILL_NAME],
        prefixFirst: false,
        ask: (r, v) => send(r.token, 'GET', `skills/${q(v)}/export`),
      },
      // The hidden memory's and session's own text, in their own place: where the dedupe would
      // answer with the item that exists. A refusal here creates nothing.
      {
        label: 'POST memories (folder)',
        op: 'POST memories',
        pairs: [FOLDER],
        prefixFirst: true,
        ask: (r, v) => send(r.token, 'POST', 'memories', { text: TEXT.memory, folder: v }),
      },
      {
        label: 'POST sources (folder)',
        op: 'POST sources',
        pairs: [FOLDER],
        prefixFirst: true,
        ask: (r, v) => send(r.token, 'POST', 'sources', sessionForm(TEXT.session, v)),
      },
      {
        label: 'tool read (path)',
        op: 'tool read',
        pairs: [FILE, PRIV, SKILL_DIR],
        prefixFirst: true,
        access: 'path',
        ask: (r, v) => tool(r.token, 'read', { path: v }),
      },
      {
        label: 'tool read (id)',
        op: 'tool read',
        pairs: memories,
        prefixFirst: false,
        access: 'id',
        ask: (r, v) => tool(r.token, 'read', { id: v }),
      },
      // The read tool's feedback (S-tier D21) on a hidden item: as on a missing one.
      {
        label: 'tool read (path, feedback)',
        op: 'tool read',
        pairs: [FILE, PRIV],
        prefixFirst: true,
        access: 'path',
        ask: (r, v) => tool(r.token, 'read', { path: v, feedback: 'wrong' }),
      },
      {
        label: 'tool read (id, feedback)',
        op: 'tool read',
        pairs: memories,
        prefixFirst: false,
        access: 'id',
        ask: (r, v) => tool(r.token, 'read', { id: v, feedback: 'wrong' }),
      },
      {
        label: 'tool list',
        op: 'tool list',
        pairs: [FOLDER],
        prefixFirst: true,
        access: 'path',
        ask: (r, v) => tool(r.token, 'list', { path: v }),
      },
      {
        label: 'tool write',
        op: 'tool write',
        pairs: [FILE, PRIV],
        prefixFirst: true,
        access: 'path',
        ask: (r, v) => tool(r.token, 'write', { path: v, body: 'A probe.', baseVersion: 1 }),
      },
      {
        label: 'tool forget',
        op: 'tool forget',
        pairs: [shared, mine],
        prefixFirst: false,
        ask: (r, v) => tool(r.token, 'forget', { id: v, reason: 'A probe.' }),
      },
    ];
    for (const c of cases) {
      for (const pair of c.pairs) {
        for (const reader of readersOf(pair)) await sameAsMissing(c, pair, reader);
      }
    }
  }, 300_000);

  it('1b. moving, archiving and counting memories (DEV-20542): a hidden memory or folder answers as a missing one, a count says no more than the list, and nothing changes', async () => {
    const was = (await send(a, 'GET', `memories/${ids.memory}`)).json;
    const pairs: Pair[] = [
      { hidden: ids.memory, missing: randomUUID(), private: false },
      { hidden: ids.privMemory, missing: randomUUID(), private: true },
    ];
    // Each answers 200 and names the id not_found, for a reader who may write notes; any other
    // reader is refused the folder, with the same words for both ids.
    const asks: [string, (reader: Reader, id: string) => Promise<Reply>][] = [
      [
        'POST memories/move',
        (r, id) => send(r.token, 'POST', 'memories/move', { ids: [id], to: 'notes' }),
      ],
      ['tool move_memories', (r, id) => tool(r.token, 'move_memories', { ids: [id], to: 'notes' })],
      [
        'POST memories/archive',
        (r, id) => send(r.token, 'POST', 'memories/archive', { ids: [id] }),
      ],
    ];
    for (const [op, ask] of asks) {
      for (const pair of pairs) {
        for (const reader of readersOf(pair)) {
          const what = `${op} as ${reader.name}, ${pair.hidden} against ${pair.missing}`;
          const seen = shape(
            probe(op, reader, await ask(reader, pair.hidden), [pair.hidden]),
            pair.hidden,
          );
          const none = shape(
            probe(op, reader, await ask(reader, pair.missing), [pair.missing]),
            pair.missing,
          );
          expect.soft(seen, what).toEqual(none);
          if (seen.status === 200) {
            expect.soft(seen.body?.skipped, what).toEqual([{ id: '<typed>', reason: 'not_found' }]);
          }
        }
      }
    }
    for (const reader of readers) {
      const what = `GET memories/counts as ${reader.name}`;
      const count = (folder: string) =>
        send(reader.token, 'GET', `memories/counts?folder=${q(folder)}`);
      const seen = shape(
        probe('GET memories/counts', reader, await count(FOLDER.hidden), [FOLDER.hidden]),
        FOLDER.hidden,
      );
      const none = shape(
        probe('GET memories/counts', reader, await count(FOLDER.missing), [FOLDER.missing]),
        FOLDER.missing,
      );
      expect.soft(seen, what).toEqual(none);
      expect.soft([403, 404], what).toContain(seen.status);
      // Every status, so nothing a reader cannot list hides in a count: the folders named are
      // ones the reader lists, and the total is the list's length.
      const statuses = 'unreviewed,accepted,archived,retired,rejected';
      const all = probe(
        'GET memories/counts',
        reader,
        await send(reader.token, 'GET', `memories/counts?status=${statuses}`),
      );
      const listed = await send(reader.token, 'GET', `memories?status=${statuses}&limit=200`);
      if (reader.name === PREFIX) {
        // The key reads inside notes only; both calls say so the same way or count inside it.
        expect.soft(all.status, what).toBe(listed.status);
      } else {
        expect.soft(all.status, `${what}: ${all.text.slice(0, 200)}`).toBe(200);
        expect.soft(listed.json?.nextCursor, what).toBeNull();
        expect.soft(all.json?.total, what).toBe(listed.json?.data?.length);
      }
      const named = ((all.json?.places ?? []) as Json[]).map((row) => row.folder);
      expect.soft(named, what).not.toContain(FOLDER.hidden);
    }
    // Nothing moved and nothing was archived.
    const now = (await send(a, 'GET', `memories/${ids.memory}`)).json;
    expect([now.folder, now.status]).toEqual([was.folder, was.status]);
    expect(now.folder).toBe(FOLDER.hidden);
  }, 300_000);

  it('2, 3 and 5. lists, search and proposals: no hidden item in any list, no hit for a marker', async () => {
    const all = ALL_MARKERS.join(' ');
    for (const reader of [...readers, adminReader]) {
      const { token } = reader;
      for (const path of reader.name === PREFIX ? ['notes'] : ['', 'clients', 'me']) {
        probe('GET tree', reader, await send(token, 'GET', `tree?path=${q(path)}`));
        probe('tool list', reader, await tool(token, 'list', { path }));
      }
      const proposals = probe('GET improvements', reader, await send(token, 'GET', 'improvements'));
      if (reader !== adminReader && proposals.status === 200) {
        expect(
          (proposals.json.data as Json[]).map((item) => item.id),
          reader.name,
        ).not.toContain(ids.proposal);
      }
      probe('GET skills', reader, await send(token, 'GET', 'skills'));
      const identity: [string, string][] = [
        ['GET members', 'members'],
        ['GET groups', 'groups'],
        ['GET groups/{id}/members', `groups/${ids.acmeTeam}/members`],
        ['GET agents', 'agents'],
        ['GET agents/{id}/keys', `agents/${ids.aClaude}/keys`],
        ['GET grants', 'grants?path=clients'],
      ];
      for (const [op, path] of identity) probe(op, reader, await send(token, 'GET', path));
      // A query that is the marker: no hit, no snippet, no source reference (probe checks the text).
      for (const m of reader === adminReader ? PRIVATE_MARKERS : ALL_MARKERS) {
        probe('POST search', reader, await send(token, 'POST', 'search', { query: m, limit: 50 }));
        probe('tool search', reader, await tool(token, 'search', { query: m, limit: 50 }));
        // Who knows the marker (D27): nobody, for a reader the marker's items are hidden from.
        const experts = probe(
          'GET experts',
          reader,
          await send(token, 'GET', `experts?q=${q(m)}`),
          [m],
        );
        if (experts.status === 200)
          expect.soft(experts.json.data, `experts ${m} as ${reader.name}`).toEqual([]);
      }
      // The brief (D18), by REST and as the MCP resource.
      probe('GET context', reader, await send(token, 'GET', 'context'));
      probe('resource onebrain://brief', reader, await resource(token, BRIEF));
      if (reader === adminReader) continue;
      // The brief cut to the hidden folder answers as the brief cut to a missing one.
      const cut = async (path: string) =>
        probe('GET context', reader, await send(token, 'GET', `context?scope=${q(path)}`), [path]);
      const seen = await cut(FOLDER.hidden);
      const none = await cut(FOLDER.missing);
      expect
        .soft([seen.status, seen.json?.items], `context as ${reader.name}`)
        .toEqual([none.status, none.json?.items]);
      // The S-tier search filters (D11, D20, D10) on the hidden folder find nothing either.
      const filtered = {
        query: all,
        scope: [FOLDER.hidden],
        minConfidence: 0,
        includeArchived: true,
        limit: 50,
      };
      // A search limited to the hidden folder finds nothing at all.
      for (const reply of [
        probe(
          'POST search',
          reader,
          await send(token, 'POST', 'search', { query: all, folder: FOLDER.hidden, limit: 50 }),
        ),
        probe(
          'tool search',
          reader,
          await tool(token, 'search', { query: all, folder: FOLDER.hidden, limit: 50 }),
        ),
        probe('POST search', reader, await send(token, 'POST', 'search', filtered)),
        probe('tool search', reader, await tool(token, 'search', filtered)),
      ]) {
        if (reply.status === 200) expect(reply.json.data, reader.name).toEqual([]);
        else expect(reply.status, reader.name).toBe(403);
      }
    }
  }, 300_000);

  it('S-tier D21: no reader call recorded a use of an item hidden from it', async () => {
    // The prefix key is a-claude, whose other key wrote in clients/acme: it is left out.
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
    const rows = await stack.adminSql`
      select principal_id::text as who, item_id::text as item, event from usage_events`;
    for (const reader of [...readers.filter((r) => r.name !== PREFIX), adminReader]) {
      const secret = (
        reader === adminReader ? hidden.private : [...hidden.shared, ...hidden.private]
      ).filter((value) => uuid.test(value));
      expect
        .soft(
          rows.filter((row) => row.who === reader.id && secret.includes(row.item as string)),
          reader.name,
        )
        .toEqual([]);
    }
  });

  it("7. export: an agent gets 403, a person what they may read, admin@test nothing of a@test's me/", async () => {
    for (const reader of [...readers, adminReader]) {
      const reply = probe('GET export', reader, await send(reader.token, 'GET', 'export'));
      if (reader.name === 'b-claude' || reader.name === PREFIX) {
        expect(reply.status, reader.name).toBe(403);
        expect(reply.json.error.code).toBe('forbidden');
        continue;
      }
      expect(reply.status, reader.name).toBe(200);
      expect(
        Object.keys(reply.json).filter((name) => name.startsWith('private/a@test/')),
        reader.name,
      ).toEqual([]);
    }
    // admin@test's export carries the files it may read, so the checks above look at real content.
    const full = await send(admin, 'GET', 'export');
    expect(full.json[`files/${FILE.hidden}`]).toContain(M.file);
  }, 180_000);

  it('8. audit: a reader gets 403, and no event admin@test reads holds a marker', async () => {
    for (const reader of readers) {
      const reply = probe('GET audit', reader, await send(reader.token, 'GET', 'audit'));
      expect(reply.status, reader.name).toBe(403);
    }
    const events = await auditEvents();
    expect(events.length).toBeGreaterThan(0);
    // An admin sees every event's ids by design: the check is the markers, in every field of every event.
    probe(
      'GET audit',
      adminReader,
      { status: 200, text: JSON.stringify(events), json: events },
      [],
      ALL_MARKERS,
    );
  });

  it('loop/: each of the four readers gets 403 on every operation under it', async () => {
    // loop/overview and loop/activity are for any member: 84-loop-overview probes them.
    const loop = OPERATIONS.filter(
      (operation) => covers('loop/', operation.key) && !(operation.key in PROBED_ELSEWHERE),
    );
    expect(loop.length).toBeGreaterThan(0);
    for (const operation of loop) {
      // A required query parameter gets the folder every reader sees, so the request can pass its
      // shape check and meet the role check.
      const query = requiredQuery(operation.op)
        .map((name) => `${q(name)}=notes`)
        .join('&');
      const path = `${operation.path
        .replace('{workspace}', W)
        .replace(/\{[^}]+\}/g, () => randomUUID())}${query ? `?${query}` : ''}`;
      const body = ['put', 'post', 'patch'].includes(operation.method) ? {} : undefined;
      // 400 only where the request can fail its shape check before the role check.
      const allowed = checksShapeFirst(operation) ? [400, 403] : [403];
      for (const reader of readers) {
        const reply = probe(
          'loop/',
          reader,
          await send(reader.token, operation.method.toUpperCase(), path, body),
        );
        expect(allowed, `${operation.key} as ${reader.name}: ${reply.status}`).toContain(
          reply.status,
        );
        expect(reply.json?.error?.code).toBe(
          reply.status === 400 ? 'invalid_request' : 'forbidden',
        );
      }
    }
  });

  it("6. write replies: a hidden path answers 403 or 404, never 409; the same text or content makes the reader's own", async () => {
    for (const reader of readers) {
      const put = probe(
        'PUT files',
        reader,
        await send(reader.token, 'PUT', 'files', {
          path: FILE.hidden,
          body: 'A probe.',
          baseVersion: 1,
        }),
        [FILE.hidden],
      );
      expect([403, 404], `PUT files as ${reader.name}: ${put.text}`).toContain(put.status);
      expect(put.json?.error?.currentVersion).toBeUndefined();
      const folder = probe(
        'POST folders',
        reader,
        await send(reader.token, 'POST', 'folders', { path: FOLDER.hidden }),
        [FOLDER.hidden],
      );
      expect([403, 404], `POST folders as ${reader.name}: ${folder.text}`).toContain(folder.status);
    }
    const hiddenItems = [
      ids.memory,
      ids.evidence,
      ids.privMemory,
      ids.privEvidence,
      ids.session,
      ids.privSession,
    ];
    const place = (reader: Reader) => (reader.name === PREFIX ? { folder: 'notes' } : {});
    // A key acts as its owner, so b-claude's private memory or session lands in b@test's own
    // place: the same text there answers with b@test's item from a moment ago, never a hidden one.
    // An item that is not new, or that came back before, must be the same owner's.
    const ownerOf = (reader: Reader) =>
      reader.name === 'b-claude' ? 'b@test' : reader.name === PREFIX ? 'a@test' : reader.name;
    const madeBy = new Map<string, string>();
    const yours = (reader: Reader, id: string, isNew: boolean | undefined, what: string) => {
      expect(hiddenItems, what).not.toContain(id);
      if (isNew === false || madeBy.has(id)) expect(madeBy.get(id), what).toBe(ownerOf(reader));
      madeBy.set(id, ownerOf(reader));
    };
    const texts: [string, Reader[]][] = [
      [TEXT.memory, readers],
      [TEXT.privMemory, [...readers, adminReader]],
      [TEXT.privEvidence, [...readers, adminReader]],
    ];
    for (const [text, who] of texts) {
      for (const reader of who) {
        const made = probe(
          'POST memories',
          reader,
          await send(reader.token, 'POST', 'memories', { text, ...place(reader) }),
          [text],
        );
        const what = `POST memories as ${reader.name}: ${made.text}`;
        expect([200, 201], what).toContain(made.status);
        yours(reader, made.json.id, made.status === 201, what);
        expect(made.json.text).toBe(text);
      }
    }
    for (const reader of readers) {
      const told = probe(
        'tool remember',
        reader,
        await tool(reader.token, 'remember', { text: TEXT.evidence, ...place(reader) }),
        [TEXT.evidence],
      );
      const what = `tool remember as ${reader.name}: ${told.text}`;
      expect(told.status, what).toBe(200);
      yours(reader, told.json.data[0].id, undefined, what);
    }
    const contents: [string, Reader[]][] = [
      [TEXT.session, readers],
      [TEXT.privSession, [...readers, adminReader]],
    ];
    for (const [content, who] of contents) {
      for (const reader of who) {
        const form =
          reader.name === PREFIX
            ? sessionForm(content, 'notes')
            : sessionForm(content, undefined, true);
        const posted = probe(
          'POST sources',
          reader,
          await send(reader.token, 'POST', 'sources', form),
          [content],
        );
        const what = `POST sources as ${reader.name}: ${posted.text}`;
        expect(posted.status, what).toBe(posted.json.duplicate === false ? 201 : 200);
        yours(reader, posted.json.id, posted.json.duplicate === false, what);
      }
    }
  }, 300_000);

  it('5. loop proposals: hidden from a reader of the file who may not read the memories they cite (loop 26), and the private one from everyone but a@test (loop 21)', async () => {
    // overview@test: an editor who reads OVERVIEW through a grant on the file alone. Made here,
    // after test 4: the grant makes the loop's next tick try a fix of its applied change (a cited
    // memory may no longer feed the file, task 31), and the image's worker ticks on its own. Every
    // check below holds in every status.
    const member = await send(admin, 'POST', 'members', { email: FILE_READER, role: 'editor' });
    expect(member.status, member.text).toBe(201);
    fileReader.token = await stack.token(FILE_READER);
    const grant = await send(admin, 'PUT', 'grants', {
      path: OVERVIEW,
      principal: FILE_READER,
      role: 'view',
    });
    expect(grant.status, grant.text).toBe(200);
    expect((await send(fileReader.token, 'GET', `files?path=${q(OVERVIEW)}`)).status).toBe(200);
    for (const id of [ids.memory, ids.evidence, ids.privMemory, ids.privEvidence]) {
      expect((await send(fileReader.token, 'GET', `memories/${id}`)).status, id).toBe(404);
    }

    // Absent from the list in every status: probe holds that no id or marker hidden from the
    // reader is in the reply (hidden.shared and hidden.private hold the three proposals' ids).
    for (const reader of [...readers, adminReader, fileReader]) {
      for (const status of STATUSES) {
        const listed = probe(
          'GET improvements',
          reader,
          await send(reader.token, 'GET', `improvements?status=${status}`),
        );
        expect(listed.status, `${reader.name}, ${status}: ${listed.text}`).toBe(200);
      }
    }

    // By id, accept and dismiss, overview@test gets what a missing id gets. The four readers and
    // admin@test are probed on the same pairs in test 1.
    const pairs: Pair[] = [
      { hidden: ids.loopProposal, missing: randomUUID(), private: false },
      { hidden: ids.privProposal, missing: randomUUID(), private: true },
    ];
    const asks: Case[] = [
      {
        label: 'GET improvements/{id}',
        op: 'GET improvements/{id}',
        pairs,
        prefixFirst: false,
        access: 'id',
        ask: (r, v) => send(r.token, 'GET', `improvements/${v}`),
      },
      {
        label: 'POST improvements/{id}/accept',
        op: 'POST improvements/{id}/accept',
        pairs,
        prefixFirst: false,
        ask: (r, v) => send(r.token, 'POST', `improvements/${v}/accept`, {}),
      },
      {
        label: 'POST improvements/{id}/dismiss',
        op: 'POST improvements/{id}/dismiss',
        pairs,
        prefixFirst: false,
        ask: (r, v) => send(r.token, 'POST', `improvements/${v}/dismiss`, {}),
      },
    ];
    for (const c of asks) {
      for (const pair of pairs) await sameAsMissing(c, pair, fileReader);
    }
  }, 180_000);

  it("a private change is never shared: applied to its owner's me/, it stays hidden from every reviewer (S-tier D4)", async () => {
    // Before S-tier task 08 a@test accepted the proposal private to them, which shared the change
    // for review (loop 21). The loop now applies it to a@test's own file, so nothing is left to
    // share: a@test's accept answers as for any decided proposal, it stays private to a@test, and
    // admin@test, overview@test and the four readers still get what a missing id gets.
    const again = await send(a, 'POST', `improvements/${ids.privProposal}/accept`, {});
    expect(again.status, again.text).toBe(400);
    const [row] = await stack.adminSql`
      select status, private_to, shared_by from improvements where id = ${ids.privProposal}`;
    expect({ ...row }).toEqual({ status: 'accepted', private_to: aId, shared_by: null });
    for (const reader of [adminReader, fileReader, ...readers]) {
      const seen = probe(
        'GET improvements/{id}',
        reader,
        await send(reader.token, 'GET', `improvements/${ids.privProposal}`),
        [ids.privProposal],
      );
      expect(seen.status, reader.name).toBe(404);
    }
  }, 120_000);

  it('KNOWN LIMIT: creating a file or a folder at a path a hidden item holds answers 404, at a free path 200 or 201', async () => {
    // b@test edits clients, and clients/acme is hidden from them. insertNode
    // (packages/domain/src/tree/nodes.ts) meets the hidden row through the path's unique index,
    // cannot see it, and answers 404; at a free path it creates. So a create tells an editor of the
    // parent that something they cannot see holds the path. Paths are unique in a workspace, so
    // this stays until names work otherwise. Pinned here: a create at a hidden path that answers as
    // one at a free path turns this red; then delete this test and probe the creates against a
    // free path in test 6. These are creates, not reads: KNOWN_LEAKS stays empty.
    const b = readers.find((reader) => reader.name === 'b@test') as Reader;
    const free = `clients/free-${randomUUID().slice(0, 8)}`;
    const putFile = async (path: string) =>
      probe(
        'PUT files',
        b,
        await send(b.token, 'PUT', 'files', { path, body: 'A probe.', baseVersion: 0 }),
        [path],
      );
    const postFolder = async (path: string) =>
      probe('POST folders', b, await send(b.token, 'POST', 'folders', { path }), [path]);
    const answer = (reply: Reply) => [reply.status, reply.json?.error?.code ?? null];
    expect(answer(await putFile(FOLDER.hidden))).toEqual([404, 'not_found']);
    expect(answer(await putFile(`${free}.md`))).toEqual([200, null]);
    expect(answer(await postFolder(FOLDER.hidden))).toEqual([404, 'not_found']);
    expect(answer(await postFolder(free))).toEqual([201, null]);
  });

  it('KNOWN LIMIT: releasing a skill under the name of a hidden skill answers 400 "A skill with this name already exists in the workspace", under a free name 200', async () => {
    // b@test writes notes/<name>/SKILL.md. The taken check in becomeSkill
    // (packages/domain/src/skills/release.ts) runs under row-level security and does not see the
    // skill in clients/acme; the update then meets the workspace-wide unique index
    // nodes_skill_name_unique (packages/db/sql/50-skills.sql), and the write answers that the name
    // is taken. Skill names are unique in a workspace, so this stays until names work otherwise.
    // Pinned here: a release under a hidden skill's name that answers as one under a free name
    // turns this red. These are creates, not reads: KNOWN_LEAKS stays empty.
    const b = readers.find((reader) => reader.name === 'b@test') as Reader;
    const release = async (name: string) =>
      probe(
        'PUT files',
        b,
        await send(b.token, 'PUT', 'files', {
          path: `notes/${name}/SKILL.md`,
          body: `---\nname: ${name}\ndescription: A probe.\n---\n# A probe\n`,
          baseVersion: 0,
        }),
        [name],
      );
    const taken = await release(SKILL_NAME.hidden);
    expect([taken.status, taken.json?.error]).toEqual([
      400,
      {
        code: 'invalid_request',
        message: 'A skill with this name already exists in the workspace',
      },
    ]);
    // The refused write made nothing, not even the folder.
    const folder = await send(b.token, 'GET', `tree?path=${q(`notes/${SKILL_NAME.hidden}`)}`);
    expect(folder.status).toBe(404);
    const free = await release(`probe-${randomUUID().slice(0, 8)}`);
    expect(free.status, free.text).toBe(200);
  });

  // Last but the check below: the map it saves would route the saves of the tests before it.
  it('1c. the folder map (DEV-20545): a reader sees the entries of the folders they read, and no line of a hidden one', async () => {
    // A landing folder of its own, which no other test names.
    const landing = `landing-${randomUUID().slice(0, 8)}`;
    expect((await send(admin, 'POST', 'folders', { path: landing })).status).toBe(201);
    const line = marker('mapline');
    const open = 'Notes anyone may read';
    const saved = await send(admin, 'PUT', 'folder-map', {
      landing,
      entries: [
        {
          folder: FOLDER.hidden,
          description: `Acme: ${line}`,
          repos: ['acme-repo'],
          similarity: false,
        },
        { folder: 'notes', description: open, repos: [], similarity: true },
      ],
    });
    expect(saved.status, saved.text.slice(0, 300)).toBe(200);
    expect(((saved.json?.entries ?? []) as Json[]).map((entry) => entry.folder)).toEqual([
      FOLDER.hidden,
      'notes',
    ]);
    const hiddenWords = [line, 'acme-repo'];
    for (const reader of readers) {
      const asks: [string, Reply][] = [
        ['GET folder-map', await send(reader.token, 'GET', 'folder-map')],
        ['tool folder_map', await tool(reader.token, 'folder_map', {})],
      ];
      for (const [op, reply] of asks) {
        const what = `${op} as ${reader.name}: ${reply.status} ${reply.text.slice(0, 300)}`;
        probe(op, reader, reply, [], [...secretsFor(reader), FOLDER.hidden, ...hiddenWords]);
        expect.soft(reply.status, what).toBe(200);
        // The folder every reader reads is there: the reply is the map, not an empty answer.
        expect.soft(reply.text, what).toContain(open);
      }
      // A reader is no admin who is a person: it may not write the map.
      const put = await send(reader.token, 'PUT', 'folder-map', { landing, entries: [] });
      expect.soft(put.status, `PUT folder-map as ${reader.name}`).toBe(403);
    }
  }, 300_000);

  // After 1c: it saves a map of its own and sets the capture folder, then puts both back.
  it('1d. the router widens no readers (DEV-20545): a session in a restricted capture folder stays there, whatever the map says', async () => {
    // clients/acme is restricted (acme-team): made the capture folder, a session a@test captures
    // there is read by acme-team alone. The map files its repository into notes, which all four
    // readers read. a@test may write notes, so only the readers check keeps the memory in place.
    const repo = `acme-router-${randomUUID().slice(0, 8)}`;
    const landing = `landing-${randomUUID().slice(0, 8)}`;
    const said = marker('routedsession');
    const learned = marker('routedmemory');
    expect((await send(admin, 'POST', 'folders', { path: landing })).status).toBe(201);
    const workspace = async (captureFolder: string | null) =>
      (await rest(stack, admin).patch(`/v1/workspaces/${W}`, { captureFolder })).status;
    expect(await workspace(FOLDER.hidden)).toBe(200);
    try {
      const saved = await send(admin, 'PUT', 'folder-map', {
        landing,
        entries: [
          {
            folder: 'notes',
            description: 'Notes anyone may read',
            repos: [repo],
            similarity: true,
          },
        ],
      });
      expect(saved.status, saved.text.slice(0, 300)).toBe(200);
      // The tests before this one post sessions no tick has read yet. Read them first, so the
      // answer scripted below goes to this session and not to the first of them.
      await stack.tick();
      await stack.runJobs();
      await stack.model.script([
        {
          answer: {
            items: [{ text: `The router keeps ${learned}.`, quote: said, kind: 'fact' }],
          },
        },
      ]);
      const session = await postSession(
        stack,
        a,
        `user: ${said}\nassistant: Noted, it stays with Acme.`,
        { folder: FOLDER.hidden, repo },
      );
      expect(session.status, JSON.stringify(session.body)).toBe(201);
      await stack.tick();
      await stack.runJobs();
      // The loop saved it in the capture folder, and said why it did not file it.
      const rows = await stack.adminSql`
        select m.id::text as id, n.path from memories m
          join nodes n on n.id = m.folder_node_id
         where m.source_item_id = ${session.body.id}`;
      expect(rows.map((row) => row.path)).toEqual([FOLDER.hidden]);
      const [event] = await stack.adminSql`
        select detail from audit_events
         where action = 'loop.merge' and resource_id = ${rows[0]?.id as string}`;
      expect(event?.detail).toMatchObject({ route: 'stayed', why: 'readers' });
      // No reader finds the memory, its quote or the session by the markers, in notes or anywhere.
      const words = [said, learned, rows[0]?.id as string, session.body.id as string];
      for (const reader of readers) {
        const secrets = [...secretsFor(reader), ...words];
        for (const m of [said, learned]) {
          probe(
            'POST search',
            reader,
            await send(reader.token, 'POST', 'search', { query: m, limit: 50 }),
            [m],
            secrets,
          );
          probe(
            'tool search',
            reader,
            await tool(reader.token, 'search', { query: m }),
            [m],
            secrets,
          );
        }
        const byId = probe(
          'GET memories/{id}',
          reader,
          await send(reader.token, 'GET', `memories/${rows[0]?.id}`),
          [rows[0]?.id as string],
          secrets,
        );
        expect.soft([403, 404], `GET memories/{id} as ${reader.name}`).toContain(byId.status);
        // The list of notes, where the map would have filed it (76-memories-list probes the list).
        const listed = await send(reader.token, 'GET', 'memories?folder=notes&limit=200');
        expect
          .soft(
            words.filter((word) => listed.text.includes(word)),
            `GET memories?folder=notes as ${reader.name}`,
          )
          .toEqual([]);
      }
    } finally {
      expect(await workspace('sessions')).toBe(200);
    }
  }, 300_000);

  it('1e. the access rules (DEV-32617): nobody but an admin learns that there is one, from any route', async () => {
    const line = marker('rulesentence');
    const agent = await send(admin, 'POST', 'agents', {
      name: 'admin-claude',
      owner: 'admin@test',
    });
    expect(agent.status, agent.text).toBe(201);
    const key = await send(admin, 'POST', `agents/${agent.json.id}/keys`, {});
    expect(key.status, key.text).toBe(201);
    // a@test reads everything the readers may not, and is no admin. The last acts for the admin.
    const strangers: Reader[] = [
      ...readers,
      { name: 'a@test', token: a, id: aId },
      { name: "admin@test's agent", token: key.json.key, id: agent.json.id },
    ];
    const audience = { principalIds: [aId], groupIds: [ids.acmeTeam] };
    /** What each stranger gets from every route of the rules, for this rule id. */
    const answers = async (rule: string, secrets: string[]) => {
      const asks: [string, string, string, unknown?][] = [
        ['GET access-rules', 'GET', 'access-rules'],
        ['POST access-rules', 'POST', 'access-rules', { sentence: 'Any rule', ...audience }],
        ['PUT access-rules/{id}/audience', 'PUT', `access-rules/${rule}/audience`, audience],
        ['DELETE access-rules/{id}', 'DELETE', `access-rules/${rule}`],
      ];
      const out: Record<string, unknown> = {};
      for (const stranger of strangers) {
        for (const [op, method, path, body] of asks) {
          const reply = await send(stranger.token, method, path, body);
          probe(op, stranger, reply, [rule], secrets);
          expect.soft(reply.status, `${op} as ${stranger.name}`).toBe(403);
          out[`${op} as ${stranger.name}`] = shape(reply, rule);
        }
        // What they do is in 99-access-rule-switch.test.ts (probed-elsewhere.ts).
        for (const [method, path, body] of [
          ['POST', `access-rules/${rule}/preview`],
          ['GET', `access-rules/${rule}/preview`],
          ['POST', `access-rules/${rule}/activate`],
        ] as [string, string, unknown?][]) {
          const reply = await send(stranger.token, method, path, body);
          expect.soft(reply.status, `${method} ${path} as ${stranger.name}`).toBe(403);
          out[`${method} ${path.replace(rule, '')} as ${stranger.name}`] = shape(reply, rule);
        }
        // Not an admin's alone (DEV-32618, 99-access-rule-overrule.test.ts): a@test wrote the memory,
        // and is told of a rule that is there what they are told of one that is not.
        const own = stranger.name === 'a@test';
        const chosen = await send(stranger.token, 'PUT', `memories/${ids.memory}/access`, {
          ruleIds: [rule],
        });
        expect.soft(chosen.status, `overrule as ${stranger.name}`).toBe(own ? 400 : 404);
        out[`overrule as ${stranger.name}`] = shape(chosen, rule);
      }
      return out;
    };
    expect((await send(admin, 'GET', 'access-rules')).json).toEqual({ data: [] });
    const without = await answers(randomUUID(), []);

    const made = await send(admin, 'POST', 'access-rules', {
      sentence: `Everything about ${line}`,
      ...audience,
    });
    expect(made.status, made.text).toBe(201);
    const rule = made.json.id as string;
    expect(await answers(rule, [line, rule])).toEqual(without);
    // And the strangers changed nothing.
    expect((await send(admin, 'GET', 'access-rules')).json).toEqual({ data: [made.json] });
    const removed = await send(admin, 'DELETE', `access-rules/${rule}`);
    expect([removed.status, removed.json]).toEqual([200, { opened: 0 }]);
    // No event of it holds the sentence.
    expect(JSON.stringify(await auditEvents())).not.toContain(line);
  }, 300_000);

  const turn = async (agentMessages: boolean) => {
    const reply = await send(admin, 'PATCH', `/v1/workspaces/${W}`, { agentMessages });
    expect(reply.status, reply.text).toBe(200);
  };
  const register = (token: string, input: Json = {}) =>
    send(token, 'PUT', 'agent-sessions', {
      harness: 'claude-code',
      session: randomUUID(),
      state: 'working',
      ...input,
    });

  it("1f. agent messages (DEV-33602): somebody else's session and its mail answer as one that is not there", async () => {
    const line = marker('agentmessage');
    await turn(true);
    const from = (await register(a)).json.address as string;
    const session = { private: true, task: `Task ${line}`, repo: line, branch: line };
    const hiddenOne = (await register(a, session)).json.address as string;
    const message = { from, to: hiddenOne, text: `Message ${line}` };
    expect((await send(a, 'POST', 'agent-messages', message)).status).toBe(201);
    const waits = async () =>
      (await send(a, 'GET', `agent-messages/waiting?session=${hiddenOne}`)).json.data as Json[];
    const [mail] = await waits();
    expect(mail.show).toContain(line);
    // Its own person finds it, by the start of the word too.
    const search = (token: string, word: string) =>
      send(token, 'POST', 'agent-board/search', { q: word, limit: 1 });
    const begun = line.slice(0, -3);
    for (const word of [line, begun]) {
      const mine = await search(a, word);
      expect([mine.status, mine.json.found?.talks.data.length], mine.text).toEqual([200, 1]);
    }
    const [placed] = await stack.adminSql`
      select talk_id from agent_messages where id = ${mail.id}`;
    const answerOp = 'POST agent-board/talks/{talk}/answer';
    const file = { repo: 'acme-app', path: 'src/billing.ts' };
    const touched = await send(a, 'POST', 'agent-files', { session: hiddenOne, ...file });
    expect(touched.status, touched.text).toBe(204);

    // Everybody looks at the board, an hour after they last did. One answer fits every summary.
    await stack.adminSql`update agent_talks set last_at = last_at - interval '3 minutes'`;
    await stack.adminSql`
      insert into agent_board_visits (workspace_id, person_id, since)
      select m.workspace_id, m.principal_id, now() - interval '1 hour'
        from workspace_members m join workspaces w on w.id = m.workspace_id where w.slug = ${W}`;
    const answer = {
      ...{ label: 'Job', title: `Outcome ${line}`, now: 'Done', summary: `Summary ${line}` },
      ...{
        detail: null,
        state: 'settled',
        messages: [],
        unanswered: [],
        question: null,
        options: [],
      },
      text: `[Paragraph ${line}](T1)`,
    };
    await stack.model.script(Array.from({ length: 6 }, () => ({ answer })));
    await stack.runQueue(QUEUES.messageSummaryTick);
    const top = (token: string) => send(token, 'GET', 'agent-board/brief');
    expect((await top(a)).json.state).toBe('writing');
    await stack.runJobs();
    expect((await top(a)).json).toMatchObject({ state: 'ready', messages: 1 });
    expect((await top(a)).text).toContain(`Paragraph ${line}`);
    await stack.model.script([]);

    for (const reader of [...readers, adminReader]) {
      const answersTalk = async (talk: string) => {
        const path = `agent-board/talks/${talk}/answer`;
        const reply = await send(reader.token, 'POST', path, { text: 'Hi' });
        return shape(probe(answerOp, reader, reply, [talk], [line, hiddenOne, mail.id]), talk);
      };
      const refused = await answersTalk(placed?.talk_id);
      const isAgent = reader.name === 'b-claude' || reader.name === PREFIX;
      expect(refused.status, `${answerOp} as ${reader.name}`).toBe(isAgent ? 403 : 404);
      expect(refused, reader.name).toEqual(await answersTalk(randomUUID()));

      const own = (await register(reader.token)).json.address as string;
      const answers = async (address: string) => {
        const text = 'Hi';
        const asks: [string, () => Promise<Reply>][] = [
          [
            'GET agent-messages/waiting',
            () => send(reader.token, 'GET', `agent-messages/waiting?session=${address}`),
          ],
          [
            'GET agent-messages/unanswered',
            () => send(reader.token, 'GET', `agent-messages/unanswered?session=${address}`),
          ],
          [
            'tool message',
            () => tool(reader.token, 'message', { from: address, unanswered: true }),
          ],
          [
            'GET agent-messages/line',
            () => send(reader.token, 'GET', `agent-messages/line?session=${address}`),
          ],
          [
            'POST agent-messages/received',
            () =>
              send(reader.token, 'POST', 'agent-messages/received', {
                session: address,
                ids: [mail.id],
              }),
          ],
          [
            'POST agent-messages',
            () => send(reader.token, 'POST', 'agent-messages', { from: address, to: own, text }),
          ],
          [
            'POST agent-files',
            () => send(reader.token, 'POST', 'agent-files', { session: address, ...file }),
          ],
          [
            'POST agent-messages',
            () =>
              send(reader.token, 'POST', 'agent-messages', {
                from: address,
                to: 'sub-agents',
                text,
              }),
          ],
          ['GET agent-sessions', () => send(reader.token, 'GET', `agent-sessions?from=${address}`)],
          ['tool message', () => tool(reader.token, 'message', { from: address, find: '' })],
        ];
        // The key limited to notes is a@test's own agent's, and those may write to each other.
        if (reader.name !== PREFIX) {
          asks.push(
            [
              'GET agent-messages',
              () => send(reader.token, 'GET', `agent-messages?with=${address}`),
            ],
            [
              'POST agent-messages',
              () => send(reader.token, 'POST', 'agent-messages', { from: own, to: address, text }),
            ],
            ['tool message', () => tool(reader.token, 'message', { from: own, to: address, text })],
          );
        }
        const out: unknown[] = [];
        for (const [op, ask] of asks) {
          const reply = probe(op, reader, await ask(), [address], [line, hiddenOne, mail.id]);
          expect.soft(reply.status, `${op} as ${reader.name}`).toBe(404);
          out.push([op, shape(reply, address)]);
        }
        return out;
      };
      expect(await answers(hiddenOne), reader.name).toEqual(await answers('zzzz'));
      // Nor is it among everything the reader may read.
      const all = await send(reader.token, 'GET', 'agent-messages');
      probe('GET agent-messages', reader, all, [], [line, hiddenOne, mail.id]);
      expect(all.status, all.text).toBe(200);
      // A search for its words answers what one for a word nobody wrote does.
      const finds = async (word: string) => {
        const reply = await search(reader.token, word);
        probe('POST agent-board/search', reader, reply, [word], [line, hiddenOne, mail.id]);
        expect.soft(reply.status, reader.name).toBe(reader.name === PREFIX ? 403 : 200);
        return shape(reply, word);
      };
      const nowhere = await finds('zzzzqqqq');
      for (const word of [line, begun]) expect(await finds(word), reader.name).toEqual(nowhere);
      if (reader.name === PREFIX) {
        // It knows that session is there, and reads only what its own sessions sent and got.
        const its = await send(reader.token, 'GET', `agent-messages?with=${hiddenOne}`);
        expect([its.status, its.json]).toEqual([200, { data: [] }]);
      } else {
        // Nor is it found: not among the newest, not by a word of its task, not by its address.
        for (const find of ['', 'task', hiddenOne]) {
          const query = `agent-sessions?find=${q(find)}&from=${own}`;
          const found = await send(reader.token, 'GET', query);
          probe('GET agent-sessions', reader, found, [find], [line, hiddenOne]);
          expect(found.status, `${reader.name} finds ${find}`).toBe(200);
          const lines = await tool(reader.token, 'message', { from: own, find });
          probe('tool message', reader, lines, [find], [line, hiddenOne]);
          if (find === hiddenOne) {
            expect(found.json, reader.name).toEqual({ data: [] });
            expect(lines.json, reader.name).toEqual({ agents: [] });
          }
        }
        // Named as the one that started a session, it is left out like one that is not there.
        const started = await register(reader.token, { parent: hiddenOne });
        probe('PUT agent-sessions', reader, started, [], [line, hiddenOne]);
        expect(started.json.orchestrator, reader.name).toBeNull();
        // Who changes the file it changed hears nothing of it.
        const same = await send(reader.token, 'POST', 'agent-files', { session: own, ...file });
        expect([same.status, same.text], reader.name).toEqual([204, '']);
        const told = await send(reader.token, 'GET', `agent-messages/waiting?session=${own}`);
        probe('GET agent-messages/waiting', reader, told, [], [line, hiddenOne]);
      }
      // A talk they may not read is not even counted.
      const brief = probe('GET agent-board/brief', reader, await top(reader.token), [], [line]);
      if (reader.name === PREFIX) expect(brief.status).toBe(403);
      else expect(brief.json).toMatchObject({ state: 'none', text: [], messages: 0 });
    }
    expect(await waits()).toEqual([mail]);
    expect(JSON.stringify(await auditEvents())).not.toContain(line);
    await turn(false);
  }, 300_000);

  it("1g. the message board (DEV-33778): a private session's talk, job and notes answer as ones that are not there, and no list tells of them", async () => {
    const line = marker('agentboard');
    await turn(true);
    /** A job of a@test's: a session and its helper, which sends it a note and asks it something. */
    const work = async (text: string, input: Json = {}) => {
      const session = randomUUID();
      const lead = (await register(a, { session, ...input })).json.address as string;
      const inside = await register(a, { session, agent: 'helper', ...input });
      const helper = inside.json.address as string;
      for (const needsReply of [false, true]) {
        const mail = { from: helper, to: lead, text: `${text} ${needsReply}`, needsReply };
        const sent = await send(a, 'POST', 'agent-messages', mail);
        expect(sent.status, sent.text).toBe(201);
      }
      const { json } = await send(a, 'GET', 'agent-board/talks?limit=1');
      const { id: talk, jobs } = json.data[0];
      const of = (await send(a, 'GET', `agent-board/jobs/${jobs[0]}`)).json;
      return { talk, job: jobs[0], helper: of.helpers[0].agent } as Record<string, string>;
    };
    const open = await work('Open');
    const lists: [string, string][] = [
      ...['', `?person=${aId}`].flatMap((query): [string, string][] => [
        ['GET agent-board', `agent-board${query}`],
        ['GET agent-board/jobs', `agent-board/jobs${query}`],
      ]),
      ...['all', 'needs', 'waiting', 'between', 'inside', 'starred', 'done'].map(
        (list): [string, string] => ['GET agent-board/talks', `agent-board/talks?list=${list}`],
      ),
    ];
    const others = [...readers, adminReader];
    let secrets: string[] = [line];
    /** All lists as this reader gets them, but for when the reader looked last. */
    const screens = async (reader: Reader) => {
      const out: unknown[] = [];
      for (const [op, path] of lists) {
        const reply = probe(op, reader, await send(reader.token, 'GET', path), [], secrets);
        expect
          .soft(reply.status, `${path} as ${reader.name}`)
          .toBe(reader.name === PREFIX ? 403 : 200);
        out.push([path, { ...reply.json, since: undefined }]);
      }
      return out;
    };
    const without = new Map<string, unknown>();
    for (const reader of others) without.set(reader.name, await screens(reader));
    expect(JSON.stringify(without.get('b@test'))).toContain(open.talk);

    const hiddenOne = await work(line, { private: true, task: line, repo: line, branch: line });
    expect(hiddenOne.job).not.toBe(open.job);
    const hers = await send(a, 'GET', 'agent-board');
    for (const secret of [line, hiddenOne.talk, hiddenOne.job]) expect(hers.text).toContain(secret);
    expect(hers.json.notes.count).toBe(2);
    secrets = [line, ...Object.values(hiddenOne)];

    for (const reader of others) {
      expect(await screens(reader), reader.name).toEqual(without.get(reader.name));
      const answers = async (is: (hidden: string) => string) => {
        const [talk, job, helper] = [hiddenOne.talk, hiddenOne.job, hiddenOne.helper].map((id) =>
          is(id as string),
        ) as [string, string, string];
        const asks: [op: string, status: number, id: string, method: string, path: string][] = [
          ['GET agent-board/talks/{talk}', 404, talk, 'GET', `talks/${talk}`],
          ['PUT agent-board/talks/{talk}/mark', 404, talk, 'PUT', `talks/${talk}/mark`],
          ['GET agent-board/jobs/{job}', 404, job, 'GET', `jobs/${job}`],
          ['GET agent-board/jobs/{job}/notes', 404, job, 'GET', `jobs/${job}/notes`],
          ['GET agent-board/talks', 200, job, 'GET', `talks?job=${job}`],
          [
            'GET agent-board/jobs/{job}/notes',
            200,
            helper,
            'GET',
            `jobs/${open.job}/notes?agent=${helper}`,
          ],
        ];
        const out: unknown[] = [];
        for (const [op, status, id, method, path] of asks) {
          const body = method === 'PUT' ? { starred: true } : undefined;
          const reply = await send(reader.token, method, `agent-board/${path}`, body);
          probe(op, reader, reply, [id], secrets);
          // An agent marks nothing, and the key limited to a folder sees no board.
          const agent = reader.name === 'b-claude' && method === 'PUT';
          expect
            .soft(reply.status, `${op} as ${reader.name}`)
            .toBe(agent || reader.name === PREFIX ? 403 : status);
          out.push([op, shape(reply, id)]);
        }
        return out;
      };
      expect(await answers((id) => id), reader.name).toEqual(await answers(() => randomUUID()));
    }
    // Nobody's star reached it.
    expect((await send(a, 'GET', `agent-board/talks/${hiddenOne.talk}`)).json.talk.starred).toBe(
      false,
    );
    expect(JSON.stringify(await auditEvents())).not.toContain(line);
    await turn(false);
  }, 300_000);

  it('probed every entry of PROBED in this run', () => {
    expect(PROBED.filter((entry) => !probed.has(entry))).toEqual([]);
  });
});
