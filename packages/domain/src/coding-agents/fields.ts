import { z } from 'zod';

// What the operations take (reads.ts, changes.ts), each field in one place. The names go over the
// bridge as they are, so they are the coding agents' own. What a value must be is theirs to say: here
// stands only its kind, so that a rule of theirs is written once.

export const text = (about: string) => z.string().min(1).describe(about);
export const texts = (about: string) => z.array(z.string().min(1)).min(1).describe(about);
/** A number from 1, or from 0 where it is a place. */
export const count = (about: string) => z.number().int().min(1).describe(about);
export const place = (about: string) => z.number().int().min(0).describe(about);
export const flag = (about: string) => z.boolean().describe(about);
/** What an item that needs a person is to them: the server says it of each (docs of agent_needs). */
export const needs = (about: string) => z.enum(['decision', 'work', 'limit']).describe(about);
export const optional = <S extends z.ZodRawShape>(shape: S) => z.object(shape).partial().shape;

export const chat = { id: text('The chat, by its id, like 261230-k3f9qa') };
export const files = texts('Files to send along, by the ids agent_file_add gave');

/** How much of a long answer, and from where. */
export const paged = optional({
  limit: count('How many at most'),
  cursor: text('Where to go on: `next` of the answer before'),
});
export const cut = optional({
  offset: place('Where to go on: `next` of the answer before. 0 is the start'),
  limit: count('How much at most'),
});

/** The model and how it works. */
export const model = optional({
  model: text('A model, by its id in agent_options'),
  effort: text('How hard the model thinks, one of those agent_options has for it'),
});
export const mode = optional({
  mode: z
    .enum(['auto', 'bypass'])
    .describe(
      'auto asks a person before what needs one. bypass is full access: only with agents:admin',
    ),
});

/** Which vendor, which account and which server. */
export const choice = optional({
  harness: text('claude, codex, grok, cursor or opencode'),
  account: text('An account of agent_accounts, or auto: the one with the most use left'),
  repo: text('A repository, by its name in agent_options'),
  box: text(
    'A server, by its name in agent_servers, or auto. A named one is never replaced but by a fallback',
  ),
  allowed_boxes: texts('The only servers auto and a fallback may take'),
  excluded_boxes: texts('Servers it must not run on'),
  on_capacity: z
    .enum(['fail', 'queue', 'fallback'])
    .describe(
      'When there is no free slot: fail (as without this), queue the start, or fallback to another of allowed_boxes',
    ),
});

/** What a start and a sub-agent have in common. */
export const launch = {
  ...optional({
    prompt: text(
      'What the agent is to do. Only with a skill to invoke, or with files, can it be left out',
    ),
  }),
  ...choice,
  ...model,
  ...mode,
  ...optional({
    title: text('A title. Without one it is made from the prompt'),
    provider: text('The provider of the model, where a harness has several'),
    base: text('The branch a new worktree is cut from'),
    worktree: z
      .enum(['new', 'existing', 'shared', 'none'])
      .describe(
        "new: one of its own. existing: the one at cwd. shared: its parent's. none: no repository",
      ),
    worktree_name: text('A name for a new worktree and its branch'),
    cwd: text('The folder of an existing worktree on the server'),
    skills: z
      .array(
        z.strictObject({
          id: text('Like ken-plugins:<plugin>:<skill>, onebrain:<path> or repo:<repo>:<skill>'),
          ...optional({
            mode: z
              .enum(['attach', 'invoke'])
              .describe('attach (as without this): it is there to use. invoke: run it at once'),
            args: text('What to run it with'),
            version: text('A version to pin'),
          }),
        }),
      )
      .min(1)
      .describe('Skills it gets, by their ids in agent_skills_list. One of them can be invoked'),
    files,
  }),
};
