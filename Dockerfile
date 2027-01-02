# One image for every process. Node runs the server's TypeScript sources directly: nothing is built.
#   API:     node apps/api/src/index.ts   (the default; it serves the admin page too)
#   Worker:  node apps/worker/src/index.ts
#   Migrate: node packages/db/src/migrate.ts
# Of deploy/ only what .dockerignore names rides along, such as rebuild-index.ts and run-job.ts, the two
# jobs an operator runs by hand.

FROM node:22-slim@sha256:e9f565d32859f0cbfb52125eafe8be39390f24dac302dc3cdf566e8ba3ab21ee

LABEL org.opencontainers.image.source=https://github.com/Ken-Technology/onebrain-app
ENV NODE_ENV=production
RUN corepack enable
WORKDIR /app

# Packages come from the lockfile alone, so this layer is reused until a dependency changes,
# and a new workspace package needs no edit here.
# Each COPY sets the mode: a checkout with a strict umask (077) would leave files that the user the server
# runs as cannot read. One mode serves a COPY's files and folders alike, so files get the folders' 755.
COPY --chmod=644 package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm fetch --prod

# Only what .dockerignore names of them.
COPY --chmod=755 apps apps
COPY --chmod=755 packages packages
COPY --chmod=755 deploy deploy
RUN pnpm install --offline --frozen-lockfile --prod

# The embedding model downloads on first use into the transformers cache, which sits inside
# node_modules where the worker cannot write. Point that cache at /models, a volume it owns.
RUN cd apps/worker \
  && cache="$(node --input-type=module -e "const { env } = await import('@huggingface/transformers'); console.log(env.cacheDir)")" \
  && rm -rf "$cache" && ln -s /models "${cache%/}"

USER node
EXPOSE 8787 8788
CMD ["node", "apps/api/src/index.ts"]
