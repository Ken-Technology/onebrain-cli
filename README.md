# onebrain

The `onebrain` command line and the TypeScript SDK for the One Brain API. MIT licensed.

| Path | What it is |
|---|---|
| `apps/cli` | `@useonebrain/cli`: the `onebrain` command: connect a machine (`onebrain connect`), host a server (`onebrain server up`), search, read, remember, forget, memories, capture, private folders, rules sync, import and admin |
| `packages/sdk` | `@useonebrain/sdk`: `createOneBrain`, the client an agent uses to search, read, remember and capture, on the typed API client generated from `packages/sdk/openapi.json`. Runs in Node, Vercel and Cloudflare Workers |
| `skills/onebrain` | The `onebrain` skill: how any agent uses One Brain well |
| `docs/export-format.md` | The format of a workspace export, so you can read your data without One Brain |
| `scripts/check-packs.mjs` | Packs each npm package, checks the tarball, installs both and starts every command. CI and the release run it |

Needs Node 22.18 or newer and pnpm. In this repository Node runs the TypeScript sources directly, with no build step. The packages are built for npm when they are packed, because Node strips no types under `node_modules`: `pnpm --filter @useonebrain/sdk pack` builds `dist/` first, and the CLI's package runs `dist/index.js`.

```bash
pnpm install
pnpm typecheck
pnpm test
node apps/cli/src/index.ts --help
node scripts/check-packs.mjs
```

## Releasing

`@useonebrain/cli` and `@useonebrain/sdk` go to npm together, at one version. This tree is exported from One Brain's private repository, and the release runs there, from its `main`:

1. The version is set in `apps/cli/package.json` and `packages/sdk/package.json`, the same in both, and merged.
2. The release workflow installs from the lockfile and tests both packages. At the same time `node scripts/check-packs.mjs --version X.Y.Z` packs each package, which builds `dist/`, checks each tarball, installs them and starts every command once, and fails if a package's version is not X.Y.Z. Only when both have passed are the tarballs published, the SDK first. A version already on npm is skipped, so running it again publishes only what is missing; a version with a hyphen (`0.3.0-beta.1`) goes to npm's `next` tag.
3. This repository catches up by itself. After each release, a workflow in the private repository exports its `main` (`node scripts/export-cli.mjs`) and lays the export over this repository's `main`, keeping `.git` and `.github`. It refreshes `pnpm-lock.yaml`, opens a pull request here from `ci/onebrain-app-sync`, and merges it once CI passes. Kenso can also run it by hand there. Do not edit that branch: each sync rebuilds it. `.github` is kept here and changes only through a reviewed pull request.

npm attaches no provenance statement to a package published from a private repository, so these packages carry none.
