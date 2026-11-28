---
title: Quick start
description: Bring up dependencies with Docker Compose, build locally and send your first request.
order: 2
contributors: [Dynesshely]
---

# Quick start

From nothing to a successful gateway request in about ten minutes.

## Prerequisites

| Component | Version | Purpose |
| --- | --- | --- |
| Node.js | 22.12 or newer | Runs the gateway process |
| pnpm | 11 | Workspace package manager |
| PostgreSQL | 17 | Configuration, logs, billing data |
| Redis | 7 | Session affinity, concurrency slots, rate limiting |

The last two come from the repository's Compose file — no local install required.

## 1. Prepare environment variables

```bash
cp .env.example .env
```

Fill in at least three values, otherwise a production deployment will not start:

```bash
# 32-byte base64, used to encrypt upstream channel keys
openssl rand -base64 32

# Signing key for the admin session JWT
openssl rand -hex 32
```

Put the results into `PORTARA_MASTER_KEY` and `PORTARA_SESSION_SECRET`, then replace the
placeholder `PORTARA_ADMIN_PASSWORD` with your own password. See
[Environment variables](/crequency/portara/reference/env) for the full list.

> In development mode a missing key falls back to a built-in weak value and prints a loud
> warning at startup — but **replace it before exposing the gateway to anyone**. A weak master
> key means stored upstream credentials can be decrypted offline.

## 2. Start dependencies, build, run

```bash
docker compose up -d postgres redis
pnpm install
pnpm build
pnpm start
```

The first start runs database migrations and creates the initial administrator account
(only when that username does not exist yet).

## 3. Sign in to the console

Open `http://127.0.0.1:52740/` and sign in with the administrator account from `.env`.

Then do three things, in order:

1. **Add a channel**: vendor base URL and key, plus the protocol (OpenAI or Anthropic)
2. **Add accounts**: a channel can hold several upstream accounts, ranked by priority and rotated by weight within the same priority
3. **Issue an API key**: create a key for your client, optionally with an RPM limit and a model allowlist

## 4. Send your first request

`$PORTARA_CLIENT_KEY` in the examples below is **the key you just issued**. Put it in a shell
variable first:

```bash
export PORTARA_CLIENT_KEY="sk-portara-..."
```

Then:

```bash
curl http://127.0.0.1:52740/v1/chat/completions \
  -H "authorization: Bearer $PORTARA_CLIENT_KEY" \
  -H 'content-type: application/json' \
  -d '{
    "model": "balance/deepseek-flash",
    "messages": [{ "role": "user", "content": "Reply with a single word: ok" }]
  }'
```

`model` is an **alias**, not an upstream model name. The alias-to-channel/model mapping lives
under model routes.

Streaming is one extra field:

```bash
curl http://127.0.0.1:52740/v1/chat/completions \
  -H "authorization: Bearer $PORTARA_CLIENT_KEY" \
  -H 'content-type: application/json' \
  -d '{
    "model": "balance/deepseek-flash",
    "stream": true,
    "messages": [{ "role": "user", "content": "Count to three" }]
  }'
```

## 5. Confirm it is healthy

```bash
# Process is alive
curl http://127.0.0.1:52740/healthz

# Dependencies are ready (database reachable, migrations applied)
curl http://127.0.0.1:52740/readyz
```

Both returning 200 means the gateway is up. Per-request detail — selected channel, account,
tokens, latency and status code — is available in the console under request logs.

## Development mode

To hot-reload backend changes:

```bash
pnpm dev        # backend (tsx watch)
pnpm dev:web    # frontend (Vite, proxies /api to the backend port)
```

When running both, the frontend dev server expects the backend to be listening already —
otherwise `/api/*` proxy calls fail immediately.
