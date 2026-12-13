---
title: Getting Started
description: Set up Mako locally in 5 minutes.
---

## Prerequisites

- **Node.js** v22.12+ (CI and production run Node 24)
- **pnpm** v8+
- **Docker** & Docker Compose (for local Postgres, MongoDB, Valkey, Inngest and the notebook kernel)

## Installation

```bash
# Clone the repository
git clone https://github.com/mako-ai/mako.git
cd mako

# Install dependencies
pnpm install

# Set up environment
cp .env.example .env
```

**No cloud accounts?** Use the zero-cloud config instead. `.env.local.example` points `DATABASE_URL` at the local MongoDB (replica set `rs0`), `POSTGRES_URL` at local platform Postgres, `REDIS_URL` at local Valkey, and Inngest at the local dev server. It also carries throwaway `ENCRYPTION_KEY`/`SESSION_SECRET` values; replace them in any shared environment.

```bash
cp .env.local.example .env
docker compose up -d --wait
pnpm run pg:migrate
pnpm install && pnpm run dev
```

You still need `AI_GATEWAY_API_KEY` for the AI features.

Edit `.env` with your configuration. Required:

| Variable             | Value                          | Purpose                                                    |
| -------------------- | -------------------------------- | ---------------------------------------------------------- |
| `DATABASE_URL`       | MongoDB Atlas dev connection string | MongoDB application data                                       |
| `POSTGRES_URL`       | `postgresql://mako:mako@localhost:5433/mako` | Platform Postgres for control-plane data (the `postgres-platform` service in `docker-compose.yml`). Uncomment this setting in `.env`. |
| `ENCRYPTION_KEY`     | —                                | Encryption for stored credentials (`openssl rand -hex 32`) |
| `SESSION_SECRET`     | —                                | Session security                                           |
| `AI_GATEWAY_API_KEY` | —                                | AI features (Vercel AI Gateway — required)                 |

Optional: `OPENAI_API_KEY` (only needed for text embeddings).

For OAuth login, set `GOOGLE_CLIENT_ID`/`GOOGLE_CLIENT_SECRET` and/or `GH_CLIENT_ID`/`GH_CLIENT_SECRET`.

## Start Development

```bash
# Start local dependencies (Postgres, MongoDB, Valkey, Inngest, notebook kernel)
# and wait for them to be healthy
docker compose up -d --wait

# Apply the platform Postgres schema (Drizzle migrations)
pnpm run pg:migrate

# Start everything (API + App + Inngest dev server)
pnpm run dev
```

| Service           | URL                   |
| ----------------- | --------------------- |
| Web App           | http://localhost:5173 |
| API               | http://localhost:8080 |
| Inngest Dashboard | http://localhost:8288 |

## Project Structure

```
mako/
├── app/           # React frontend (Vite)
├── api/           # Hono API server
│   ├── src/
│   │   ├── agent-lib/    # AI agent tools & prompts
│   │   ├── agents/       # Agent registry (console, flow)
│   │   ├── connectors/   # ETL connectors (Stripe, Close, etc.)
│   │   ├── databases/    # Query runner drivers
│   │   ├── inngest/      # Background job functions
│   │   ├── sync/         # Sync orchestrator (engine for flows; no CLI)
│   │   └── routes/       # API route handlers
├── docs/          # Documentation (Astro Starlight)
└── cloudflare/    # Cloudflare Workers config
```

## Run Migrations

```bash
# Run database migrations
pnpm run migrate
```

Data sync is configured through [flows](/data-sync/), not a CLI — either in
the console UI or as `flows/<slug>.yml` files in a workspace repo. The old
interactive sync CLI (`pnpm run sync`) was removed.

## Next Steps

- [Connect a database](/databases/connect-databases/) to start querying
- [Set up a connector](/connectors/) to sync external data
- [Use the AI agent](/ai-agent/) to start asking questions
