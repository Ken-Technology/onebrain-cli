<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/onebrain-wordmark-dark.svg">
  <img src="docs/assets/onebrain-wordmark-light.svg" alt="One Brain" height="32">
</picture>

# One Brain

One Brain is a memory for a team's AI agents. Each machine is connected once: from then on its Claude Code, Codex, Cursor and Gemini CLI sessions teach One Brain what the team decided and learned, and every new session starts with what it needs from that. It runs on your own server, and each person's agents see only what that person may see.

| You | Start here |
|---|---|
| want it on a server for your team | [Put it on a server for your team](#put-it-on-a-server-for-your-team): one Linux machine with Docker, one command |
| got a link from your admin | Run `npx @useonebrain/cli connect '<the link>'` on your machine, then see [Connect your machine](#connect-your-machine) |
| work on this repository, as a person or an agent | [Layout](#layout), [Run it](#run-it), [Check it](#check-it) and [Rules](#rules). How it works is in [docs/architecture.md](docs/architecture.md) |

What One Brain encrypts and what it does not is in [docs/encryption.md](docs/encryption.md). The license is [MIT](LICENSE); a security hole goes to us in private, as [SECURITY.md](SECURITY.md) says.

## Put it on a server for your team

You need one Linux machine with Docker (Compose 2.22 or newer), 6 GB of memory and 10 GB of free disk; Node 22.18 or newer; and a domain that points at the machine, with ports 80 and 443 open. On the machine:

```bash
npx @useonebrain/cli server up --domain brain.example.com --email you@example.com --team "Your team"
```

Without flags it asks. On a machine without Node, copy [`deploy/selfhost/install.sh`](deploy/selfhost/install.sh) there and run it with the same flags: it installs Node first. Without `--domain` the server answers on that machine alone, at `http://localhost:8787`, which is enough to try it.

You see each step, then three things to act on:

1. **The recovery key, once.** Keep it away from the server. With it and the backups the server can be built again, and without it they are worth nothing.
2. **A link that connects your own machine**, good for 7 days.
3. **A link to the admin page**, good for 15 minutes. Under People and groups you add the others, and each gets a connect link of their own.

**What sessions teach is shared with the whole team from the start.** `onebrain private` keeps a folder to its person, an [access rule](#who-sees-what) hides a subject from all but a few, and Settings on the admin page says where shared sessions go: [What the team shares](docs/self-hosting/one-machine.md#what-the-team-shares).

To learn from sessions the server needs a model: add `--model melious --model-key key.txt` (or `openai`, `anthropic`, or an https URL). Without one, only what agents save themselves is kept. [What it costs](#what-it-costs) has the cap.

```bash
npx @useonebrain/cli server status               # each service, and how the backup goes
npx @useonebrain/cli server link                 # a new link to the admin page
npx @useonebrain/cli server up --version <version>  # update; one that fails puts the old version back
npx @useonebrain/cli server up --cap 20          # change one setting
npx @useonebrain/cli server down                 # stop; the data stays
```

- **Everything is in `~/.onebrain-server` and in Docker volumes.** Never delete either: neither is worth anything without the other.
- **The search index builds itself.** While a team has few memories, search reads them all. From 20,000 on the server builds an index in the background and renews it. Nobody has to start anything.
- **More:** a hosted embedding model for a machine with 4 GB, a bucket for the backups and every other choice are in [docs/self-hosting/one-machine.md](docs/self-hosting/one-machine.md).

### Backups and restore

The server backs itself up from its first minute: a full copy each night and every change within about a minute, to a folder beside its files or to `--backup s3://bucket`. Each Sunday it restores the newest copy to see that it works. A backup on the same disk is lost with the disk, so use a bucket or copy it away. `onebrain server status`, `onebrain status` and the admin page say when the last copy was made, and say so when one is missing.

To build the server again, on this machine or another:

```bash
npx @useonebrain/cli server restore --from s3://bucket --recovery-key key.pem
npx @useonebrain/cli server restore --from /srv/backups --recovery-key key.pem --to "2026-12-25 10:15"   # as it was then, in UTC
npx @useonebrain/cli server restore --back   # undo the last restore
```

It ends by saying up to which moment the data goes. A machine that holds a server already is refused, unless you say `--replace`: then the old one stays whole beside the new one. Connected machines keep their keys, so point the domain at the new server and nobody connects again.

## Connect your machine

```bash
npx @useonebrain/cli connect 'https://brain.example.com/join#<secret>'   # the link your admin sent
onebrain status                                                          # is it fine?
```

It needs Node 22.18 or newer. That one command gives the machine a key of its own and sets up Claude Code, Codex, Cursor and Gemini CLI, whichever are there. The command `onebrain` for your own use comes with `npm install -g @useonebrain/cli`; without it, put `npx @useonebrain/cli` in its place.

Then work as before. A session begins with a short brief, and a prompt gets up to three memories about it. What your sessions teach is shared with your team; where it is not, as for a viewer, `connect` says so.

```bash
onebrain status           # this machine, what waits to be sent, and what on the server needs a person
onebrain private          # keep this folder to yourself; --never sends nothing from it at all
onebrain capture status   # what is sent from here, what waits, what was left out and why
onebrain capture off      # send no sessions; search and memories go on. "capture on" starts it again
onebrain page             # decide who may see what One Brain was not sure about
onebrain disconnect       # undo all of it
```

- **Which sessions go up is the team's choice.** At first only those a person drove, and not automated runs such as `claude -p`; a part of a session goes after 30 quiet seconds. An admin changes both on the admin page under Settings.
- **`onebrain disconnect` ends** the machine's key, its hooks, its tools and the copy of the command it installed, and puts every settings file back. **It leaves** your memories on the server, the folders you marked private, and a small note for each session, so nothing goes up twice if you connect again. A key that an admin made by hand stays valid until an admin revokes it.
- **What is said while a machine is not connected is never sent,** also not once it is connected again. What was still waiting when you disconnected goes up then.
- **Agents can write to each other** while they work, once an admin switches that on: [docs/agent-messages.md](docs/agent-messages.md).
- **More:** [apps/cli/README.md](apps/cli/README.md) has every command and what it does in each case. What the hooks and the sender do inside is in [docs/connected-machine.md](docs/connected-machine.md).

## Who sees what

- **A memory lies in a folder, and whoever may read the folder may read it.** Folders are open to the team until an admin shares one with certain people or groups only. What is under `me/` is only yours.
- **An access rule is a sentence an admin writes,** such as "Salaries and what people are paid", with the people or groups who may see what it covers. A memory it covers is hidden from everyone else, wherever it lies.
- **Two models check each new memory against the rules,** and one of them saying yes is enough to hide it. Until they answered, only the person it came from sees it.
- **What the models cannot tell waits for that person.** They decide on the page "To decide", which `onebrain page` opens. For what a team's own agent saved, an admin picks the person who decides.
- **Before a rule goes on, a preview** says how many old memories it would hide, with up to five examples.
- **An agent never sees more than its person.** The database holds every read to that, whatever the code around it does.

Admins write rules on the admin page. The rules need a model: with `--model melious` the server uses the two that were measured, `deepseek-v4.1-flash-1214` and `glm-5.4`; with another provider the model that learns checks them too, and that one was not measured. How well the two do is in [docs/measurements.md](docs/measurements.md#access-rules-quality), and the exact rules are in [docs/architecture.md](docs/architecture.md#who-may-see-what).

## What it costs

The server is your own machine. Search, saves and access by folder need no paid model: the embedding model runs on the machine. A model is paid for reading sessions, checking memories, tidying them at night and the access rules, on your own key, at your provider's prices.

**The monthly cap** holds all of that together, but not a hosted embedding model: with `--embeddings` what search and saves send to it is on your key too, and One Brain neither counts nor caps it. A new server's cap is 1 dollar a person and at least 5 dollars. When the month reaches it, learning waits until the next month or a higher cap, and search and saves go on. Change it on the admin page under Settings, which also says what this month cost, or on the server with `server up --cap 20`.

## What it keeps

Every change One Brain makes on its own is checked against its sources before it applies, ranked by how sure One Brain is, and can be undone. What one session said and nothing else confirms is marked as new, and a memory that turns out wrong is replaced, not kept beside the right one. [docs/memory.md](docs/memory.md) says how.

- **Session bodies and their keep time.** Sessions are kept so a memory can name its source, with secrets, email addresses, phone and card numbers masked before they are stored. Where the server sets `TRANSCRIPT_RETENTION=on`, each gets a written summary and its text goes after 180 days (`onebrain admin workspace set --transcript-days <30-3650>|forever`); elsewhere, as on a server of `server up`, they stay.
- **Deleted files.** A person can bring them back for 30 days. Then their text goes for good, and their originals leave the disk at the first nightly originals sweep its guard lets through.
- **Originals are not masked.** Masking covers the text of an uploaded PDF, Word or Excel file, never its bytes. When something in the text had to be masked, the original is not kept. A server of `server up` keeps no originals at all, only their text: they need `ORIGINALS_DIR` or a cloud store.
- **Boards.** Of a board's saves One Brain keeps the last of each minute (UTC) for an hour, then of each hour and each day. A version whose own original was let go answers the newest save kept before it.
- **Cloud stores.** `FILE_STORE` and `KEY_STORE` put originals, sessions and the wrapping key into Azure, AWS or Google Cloud in place of the machine's disk, and with them the daily anchors that show whether somebody changed the audit log. `server up` sets neither, and writes no anchors.

Every size, rate and keep time, and the setting that changes it, is in [docs/limits.md](docs/limits.md).

**`onebrain admin`** makes folders and reads the folder map with the key of an admin's connected machine. Everything else in it (settings, people, groups, keys, who may read a folder) is for an admin who signed in as a person with `onebrain login`, on a machine that is not connected. That takes a server with an identity provider (`OIDC_ISSUER`). A server of `server up` has none: there the admin page is the way, and what only some people may see is kept by an access rule, as sharing a folder with a few people needs the command.

## Layout

| Path | What it is |
|---|---|
| `apps/api` | The HTTP API under `/v1` (Hono; Zod schemas define the routes and produce the OpenAPI spec), the MCP server at `/mcp`, and the admin page at `/admin`, which runs no script |
| `apps/worker` | The background jobs (pg-boss): search index, learning, access rules, purges. It also holds the embedding model |
| `apps/cli` | `@useonebrain/cli`, the `onebrain` command: connect, capture, recall, search, admin, and `server`, which runs a team's own server |
| `packages/domain` | Every operation as a function that takes a context, a caller and its input. Access rules, encryption, the learning loop (`src/loop`) and the model providers (`src/models`) are here |
| `packages/db` | The schema and its migrations, `sql/*.sql` for functions, triggers and policies, and the four database roles |
| `packages/core` | Settings, logging, queues, and the interfaces for sign-in, keys, files and models |
| `packages/sdk` | `@useonebrain/sdk`, the typed client for the API. Generated from the OpenAPI spec, with a small client for agents on top |
| `skills/onebrain` | The public skill: how an agent uses One Brain's tools well |
| `deploy/selfhost` | What a server of `onebrain server up` runs beside the API and the worker: the Postgres image and its backup |
| `scripts` | Measurements and the acceptance run of a release |
| `docs` | How it works |

Everything runs on one Postgres 17 database with pgvector: relational data, search, the job queue and embeddings.

## Run it

Needs Node 22.18 or newer, pnpm and Docker.

```bash
pnpm dev
```

The first time it installs the packages and writes a `.env` with a password, free ports and a key file outside the repository (`~/.config/onebrain-dev/kek`, which wraps each workspace's data key). Then it starts Postgres, migrates, makes a workspace called `dev`, runs the API and the worker, and prints two links: one to the admin page (15 minutes, once) and one that connects an agent (7 days, once). `Ctrl+C` stops the API and the worker. Postgres goes on until `docker compose stop`, and the data stays. The steps one by one are in [`scripts/dev.mjs`](scripts/dev.mjs). For a new link while it runs:

```bash
node --env-file=.env packages/domain/src/invite-link.ts --workspace dev --email dev@example.com --kind connect   # or --kind page
```

`onebrain connect` with the connect link sets up the AI clients of your own home folder, and those of `CLAUDE_CONFIG_DIR` and `CODEX_HOME` where they are set. To try it without touching them, give it a made-up home and take both away:

```bash
env -u CLAUDE_CONFIG_DIR -u CODEX_HOME HOME="$(mktemp -d)" node apps/cli/src/index.ts connect '<link>'
```

With that home the command saves and finds:

```bash
HOME=<that home> node apps/cli/src/index.ts remember "We ship on Tuesdays"   # yours alone; --folder <name> gives it to the team
HOME=<that home> node apps/cli/src/index.ts search "when do we ship"
```

`onebrain recall` is what a hook asks before each prompt. It says nothing when no memory is close enough to it.

To sign people in at an identity provider instead, start the test issuer in its own terminal and put the `issuer` and `audience` it prints into `OIDC_ISSUER` and `OIDC_AUDIENCE`, the issuer exactly as printed. Then get a token from it and use the command with it:

```bash
node apps/api/test/issuer.ts --port 9000
curl -s -X POST http://127.0.0.1:9000/token -H 'Content-Type: application/json' -d '{"email":"<email>"}'
ONEBRAIN_TOKEN=<access_token> ONEBRAIN_WORKSPACE=<slug> node apps/cli/src/index.ts whoami
```

The issuer makes a new signing key each time it starts, so get new tokens after a restart. `EMBEDDINGS=fake`, the default in `.env.example`, skips the download of the embedding model; `local` runs it in the worker. `.env.example` explains every other setting. The API, the worker and the command run from their TypeScript sources with no build step; only the npm packages are built, when they are packed.

## Check it

```bash
pnpm lint                   # Biome
pnpm typecheck
pnpm vitest run <path>      # the tests for what you changed; needs the Postgres of pnpm dev
```

The database tests use that Postgres (`pnpm db:up` starts it alone), each in databases of its own, or `DATABASE_URL` when the shell sets it.

- **Run tests from the repository root.** The root `vitest.config.ts` sets the longer timeouts the database tests need.
- **The save check.** Every test runs with the save check on, set once in [`packages/domain/test/support/save-parity.ts`](packages/domain/test/support/save-parity.ts), a setup file of the root `vitest.config.ts`. `remember` and `POST sources` answer a new row from what they wrote and do not read it back (DEV-35560), so in a test each save, and each `forget`, reads its new rows back as it did before and fails with `SaveParityError` when its writer cannot read the row or the built answer is not the read one in every field ([`packages/domain/src/save-parity.ts`](packages/domain/src/save-parity.ts)). A trigger, a column default or a read policy that changes what a read says of a new memory or source fails there: make the built answer say it too (`writtenMemory`, `createSource`). No other process runs the check, and no setting turns it on. A test that counts what a save costs turns it off for its count (`checkSaves(false)`).
- **Each test file makes its own databases,** copies of one template the run migrates first and drops at its end, and has a made-up home folder, so it never reaches your own key or settings. A run that is killed leaves its template behind: `packages/db/src/testing.ts` says how to find it.
- **`pnpm vitest run apps/api/test/acceptance/<file>`** runs one file of end-to-end steps against a whole stack in one process. On a shared machine run one at a time.
- **A test that times its work** compares with a baseline from the same run, or has room for a runner many times slower (DEV-19728). One that counts the pages a statement reads takes `costOf` ([`packages/domain/test/helpers.ts`](packages/domain/test/helpers.ts)), as EXPLAIN's own sum also has Postgres's catalog in it.

## Rules

- **Tenant data goes only through `withPrincipal` (API), `withWorkspaceWorker` (worker) or `withLoop` (loop jobs)**, and `withUser` for routes outside a workspace. Route, tool and job code never uses the raw database handle. A busy path sends its statements in fewer round trips with `withPrincipalReading`, `asPrincipal`, `askAsPrincipal` or `askWithKey`: [docs/performance.md](docs/performance.md#statements-that-go-out-together) says which is for what.
- **Tables change only in `packages/db/src/schema.ts`**, with a generated migration (`pnpm db:generate`), and migrations only add: a deploy migrates while the old version runs. `packages/db/test/migrate-guard.test.ts` fails one that would hold up a large table, and says what to do instead. A few tables and columns are made in the SQL files and Drizzle does not know them (`embedding_settings`, `loop_locks`, `forgotten_memories`, `loop_orphans`, `model_usage_days`, `recompress_state`, `improvements.edits_enc`, `agent_keys.paused_at`, `agent_keys.pause_reason`, `agent_keys.guard_events`, `chunk_embeddings.file_chunk`), so every purge and every list of encrypted columns names them by hand.
- **A function, trigger or policy goes in its own file under `packages/db/sql/`, which can run again.** A function with `create or replace`; a policy, a trigger, an index and row-level security through the helpers in [`00-deploy-helpers.sql`](packages/db/sql/00-deploy-helpers.sql) (`onebrain_deploy.policy`, `.trigger`, `.drop`, `.index`, `.row_security`), never with a bare statement, or a test in `packages/db/test/migrate.test.ts` fails. The files run by their leading number, then by name: one that replaces another file's function sorts after it. The helpers make policies and triggers at the end of the run. A file that then drops a function or column an old one still uses runs `select onebrain_deploy.apply_definitions();` first.
- **A `security definer` function sets `search_path = public, pg_temp`**, and every function is revoked from `public` and granted by name to the roles that call it.
- **A change that narrows access replaces the policy of the same name** and never adds a second one: permissive policies add up.
- **Every table in `public` has row-level security and a policy for `onebrain_app`, and for every other role that holds a privilege on it**, or a test in `packages/db/test/rls.test.ts` fails.
- **Logic lives in `packages/domain`.** A REST route, an MCP tool or a job only parses input, calls one domain function and shapes the output.
- **A domain function that serves a caller starts with `requireScope`**, and records one audit event as the last statement of its transaction. The exceptions: a second `GET audit` within 10 minutes of the same person's last recorded one, the worker's bookkeeping of ids and numbers, and of agent messages everything but a session's first registration, each message sent and the daily run that deletes old texts ([what is recorded](docs/agent-messages.md#what-the-audit-log-has)).
- **Every function that makes an agent message `ready` calls `placeMessage` before and `countMessage` after**, in the same transaction ([docs/agent-messages.md](docs/agent-messages.md#rules-for-code-that-writes-a-message)), or `packages/domain/test/messages/counted.test.ts` fails.
- **Behind a policy Postgres uses no index for `@>` or `&&` on an array.** Find rows through a table of ids instead, as `agent_talk_jobs` does for a job's talks.
- **`*_enc` columns go only through `encryptField` and `decryptField`**, which name the column as `<table>.<column>` and the row by its id, made in code before the insert. A new encrypted column is added to the table in [`docs/encryption.md`](docs/encryption.md), or a test fails.
- **Never log content, keys or tokens.** Job payloads hold ids only.
- **No token is ever in storage a script can read.** The admin page's session is one cookie (`__Host-ob_session`: `HttpOnly`, `Secure`, `SameSite=Strict`) whose hash alone is stored, and the page runs no script.
- **After changing a route, run `pnpm sdk:generate`** and commit `packages/sdk`. CI fails when the spec or the SDK types are stale.
- **No TypeScript that needs compiling:** no enums, namespaces or parameter properties, and relative imports end in `.ts`.
- **Text in this repository is short and plain,** with simple dashes. A document says how things are now, and says it once.

## This repository and its public copy

One Brain is made by Kenso and is open source under the [MIT license](LICENSE), in [Ken-Technology/onebrain](https://github.com/Ken-Technology/onebrain). Kenso works in a repository of its own, and each release lays the source over that one again. Issues and pull requests are welcome there: a pull request is carried over with you as its author and comes back with the next release. [CONTRIBUTING.md](CONTRIBUTING.md) says how.

A comment or a guide may name `deploy/README.md`, `deploy/cloud/`, `deploy/compose.yml`, `deploy/backup.sh`, `apps/api/test/our-server.test.ts`, `design-system/`, a job of our own CI such as "Acceptance on the built image", a number such as `DEV-33659` or `AMEM-102`, or a label such as `S-tier D7`, `task 194`, `spec 6.4`, `hardening 17`, `D32` or `review rvE2`. The `deploy` files are the runbook and the setup of our own server, the test reads them, `design-system/` is our brand's, the CI is our own repository's and not the copy's, the number is an entry in our own tracker, and a label names an entry in our own planning notes: none of them is in the copy, and the text says what you need without them.

## Where the rest is

| Looking for | It is in |
|---|---|
| The parts, a memory's way from a session to a prompt, who may see what, backups | [docs/architecture.md](docs/architecture.md) |
| Search, recall and trust; Memory over time; The folder map and the router; The learning loop; What it adds (tables and jobs) | [docs/memory.md](docs/memory.md) |
| Switch it on; Settings; Recipes for model and embedding providers | [docs/models.md](docs/models.md) |
| Limits: rates, sizes, masking, keep times | [docs/limits.md](docs/limits.md) |
| Compare embedding providers; The quality check; Search quality; Recall quality; The nearest memory at size; Access rules quality; How far a rule looks | [docs/measurements.md](docs/measurements.md) |
| Agents that write to each other: how to switch it on, what runs where, what is kept and who reads it | [docs/agent-messages.md](docs/agent-messages.md), and what the message board shows in [docs/agent-board.md](docs/agent-board.md) |
| How fast the API's reads are | [docs/performance.md](docs/performance.md) |
| What an export holds | [docs/export-format.md](docs/export-format.md) |
| Run your own server; Build it again from the backups; Prove a release on an empty machine | [docs/self-hosting/one-machine.md](docs/self-hosting/one-machine.md) |
| The website | live at [useonebrain.com](https://useonebrain.com) |
