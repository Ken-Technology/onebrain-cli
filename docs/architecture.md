# One Brain architecture

How One Brain is built and how it works now. The first three sections are enough to find your way in the code; the rest is one part each. The details have pages of their own, linked where they belong.

## The parts

```mermaid
flowchart LR
  subgraph machine [A person's machine]
    clients[Claude Code, Codex, Cursor, Gemini CLI]
    cli[onebrain: hooks, MCP server, sender]
    clients --- cli
  end
  subgraph server [The server]
    api[apps/api: REST, MCP, admin page]
    worker[apps/worker: jobs, embedding model]
    pg[(Postgres with pgvector)]
    files[(Files: originals, sessions, audit anchors)]
    api --- pg
    worker --- pg
    api --- files
    worker --- files
    api -->|embed a query| worker
  end
  cli -->|sessions, saves| api
  api -->|brief, recall, search| cli
  worker -->|read a session, check a memory| model[A model provider]
```

| Part | What it does |
|---|---|
| `apps/cli`, the `onebrain` command | On each connected machine: the hooks that ask for the brief and for recall, the MCP server the AI clients talk to, and the sender that uploads sessions. It also runs a team's own server (`onebrain server`) |
| `apps/api` | Answers everything: REST under `/v1`, MCP at `/mcp`, and the admin page at `/admin`, which is plain HTML with no script. It calls no language model |
| `apps/worker` | Works in the background: chunks and embeds what is saved, reads sessions, checks memories and access rules, tidies up at night, purges. It holds the embedding model and answers the API's `/embed` |
| Postgres 17 with pgvector | Everything but large files: content (encrypted), the search index, the job queue (pg-boss), the audit log |
| The file store | Originals of uploads, session bodies where the server is set so, and the daily anchors of the audit log: a folder on the disk, or a bucket in Azure, AWS or Google Cloud. A server of `onebrain server up` has none of the three: session bodies stay in Postgres, uploads keep their text alone, and no anchors are written |
| A model provider | Reads sessions and checks memories and rules, with the server's or the team's own key. Without one, only what agents save themselves is kept |

The API and the worker are one Docker image. Both are thin: a route, a tool or a job parses its input and calls one function in `packages/domain`, which holds the logic. `packages/db` holds the schema and the policies that decide who reads what.

An installed Mac or Windows app or browser extension of an earlier version goes on working against the API.

## A memory's way from a session to a prompt

1. **A session ends a turn.** A hook starts the sender on that machine, one for the whole machine. After 30 quiet seconds it masks the secrets in what is new and uploads it. The team's settings say whether automated runs go up too and how long a session has to rest. A folder marked `onebrain private` stays with its person, or on the machine. ([connected-machine.md](connected-machine.md))
2. **The server stores it as a source.** It masks secrets, email addresses and card and phone numbers again, encrypts the text, and records whom it came from. It lands in the team's folder for sessions, on a new server the open folder `sessions`. It stays private to its person when they said so, when they may not write there, as a viewer, or when an admin named no folder.
3. **The loop reads it.** Every 5 minutes a job looks for new sources. What One Brain itself said in the session is left out, so nothing is learned from its own recall. The model gets the rest in windows of at most 12,000 tokens and answers with at most eight statements for each, every one with a quote. A statement whose quote is not in the window is dropped.
4. **It is merged.** A statement close to a memory in the same place is the same (its quote is added), a correction (the stronger source wins, then the newer statement) or something new. One that was forgotten there does not come back.
5. **It is checked.** Two models say which access rules cover it; until both answered only its person sees it. A statement from an agent or an import is also held against its sources by a verifier, a model call that is trusted only once it was right at least 9 times in 10 on 100 labelled items.
6. **It is embedded and searchable.** From then on it has a confidence between 0 and 1, worked out at each read from its source, how many sources say it, the check, and whether it was used and worked.
7. **A session starts, or a prompt is sent.** The session's hook asks for the brief: recent decisions, the surest memories and the skills, for the folders this repository belongs to. The prompt's hook asks for recall: at most three memories close enough to the prompt, or nothing. A prompt waits 1.5 seconds at most, and goes on without when the server is slow or down.
8. **One Brain sees how it went.** A later session that used the memory shows whether the next steps worked, which moves its confidence. At night the dream pass merges twins, settles contradictions, puts passed dates in the past and archives what nobody used for 90 days.

Every change One Brain makes on its own is checked against its sources before it applies, ranked by how sure One Brain is, and can be undone. It changes memories only, never a file or a skill. Text with instructions aimed at an AI is kept as untrusted: it never reaches a brief or recall.

The rules and numbers behind each step are in [memory.md](memory.md).

## Who may see what

What a caller reads is decided in the database, for every route, tool and job alike. In words:

- **A workspace is a wall.** Every row names its workspace, and nothing crosses it.
- **A folder decides first.** It is open (everyone in the workspace, by their role: admin, editor or viewer) or restricted (only the people and groups it is shared with, to view, edit or manage). That goes down the tree. What is under `me/` is only its person's, for admins too.
- **An access rule narrows that for memories.** An admin writes one sentence and picks who may see what it covers. A memory it covers shows to nobody else, whatever folder it is in. With two rules a caller has to pass both.
- **A memory that waits shows to its person alone.** That is so until the check has answered, while the model does not answer, at the monthly cap, and while learning is off. When the models are unsure, the person decides on the page "To decide" (`/admin/decide`, `onebrain page`). For what a team's own agent saved, an admin picks a person who decides; with nobody picked, nobody sees it.
- **A person's word is final for one memory.** They may open it to everyone who reads its folder or put it under rules they pass. No job changes that, but a rule that is switched on or reworded later is judged anew.
- **Raw sessions are held back while a rule is on.** Nothing checks a session itself, so then only its person and the admins read it, never an agent.
- **An agent that works for a person sees what that person sees,** or less when its key is limited to reading or to one folder. A team's own agent sees what it was given.
- **Hidden looks like missing.** Whoever may not see something gets the answer of something that is not there. Two cases tell more: making a file, a folder or a skill under a name a hidden one holds is refused.

**The check.** The two models named in `MODEL_ACCESS_RULES` are asked about each new memory, and one yes is enough to hide it. The models that were measured are `deepseek-v4.1-flash-1214` and `glm-5.4` ([measurements.md](measurements.md#access-rules-quality)). When a server names none, the model that learns does it.

**Old memories.** A rule begins as a draft that hides nothing. Its preview looks at the old memories nearest to the sentence, with a quicker model first, and says how many it would hide. Once it is switched on it counts for new memories at once, and for old ones as a job reaches them. A wording that replaces another opens nothing before the new one is applied.

**How it is held.** Four database roles. `onebrain_app` (the API), `onebrain_worker` (jobs) and `onebrain_loop` (learning) own nothing and cannot pass row-level security; `onebrain_owner` owns the tables and runs migrations. Each transaction names its workspace and its caller, and the policies compare each row with what that caller may read. A test fails when a table has no policy.

[access.md](access.md) has every case, and the sign-in in detail.

## Who a request is

- **A machine or an agent** sends a key, `ob_<id>_<secret>`, of which the server keeps a hash. `onebrain connect` gets one for each machine: from a link an admin made (it lives 7 days and works once), or after a sign-in with the browser. An agent has an owner: a person, or the team.
- **A person on the admin page** signs in at the server's identity provider (OpenID Connect), or on a server without one with a page link (15 minutes, once). The browser then holds one cookie no script can read. An admin gets every screen, everybody else the page "To decide".
- **An AI client that connects to `/mcp`** without a key signs in by OAuth: at the provider, or at One Brain itself on a server without one.

Every request becomes one caller: the workspace, the person or agent, whom it acts for, and what its key may do. Changing who sees what needs a person on the page, never only somebody who holds their key.

## The store

- **Tree.** `nodes` holds folders, files and skills, each with a parent, a path and an owner. A folder can also say whether agents may write files there (`direct`, the default) or not (`review`).
- **Files.** Content lives in `file_versions`, which never change. A save names the version it began from, so two writers never overwrite each other unseen. A skill is a folder with a `SKILL.md`. An agent writes no skill unless a folder allows it.
- **Memories.** A statement of up to 500 characters with its folder or private owner, its kind, a source tier (1 the strongest, 6 untrusted), a status, when it became true, its quotes, and the memory it replaces. A correction replaces, and nothing is overwritten.
- **Sources.** What a memory came from: a session, a save, an upload, an import. Deleting a source deletes the memories no other source supports.
- **Originals.** The bytes of an uploaded PDF, Word, Excel or board file, sealed, in the file store.
- **Session bodies.** In the database, or in the file store where the server is set so. With `TRANSCRIPT_RETENTION=on` each gets a written summary and its body goes after the workspace's keep time, 180 days by default. The memories stay.
- **Deleted files.** For 30 days a person who could delete one can bring it back (`POST deleted/restore`). Then a nightly job removes it for good.
- **Folder map.** One line for each folder on what goes there. A save that names no place is put where the map says, without a model call.
- **Audit log.** `audit_events` gets a line in the same transaction as each action, reads too: who, what and when, never the text. Each line holds the hash of the one before, and once a day the newest hash goes to the file store.
- **Left from earlier versions.** Reviewers of a folder and the loop's locks can still be set, and decide nothing. Changes to files that an older version proposed stay as rows (`improvements`) that nothing applies; an export holds them.

**The order of locks.** Whatever locks rows of several kinds takes them in this order: the workspace key's row, nodes, proposals, extraction rows, sources, memories, each kind by id, and the audit log last. A new job that takes them another way deadlocks with the others.

**Encryption.** Each workspace has a data key, and the server encrypts text with it before the text reaches Postgres: files, memories, quotes, sessions, skills' frontmatter and saved provider keys. A key file on the host wraps the data keys, or the cloud's key service. Names, paths, email addresses, the audit log and the search index are not encrypted, and the search index gives back most of a text to whoever holds the database.

What this promises:

- A backup is sealed as a whole. Whoever has its password too finds no readable text of a memory, a file or a session; a backup that holds the search index gives back what that index does. They do find names, paths, email addresses and who wrote what.
- A revoked key stops every new read of that workspace.
- It does not promise that the server never sees content, or that somebody inside the running database sees nothing.

The full list, with the code behind each line, is in [encryption.md](encryption.md).

## Search

One function serves REST, MCP and the command. It runs a full-text query and a vector query over `chunks` (pieces of files and memories) in the caller's transaction, so what the caller may not read is gone before anything is ranked. The two lists are joined by rank, and each score is multiplied by 0.5 plus the item's confidence. When the query's embedding takes over 2 seconds, the search goes on with words alone and says so. A recall (`mode: "recall"`) in a workspace whose vectors come from a remote endpoint does so already after 0.5 seconds, since the prompt hook that asks it gives up at 1.5 (`RECALL_EMBED_WAIT_MS` sets another wait).

**The index builds itself.** Up to 20,000 vectors a search compares them all. From there on the server builds an index in the background, renews it when the data has doubled, and takes the new one into use once it is whole. Status says when it could not. ([measurements.md](measurements.md#the-nearest-memory-at-size))

## For agents

**MCP** at `/mcp`, and the same tools from `onebrain mcp`:

| Tool | Does |
|---|---|
| `search` | Finds files, skills and memories the caller may see |
| `read` | Reads one by path or id, with where it came from |
| `list` | Lists a folder, or the skills |
| `remember` | Saves a memory. A repeat is merged |
| `forget` | Retires a memory with a reason, or replaces it with a correction |
| `move_memories` | Moves up to 200 memories to another folder |
| `folder_map` | Says which folder is for what |
| `message` | Writes to another agent that is working now. Listed only where an admin switched agent messages on |

How agents write to each other, what is kept of it and who reads it is in [agent-messages.md](agent-messages.md).

`write`, which makes or changes a file, still answers when called by name and is not listed. Deleting and administration are not tools. What a tool returns is marked as data, with images, outside links and characters that hide text taken out.

**The command** does the same from a terminal, and connects a machine ([apps/cli/README.md](../apps/cli/README.md)). **The SDK** is the typed client, and `createOneBrain` for an agent you write ([packages/sdk/README.md](../packages/sdk/README.md)).

## Models and what they cost

Every call goes through one interface (`packages/domain/src/models`) with two shapes: OpenAI Chat Completions and Anthropic Messages. The server lists the endpoints it may call (`MODEL_ENDPOINTS`), and an admin picks one of these, with the team's own key if they want. An endpoint that fails three times in a row rests, and the next of the list takes over.

Each call looks at the workspace's monthly cap first, and is counted with what it cost. The embedding model is outside of that: on the machine it costs nothing, and a hosted one is neither capped nor counted. At the cap learning waits, and saves and search go on. Work may go out in batches at the provider's lower price; a batch counts at its estimate until it is done. No model is called for a workspace before learning is switched on. [models.md](models.md) has the settings.

## Backups

- **A server of `onebrain server up`:** Postgres sends every change to the backup within about a minute, a full copy is made each night and 14 are kept, and each Sunday the newest is restored to see that it works. The server's settings and secrets lie beside the copies, sealed to the recovery key. `onebrain server restore` builds the server from the two, at its newest state or at any moment before.
- **Everybody sees how it goes.** The backup writes its state to a small file, which `onebrain status` and the admin page's Status show: when the last copy was made, and what failed. A server without that file says that its backups are not managed here.

## Hosting

- **On one machine of your own:** `onebrain server up`, with its own Postgres and the certificate made for you. [self-hosting/one-machine.md](self-hosting/one-machine.md).
- **With a cloud's stores:** on any server, `FILE_STORE` and `KEY_STORE` put originals, sessions and the wrapping key into a cloud's object store and key service ([limits.md](limits.md)).

Each runs the same image.
