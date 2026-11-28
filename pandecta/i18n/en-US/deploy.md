---
title: Deployment
description: Three deployment shapes, reverse-proxy notes and upgrade caveats.
order: 15
contributors: [Dynesshely]
---

# Deployment

Portara is a **single-process** service: the data plane, admin API and frontend bundle listen on
one port. Deploying it only means giving it PostgreSQL and Redis.

## Option 1: full stack with Compose

```bash
cp .env.example .env   # set PORTARA_MASTER_KEY / PORTARA_SESSION_SECRET / admin password
docker compose --profile app up -d --build
```

This starts four containers: PostgreSQL, Redis, the Node app and Caddy. Caddy is the only one
exposed; the Node process listens inside the container and is not reachable directly.

## Option 2: app on the host, dependencies in Compose

```bash
docker compose up -d postgres redis
pnpm install && pnpm build && pnpm start
```

Best when you change code often or want a debugger attached.

## Option 3: app in a container, database managed elsewhere

```bash
docker build -t portara:latest .
docker run -d --name portara \
  -p 52740:52740 \
  -e PORTARA_MASTER_KEY=... \
  -e PORTARA_SESSION_SECRET=... \
  -e PORTARA_ADMIN_PASSWORD=... \
  --env-file .env.production \
  portara:latest
```

The image runs as a non-root user, works in `/app`, and listens on `0.0.0.0:52740` by default.

## What happens on first start

```text
1. Read environment variables and print startup warnings (weak keys, default password, etc.)
2. Connect to the database and run migrations (retries while dependencies come up)
3. Create the initial administrator if that username does not exist
4. Start the HTTP server and accept requests
```

Migrations are idempotent; restarting does not re-apply them.

## Reverse proxy

Two things matter behind Nginx or Caddy:

| Item | Requirement |
| --- | --- |
| Streaming responses | Disable proxy buffering (Nginx `proxy_buffering off`), otherwise SSE is batched |
| Timeouts | `proxy_read_timeout` must exceed the channel timeout, or long responses get cut first |

Behind HTTPS, set `PORTARA_COOKIE_SECURE` to `true`.

## Health checks

| Endpoint | Meaning |
| --- | --- |
| `/healthz` | Process is alive |
| `/readyz` | Dependencies ready (database reachable, migrations applied) |

Orchestrators should use `/readyz` for readiness and `/healthz` for liveness — a process can be
alive while the database is still unreachable.

## Upgrading

```bash
git pull
pnpm install && pnpm build
systemctl restart portara   # or: docker compose --profile app up -d --build
```

Notes:

- **Back up the database first**; migrations are additive, but rolling back a version leaves new columns in place
- Migrations run automatically at startup — no separate script
- Deprecated environment variables print warnings at startup; replace them as instructed

## Data and backups

Two things need backing up:

| Object | Contents |
| --- | --- |
| PostgreSQL | Channels, accounts, routes, keys, logs, billing |
| `.env` | Master key and session secret — **lose them and stored upstream keys cannot be decrypted** |

Redis only holds sessions, affinity pins and concurrency slots — all rebuildable, no backup needed.

> The master key must be backed up together with the database. A database without its master
> key means every stored upstream credential is effectively lost.
