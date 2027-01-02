# Connect a machine

Once a machine is connected, the sessions of its AI agents go to your team's One Brain, and what the team knows comes to them. It is one step per machine.

## The step

On the server:

    npx @useonebrain/cli server link --connect --email ana@example.com

It prints a link, and the whole command to run on the machine. The link works once, within 7 days, and the machine then acts for that person. They have to be on the team first: an admin adds them on the admin page, under People and groups. Without `--email` the link is for the server's first admin.

Then on the machine, as the user whose agents work there, with Node 22.18 or newer:

    npx @useonebrain/cli connect 'https://...'

It says for each AI client how many folders were set up, and under `Left for you:` what only you can do:

- Restart the AI sessions that are open.
- In Codex, open `/hooks` once and trust the new hooks.

**The server's own machine needs the step too** when agents work on it. Running the server connects nothing.

On a [tailnet](tailnet.md) the machine needs Tailscale. A server without a domain answers on its own machine alone, so only that machine can be connected.

The commands below are written `onebrain`. Where that is not installed, `npx @useonebrain/cli` takes its place.

## What is sent

- The machine's name, when it connects.
- Every session that a person drove in Claude Code, Codex, Cursor or Gemini CLI, from that moment on: what was written in it, the tool calls and their output, with the name of the repository. What was said before is not sent.
- **Claude Code and Codex agents that you start from the board count as yours**, so they are sent too.
- At the start of each session, a request for the brief: what the team knows that matters there.
- In Claude Code, Codex and Gemini CLI, the start of a prompt, as a search for what the team knows about it. A prompt without a subject, such as "yes", "make it shorter" or `/compact`, asks nothing.
- What you or an agent ask One Brain for or save there, with its tools or the `onebrain` command.
- The memories that Claude Code, Codex and Gemini CLI kept themselves, private to you. Once all of them are in, their own memory is switched off. Gemini CLI has no switch for that, so what is new there is sent too, at most once a day. Cursor's own memory is not read, and stays on.
- At most once a day, a question to the server: which version of the `onebrain` command it wants. When that one is newer, the machine installs it by itself, from npm's registry. `onebrain connect --no-update` turns that off.
- Only where an admin switched on messages between agents: those messages, and for each agent its repository and branch, one line on its task, taken from its prompt, and the paths of the files it changes.

Passwords, keys and tokens that One Brain recognizes are masked on the machine in sessions, prompts, searches, messages between agents and the memories of your AI clients, before they are sent. What you or an agent save is sent as it was written: the server masks its text before it stores it.

Sessions are stored in the folder `sessions`, which your whole team can read unless an admin changed that, and what One Brain learns from them is shared with the team too. `onebrain connect --no-share-captures` keeps both to you from then on.

The sessions of runs that Claude Code or Codex mark as automated are not sent: `claude -p`, programs that use the Agent SDK, `codex exec`. Their prompts can still go out as searches. When a person goes on with such a run, all of it counts as theirs. Cursor and Gemini CLI mark no run, so all of theirs are sent. An admin changes this for the whole team in Settings on the admin page. The automated runs of the last 30 days that are still on a connected machine then go too.

One Brain learns from sessions only with a model: `onebrain server up --model <provider> --model-key <file>`. Without one they are stored, and nothing is learned from them.

## See that it works

    onebrain status

The line `This machine: last capture ...` has the time when a session was last sent: after 30 quiet seconds, and at the latest after 3 minutes of work, unless an admin set another wait. The command also names the folder of an AI client that is not set up yet. `onebrain capture status` says how many sessions wait, and what was left out and why. It does not count what `onebrain private --never` holds back.

## Run it again

`onebrain connect`, without a link, sets up what is new and repairs the rest. Run it

- after you added an account or an AI client: a new folder such as `~/.claude-work` is not set up by itself,
- after an admin switched on messages between agents.

Then restart the sessions that are open.

## Keep something out

- `onebrain private` in a folder: what is learned there from then on is yours alone. With `--never`, sessions there are not sent, saves and messages from there are refused, and no brief is asked for and no prompt is searched for by itself. What you or an agent ask One Brain for there still goes out: a search, a read, a list, the folder map, or a move of memories into your own folder. What was sent before stays as it was. The command names what else on this machine does not go by the mark.
- `onebrain capture off`: this machine sends no more sessions. Briefs, searches and saves go on. After `onebrain capture on`, a session that goes on is sent with what was said meanwhile.
- `onebrain disconnect`: undoes the step. It sends what still waits, for at most 20 seconds and not while capture is off, puts the settings files back and ends the machine's key. What was sent stays on the server.
