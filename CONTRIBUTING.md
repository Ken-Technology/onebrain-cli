# Working on One Brain

Bug reports, ideas and pull requests are welcome.

## Run it

You need Node 22.18 or newer, [pnpm](https://pnpm.io/installation) and Docker.

```bash
git clone https://github.com/Ken-Technology/onebrain && cd onebrain
pnpm dev
```

That installs the packages, starts a Postgres in Docker, makes a workspace and prints a link to the admin page and one that connects an agent. The API and the worker start again when you change a file. No key and no account is needed: search runs on made-up vectors until you set `EMBEDDINGS=local` in `.env`, and nothing learns from sessions until you set a model there ([docs/models.md](docs/models.md)).

## Check it

```bash
pnpm lint
pnpm typecheck
pnpm vitest run <path>      # the tests for what you changed, on the Postgres of pnpm dev
```

The whole suite takes long on a laptop. CI runs it on your pull request, so run what you changed and leave the rest to it. The rules the code follows are in the [README](README.md#rules).

## A pull request

- **Open an issue first for anything large**, so that you don't build what we can't take.
- **One change, with a test that fails without it.**
- **What you send is under the [MIT license](LICENSE)**, like the rest. There is nothing to sign.

**How it gets in.** We work in a repository of our own, and this one is written from it with each release. So we don't press Merge here. We carry your change over, with you as its author, and the next release brings it back here and closes your pull request with a link to it. You are named in the commit.

We read every pull request, and we can't promise when, or that we take it. A security hole goes to us in private: [SECURITY.md](SECURITY.md).
