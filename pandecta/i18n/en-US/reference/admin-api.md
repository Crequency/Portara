---
title: Control-plane API
description: The /api surface behind the console, and how it authenticates.
order: 11
contributors: [Dynesshely]
---

# Control-plane API

Everything the console does goes through `/api/*`, authenticated with an **admin session**
(the cookie issued at sign-in). Client API keys are not used here.

## Session

| Method | Path | Purpose |
| --- | --- | --- |
| POST | `/api/auth/login` | Sign in with username and password |
| POST | `/api/auth/refresh` | Refresh the access token |
| POST | `/api/auth/logout` | Sign out and revoke |
| GET | `/api/auth/me` | Current identity |
| POST | `/api/auth/password` | Change password |

Access tokens are short-lived (15 minutes by default) and refresh tokens are long-lived
(30 days), rotated on every refresh. Concurrent refreshes from multiple tabs land in the same
grace window and receive the same successor, instead of being treated as a replay.

## Channels and accounts

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/api/channels` | List channels |
| POST | `/api/channels` | Create a channel |
| PATCH | `/api/channels/:id` | Update a channel |
| DELETE | `/api/channels/:id` | Delete a channel |
| GET | `/api/channels/:id/reveal` | Reveal the channel key (audited) |
| GET | `/api/channels/:id/usage` | Balance snapshot for that channel |
| POST | `/api/channels/:id/test` | Connectivity test |
| POST | `/api/channels/:id/chat` | Chat test directly from the console |
| GET | `/api/channels/:id/accounts` | List accounts |
| POST | `/api/channels/:id/accounts` | Create an account |
| PATCH | `/api/channels/:id/accounts/:aid` | Update an account |
| DELETE | `/api/channels/:id/accounts/:aid` | Delete an account |
| POST | `/api/channels/:id/accounts/:aid/reset-health` | Reset health state |
| GET | `/api/channels/:id/accounts/:aid/reveal` | Reveal the account key (audited) |
| GET | `/api/channels/:id/accounts/:aid/activity` | Recent sessions and usage detail |
| GET | `/api/channels/:id/accounts/:aid/web-session` | Web-session status |
| POST | `/api/channels/:id/accounts/:aid/web-session` | Save a web session |
| DELETE | `/api/channels/:id/accounts/:aid/web-session` | Clear a web session |

## Model routes and keys

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/api/model-routes` | List alias mappings |
| POST | `/api/model-routes` | Add a mapping |
| POST | `/api/model-routes/batch` | Add in bulk |
| POST | `/api/model-routes/import` | Import from JSON |
| POST | `/api/model-routes/purge` | Purge mappings |
| GET | `/api/keys` | List keys (prefixes only) |
| POST | `/api/keys` | Issue a key |
| POST | `/api/keys/:id/rotate` | Rotate |
| GET | `/api/keys/:id/reveal` | Reveal plaintext (audited) |

> `/api/model-routes/purge` is a **global wipe**. A script that calls it by mistake loses the
> mappings — always confirm the target environment first.

## Billing

| Method | Path | Purpose |
| --- | --- | --- |
| GET / POST | `/api/billing/plans` | List / create plans |
| PATCH / DELETE | `/api/billing/plans/:id` | Update / delete a plan |
| GET / PUT | `/api/billing/rates` | Buy rates per channel + model |
| GET / PUT | `/api/billing/alias-rates` | Sell rates per alias |
| GET / POST | `/api/billing/templates` | Billing templates |
| GET | `/api/billing/users` | User balances |
| GET | `/api/billing/health` | Billing health check |

## Observability

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/api/logs` | Request log (paged / filtered) |
| GET | `/api/stats/overview` | Overview statistics |
| GET | `/api/stats/series` | Time series |
| GET | `/api/stats/heatmap` | Usage heatmap |
| GET | `/api/lb/live` | Live routing state |
| GET | `/api/lb/events` | Failover and switch events |
| GET | `/api/audit` | Audit log |
| GET | `/api/usage/adapters` | Available balance adapters |
| GET | `/api/usage` | Balances for all channels |
| POST | `/api/usage/refresh` | Force refresh for one channel |

## System

| Method | Path | Purpose |
| --- | --- | --- |
| GET / PATCH | `/api/settings` | Read / write runtime settings |
| POST | `/api/settings/purge-logs` | Purge historical logs |
| GET / POST | `/api/proxies` | Manage outbound proxies |
| POST | `/api/proxies/latency-test` | Proxy latency test |
| POST | `/api/register` | Request registration |
| GET | `/api/registrations` | List requests |
| GET / POST / PATCH / DELETE | `/api/users` | User management |
