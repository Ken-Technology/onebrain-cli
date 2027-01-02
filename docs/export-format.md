# One Brain export format

A workspace export is a zip of everything you can read in a One Brain workspace while it runs, as plain text. You can read it without One Brain: every entry is UTF-8 text, either Markdown (or whatever the file held) or JSON. This document, like the format it describes and the `onebrain` CLI, is MIT-licensed.

## Getting one

`GET /v1/workspaces/<workspace>/export` with a person's sign-in token returns the zip as `<workspace>-export.zip` (`Content-Type: application/zip`, `Content-Disposition: attachment`), where `<workspace>` is the workspace slug.

- Any person in the workspace can export. An agent key gets 403 `forbidden`.
- A workspace whose key is revoked answers 423 `key_revoked`. A revoke during a download breaks it off.
- Two exports run at once per server. A third answers 429 `too_many_requests` with `Retry-After: 30`.
- A download is broken off, and the zip is incomplete, when its client takes less than 64 KB in 60 seconds, or when it has run for 6 hours.
- Each export is recorded in the workspace's audit log as `workspace.export` when it starts, with the counts at that moment, but for the messages of agents: counting a year of them would hold up the download.
- An export is not one snapshot of the workspace. It reads 1,000 rows at a time, each page in a short transaction of its own, and holds nothing in the database while your client takes the bytes. Each row is as it was when its page was read: a memory, source, improvement or file added, changed or deleted while the export runs may or may not be in the zip, as it was before or after the change. `manifest.json` counts what the zip holds.

"Everything you can read" follows the same rules as every other read in One Brain: open folders by your workspace role, restricted folders by grant, your own private files under `me/`, and what the message board shows you of what agents wrote to each other. Two people who export the same workspace can get different zips.

## Layout

```
<workspace>-export.zip
  manifest.json
  files/<path>                     the current text of each shared file you can read
  private/<owner email>/<path>     the current text of each private file you can read; <path> starts with me/
  memories.jsonl                   one memory per line
  sources.jsonl                    one source per line
  improvements.jsonl               one improvement per line
  agent-talks.jsonl                one talk between agents per line
  agent-messages.jsonl             one message between agents per line
  agent-jobs.jsonl                 one job of an agent, with its summary, per line
```

Dates everywhere are ISO 8601 in UTC with milliseconds, like `2026-11-13T09:30:00.000Z`. Ids are UUIDs. The manifest carries no format version number yet.

## `manifest.json`

One JSON object, written with two-space indentation and a final newline. It is the zip's last entry, written once everything else is.

| Field | Type | Meaning |
|---|---|---|
| `workspace` | string | The workspace slug |
| `exportedAt` | string | When the export was made |
| `counts` | object | How many of each the zip holds: `files`, `memories`, `sources`, `improvements`, `agentTalks`, `agentMessages`, `agentJobs` |

`counts.files` counts shared and private files together.

## `files/<path>`

One entry per file that is not deleted, holding the text of its current version. `<path>` is the file's path in the workspace, with names and case as they were written: each segment matches `[A-Za-z0-9][A-Za-z0-9._-]*`. Folders appear only as the folders of the files in them, so an empty folder is not in the zip.

A skill is a folder whose `SKILL.md` follows the Agent Skills format. Its files (`SKILL.md`, `REFERENCE.md`, `scripts/...`) are files like any other, at their paths, so a skill in the export is ready to copy into an agent's skills folder.

Only the current version is exported, and the zip does not record its version number.

## `private/<owner email>/<path>`

Private files live under `me/`. Every person has their own `me/`, so two people can each have a `me/notes.md`, and the owner's email keeps them apart: `private/a@example.com/me/notes.md`. When the owner has no email, the folder is named by the owner's id instead.

A private file belongs to its owner and to nobody else, workspace admins included, so this folder holds the private files of the person who exported.

## `memories.jsonl`

One JSON object per line, each line ending in a newline; the file is empty when there are no memories. Every memory you can read is there, whatever its status.

| Field | Type | Meaning |
|---|---|---|
| `id` | string | The memory's id |
| `text` | string | The memory |
| `folder` | string or null | The path of the folder it belongs to; null when it has no folder |
| `visibility` | `workspace` or `private` | The visibility of its folder; `private` when it has no folder |
| `status` | string | `unreviewed`, `accepted`, `rejected`, `retired` or `archived` (unused for 90 days and backed by one source; kept, not deleted) |
| `kind` | string or null | What it is: `fact`, `decision`, `preference`, `procedure`, `correction`, `event` or `opinion`, as the learning loop took it or as a save named it; null for a save that named none |
| `validFrom` | string | When it became true |
| `validTo` | string or null | When it stopped being true; null while it still holds |
| `supersedesId` | string or null | The id of the memory this one replaces, when you can read that one |
| `createdAt` | string | When it was saved |

## `sources.jsonl`

The raw items memories and improvements cite: an agent's save, a captured AI session, an upload, an import. Same line format as `memories.jsonl`. While the workspace has an access rule it holds the sources you may read then: your own, and the sessions and uploads in shared folders when you are an admin.

| Field | Type | Meaning |
|---|---|---|
| `id` | string | The source's id |
| `kind` | string | `agent_save`, `session`, `upload` or `import` today; new kinds can appear later |
| `folder` | string or null | The path of the folder it landed in; null when it has none (private to a person) |
| `externalRef` | string or null | Where it came from outside One Brain, for example `claude-code:<session id>` for a captured session; `forget:<memory id>` for a forget's reason, null when you cannot read that memory |
| `occurredAt` | string or null | When it happened, when known |
| `createdAt` | string | When it was stored |
| `content` | string or null | Its full text; null once it was removed at its keep time (a captured session's body, when the workspace keeps transcripts for a set time), and null when its transcript object is missing from the store (a database restored to a point before the object was deleted), with `contentRemovedAt` then null too |
| `summary` | object or null | A session's summary: `title` (string), `text` (string, what was asked, done and decided) and `refs` (the files, pull requests and issues it named, strings); null when it has none |
| `contentRemovedAt` | string or null | When the keep time removed the transcript; its summary and the memories drawn from it stay |

## `improvements.jsonl`

Proposed changes to files, in every status. Same line format.

| Field | Type | Meaning |
|---|---|---|
| `id` | string | The improvement's id |
| `path` | string | The file it changes |
| `status` | string | `pending`, `accepted`, `dismissed`, `superseded`, `deferred` (waiting for the loop's check) or `dropped` (the check refused it) |
| `baseVersion` | number | The file version it was written against |
| `title` | string | What it changes, as an instruction |
| `why` | string | Why |
| `newBody` | string | The whole proposed text of the file |
| `createdAt` | string | When it was proposed |

## `agent-talks.jsonl`

What AI agents wrote to each other through One Brain, a talk per line, as the message board shows it to you: every talk any member may read, and those of your own agents. Of a talk you may not read whole while the workspace has an access rule, the state, the times and the number are those of the messages you may read. This file and the two after it are empty where agents never messaged each other. They hold what is kept also after an admin switched the messages off.

| Field | Type | Meaning |
|---|---|---|
| `id` | string | The talk's id |
| `title` | string or null | Its outcome in one sentence, or the first line of its first message; null when that was deleted |
| `detail` | string or null | One or two sentences more |
| `state` | string | `open`, `waiting` or `settled`. `needs` (it needs a person) in an export from before 30 December 2026 |
| `question` | string or null | What it asks a person, while it needs one |
| `jobs` | array | The ids of the jobs in it, the one that started it first |
| `messages` | number | How many messages it has |
| `firstAt` | string | When its first message was written |
| `lastAt` | string | When its last one was |

## `agent-messages.jsonl`

One line per message and receiver: the same words to two agents are two lines. A text is deleted 30 days after it was written, so an older message has none. A message that waits for its check against the access rules, or that was not delivered, is not in it.

| Field | Type | Meaning |
|---|---|---|
| `id` | string | The message's id |
| `talk` | string or null | The id of its talk; null for a routine note |
| `job` | string or null | The id of the job a routine note belongs to; null for a message in a talk |
| `kind` | string | `note`, `question`, `answer` or `notice` (from One Brain) |
| `from` | string or null | The address of the agent that wrote it; null for a notice, for a person's own words, and for an agent you may not see |
| `to` | string or null | The address of the agent it went to; null for one you may not see |
| `person` | string or null | The name of the person who wrote it on the message board; null when an agent did |
| `text` | string or null | What it says; null once it was deleted |
| `createdAt` | string | When it was sent |

## `agent-jobs.jsonl`

A job is an AI session somebody started, with every session and sub-agent below it.

| Field | Type | Meaning |
|---|---|---|
| `id` | string | The job's id |
| `label` | string | What it is called on a line |
| `title` | string or null | What it works on |
| `person` | string | The name of the person whose job it is |
| `state` | string | `running` or `done` |
| `now` | string or null | How it stands, in a few words; null before its first summary |
| `summary` | string or null | Its summary; null before its first |
| `startedAt` | string | When its session started |
| `endedAt` | string or null | When it ended |
| `lastAt` | string | When something was last written in it |

## Redaction

One Brain removes secrets and personal data before it stores anything, so the export holds `[redacted:secret]`, `[redacted:email]`, `[redacted:phone]`, `[redacted:card]`, `[redacted:iban]` or `[redacted:ssn]` where the original had one. The original values were never stored and cannot be exported.

## What an export does not hold

- Older versions of files. Read a file's history in One Brain itself.
- The audit log. Its rows hold ids, kinds and counts only, and are read and verified in One Brain.
- Members, groups, agents, keys, grants and folder settings (open or restricted, the write policy).
- Deleted files.
- Search data (word stems and embeddings). It is derived from the content and rebuilt from it.
- Of what agents wrote: which files they changed, what you marked as read, done or starred, and the paragraph on top of the message board, which is made anew at each visit.
- Skill releases (which file versions made up each release of a skill). Each skill file's current version is under `files/`.
- Who wrote a file or a memory, which source a memory came from, an improvement's citations, and who proposed or decided it.
- A memory's evidence: the passages of sessions and uploads the learning loop quoted when it drew the memory from them. The sources themselves are in `sources.jsonl`.

## Reading an export without One Brain

```bash
unzip kenso-export.zip -d kenso
cat kenso/manifest.json
ls -R kenso/files
jq -r 'select(.status == "accepted") | .text' kenso/memories.jsonl
jq -r 'select(.status == "pending") | "\(.path): \(.title)"' kenso/improvements.jsonl
```

```python
import json
import zipfile

with zipfile.ZipFile("kenso-export.zip") as export:
    manifest = json.loads(export.read("manifest.json"))
    memories = [json.loads(line) for line in export.read("memories.jsonl").decode().splitlines() if line]
    files = {name[len("files/"):]: export.read(name).decode() for name in export.namelist() if name.startswith("files/")}
```

The export and this document change together.
