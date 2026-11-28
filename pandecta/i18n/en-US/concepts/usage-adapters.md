---
title: Balance and usage adapters
description: Where balances, quota windows and period figures come from, and why they are sometimes unavailable.
order: 5
contributors: [Dynesshely]
---

# Balance and usage adapters

The console's balance and usage view is not a generic capability — every vendor shapes its
balance API differently. That part is handled by a set of **adapters**, each responsible for
fetching and parsing.

## Two shapes

| Shape | Auth | Fits |
| --- | --- | --- |
| `http` | Account key (Bearer or `x-api-key`) | Upstreams exposing a balance / usage API |
| `session-http` | Browser login state (Cookie) | Upstreams that only show data in a web console |

Web-session channels need the login state pasted separately — see
[Web-session channels](/crequency/portara/guides/web-session).

## Built-in adapters

| id | Upstream | Shape | Notes |
| --- | --- | --- | --- |
| `deepseek` | DeepSeek | http | Official balance API, possibly multi-currency |
| `moonshot` | Kimi / Moonshot open platform | http | Open platform only; not the subscription-based Kimi Coding |
| `commandcode` | CommandCode | http | Community-reverse-engineered; monthly limit inferred from the plan |
| `minimax` | MiniMax subscription plans | http | Only subscription accounts expose data; pay-as-you-go has no balance API |
| `opencode` | OpenCode Zen | http | Official API exposing rolling / weekly / monthly windows |
| `opendesign` | OpenDesign | session-http | Reads 5h / 7d limits through the browser login state |

With no adapter for a vendor, the channel still forwards requests normally — it simply shows no
balance or window data in the console.

## What an adapter produces

```text
accounts[]
  ├─ balances[]   money balances (currency + remaining + granted / topped up)
  ├─ windows[]    quota windows (key + used + limit + reset time + exceeded)
  ├─ period?      period totals (requests / tokens / cost), filled by the gateway when upstream omits it
  └─ plan?        plan information
```

Channel-level data is the **aggregate** of account-level data: balances summed per currency,
windows summed per key, and "exceeded" is true when any account is exceeded.

## Window keys

| Key | Meaning |
| --- | --- |
| `fiveHour` | Rolling five-hour window |
| `weekly` | Weekly window |
| `monthly` | Monthly window |
| `interval` | Current billing period |
| `<model>:interval` | Per-model period window (as with MiniMax) |

A window's `used` is always the **consumed** amount. Upstream consoles usually show **remaining**;
the two are complementary, and the UI shows both ("used x% (N% left)") so you can compare directly.

## When data cannot be read

| Symptom | Cause |
| --- | --- |
| Card shows an upstream error | Network failure, auth failure, or a changed interface shape |
| No windows listed | The upstream account has no such plan (pay-as-you-go accounts have no quota windows) |
| Numbers are a few minutes old | Cache hit; `usageCacheTtlSec` defaults to 300 seconds |
| Marked "inferred from plan" | The upstream gave no monthly limit; the cap comes from a community mapping |
| Marked "period from gateway stats" | The upstream gave no period summary; computed from this gateway's request log (last 30 days) |

## Caching and refresh

| Setting | Default | Effect |
| --- | --- | --- |
| `usageCacheTtlSec` | 300 | Snapshot cache lifetime; the console refresh button bypasses it |
| `usageAutoRefreshSec` | 600 | Periodic refresh for web-session channels, `0` disables |
| `usageMaxRetries` | 3 | Idempotent retries for failures (network / timeout / 429 / 5xx only) |

> Periodic refresh is not only about data: the upstream login state expires on a rolling basis,
> and only a request renews it — so refresh keeps the session alive as a side effect.

## Reading balances another way

Besides the console, a **client key** can query the balances it is allowed to see — see
[Data-plane API · usage](/crequency/portara/reference/api). That permission is off by default and must be
enabled per key.
