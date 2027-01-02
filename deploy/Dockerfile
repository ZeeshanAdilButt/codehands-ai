# One image for the control API, the worker and the one-off commands (migrate, backup, create-owner).
# The code runs from TypeScript source through tsx, the same way `pnpm api` does on a laptop.
# pinned by digest, so every build starts from the same image; move it on when a newer 22.x has fixes
FROM node:22.22.3-slim@sha256:e21fc383b50d5347dc7a9f1cae45b8f4e2f0d39f7ade28e4eef7d2934522b752

ENV PNPM_HOME=/pnpm \
    PATH=/pnpm:$PATH \
    NODE_ENV=production \
    CI=true \
    NODE_OPTIONS=--disable-sigusr1
# pnpm comes from npm at the exact version package.json pins (packageManager). corepack in this node image
# cannot verify the current npm signing keys ("Cannot find matching keyid"), so it is not used. Keep in sync.
RUN npm install -g pnpm@10.24.0 && npm cache clean --force

WORKDIR /app
# dependencies first, so a code change does not reinstall them
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/core/package.json packages/core/
COPY packages/ports/package.json packages/ports/
COPY packages/runtime/package.json packages/runtime/
COPY packages/adapters/package.json packages/adapters/
COPY packages/services/package.json packages/services/
COPY packages/components/package.json packages/components/
COPY packages/quality/package.json packages/quality/
COPY packages/connectors/package.json packages/connectors/
COPY packages/documents/package.json packages/documents/
COPY packages/blueprints/package.json packages/blueprints/
COPY packages/ai-providers/package.json packages/ai-providers/
COPY packages/builder/package.json packages/builder/
COPY apps/control-api/package.json apps/control-api/
COPY apps/cli/package.json apps/cli/
COPY apps/mcp/package.json apps/mcp/
COPY apps/console/package.json apps/console/
COPY apps/desktop/package.json apps/desktop/
COPY apps/web/package.json apps/web/
COPY apps/observe/package.json apps/observe/
# tsx is a dev dependency and is what runs the code, so install everything
RUN pnpm install --frozen-lockfile --prod=false

COPY tsconfig.json ./
COPY packages packages
COPY apps apps
COPY workflows workflows
COPY fixtures fixtures
# the ready-made workflows: their boxes are part of the server
COPY blueprints blueprints
# the console's web page, served by the API so people can sign in and answer reviews
RUN pnpm console:build

# a new volume takes its owner from the image: mounted on a folder the image lacks, it would belong to root and refuse uploads
RUN mkdir -p /data/files /data/secrets /app/clients && chown -R node:node /data /app
USER node
EXPOSE 8787 8788
# the compose file sets the command: `pnpm ops api` or `pnpm ops worker`
CMD ["pnpm", "ops", "api"]
