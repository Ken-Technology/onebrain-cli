import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { log } from '@onebrain/core';
import { type Caller, MEMORY_KINDS } from '@onebrain/db';
import {
  appCalled,
  busyError,
  type Ctx,
  DomainError,
  forget,
  fromDatabaseError,
  getFile,
  getFolderMap,
  getMemory,
  getSkill,
  isDatabaseAway,
  listSkills,
  listTree,
  moveMemories,
  normalizePath,
  pgErrorCode,
  putFile,
  recordDenied,
  remember,
  type SearchResult,
  search,
  splitReference,
  takeForClient,
} from '@onebrain/domain';
import { z } from 'zod';
import { checkRate, LIMITED_TOOLS } from '../rate-limit.ts';
import { registerAgentTools } from './agent-tools.ts';
import { inOrder } from './batch.ts';
import type { McpAccess } from './caller.ts';
import { allowedHosts, cleanDeep, cleanText } from './clean.ts';
import {
  fileItem,
  frame,
  fullSearchItem,
  mapItem,
  memoryItem,
  nodeItem,
  savedItem,
  searchItem,
  skillItem,
  writtenItem,
} from './items.ts';
import { registerMessage } from './message.ts';
import { once } from './once.ts';

export type ToolResult = { content: { type: 'text'; text: string }[]; isError?: boolean };

// The REST error body: { error: { code, message, ...extra } }, so a conflict names currentVersion.
const failure = (
  code: string,
  message: string,
  extra: Record<string, unknown> = {},
): ToolResult => ({
  isError: true,
  content: [{ type: 'text', text: JSON.stringify({ error: { code, message, ...extra } }) }],
});

// The bounds of the REST schemas in schemas/content.ts.
const path = z.string().min(1).max(1024); // PathSchema
const question = z.string().trim().min(1).max(500); // SearchBody's query
/**
 * How many hits a question is answered with when the call names no limit (DEV-35567). The domain's
 * own default, REST's, is 10; the CLI holds the same number (apps/cli/src/commands/search.ts).
 */
const SEARCH_HITS = 8;
const sourceRef = z.object({
  kind: z.string().min(1).max(50),
  ref: z.string().max(500).nullable(),
}); // SourceRefSchema

/** A verdict as the search tool takes it: on a memory or a skill by its id, on a file by its path. */
type Verdict = {
  kind: 'memory' | 'file' | 'skill';
  id?: string;
  path?: string;
  verdict: 'useful' | 'wrong' | 'not_relevant';
};
/** The verdict as the domain takes it. A file hit has no id (items.ts), so a file goes by its path. */
function feedbackOf({ kind, id, path: at, verdict }: Verdict) {
  if ((id === undefined) === (at === undefined)) {
    throw new DomainError('invalid_request', 'feedback takes an id, or the path of a file');
  }
  if (id !== undefined) return { kind, id, verdict };
  if (kind !== 'file') {
    throw new DomainError('invalid_request', 'feedback by path is for a file: pass the id');
  }
  return { kind, path: at as string, verdict };
}

/**
 * The tools, in their fixed order. Each wraps the domain function behind its REST route. All but
 * write are listed (server.ts), message only for a workspace that has messages on, and the tools over
 * the coding agents only for a caller whose scopes open them.
 */
export function registerTools(
  server: McpServer,
  ctx: Ctx,
  access: McpAccess,
  clientSession?: string,
): void {
  const hosts = allowedHosts(ctx.env.LINK_ALLOWLIST, ctx.env.PUBLIC_URL);
  // Every tool runs through here: the workspace check, the domain call, cleaning, errors. Each
  // domain call checks the workspace key itself (list through listTree). A refusal is recorded as
  // access.denied, as app.onError does for REST, with the tool's name as the route. `calls` is how
  // many calls of the tool this one stands for: each counts against the rate limit. `text` cleans an
  // answer's texts and a refusal's words in place of cleanText.
  const run = async (
    tool: string,
    work: (caller: Caller) => Promise<unknown>,
    calls: number,
    text?: (text: string) => string,
  ): Promise<ToolResult> => {
    if (access.caller === null) {
      return failure('invalid_request', access.reason);
    }
    const caller = access.caller;
    const refusal = async (code: string) => {
      if (code === 'forbidden' || code === 'insufficient_scope') {
        await recordDenied(ctx.db, caller, { method: 'tools/call', route: tool, code });
      }
    };
    try {
      // The same limit as the REST routes (AMEM-102). /mcp is outside /v1: nothing counts twice.
      const kind = LIMITED_TOOLS[tool];
      if (kind) await checkRate(ctx, caller, kind, Date.now(), calls);
      const result = cleanDeep(await work(caller), hosts, text);
      return { content: [{ type: 'text', text: JSON.stringify(result) }] };
    } catch (error) {
      if (error instanceof DomainError) {
        await refusal(error.code);
        // Its words may quote what somebody wrote, the coding agents' server most of all.
        const words = text ? text(error.message) : cleanText(error.message, hosts);
        return failure(error.code, words, error.extra);
      }
      // A deadlock or a serialization failure is busy, as app.onError answers it for REST (with
      // Retry-After there). Nothing changed and nothing is recorded.
      const busy = busyError(error);
      if (busy) {
        log[isDatabaseAway(error) ? 'error' : 'warn']('MCP tool met a busy database', {
          requestId: caller.requestId,
          code: pgErrorCode(error),
        });
        return failure(busy.code, busy.message, busy.extra);
      }
      // A row-level-security refusal becomes forbidden, the way app.onError maps it for REST. Any
      // other 42501 (a missing grant) and OB001 are bugs: null here, so internal_error below.
      const refused = fromDatabaseError(error);
      if (refused) {
        await refusal(refused.code);
        return failure(refused.code, refused.message);
      }
      // The client left and the search ended for it: nobody reads this answer, and it is no fault.
      if ((error as Error).name === 'AbortError' && access.signal?.aborted) {
        return failure('aborted', 'The client closed the request');
      }
      // Never String(error): a database error's message holds the query's parameters (app.ts does the same).
      log.error('MCP tool failed', {
        requestId: caller.requestId,
        name: (error as Error).name,
        code: pgErrorCode(error),
      });
      return failure('internal_error', 'Something went wrong');
    }
  };
  /**
   * What waits for the agent of a client with no hooks, as it reads it: at its fixed address, and
   * at the one of its client session. An app that sent no session gets none, and is only marked as
   * having called. Never throws: the tool did its work, and its answer goes out whatever happens here.
   */
  const mail = async (caller: Caller, session: string | undefined): Promise<string[]> => {
    try {
      if (session === undefined) {
        await appCalled(ctx, caller);
        return [];
      }
      const { intro, messages } = await takeForClient(ctx, caller, session);
      if (messages.length === 0) return [];
      // The agent of a fixed address reads what a message is in front of each lot (hookless.ts).
      return [...(intro ? [intro] : []), messages.map(({ show }) => show).join('\n')];
    } catch (error) {
      log.warn('Messages for a client with no hooks failed', {
        requestId: caller.requestId,
        name: (error as Error).name,
        code: error instanceof DomainError ? error.code : pgErrorCode(error),
      });
      return [];
    }
  };
  // Each tool's answer, and after it, as texts of their own: what the tool has to `say` to the
  // agent, also when it failed, and that mail. Any other client has no clientSession and is no app
  // of a person's, and pays nothing for it.
  const answer = async (
    tool: string,
    work: (caller: Caller, say: (note: string) => void, took: () => void) => Promise<unknown>,
    calls = 1,
    text?: (text: string) => string,
  ): Promise<ToolResult> => {
    const notes: string[] = [];
    // A call that handed out the mail itself (message with take) gets none behind its answer: the
    // two together would be twice what one answer may carry.
    let taken = false;
    const said = (note: string) => notes.push(note);
    const taking = (caller: Caller) => work(caller, said, () => (taken = true));
    const result = await run(tool, taking, calls, text);
    if (access.caller && (clientSession || access.caller.app) && !taken) {
      notes.push(...(await mail(access.caller, clientSession)));
    }
    if (notes.length === 0) return result;
    const more = notes.map((text) => ({ type: 'text' as const, text }));
    return { ...result, content: [...result.content, ...more] };
  };

  server.registerTool(
    'search',
    once('search', () => ({
      title: 'Search',
      // Hints (AMEM-105). Reads only: the audit event a read records changes none of the caller's
      // data. openWorldHint is false on all: each acts on the caller's own workspace. In a
      // workspace on a remote embeddings endpoint, search does send the query text out to it.
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      description:
        'Search the files, skills and memories you may read in your One Brain workspace. Use it before non-trivial work. Several questions fit in one call: when you have more than one, put the first in query and up to 4 more in also instead of calling search again. Answers the 8 best hits unless limit names another number. Hits after the fifth show the start of their text: read has the rest.',
      // SearchBody. REST defaults limit to 10; here it is SEARCH_HITS.
      inputSchema: {
        query: question,
        also: z
          .array(question)
          .max(4)
          .describe(
            'Up to 4 more questions with the same filters, asked in this call instead of calling search again. Each is answered in more, in this order.',
          )
          .optional(),
        kinds: z.array(z.enum(['file', 'skill', 'memory'])).optional(),
        folder: path.optional(),
        limit: z.number().int().min(1).max(50).optional(),
        minConfidence: z.number().min(0).max(1).optional(),
        scope: z.array(path).max(20).optional(),
        includeArchived: z.boolean().optional(),
        full: z
          .boolean()
          .describe(
            "Every field of a hit (also a file's id, source, sourceTier, title, score, match) and every snippet whole.",
          )
          .optional(),
        feedback: z
          .object({
            kind: z.enum(['memory', 'file', 'skill']),
            id: z.uuid().optional(),
            path: path.optional(),
            verdict: z.enum(['useful', 'wrong', 'not_relevant']),
          })
          .describe(
            'Your verdict on a hit of an earlier search: a memory or a skill by its id, a file by its path.',
          )
          .optional(),
      },
    })),
    ({ also, full, ...first }) =>
      answer(
        'search',
        async (caller) => {
          const { feedback: verdict, ...filters } = first; // the verdict goes with query alone
          const asked = { ...filters, ...(verdict ? { feedback: feedbackOf(verdict) } : {}) };
          const questions = [asked, ...(also ?? []).map((query) => ({ ...filters, query }))];
          const shown: (hit: SearchResult, at: number) => object = full
            ? fullSearchItem
            : searchItem;
          const [answered, ...more] = await inOrder(questions, access, async (one) => {
            const result = await search(ctx, caller, {
              ...one,
              limit: one.limit ?? SEARCH_HITS,
              signal: access.signal,
            });
            return { data: result.data.map(shown), vector: result.vector };
          });
          // query's answer is the frame's own: with its error and no items when it was busy.
          const { data, ...extra } = { data: [], ...answered };
          return {
            ...frame(caller, data, extra),
            ...(also ? { more: more.map((one, i) => ({ query: also[i], ...one })) } : {}),
          };
        },
        1 + (also?.length ?? 0),
      ),
  );

  server.registerTool(
    'read',
    once('read', () => ({
      title: 'Read',
      // Reads only.
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      description:
        'Read a file or a skill folder by path, or a memory by id. A search hit names the parts of a file that matched after its path (notes/plan.md:3+6-7): read with that returns those parts (the whole file when they are half of it), with the path alone the whole file. Several memories fit in one call: when you want more than one, put up to 20 in ids instead of calling read again. Pass exactly one of path, id and ids.',
      inputSchema: {
        path: path.optional(),
        id: z.uuid().optional(),
        ids: z
          .array(z.uuid())
          .min(1)
          .max(20)
          .describe(
            'Up to 20 memory ids, read in this call instead of calling read again for each. Each is answered in data, in this order.',
          )
          .optional(),
        // About the item being read: with path or id, not ids.
        feedback: z.enum(['useful', 'wrong', 'not_relevant']).optional(),
      },
    })),
    (input) =>
      answer('read', async (caller) => {
        if (input.ids !== undefined) {
          if (input.path !== undefined || input.id !== undefined) {
            throw new DomainError('invalid_request', 'Pass only one of path, id and ids');
          }
          if (input.feedback !== undefined) {
            throw new DomainError(
              'invalid_request',
              'feedback is about one item: pass it with path or id',
            );
          }
          const ids = input.ids;
          const read = await inOrder(ids, access, async (id) => {
            try {
              return memoryItem(await getMemory(ctx, caller, { id }));
            } catch (error) {
              if (!(error instanceof DomainError) || error.code !== 'not_found') throw error;
              // As a single read words it.
              return { error: { code: error.code, message: error.message, ...error.extra } };
            }
          });
          // No kind on one that failed: it is no memory.
          return frame(
            caller,
            read.map((item, i) => ({ id: ids[i], ...item })),
          );
        }
        if ((input.path === undefined) === (input.id === undefined)) {
          throw new DomainError('invalid_request', 'Pass either path or id');
        }
        if (input.id !== undefined) {
          const memory = await getMemory(ctx, caller, { id: input.id, feedback: input.feedback });
          return frame(caller, [memoryItem(memory)]);
        }
        // A hit's reference: the path, then the parts that matched.
        const { path: wanted, parts } = splitReference(input.path as string);
        try {
          const file = await getFile(ctx, caller, {
            path: wanted,
            feedback: input.feedback,
            ...(parts ? { parts } : {}),
          });
          return frame(caller, [fileItem(file)]);
        } catch (error) {
          if (
            !(error instanceof DomainError) ||
            !['not_found', 'invalid_request'].includes(error.code)
          ) {
            throw error;
          }
          // A skill folder is not a file. getFile normalized the path the same way, so an invalid
          // path throws the same invalid_request here. getFile's transaction rolled back, so the
          // verdict is recorded once, on the skill.
          const normalized = normalizePath(wanted);
          const name = normalized.split('/').at(-1) ?? '';
          const skill = await getSkill(ctx, caller, {
            name,
            path: normalized,
            feedback: input.feedback,
          }).catch(() => null);
          if (skill !== null) {
            return frame(caller, [skillItem(skill)]);
          }
          throw error;
        }
      }),
  );

  server.registerTool(
    'list',
    once('list', () => ({
      title: 'List',
      // Reads only.
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      description:
        "List a folder's children (the root when path is empty), or the skills you may use.",
      inputSchema: { path: z.string().max(1024).optional(), skills: z.boolean().optional() }, // TreeQuery
    })),
    (input) =>
      answer('list', async (caller) => {
        if (input.skills) {
          return frame(caller, (await listSkills(ctx, caller)).data.map(skillItem));
        }
        const tree = await listTree(ctx, caller, { path: input.path ?? '' });
        return frame(caller, tree.children.map(nodeItem), { folder: tree.node?.path ?? '' });
      }),
  );

  server.registerTool(
    'remember',
    once('remember', () => ({
      title: 'Remember',
      // Adds only. The same text in the same place returns the memory that exists.
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      description:
        "Save something worth keeping as a memory. A folder shares it with the workspace; with no folder, or a folder under me/, it is private to you. Duplicates are merged. Where the workspace has a folder map (the folder_map tool), a save to its landing folder, and a save with no folder by an agent of the workspace itself, is filed by the map: the answer's folder says where it went and routed says how (similarity, or landing: it waits there for the daily sweep). Name a folder of the map to file it yourself. The answer names the memory, not its text: read shows it whole.",
      // RememberBody
      inputSchema: {
        text: z.string().min(1).max(20_000),
        folder: path.optional(),
        private: z.boolean().optional(),
        source: sourceRef.optional(),
        kind: z.enum(MEMORY_KINDS).optional(),
      },
    })),
    (input) =>
      answer('remember', async (caller) => {
        const { memory } = await remember(ctx, caller, {
          text: input.text,
          folder: input.folder,
          visibility: input.private ? 'private' : undefined,
          source: input.source,
          kind: input.kind,
        });
        return frame(caller, [savedItem(memory, input.text)]);
      }),
  );

  server.registerTool(
    'write',
    once('write', () => ({
      title: 'Write',
      // Replaces a file's body in a direct folder. A second call makes a second version.
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
      description:
        'Create or change a file or skill. baseVersion defaults to the current version. The write applies at once as a new version, with history and undo, except a change to a skill: that is refused unless an admin set its folder to direct. In a folder an admin set to review, it is refused too: save a memory with remember instead. Text with instructions aimed at an AI (like "ignore previous instructions" or tool-call syntax) is refused: the error says why.',
      // PutFileBody
      inputSchema: {
        path,
        body: z.string().max(8_000_000), // a ceiling: FILE_MAX_BYTES is checked by putFile
        baseVersion: z.number().int().min(0).optional(),
        title: z.string().max(200).optional(),
        why: z.string().max(2000).optional(),
      },
    })),
    (input) =>
      answer('write', async (caller) => {
        const baseVersion = input.baseVersion ?? (await currentVersion(ctx, caller, input.path));
        const file = await putFile(ctx, caller, {
          path: input.path,
          body: input.body,
          baseVersion,
          title: input.title,
          why: input.why,
        });
        return frame(caller, [writtenItem(file)]);
      }),
  );

  server.registerTool(
    'forget',
    once('forget', () => ({
      title: 'Forget',
      // Retires a memory. A second call is refused, not repeated, so not idempotent.
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
      description:
        'Retire a memory that is wrong or out of date, with a reason. Pass a correction to replace it: the answer then names the retired memory and the new one.',
      // ForgetBody, and the id from the REST path
      inputSchema: {
        id: z.uuid(),
        reason: z.string().min(1).max(2000),
        correction: z.string().min(1).max(20_000).optional(),
      },
    })),
    (input) =>
      answer('forget', async (caller) => {
        const { memory, replacement } = await forget(ctx, caller, input);
        return frame(caller, [
          savedItem(memory),
          ...(replacement ? [savedItem(replacement, input.correction)] : []),
        ]);
      }),
  );

  server.registerTool(
    'move_memories',
    once('move_memories', () => ({
      title: 'Move memories',
      // Changes where memories are, and so who reads them; one that repeats a memory already in
      // the folder is retired into it. A second call with the same ids moves nothing more.
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
      description:
        "Move up to 200 memories to a folder by id. A memory's readers are its folder's, so a move changes who can read it: one in a folder you cannot write is skipped as forbidden, and so is one that would add readers unless the workspace lets agents do that, a memory moving into your person's private folder (me/...) that anyone but you, your person or its agents saved or saved into, or a merge that would copy a quote you cannot read. A memory that repeats one already in the folder is merged into it; one that cannot merge (untrusted text, or cited by an applied change) is skipped as refused, which sending again never changes; one whose text was forgotten there is skipped as forgotten. Answers how many moved and merged, and each id skipped with why. On a conflict error nothing moved: send the same call again. Pass from, a folder path, to move only memories still live and directly there; the rest are skipped as elsewhere.",
      // MoveMemoriesBody
      inputSchema: {
        ids: z.array(z.string().min(1).max(100)).min(1).max(200),
        to: path,
        from: path.optional(),
      },
    })),
    // The route's own answer: counts and skipped ids, no items to frame.
    (input) => answer('move_memories', (caller) => moveMemories(ctx, caller, input)),
  );

  server.registerTool(
    'folder_map',
    once('folder_map', () => ({
      title: 'Folder map',
      // Reads only: the map's settings, never a memory.
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      description:
        "Read where this workspace's memories go: the landing folder, and each folder of the map you may see with one line on what belongs there, the repositories whose sessions are filed there, and whether similarity may route there. Use it to pick the folder you name in remember or move_memories. tuning.on says whether saves are also filed by similarity. mapped false means the workspace has no map and nothing is routed; landing null with mapped true means you may not see the landing folder.",
      inputSchema: {},
    })),
    // Framed as every read is: a folder's line is workspace content, written by an admin.
    () =>
      answer('folder_map', async (caller) => {
        const map = await getFolderMap(ctx, caller);
        return frame(caller, map.entries.map(mapItem), {
          mapped: map.mapped,
          landing: map.landing,
          similarity: map.similarity,
          tuning: map.tuning,
        });
      }),
  );

  registerMessage(server, ctx, answer, clientSession);
  registerAgentTools(server, ctx, access, answer);
}

/** The file's current version, or 0 to create it. A read only for the version is not a use (M6). */
async function currentVersion(ctx: Ctx, caller: Caller, path: string): Promise<number> {
  try {
    return (await getFile(ctx, caller, { path, use: false })).version;
  } catch (error) {
    if (error instanceof DomainError && error.code === 'not_found') {
      return 0;
    }
    throw error;
  }
}
