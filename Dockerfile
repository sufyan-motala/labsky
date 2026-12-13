# syntax=docker/dockerfile:1

# labsky image: the server runs its TypeScript directly (Node type stripping), so the only build step is the web
# bundle. Build stages run on the build machine's platform: their output (static files, pure-JS deps) is the same for
# every target, which keeps multi-arch builds from running npm under QEMU.

# --- web: full install, vite build ------------------------------------------------------------------------------
FROM --platform=$BUILDPLATFORM node:26-alpine AS web
WORKDIR /app
# Manifests first so the install layer is cached until dependencies change.
COPY package.json package-lock.json ./
COPY packages/model/package.json packages/model/
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
RUN npm ci --no-audit --no-fund
COPY tsconfig.base.json ./
COPY packages/model packages/model
COPY apps/web apps/web
RUN npm run build

# --- deps: production dependencies of the server only --------------------------------------------------------------
# A plain `npm prune --omit=dev` would keep three.js (a runtime dep of the *web* workspace, ~24 MB) even though the
# browser bundle already contains it. Installing just the server workspace gives hono + @hono/node-server (~2 MB).
FROM --platform=$BUILDPLATFORM node:26-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/model/package.json packages/model/
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
RUN npm ci --omit=dev --workspace=@labsky/server --ignore-scripts --no-audit --no-fund

# --- runtime -----------------------------------------------------------------------------------------------------
FROM node:26-alpine
ENV NODE_ENV=production \
    PORT=8080
WORKDIR /app
# node_modules/@labsky/* are relative symlinks to packages/ and apps/; COPY keeps them as symlinks. Node refuses to
# type-strip files under node_modules, but it resolves those symlinks to their real paths first, so this works.
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY packages/model ./packages/model
COPY apps/server/package.json ./apps/server/
COPY apps/server/src ./apps/server/src
COPY --from=web /app/apps/web/dist ./apps/web/dist
USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
  CMD wget -q -O /dev/null "http://127.0.0.1:${PORT}/healthz" || exit 1
CMD ["node", "apps/server/src/main.ts"]
