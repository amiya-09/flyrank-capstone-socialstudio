# syntax=docker/dockerfile:1

# ---- build stage: install everything, compile TypeScript, then drop dev deps ----
FROM node:20-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

# ---- runtime stage: only compiled JS and production deps, runs as non-root ----
FROM node:20-alpine AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build --chown=node:node /app/package.json ./
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
# The official node image ships an unprivileged "node" user.
USER node
EXPOSE 4010
# exec form, so node is PID 1 and receives SIGTERM directly for graceful shutdown
CMD ["node", "dist/server.js"]
