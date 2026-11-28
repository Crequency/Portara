---
title: Concepts
description: How channels, accounts, aliases, model routes, keys and billing fit together.
order: 3
contributors: [Dynesshely]
---

# Concepts

Six ideas cover everything else in this documentation.

## How the pieces fit

```text
client (Bearer key)
  │
  ▼
API key ──┬── model allowlist
          ├── RPM limit
          └── token quota
  │
  ▼  request.model is an alias
model route (alias ⊕ channel ⊕ upstream_model)
  │
  ▼
channel (upstream vendor: base URL, protocol, timeout, concurrency cap)
  │
  ▼
account (one upstream identity under that channel: key, priority, weight, health)
  │
  ▼
upstream API
```

## Channel

One **upstream vendor integration**. It records:

| Field | Purpose |
| --- | --- |
| `base_url` | Upstream API root |
| `protocol` | What the upstream speaks: `openai` / `anthropic` / `mixed` |
| `timeout_ms` | Per-call timeout |
| `max_concurrency` | Cap on in-flight requests for this channel; extra requests queue |
| `models_path` | Path used to fetch the model list |
| `extra_headers` | Headers added to every request |
| `proxy_id` | Which outbound proxy to use |
| `usage_adapter` / `usage_url` | Which balance adapter to use, and against which URL |

A channel is a **configuration container** — it holds no credentials; those live on accounts.

> The channel decides the protocol; clients always speak OpenAI. `mixed` means models under
> that channel may speak different protocols.

## Account

One **upstream identity** under a channel. Multiple accounts per channel let you exhaust more
upstream quota:

| Field | Purpose |
| --- | --- |
| Key | Encrypted at rest; plaintext reveal is audited |
| `priority` | Lower value is used first |
| `weight` | Rotation weight within the same priority |
| `status` | Enabled or disabled |
| Health | Cooldown deadline, consecutive failures, last error |
| Quota | Exhausted flag and its cooldown deadline |

Routing groups accounts by `priority` and rotates within a group by `weight`; a lower-priority
group is only reached when the whole group above is unusable.

## Model route (alias)

`model` in a client request is an **alias** that maps to a concrete channel + upstream model:

| Field | Purpose |
| --- | --- |
| `alias` | Model name visible to clients |
| `channel_id` + `upstream_model` | Where this candidate actually goes |
| `priority` / `weight` | Candidate ordering and rotation |
| `group_key` | Grouping used for shared quota decisions |
| `status` | Enabled or disabled |

Several candidates under one alias form a **failover chain**. One alias can also point at
multiple channels, which is how similar models from different vendors become one entry point.

## API key

The credential you hand to clients, shaped like `sk-...`, shown in full only once. It can carry:

- **Model allowlist**: only the listed aliases may be requested
- **RPM limit**: token-bucket rate limiting, `0` means unlimited
- **Token quota**: cumulative usage cap
- **Expiry**: automatically invalid after that moment
- **Balance read permission**: whether this key may query upstream balances (`/v1/usage`)

See [API keys](/crequency/portara/guides/keys).

## Billing

Two independent rate layers:

| Layer | Table | Purpose |
| --- | --- | --- |
| Buy rate | `channel_rates` | What the upstream charges you, per channel + upstream model |
| Sell rate | `alias_rates` | What you charge users, per alias |
| User balance | `user_billing` | Each user's product balance and plan |

Both land on every request, so cost, revenue and margin are all queryable in the console.
See [Billing](/crequency/portara/guides/billing).

## Session affinity

One conversation should land on the same channel + account, otherwise caches go cold and
behaviour drifts. The session key takes the first available source:

| Priority | Source |
| --- | --- |
| 1 | Request header `x-portara-client-session` |
| 2 | Request header `x-deepseek-harness-session-id` |
| 3 | Request body `prompt_cache_key` |
| 4 | Content fingerprint (can be disabled) |

The chosen route is cached in Redis (15 minutes by default) and reused for the same key.

## Next

- [Routing and failover](/crequency/portara/concepts/routing): what actually happens after a failure
- [Balance and usage adapters](/crequency/portara/concepts/usage-adapters): where the numbers on screen come from
