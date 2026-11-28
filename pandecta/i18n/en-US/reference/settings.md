---
title: Settings
description: Every runtime setting, its default and what it does.
order: 13
contributors: [Dynesshely]
---

# Settings

Runtime settings live in the database and take effect immediately — no restart required.
Read and write them through `GET /api/settings` and `PATCH /api/settings`.

## Branding

| Key | Default | Purpose |
| --- | --- | --- |
| `gatewayName` | empty | Name shown in the console and page titles |

## General

| Key | Default | Purpose |
| --- | --- | --- |
| `allowDirectChannelTest` | `true` | Allow connectivity tests from the console |
| `logRetentionDays` | `0` | Request-log retention in days; `0` keeps everything |
| `defaultChannelTimeoutMs` | `120000` | Default channel timeout when unset (milliseconds) |
| `defaultKeyRpmLimit` | `60` | Default RPM limit when issuing keys |
| `timezone` | `UTC` | Time zone used for per-day aggregation |

## Balance and usage

| Key | Default | Purpose |
| --- | --- | --- |
| `usageCacheTtlSec` | `300` | Balance snapshot cache lifetime (30-86400 seconds) |
| `usageAutoRefreshSec` | `600` | Periodic refresh for web-session channels; `0` disables |
| `usageMaxRetries` | `3` | Idempotent fetch retries (0-10) |

## Routing

| Key | Default | Purpose |
| --- | --- | --- |
| `exposeRoutingInfo` | `false` | Expose routing info to clients |
| `exposeRoutingDetail` | `alias` | Exposure level: `off` / `alias` / `channel` |
| `routeInfoWindowMin` | `60` | Route query lookback window (minutes, 1-1440) |
| `adaptiveRouting` | `false` | Adaptive routing switch |
| `adaptiveWindowSec` | `300` | Adaptive scoring window (30-3600 seconds) |
| `adaptiveMinSamples` | `10` | Minimum samples before a channel participates in ranking |
| `accountFailureCooldownSec` | `3600` | Generic account failure cooldown (minimum 30 seconds) |
| `skipExhaustedWindows` | `true` | Skip quota windows already at their limit |
| `concurrencyCooldownSec` | `20` | Short cooldown after concurrency saturation |
| `concurrencyQueueTimeoutMs` | `30000` | Longest wait for a concurrency slot before moving on |

## Failover budgets

| Key | Default | Purpose |
| --- | --- | --- |
| `maxChannelAttempts` | `0` | How many candidate channels to try; `0` means all |
| `attemptsPerCandidate` | `2` | Attempts inside one candidate |
| `maxFailoverPasses` | `3` | Extra full sweeps before giving up |
| `failoverBudgetMs` | `60000` | Total time budget for failover |
| `maxTotalAttempts` | `24` | Total attempt cap for one request |
| `maxAccountAttempts` | `0` | Per-account attempt cap; `0` means unlimited |

> These work together: the attempt caps prevent loops, the time budget prevents "failover taking
> longer than the request itself". The default `maxChannelAttempts = 0` (all candidates) with a
> 60-second budget means availability first.

## Changing settings

```bash
curl -X PATCH http://127.0.0.1:52740/api/settings \
  -H "content-type: application/json" \
  -b "portara_session=<admin session cookie>" \
  -d '{"exposeRoutingInfo": true, "exposeRoutingDetail": "channel"}'
```

The console's system settings page does the same thing.
