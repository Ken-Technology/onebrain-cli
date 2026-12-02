# @useonebrain/cli

The `onebrain` command for [One Brain](https://useonebrain.com), your team's knowledge base for AI agents: files, skills, memories, and the sessions it learns from. Sign in, search, read, remember and review from a terminal, and set up Claude Code, Codex, Cursor and Gemini CLI to use your team's brain.

Needs Node 22.18 or newer.

## Install

```bash
npm install -g @useonebrain/cli
onebrain --help
```

Or run it once without installing: `npx @useonebrain/cli --help`. Install it before `onebrain init`: the hooks it writes start the CLI from where it is installed, and an `npx` copy lives in npm's cache.

## Sign in

```bash
onebrain login
```

`login` signs you in with the browser to One Brain at `https://api.useonebrain.com` and saves that address for later commands. For a One Brain on your own server, set `ONEBRAIN_URL` to its API's address before `login`, and the later commands use it too. An agent signs in with a key instead: set `ONEBRAIN_API_KEY` (and `ONEBRAIN_URL` for your own server). `--workspace <slug>`, or `ONEBRAIN_WORKSPACE`, picks the workspace when you belong to more than one.

## Use it

```bash
onebrain search "Acme renewal"
onebrain read clients/acme/notes.md
onebrain remember "Acme moved its renewal to April" --folder clients/acme
onebrain init        # the MCP server, your skills and the hooks for each AI client on this machine
```

`onebrain <command> --help` shows each command's flags.

## License

MIT. The source is at [Ken-Technology/onebrain-cli](https://github.com/Ken-Technology/onebrain-cli).
