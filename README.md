# SeatLock

An event ticketing API whose core guarantee is that **a seat is never sold twice and never held by two people at once**, even when hundreds of requests for the same seat arrive at the same moment, are retried, or meet failing payments.

> **Status:** Phase 3 (venues, events, seat maps) complete. Features arrive phase by phase. See [progress](docs/progress/PROGRESS.md).

## Documentation

- [Product requirements](docs/PRD.md): domain model, state machines, rules, success criteria
- [Architecture overview](docs/architecture/README.md)
- [Architecture decision records](docs/decisions/README.md)
- [Progress](docs/progress/PROGRESS.md) · [Learning log](docs/learning/LEARNING.md)

## Stack

TypeScript · Node.js 26 · Express 5 · PostgreSQL 18 · Drizzle · Zod · pino · Vitest · Docker · GitHub Actions

## Running it

Requirements: Docker with Compose. Node.js 24+ for local development.

**Whole stack in Docker** (Postgres, migrations, API on port 3000):

```sh
docker compose up --build
curl localhost:3000/health   # {"status":"ok","checks":{"database":"ok"}}
```

**Local development** (API on your machine, Postgres in Docker on port 5434):

```sh
cp .env.example .env
npm install
docker compose up -d db
npm run db:migrate
npm run dev
```

**Tests** run against a real Postgres (the `seatlock_test` database, created automatically by the `db` container):

```sh
docker compose up -d db
npm test
```

## API so far

| Method | Path | Auth | |
|---|---|---|---|
| GET | `/health` | none | Liveness and database check |
| POST | `/v1/auth/register` | none | `{ email, password, role? }`, role is `customer` (default) or `organizer` |
| POST | `/v1/auth/login` | none | Returns `{ accessToken, tokenType, expiresIn }` |
| GET | `/v1/me` | Bearer | The current user |
| POST, GET | `/v1/venues`, `/v1/venues/:id` | organizer | Create and view your venues (`sections → rows → seats`) |
| POST | `/v1/events` | organizer | Create a draft event with price tiers per section |
| PATCH | `/v1/events/:id` | organizer (owner) | Edit a draft |
| POST | `/v1/events/:id/publish` | organizer (owner) | Publish (freezes the event) |
| GET | `/v1/me/events` | organizer | Your events, drafts included |
| GET | `/v1/events` | none | Upcoming published events (`?limit=&cursor=`) |
| GET | `/v1/events/:id`, `/v1/events/:id/seats` | optional | Event detail with seat counts; seat map with effective status |

## Scripts

| Script | What it does |
|---|---|
| `npm run dev` | Start the API with reload on change |
| `npm test` | Run all tests (migrates the test database first) |
| `npm run lint` / `typecheck` / `format` | Code quality checks |
| `npm run build` / `start` | Compile to `dist/` and run it |
| `npm run db:generate` | Create a migration from schema changes in `src/db/schema` |
| `npm run db:migrate` | Apply pending migrations to the database in `.env` |
