# @useonebrain/cli

The `onebrain` command for [One Brain](https://useonebrain.com), your team's memory for AI agents: what your agents save, and what One Brain learns from their sessions. Search, read and remember from a terminal, and set up Claude Code, Codex, Cursor and Gemini CLI to use your team's brain.

```bash
npx @useonebrain/cli connect https://<your server>/join#<secret>   # connect this machine, with the link an admin gave you
npx @useonebrain/cli server up                                     # host your team's own One Brain on this machine
```

Needs Node 22.18 or newer.

## Install

```bash
npm install -g @useonebrain/cli
onebrain --help
```

Or run it once without installing: `npx @useonebrain/cli --help`.

## Connect a machine

```bash
npx @useonebrain/cli connect https://<your server>/join#<secret>
```

One command for each machine, with the link an admin gave you. Without a link, `onebrain connect` signs you in with your browser, where the server offers that; `ONEBRAIN_URL` names your own server. It then

- gives this machine a key of its own, kept in `~/.config/onebrain/device.json`, which every command uses from then on. `onebrain login` is not needed on such a machine, and says so. When that file or its folder belongs to another user of the computer, or others may change it, no command uses it, and each says what to do;
- copies the CLI to `~/.local/share/onebrain/cli`, which the hooks and the MCP server run, so npm may empty its cache;
- sets up every config folder of Claude Code, Codex, Cursor and Gemini CLI: the One Brain tools (`onebrain mcp`, in place of a direct connection to the same server), the brief at the start of a session, what is known about each prompt, and the capture of sessions;
- where an admin turned messages between agents on for the workspace, adds hooks to all four that show an agent what other agents send it. They cost a few milliseconds after each tool call. On Windows only Claude Code has them, and needs Git for Windows for them. When messages are turned on later, run `onebrain connect` once more on each machine and start your sessions again: until then no agent there can be written to;
- brings in the memories these clients kept themselves, private to you, and then switches their own memory off. A prompt about one of them gets it by itself, marked `(new, not confirmed)`, from about a quarter of an hour later. Gemini CLI has no switch for that. What is about a folder marked `onebrain private --never` stays in their own files, and a client that could not be set up keeps its own memory;
- says what is left for you: Codex runs new hooks only once you trust them with `/hooks`, and sessions that are open have to start again.

On a machine that has only a key, in `ONEBRAIN_API_KEY`, as a team agent's does, `onebrain connect` needs no link and no browser: with `ONEBRAIN_URL` set too, it sets up the One Brain tools, the brief, the recall and the capture of sessions by that key. It shares what your sessions teach with your team; with `--no-share-captures` they stay private, as they did with `onebrain init`. The settings files name the variable, so set it where your AI clients start, too. It says which key it takes. To sign in as a person on such a machine, in the browser, unset `ONEBRAIN_API_KEY` first and run `onebrain connect` again. Such a machine gets no key of its own, no messages between agents, none of the clients' own memories and no daily update.

What your sessions teach is shared with your team: a new server has a folder `sessions` for it that everyone on the team reads. Where there is no folder for them that you may write in, they stay your own until there is one, and `connect` says so. `onebrain private` keeps a folder to yourself, and `--no-share-captures` all of the machine. Where `onebrain init` kept captures private before, they stay private until you pass `--share-captures`.

Which sessions are sent is your team's choice. By default only those that a person drove go up, not automated runs (`claude -p`, the Agent SDK, `codex exec`), and a part of a session goes after 30 seconds of quiet. An admin changes either on the server's admin page under Settings, or with `onebrain admin workspace set --capture-sessions all` and `--capture-quiet-minutes 10`. `onebrain capture status` shows what holds on this machine, what waits and what was left out. When automated runs are switched on, those of the last 30 days that are still on a machine go up too.

Known limits: sessions another program started through the Agent SDK, for example in the editor Zed, count as automated, also when you type in them, because Claude Code marks them as it marks a script's. `onebrain capture status` says how many were left out for it. A `codex exec` run that you go on with is sent only when your Codex notes who started a turn, as 0.172 and later do.

What you switched off with `onebrain capture off` stays off after `onebrain disconnect` and a new `onebrain connect`, until `onebrain capture on`.

Run it again at any time: it puts back what is missing, leaves alone what is right and needs no new link. When a first connect fails, it puts everything back as it was; only the folders it marked private stay marked, and it names them. When the server does not answer, a connected machine goes on with the key it has. A settings file it cannot read is named and left alone. `onebrain disconnect` undoes all of it.

A connected machine updates its CLI itself: once a day it asks the server which version it wants, gets it from npm and uses it once it starts. `onebrain connect --no-update` turns that off, `--update` on again. Memories that did not all come in at first follow by themselves too, while you work.

On a Mac and on Linux that same background process keeps a connection to the server open, and what is known about a prompt comes faster over it. It stays until 30 minutes after your last session changed or a hook last ran, one process of about 70 MB for the whole machine, and does next to nothing while it waits. There is nothing to set. When it is not running, the first prompt asks the server by itself and starts a small process that only keeps the connection, of about 80 MB, which ends after four hours without a prompt; with `onebrain capture off` none is started. They talk through a file in `~/.config/onebrain` that only your user can open; when nobody answers there, each prompt asks the server by itself, as before.

One Brain never holds you up for long: a prompt waits at most 1.5 seconds for what is known about it, and the start of a session at most 3 for the brief, also when the server or your network is down. Then it goes on without. A command you or your agent runs, such as `onebrain search`, gives up when the server sends nothing for a minute; an answer that keeps coming on a slow line is not cut. An upload is not cut either: while `capture` sends a session or `import` a file, the command cannot tell a slow line from a silent server, so it waits for the server's first word as long as Node itself does, five minutes or more. `import` stops when a request that sends no file got no answer twice in a row and no other got one meanwhile; run it again, and it skips what is already imported. A file that gets no answer is tried six times and counted as failed, and the rest goes on. On Windows it can take longer when no DNS server answers, and anywhere when your home or project folder is on a network drive that hangs.

## Host your own server

```bash
npx @useonebrain/cli server up        # asks for what it does not know; onebrain server --help lists the flags
npx @useonebrain/cli server status    # each service, and how the backup goes
npx @useonebrain/cli server link      # a new link to the admin page
npx @useonebrain/cli server link --connect   # a link that connects another machine; --email <member>
npx @useonebrain/cli server down      # stop; the data stays
```

`server up` makes a One Brain for your team on one Linux machine with Docker (Compose 2.22 or newer), 6 GB of memory and 10 GB of free disk. With `--domain brain.example.com`, a name that points at the machine, your team reaches it from anywhere with a certificate of its own; without one it answers only on that machine. It shows a recovery key once: keep it away from the server. With that key and the backups, `onebrain server restore` builds the server again. The server images are public and need no sign-in.

## Sign in

```bash
onebrain login
```

`login` signs you in with the browser to the server `ONEBRAIN_URL` names, such as `https://brain.example.com`, and saves that address for later commands. An agent signs in with a key instead: set `ONEBRAIN_API_KEY` and `ONEBRAIN_URL`. Such a key, or an `ONEBRAIN_TOKEN`, goes only to the server it was first used with on this machine: with another `ONEBRAIN_URL` nothing is sent, and the command names the first one (delete `key-server.json` and `key-workspace.json` in `~/.config/onebrain` when your server has moved). `--workspace <slug>`, or `ONEBRAIN_WORKSPACE`, picks the workspace when you belong to more than one.

## Use it

```bash
onebrain search "Acme renewal"
onebrain search "Acme renewal" --also "Acme invoices" --also "who runs Acme"   # several questions, one run
onebrain read clients/acme/notes.md   # or several paths and memory ids
onebrain read clients/acme/notes.md:3+6-7   # a file's line in a search ends in the parts that matched: this prints those, [...] where text is left out, and first a line on the whole file
onebrain remember "Acme moved its renewal to April" --folder clients/acme
onebrain forget <id> --reason "It moved again" --correction "Acme renews in May"
onebrain memories move ids.jsonl --to clients/acme   # one memory id a line; a run that stopped goes on where it was
onebrain memories archive ids.jsonl
onebrain message k7f2 "The field is dueAt now"   # to another AI agent, by its address, where an admin switched that on
onebrain message --find ABC-123    # the agents that work on it now, by their branch or task
onebrain message --find src/billing.ts   # the agents that changed this file of the repository you are in
onebrain message --unanswered   # the questions this agent got and has not answered, oldest first
onebrain message log   # what the agents of your workspace wrote to each other
onebrain message log --search "invoice round"   # the talks, jobs and routine notes with these words
onebrain agents list   # the coding agents on your team's servers, where an admin set that up: see below
onebrain private     # what is learned or saved in this folder is only yours
onebrain connect     # set this machine up for every AI client on it, or repair that
onebrain mcp         # the One Brain tools as an MCP server on stdin and stdout, with this machine's sign-in
onebrain capture on  # only send what your sessions teach, on a machine that has a key: see below
onebrain status      # is it fine: this machine's connection and captures, the server's problems, your machines; exit 1 when something needs a person
onebrain page        # open the page To decide in your browser: who may see what One Brain was not sure about
onebrain disconnect  # undo onebrain connect on this machine: every settings file back as it was
```

`onebrain <command> --help` shows each command's flags.

## Coding agents

Where your team runs coding agents on servers of its own, `onebrain agents` starts them, shows what they do and steers them:

```bash
onebrain agents options                     # the servers, harnesses, models, repositories and accounts there are
onebrain agents options --brief             # the same in short; --harness codex, or words of a model, names its models
onebrain agents accounts --brief            # a line for each account: where it can be used and what is left of it
onebrain agents start --server auto --repo my-app --harness claude "Fix the login test"   # prints the chat's id
onebrain agents start --repo my-app --file task.md --wait   # and waits for its answer
onebrain agents send <id> "Also run the linter" --follow    # --steer sends it into the turn that runs, --step at its next step
onebrain agents waiting <id> <message> --do now             # or remove: a message that has not gone in yet
onebrain agents answer <id> <request> --option allow-once   # or --answer <question>=<option or your own words>
onebrain agents answers <id>                # the questions on its share page, and what each is answered with
onebrain agents answers stage <id> <question> --option <value>   # again for a change, then: answers send <id>
onebrain agents list --mine                 # the chats, and which one waits for somebody
onebrain agents needs --kind decision       # what waits for you: decision, work or limit
onebrain agents show <id> --full            # one chat: its newest messages, its open questions, its children
onebrain agents events <id> --follow        # what happens in it, until it has ended
onebrain agents attach <id>                 # the same, and each line you type goes to it
onebrain agents commands <id>               # what / can do in it: its harness's commands and the skills
onebrain agents command <id> model opus     # run one of the commands and print what it said
onebrain agents send <id> "Like this" --attachments shot.png,notes.md   # with files from here; start, subagent and fork take them too
onebrain agents skills invoke <id> <skill> pr   # run a skill with its args, or --attach it for later; --steer, --step and --attachments as with send
onebrain agents wait <id>                   # until it is done or asks something
onebrain agents diff <id>                   # what it changed
onebrain agents close <id>                  # a running turn and its programs end, the chat stays; the next message goes on in it
onebrain agents stop <id>                   # it and everything under it; resume brings it back
```

`onebrain agents --help` lists every command, and `onebrain agents <command> --help` its flags. Each one takes `--json`, which prints the server's answer as it is; a refusal is then `{"error": {...}}` on stdout, and in words on stderr. `wait`, and `--wait` behind a start or a message, exits with 0 when the chat is done, with 1 when it failed and with 2 when it waits for an answer: stderr then has the question and the command that answers it. Wrong flags exit with 2 too, with nothing on stdout. `--follow` goes on after a lost connection.

`onebrain agents attach <id>` prints the chat as it goes, and sends each line you type as a message. `/<name>` with a name of `onebrain agents commands` runs that command or skill, and a line that only looks like one goes out as a message. `/answer` answers its open question, `/interrupt` ends the turn that runs, `/stop` stops the agent and everything under it, and `/detach` leaves. So does Ctrl-C: leaving never stops the agent, and the last line says how to come back.

A command that changes something has an idempotency key. When no answer comes, it asks again with the same key, so nothing is started or sent twice. When it has to give up, it prints the key: the same command with `--idempotency-key <key>` gets the first answer, within 24 hours. From a folder marked `onebrain private --never` these commands send nothing, as `onebrain message` does not.

These commands act for a person. `onebrain login` is enough for one, and so is the key of an agent that belongs to a person. It needs the scope `agents:read` to look, `agents:control` to start and steer, and `agents:admin` for servers, accounts and full access; none of them includes another. Where this machine's own sign-in is the key of a team agent, which belongs to nobody, give `onebrain agents` a key of its own:

```bash
onebrain agents login --key - < key.txt     # kept in ~/.config/onebrain/agents.json, for onebrain agents alone
onebrain agents logout                      # deletes it: the machine's own sign-in is used again
```

`ONEBRAIN_AGENTS_KEY` in the environment goes before that file. `login` sends the key to this machine's own server alone. `ONEBRAIN_URL` may come from a project's settings, so when it names another server nothing is sent: for a key that was made there, name the server yourself with `--url <address>`. `logout` deletes the file and leaves the key valid: `onebrain admin keys revoke` ends it.

An option of an approval that also allows what the agent asks later is marked `lasting`, and taking it needs `agents:admin`. What you type into an account's sign-in comes from a file or from stdin (`accounts login --id <id> --input <file|->`), never from the command line, which other programs on the machine can read.

## To decide

When One Brain cannot tell who may see something you saved, only you see it until you decide. `onebrain page` opens the page where you do that. On a server without a sign-in provider it asks for an address with this machine's own key: that address works once, for 15 minutes, signs in whoever opens it, and opens this page alone. It is printed too, for a computer without a browser. Elsewhere it opens the page, and you sign in there. On a computer where other people have accounts of their own, use `onebrain page --no-open` and paste the address: they can read the command that starts a browser.

## Capture alone

`onebrain connect` is the way for a person's machine. Where a machine has its key already, in `ONEBRAIN_API_KEY` or from `onebrain connect`, and should only send its sessions, use

```bash
onebrain capture on       # the capture hooks for each AI client here, and nothing else
onebrain capture off      # no hooks, and nothing more is sent, also not from sessions that are open
onebrain capture status   # on or off, the team's choice, what waits and what was left out, and why
```

`on` adds no One Brain tools, no brief and no recall, and brings in no memories. Where the `onebrain-capture` script ran before, it goes on where that one stopped and says how many sessions still had something to send; while the script still runs it changes no hook and says what to stop. A script that sent to another server or workspace leaves nothing for this one. What your sessions teach is shared with your team, as with `connect`; `--no-share-captures` keeps it private to you. When the server would refuse the sessions of the key here, as it may only read or is limited to another folder, `on` says so.

Sessions go to the workspace's folder for shared sessions. `ONEBRAIN_CAPTURE_FOLDER`, in the environment the hooks run in, names another folder: for the key of a team agent, which has nothing private, where the workspace has no such folder or the key may write only to its own. The folder has to be there already. A private session does not go to it.

A shared box can send with a key that may only `remember`: beside `ONEBRAIN_API_KEY` and `ONEBRAIN_URL`, set `ONEBRAIN_WORKSPACE` to the key's workspace, as such a key may not ask which one that is. `onebrain status` then shows this machine's side alone and exits 1, since it cannot tell whether all is fine on the server.

After `off`, `onebrain connect` leaves capture off, until `onebrain capture on`. A session that goes on then is sent from where it stopped, with what was said meanwhile. To keep a folder out for good, use `onebrain private --never`.

## Private folders

`onebrain private [folder]` marks a folder, and everything below it, as yours alone: sessions there are captured as private, and what `onebrain remember` or an agent on `onebrain mcp` saves from there is private too, as is the correction of an `onebrain forget`. With `--never` nothing from there is captured or saved at all, and the hooks ask One Brain nothing there: no brief and no memories come by themselves, and only a search that you or an agent start goes out. It also takes a folder that is not there, such as a worktree that was deleted or one you make later. From a folder marked either way, `onebrain memories move` and an agent move memories only into `me/`. While any folder is marked, a session whose folder cannot be told is not sent. `--off` takes a mark away and `--list` shows them. The marks are kept in `~/.config/onebrain/private.json` on this machine, not in the folder. A `.onebrain.json` with `"private": true` in a folder makes it private for everyone who has it.

A git worktree counts as its repository, wherever it lies: as the folder it is a copy of, and those above that. A worktree its repository does not know (copied, moved by hand, or with its repository gone) may be of any, so it counts as the strictest mark on this machine until `git worktree repair` mends it. Where that is `--never`, one such folder, also a stray `.git` file from an archive, holds back every session that was in it, whole: a later answer or summary may repeat what was read there, and not every client's transcript says which line came from which folder. `onebrain capture status` names those sessions with the folder and what to do: mend the worktree, or delete the `.git` file if it is no worktree of yours, and go on in the session. What no mark holds back then goes up, only for you. A marked folder that is renamed, or moved on the same disk, keeps its mark, and `--off` under its new path takes it away; `--list` names it by the path it was marked by. A folder that is moved to another disk, or out of a marked one, is a new one: mark it again.

A session counts as private when any folder that a hook or its transcript ever named is, and it stays private to its end. What holds for a folder is noted while it is there, so a worktree deleted since counts as what it was. A folder that is gone before anyone could look at it counts as private too. With the key of a team agent, which has nothing private, such a session is not sent, and `onebrain capture status` names it.

A mark counts from then on: what was sent before stays as it was. Never means never: after `--off` a session that goes on there is sent from that moment on, only for you, and nothing it said before leaves the machine. A session that begins later is sent as any other. In a transcript that gives no times (Cursor), what cannot be told apart is left out.

The marks hold for this command and its hooks. The One Brain desktop app, and a client connected to the server's `/mcp` address directly, do not read them; `onebrain private` says so when it finds one.

## Disconnect

`onebrain disconnect` undoes `onebrain connect` on this machine. It lets a sender finish the part it is sending, sends what still waits for at most 20 seconds, and puts every settings file it changed back byte for byte. A file that someone changed since keeps those changes, and only our part is taken out of it. The hooks that send your sessions go from every settings file, also where `onebrain capture on` or `onebrain init` wrote them and `onebrain connect` never ran. What else `onebrain init` wrote stays: its MCP server, and the brief and recall hooks. Then it revokes the key that `onebrain connect` got for this machine on the server and deletes the key, the record of what connect changed, the messages that wait here for your agents, and the installed copy of the CLI. Sessions that are still open keep their hooks until they restart: those hooks find a small file in `~/.local/share/onebrain/cli` that does nothing. After 7 days, the next hook that starts it deletes it.

A key that somebody else put into `~/.config/onebrain/device.json` or `ONEBRAIN_API_KEY` may be in use on other machines, so it stays valid, and `onebrain disconnect` says so: an admin revokes it on the admin page, under Agents and keys.

Your memories stay on the server, and the folders you marked with `onebrain private` stay marked. For each session, a small note stays in `~/.config/onebrain/sessions`: how far it was sent, and whether it was private or under `--never`, without its text or folders. If you connect again, a session that goes on is not sent twice, and one that was private stays private. What you say while this machine is not connected is never sent, nor what was said on it before you first connected it: `onebrain connect` says of how many sessions that holds. What was still waiting when you disconnected goes up once you are back. A session that goes on after such a time is sent from there on, as any other of its folder. The same holds with `onebrain login`: it begins when you sign in, and each workspace gets only what was said while it was the one you chose.

When the server cannot be reached, everything on this machine is still undone, and this machine's key stays valid until an admin revokes it on the server's admin page, under Agents and keys. When something is in the way, such as a file it may not write, it says what, does the rest, and exits 1: once that is fixed, run `onebrain disconnect` again for the rest. When the record of what connect changed is lost, its copies of your settings files stay in `~/.config/onebrain/connect-originals` for you to look at, and the next `onebrain disconnect` deletes them.

## On Windows

The CLI runs in PowerShell, Command Prompt and Git Bash. Your sign-in is kept in `%USERPROFILE%\.config\onebrain\credentials.json`, the file the One Brain desktop app reads too. Only your Windows user can open it: the CLI takes away the access the file and its folder inherit, and gives you alone full control. Claude Code, Codex and Cursor run the hooks `onebrain connect` writes in PowerShell.

## License

MIT. The source is at [Ken-Technology/onebrain](https://github.com/Ken-Technology/onebrain). It holds `@useonebrain/sdk`, whose [page](https://www.npmjs.com/package/@useonebrain/sdk) has the notices of gitleaks and Unicode, from whom it takes its secret rules and its list of look-alike letters.
