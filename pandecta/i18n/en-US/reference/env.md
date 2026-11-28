---
title: Environment variables
description: Process-level configuration read at startup, with defaults and production requirements.
order: 14
contributors: [Dynesshely]
---

# Environment variables

Environment variables are read **at process startup**; changing them requires a restart. Their
division of labour with runtime settings (`/api/settings`):

| Kind | Examples | When it takes effect |
| --- | --- | --- |
| Environment | Listen port, encryption keys, database connection | On restart |
| Runtime settings | Routing policy, cooldown lengths, cache TTL | Immediately |

Precedence: **an already-set environment variable always beats the `.env` file** (container
injection and test fixtures rely on that). Load order is repository root `.env` then
`server/.env`, first match wins and nothing is overwritten.

## Listening

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORTARA_PORT` | `52740` | One port serving `/v1`, `/api` and the frontend bundle |
| `PORTARA_HOST` | `0.0.0.0` | Bind address; use `127.0.0.1` for local-only |

## Keys and administrator

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORTARA_MASTER_KEY` | empty (required) | Master key encrypting upstream channel keys; **must be 32 bytes of base64** |
| `PORTARA_SESSION_SECRET` | empty (required) | Signing key for the admin session JWT |
| `PORTARA_ADMIN_USERNAME` | `admin` | Initial administrator username |
| `PORTARA_ADMIN_PASSWORD` | placeholder | Initial password, used only when that username does not exist |

Generate them with:

```bash
openssl rand -base64 32   # PORTARA_MASTER_KEY
openssl rand -hex 32      # PORTARA_SESSION_SECRET
```

> With the first two missing, development mode falls back to built-in weak values and prints a
> startup warning. **Never leave them empty in production** — a weak master key means stored
> upstream credentials can be decrypted offline.

## Admin session

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORTARA_COOKIE_SECURE` | `false` | Set `true` behind HTTPS so the refresh cookie carries `Secure` |
| `PORTARA_ACCESS_TTL_MINUTES` | `15` | Access token lifetime (minutes) |
| `PORTARA_REFRESH_TTL_DAYS` | `30` | Refresh token lifetime (days) |
| `PORTARA_REFRESH_GRACE_SECONDS` | `30` | Rotation grace window (seconds) so concurrent refresh from several tabs is not treated as replay |

> Access tokens are deliberately short: they are stateless JWTs and cannot be revoked after
> issuance. For "remember me", lengthen the refresh lifetime, not the access lifetime.

## Session affinity

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORTARA_AFFINITY_TTL_SECONDS` | `1800` | Affinity record lifetime (seconds) |
| `PORTARA_AFFINITY_MAX_AGE_SEC` | `3600` | Maximum age of an affinity record (seconds); older ones are considered stale |
| `PORTARA_AFFINITY_CONTEXT` | `false` | Whether a content fingerprint may act as the session key |

If clients send an explicit session key (`x-portara-client-session`), the content fingerprint
matters less; disabling it makes every request without a session key independently routed.

## Billing

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORTARA_BILLING_LOW_BALANCE_USD` | unset | Low-balance reminder threshold; unset means no reminder |

## Infrastructure

Database and Redis connection strings also come from environment variables; see `.env.example`
for the exact names. The bundled Compose file already fills them in, so nothing needs manual
editing there.

## Deployment (Compose)

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORTARA_HTTP_PORT` | `52740` | Host HTTP port mapping |
| `PORTARA_PG_PORT` | `52744` | Host PostgreSQL port mapping (loopback only) |
| `PORTARA_REDIS_PORT` | `52745` | Host Redis port mapping (loopback only) |

Override these three to run a separate test stack under its own project name without colliding
with a long-running instance.
