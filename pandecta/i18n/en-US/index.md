---
title: Portara Docs
description: Enterprise-grade AI API gateway with one OpenAI-compatible endpoint, multi-channel routing, balance and usage adapters, billing and audit.
order: 1
banner: /img/pandecta-hero.svg
# Explicit empty string: when bannerTitle is null the platform falls back to the
# page title and paints it over the banner. The artwork already carries the
# PORTARA wordmark, so a second title would just repeat it.
bannerTitle: ""
contributors: [Dynesshely]
---

# Portara Docs

Portara sits between your application and the model providers behind it, and exposes exactly
**one OpenAI-compatible endpoint**. Credentials, rate limits, quotas, routing and cost accounting
all live in this layer, so no upstream secret ever appears in business code. A single process
serves the data plane, the admin API and the web console on the same port.

## What it solves

It folds many upstreams — different vendors, different accounts, different billing models —
into one governable entry point:

| Problem | How Portara handles it |
| --- | --- |
| API keys scattered across business code | Keys live only in the gateway (AES-256-GCM encrypted); clients hold one gateway key |
| Requests fail when an upstream quota runs out | Two-level routing over channel × account; exhausted or cooling targets are skipped **before** use |
| Upstreams speak different protocols | The channel decides whether the upstream speaks OpenAI or Anthropic; clients only ever speak OpenAI |
| No idea where the money goes | Buy rate per model plus sell rate per alias, accounted per request |
| A dead account needs manual switching | Last successful route plus a failover event trail make problems traceable |

## Highlights

- **Single endpoint**: data plane `/v1/*`, control plane `/api/*` and the Vue console share one process and one port
- **Streaming forwarded as-is**: SSE bytes pass through untouched, never re-serialized on the proxy path
- **Channel × account routing with session affinity**: an alias maps to one or more channel/model pairs, each channel holds accounts ranked by priority and weight, and a client-supplied session key pins a conversation to the same channel + account
- **Balance and quota adapters**: small fetch/parse pairs read vendor balances and usage windows; two shapes exist — plain HTTP and **web-session** for vendors that only expose data behind a web login
- **Token-bucket rate limiting**: each key's RPM is enforced by a token bucket inside one Lua script, so bursts are bounded without the fixed-window 2× boundary leak
- **Encrypted storage with audit**: upstream keys are sealed at rest, and sensitive reads and writes are recorded

## Where to start

| What you want to do | Read this |
| --- | --- |
| Get it running in ten minutes | [Quick start](/crequency/portara/quickstart) |
| Understand channels, accounts and aliases | [Concepts](/crequency/portara/concepts) |
| Tune failover behaviour | [Routing and failover](/crequency/portara/concepts/routing) |
| Make the console show upstream balances | [Balance and usage adapters](/crequency/portara/concepts/usage-adapters) |
| Point your own app at the gateway | [Data-plane API](/crequency/portara/reference/api) |
| Deploy it on a server | [Deployment](/crequency/portara/deploy) |

## Runtime shape

```text
                          ┌──────────────────────────────┐
  clients ──Bearer key──▶ │  /v1/*   data plane (OpenAI)   │
                          │  /api/*  control plane         │
                          │  /       web console bundle    │
                          └──────────────┬───────────────┘
                                         │ routing + limits + billing
                          ┌──────────────▼───────────────┐
                          │  PostgreSQL (config & logs)    │
                          │  Redis (sessions, affinity)    │
                          └──────────────────────────────┘
```

Portara does not run inference itself. It forwards, fails over and accounts; model capability
comes entirely from the upstream channels you configure.
