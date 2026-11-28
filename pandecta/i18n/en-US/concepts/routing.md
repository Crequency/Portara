---
title: Routing and failover
description: How a request picks a candidate, what happens after a failure, and when it gives up.
order: 4
contributors: [Dynesshely]
---

# Routing and failover

Routing has exactly two goals: **keep working targets working**, **route around broken ones fast**.

## The full path of one request

```text
1. Resolve the key -> check status / expiry / model allowlist / RPM / quota
2. Alias -> candidate list (channel x upstream_model), ordered by priority + weight
3. Read session affinity: reuse the last successful channel + account when still valid
4. Try candidates one by one:
     · exhausted quota window -> skip immediately
     · channel at concurrency limit -> queue for a slot (timeout moves on)
     · retriable upstream error -> retry per policy
     · quota or auth error -> mark that target cooling, move on
5. Success: write affinity back, record the route event, account the request
6. All failed: return the last error and write the attempt chain to the log
```

## Candidate ordering

Candidates for one alias are ordered by `priority` ascending (smaller first); within the same
priority they rotate by `weight`.

```text
alias: balance/deepseek-flash
  ├─ priority 100, weight 1 -> OpenDesign  / deepseek-v4.1-flash
  ├─ priority 100, weight 1 -> CommandCode / deepseek-v4.1-flash
  └─ priority 200, weight 1 -> fallback    / deepseek-v4.1-flash
```

The first two rotate as peers; the fallback is only reached when both are unusable.

### Adaptive routing

With `adaptiveRouting` enabled, ordering inside one priority tier is re-ranked by **recent
request outcomes**. The scoring window is `adaptiveWindowSec`; channels with fewer than
`adaptiveMinSamples` samples keep their configured position.

It is **off by default**: it changes routing behaviour, so a human should enable it deliberately.

## When a target is skipped

| Condition | Behaviour |
| --- | --- |
| Quota window exhausted | Skipped outright — no wasted upstream call (`skipExhaustedWindows`) |
| Account in cooldown | Skipped; cooldown length depends on the failure kind |
| Channel at concurrency limit | Queue for a slot; past `concurrencyQueueTimeoutMs` move to the next candidate |
| Channel disabled | Skipped |

## Retry and failover budgets

Failover is not unlimited retrying. Four knobs bound it:

| Setting | Default | Meaning |
| --- | --- | --- |
| `maxChannelAttempts` | `0` | How many candidate channels to try; `0` means all |
| `attemptsPerCandidate` | see settings page | Retries inside one candidate |
| `maxFailoverPasses` | see settings page | Extra full sweeps before giving up |
| `failoverBudgetMs` | see settings page | Total time budget for the whole failover |

> The default `maxChannelAttempts = 0` (all candidates) combined with a time budget means
> availability first, bounded by **total time** rather than attempt count — many candidates
> cannot run away. Full defaults are on the [settings](/crequency/portara/reference/settings) page.

## Cooldown policy

| Trigger | Cooldown |
| --- | --- |
| Generic failure | `accountFailureCooldownSec` (1 hour by default) |
| Upstream says quota exhausted | Stepped cooldown, longer each time |
| Concurrency exhaustion | `concurrencyCooldownSec` |

Cooldowns expire on their own; no manual intervention needed. The console's reset-health
action lifts one early.

## Observability

Every request carries:

- `x-portara-request-id`: request-scoped uuid, usable to find the matching log line
- `x-portara-route` / `x-portara-route-attempts` / `x-portara-route-switch`: routing info (off by default)

Failures and switches are also written to `lb_events`, queryable via `GET /v1/route-info` or the
console. See [Route info](/crequency/portara/reference/route-info).

## Common tuning

| Symptom | Look at |
| --- | --- |
| Requests occasionally slow | Whether `failoverBudgetMs` is too generous, or requests queue for concurrency slots |
| One channel always skipped | That channel's account cooldowns and quota flags |
| Always landing on the fallback | Primary channel `priority` / `weight`, and adaptive scoring |
| Same conversation drifts | Whether the client sends a stable session key |
