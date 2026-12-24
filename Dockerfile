# Multi-stage build: compile with dev dependencies, ship only what runs in production.

FROM node:26-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build

FROM node:26-alpine AS prod-deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

FROM node:26-alpine AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY drizzle ./drizzle
# Static pages: API docs at /docs, the race demo at /demo (ADR-018).
COPY public ./public
COPY package.json ./
# Don't run as root inside the container.
USER node
EXPOSE 3000
CMD ["node", "dist/server.js"]
