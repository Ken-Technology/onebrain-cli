# @useonebrain/sdk

The client for [One Brain](https://useonebrain.com), your team's knowledge base for AI agents: files, skills, memories, and the sessions it learns from. Give your agent search, read and remember in a few lines, and capture its conversations so One Brain can propose improvements from them.

It runs wherever `fetch` does: Node 22 and later, Vercel Functions and Cloudflare Workers, with no Node built-ins. The one exception is [`@useonebrain/sdk/redaction`](#mask-secrets), which needs Node.

## Install

```bash
npm install @useonebrain/sdk
```

This package is for agents you write. For Claude Code, Codex, Cursor and Gemini CLI, and for a server of your own, there is the [`onebrain` command](https://www.npmjs.com/package/@useonebrain/cli):

```bash
npx @useonebrain/cli connect https://<your server>/join#<secret>   # a person's machine, with the link an admin gave
npx @useonebrain/cli server up                                     # your team's own One Brain server, with Docker
```

## Use it

```ts
import { createOneBrain } from '@useonebrain/sdk';

const brain = createOneBrain({
  url: 'https://brain.example.com', // your team's server
  apiKey: process.env.ONEBRAIN_API_KEY,
});

const { data } = await brain.search({ query: 'Acme renewal', limit: 5 });
const file = await brain.read({ path: data[0].path });
await brain.remember({ text: 'Acme moved its renewal to April', folder: 'clients/acme' });
```

| Method | What it does |
|---|---|
| `search({ query, kinds?, folder?, limit? })` | Searches the files, skills and memories the key may read |
| `read({ path })` / `read({ id })` | A file, or a skill folder with its files, by path; a memory by id |
| `list({ path? })` / `list({ skills: true })` | A folder's children (the root by default), or the skills |
| `remember({ text, folder?, private?, source? })` | Saves a memory. With a folder it is shared with whoever reads the folder; without one it is private |
| `write({ path, body, baseVersion?, title?, why? })` | Creates or changes a file. It applies at once, with history and undo. An agent's change to a skill is refused with `forbidden` unless an admin set its folder to direct, and so is its write in a folder an admin set to review: save it with `remember` instead |
| `forget({ id, reason, correction? })` | Retires a memory that is wrong or out of date, with an optional correction |
| `moveMemories({ ids, to, from? })` | Moves 1 to 200 memories to a folder, whose readers become theirs. Answers `{ moved, merged, skipped }`, each skipped id with its reason: `not_found`, `forbidden` (an agent's move that would add readers is one, unless the workspace allows it), `forgotten`, `same_folder`, `refused` (a merge the server never makes: sending it again changes nothing) or `elsewhere` (with `from`, a memory no longer live and directly in that folder). A 409 `conflict` moved nothing: send the same call again |
| `folderMap()` | The workspace's folder map: the landing folder, each folder with one line on what goes there and the repositories filed there, and what the last tuning of similarity routing found. `landing` is null when the workspace has none |
| `skills.list()`, `skills.get(name)`, `skills.file(name, path)` | The skills, one skill with its files, one file of a skill |
| `capture({ messages, ref?, client?, folder?, private?, repo? })` | Stores a conversation as a session One Brain learns from. `repo` names the repository it was worked in, so the folder map files its memories with that repository's |
| `workspace({ signal?, deadline? })` | The workspace slug the client works in. While `GET /v1/me` is busy, `signal` aborting stops the wait at once, and the wait ends at `deadline` (a `Date.now()` time). Calls made while a lookup is out share it: each one's `signal` and `deadline` end only its own wait, and the lookup itself sends no request and starts no wait past the deadline of the call that started it. A call that would have waited longer, and finds the lookup ended at that deadline, tries once more: it joins the lookup out then only if that one runs with no deadline or none earlier than its own, and else starts a lookup of its own that no other call joins, and that its `signal` aborting ends |
| `api` | The typed client underneath, signed in, for every other route |

Each method resolves with the body the One Brain API answers, typed from its OpenAPI spec. They are the same operations as One Brain's MCP tools of the same names (`moveMemories` is `move_memories`, `folderMap` is `folder_map`).

## Sign in

`apiKey` is either a workspace agent key (`ob_...`, made on the server's admin page under Agents and keys, or with `onebrain admin keys create <agent>`) or a person's OAuth access token. Both go as a Bearer token. Pass a function to hand out a fresh token before each request:

```ts
const brain = createOneBrain({ apiKey: async () => await getAccessToken() });
```

| Option | Default |
|---|---|
| `url` | `ONEBRAIN_URL`. One of the two has to name your server, such as `https://brain.example.com` |
| `apiKey` | `ONEBRAIN_API_KEY` |
| `workspace` | `ONEBRAIN_WORKSPACE`, else the key's own workspace, asked once from `GET /v1/me` (sent again after a 503 `busy` up to 3 times, each after its Retry-After, at most 10 seconds) |
| `fetch` | the global `fetch` |
| `timeoutMs` | 60,000: how many milliseconds a request of the methods above may get nothing from the API, from the send to the answer's headers and anew after every piece of its body, so an answer that keeps coming on a slow line is not cut. The request of `write` and `capture` that sends the file or the session has no limit before its answer's headers: an upload cannot be seen moving, so a slow line that is still sending it looks like an API that says nothing. There the `fetch` waits as long as it does by itself (Node's: 300 seconds or more), and to bound it you pass a `fetch` that sets a signal. Each try of a request sent again has the time anew. Cut off, a call rejects with a `TimeoutError`, as `AbortSignal.timeout` gives. Any positive number is taken, fractions too; one over 2,147,483,647 (about 24.8 days) counts as that. `0`, a negative number, `Infinity` and `NaN` set no limit, and the `fetch` waits as long as it does by itself (Node's: 300 seconds). A `fetch` of your own is called with the request alone, as without a limit, and a signal it sets itself still ends the request: the limit is the request's own `signal`, and the client ends its wait at the limit whatever your `fetch` does with that. An answer whose body is no web stream, as a `fetch` built on `node-fetch` gives, is handed on unread: the limit then ends with its headers. It does not hold for a request you make through `api` |

The environment is read only where there is one: in a Cloudflare Worker without `nodejs_compat`, pass the options from your bindings.

## Capture conversations

```ts
import { createOneBrain, type Message } from '@useonebrain/sdk';

const messages: Message[] = [
  { role: 'user', content: 'When does Acme renew?' },
  { role: 'assistant', content: 'In April. I saved that.' },
];
await brain.capture({ messages, ref: `${sessionId}#turn-${turn}`, client: 'my-agent' });
```

`capture` writes the messages as the plain transcript One Brain's learning loop reads (`toTranscript` gives you that text) and stores it as a session. Messages are `{ role: 'system' | 'user' | 'assistant' | 'tool', content: string | parts }`. Tool calls and results become lines the loop reads as such; an image or a file becomes a short note, never its data; system messages and reasoning are left out.

- **Send each message once.** One Brain tells sessions apart by their content; the ref is only a label. Send the messages that are new since the last capture, with a ref of their own such as `<session id>#turn-<n>`. Sending the whole conversation every turn stores every turn again.
- **Where it lands.** With `folder`, there. With neither `folder` nor `private`, the server decides: the workspace's capture folder, else private to the person the key acts for. A workspace agent has no private sources, so give it a folder or set a capture folder.
- **Long sessions** over the largest source the server stores go in parts cut between messages, with refs `<ref>#part-<n>`. One of over 8,000,000 bytes asks the server for that size first (`GET capture/config`), and with a mask for its masking rules (one blank source, refused and never stored), and is sent once. In Node the conversation is masked whole first, as the server masks a source, and cut after that: the server masks each part by itself, and a part by itself can keep a secret that the whole conversation gives away. That needs `@useonebrain/sdk/redaction`, which reads its rules from a file, and a server that masks by the same rules as this package: the server names its rules with every answer to a capture (the response header `OneBrain-Mask-Rules`, a fingerprint of its redactor's sources), and a conversation that other rules masked first can keep what the server's own would mask. Where the redactor cannot load (a Worker, an edge function, a bundle without `node_modules`), or the server names other rules than this package's or none (the server is updated before you update the package), the parts go as they are and the server masks each one alone, as before: `capture` says so once with `console.warn`. It masks whole again once the package and the server are of the same version. With `uploadSession` you pass the redactor yourself: `mask: sourceMask` (`sourceMask` of `@useonebrain/sdk/redaction`), and `onCutFirst` hears when it was not used. Your `post` gets the rules a part was masked by as `part.maskedBy`: send it as the request header `OneBrain-Mask-Rules`, as `capture` does. A server that was updated to other rules between two parts then refuses that part (409) and stores nothing of it, and from that part on the conversation goes as it is; without the header the server would mask that one part a second time, by its new rules. The server measures what it is sent, and a mask can be longer than what it masks: a part that only its masks make longer than the largest source goes as it is when the server, reading it alone, masks it the same (your `mask` is asked, with that part and no cuts), and else is cut again, between messages too, so later refs move by one. A single message in that case is cut at a blank; one over the largest source as it is is refused whole, as before. A part with no text left is not sent. The masking runs in your process when `capture` is called, not in a thread of its own: it holds the event loop for about a second for every 2 MB, and needs many times the conversation's size in memory (over 1 GB for 40 MB of JSON inside JSON). A conversation under the largest source, 8 MB by default, is not masked here. If your process answers requests, capture a longer one from a worker thread or a background job.
- **One Brain's own answers are not evidence.** When your tools hand the agent what One Brain returned, include `ONE_BRAIN_NOTICE` in their output (`{ notice: ONE_BRAIN_NOTICE, data }`), as One Brain's MCP tools do: the loop leaves those answers out.

## Errors

A refused request throws a `OneBrainError` with the API's `code` (`not_found`, `conflict`, `too_many_requests`, ...), the HTTP `status`, `retryAfter` in seconds when the API gives one, and the error's other fields in `details` (such as `currentVersion` on a conflict). Its message never holds your key, a token or content.

```ts
import { OneBrainError } from '@useonebrain/sdk';

try {
  await brain.write({ path: 'notes/plan.md', body, baseVersion: 3 });
} catch (error) {
  if (error instanceof OneBrainError && error.code === 'conflict') {
    console.log('Changed meanwhile; now at version', error.details.currentVersion);
  }
}
```

## Mask secrets

```ts
import { redact } from '@useonebrain/sdk/redaction';

const { text, found } = redact(output, { toolOutput: true });
```

`redact` masks API keys and other secrets, email addresses, phone numbers, card numbers, IBANs and US Social Security numbers, by the same rules the One Brain server uses. `text` is the masked text (`[redacted:secret]`, `[redacted:email]`, ...) and `found` counts what was masked by kind. `toolOutput` also masks the passwords, cookies and long tokens that commands and their output carry. `personal: false` leaves out email addresses, phone numbers and the other personal data, and still masks a password in a URL. A hash that says it is one (`sha256:` and its 64 digits, as in the digest of an image) stays, with or without `digests: false`. It runs on your machine and sends nothing. It reads its rules from disk, so it needs Node and has an import path of its own.

`maskSecrets(text)` is `redact` with `toolOutput: true` and `personal: false`, for what one agent writes to another: only secrets go. It returns `{ text, masked }`, where `masked` is how many there were.

## License

MIT

### gitleaks

The secret rules in `@useonebrain/sdk/redaction` (`dist/redaction/rules.json`) are translated from [gitleaks](https://github.com/gitleaks/gitleaks) v8.30.1, `config/gitleaks.toml`, which comes under [this license](https://github.com/gitleaks/gitleaks/blob/v8.30.1/LICENSE):

```text
MIT License

Copyright (c) 2019 Zachary Rice

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

### Unicode

Which letter of another script looks like which of ours (`dist/look-alikes.js`) is taken from Unicode's [confusables.txt](https://www.unicode.org/Public/security/latest/confusables.txt), 18.0.0, which comes under [this license](https://www.unicode.org/license.txt):

```text
UNICODE LICENSE V3

COPYRIGHT AND PERMISSION NOTICE

Copyright © 1991-2026 Unicode, Inc.

NOTICE TO USER: Carefully read the following legal agreement. BY
DOWNLOADING, INSTALLING, COPYING OR OTHERWISE USING DATA FILES, AND/OR
SOFTWARE, YOU UNEQUIVOCALLY ACCEPT, AND AGREE TO BE BOUND BY, ALL OF THE
TERMS AND CONDITIONS OF THIS AGREEMENT. IF YOU DO NOT AGREE, DO NOT
DOWNLOAD, INSTALL, COPY, DISTRIBUTE OR USE THE DATA FILES OR SOFTWARE.

Permission is hereby granted, free of charge, to any person obtaining a
copy of data files and any associated documentation (the "Data Files") or
software and any associated documentation (the "Software") to deal in the
Data Files or Software without restriction, including without limitation
the rights to use, copy, modify, merge, publish, distribute, and/or sell
copies of the Data Files or Software, and to permit persons to whom the
Data Files or Software are furnished to do so, provided that either (a)
this copyright and permission notice appear with all copies of the Data
Files or Software, or (b) this copyright and permission notice appear in
associated Documentation.

THE DATA FILES AND SOFTWARE ARE PROVIDED "AS IS", WITHOUT WARRANTY OF ANY
KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT OF
THIRD PARTY RIGHTS.

IN NO EVENT SHALL THE COPYRIGHT HOLDER OR HOLDERS INCLUDED IN THIS NOTICE
BE LIABLE FOR ANY CLAIM, OR ANY SPECIAL INDIRECT OR CONSEQUENTIAL DAMAGES,
OR ANY DAMAGES WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS,
WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION,
ARISING OUT OF OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THE DATA
FILES OR SOFTWARE.

Except as contained in this notice, the name of a copyright holder shall
not be used in advertising or otherwise to promote the sale, use or other
dealings in these Data Files or Software without prior written
authorization of the copyright holder.
```
