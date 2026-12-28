---
title: Deployment
description: Three deployment shapes, reverse-proxy notes and upgrade caveats.
order: 15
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
2. Connect to the database and run migrations (retries 15 x 2 s while dependencies come up)
3. Wait for Redis (same 15 x 2 s retry; exiting if it is still unavailable, handled by the process manager)
4. Create the initial administrator if that username does not exist
5. Start the HTTP server and accept requests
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

## Startup failures and recovery

**Symptom**: after a reboot the service does not come up (502 from the reverse proxy, nothing
listening on 52740) and the app process keeps exiting and restarting.

**Troubleshooting order**:

1. Application logs: `docker logs portara` (for a host process, its stdout or process-manager log);
2. Dependencies: check `docker compose ps` for healthy postgres / redis; if `portara-redis-1` keeps
   `Restarting`, read `docker logs portara-redis-1`;
3. If the logs say `Bad file format reading the append only file ...` (or mention `redis-check-aof`):
   the Redis AOF file is corrupt — usually a half-written record after a power loss / hard reset.
   Recovery:

   ```bash
   cd <repo>
   docker compose stop redis
   # back up the data volume first (for rollback)
   mkdir -p ~/portara-redis-backup-$(date +%Y%m%d-%H%M%S)
   docker run --rm -v portara_redisdata:/data:ro \
     -v "$HOME/portara-redis-backup-<timestamp>":/backup redis:7-alpine \
     sh -c 'cp -a /data/. /backup/'
   docker run --rm -i -v portara_redisdata:/data redis:7-alpine \
     sh -c 'echo y | redis-check-aof --fix /data/appendonlydir/appendonly.aof.manifest'
   docker compose up -d redis
   ```

   `redis-check-aof --fix` truncates the corrupt tail (only writes after the corruption point are lost).
   Redis holds **rebuildable** data — cache, rate-limit counters, session affinity, concurrency
   slots — while the primary data lives in PostgreSQL and needs no recovery;
4. Restart the app once the dependencies are healthy (container deployment:
   `docker compose --profile app up -d`; host process: use your process manager). Portara retries
   both the database migrations and Redis 15 x 2 s at startup, so slow dependencies are tolerated.

**Other notes**:

- If Redis logs `Memory overcommit must be enabled!`, set `vm.overcommit_memory=1` on the host
  (via `/etc/sysctl.d/`; it cannot be set from inside the container);
- An unclean shutdown can also leave PostgreSQL in a bad state; if the logs show database errors,
  check `docker logs portara-postgres-1` first.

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

Redis only holds sessions, affinity pins, concurrency slots and caches — all rebuildable, so no
backup is needed; however, if it gets corrupted (for example by a power loss damaging the AOF file)
it blocks startup — see "Startup failures and recovery".

> The master key must be backed up together with the database. A database without its master
> key means every stored upstream credential is effectively lost.
