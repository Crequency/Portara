---
title: API keys
description: Issued fields, how rate limits and quotas apply, rotation and revocation.
order: 7
contributors: [Dynesshely]
---

# API keys

Calling the gateway takes one key. It carries identity, rate limits and permission boundaries.

## Fields at issue time

| Field | Default | Purpose |
| --- | --- | --- |
| `name` | required | Label for reuse and cleanup |
| `userId` | empty | Owner, used for billing and quota attribution |
| `channelId` | empty | Restrict this key to a single channel |
| `modelAllow` | empty = all | Allowlist of **aliases** |
| `rpmLimit` | 60 | Requests per minute; `0` means unlimited |
| `quotaTokens` | 0 | Cumulative token cap; `0` means unlimited |
| `expiresAt` | empty = never | Automatic invalidation at that moment |
| `usageAllow` | false | Whether the key may read balances / usage |
| `usageChannels` | empty = all | Channels whose balances are visible |
| `usageRefresh` | false | Whether the key may force a refresh upstream |

> `usageAllow` is off by default: balances reveal financial state and should not be open to every
> key holder. `usageRefresh` is off for the same reason — otherwise you hand out the switch that
> pounds the upstream.

## What a key looks like

```text
sk-portara-<random>
```

The full value is shown **once, at creation**. The list only keeps the prefix afterwards.
Lose it and you rotate — it cannot be recovered. Only a hash and ciphertext are stored.

## How rate limiting works

`rpmLimit` is a **token bucket**, not a fixed-window counter:

```text
bucket capacity = rpmLimit, refilled at a constant rate;
each request takes one token; an empty bucket is rejected
```

Bursts are bounded, long-term rate is accurate, and there is no double-burst leak across window
boundaries. Over the limit returns `429` with a `retry-after` header.

## How quota works

`quotaTokens` accumulates per request: `total_tokens` of successful requests is added to
`used_tokens`. Once the cap is reached, requests are rejected until an admin raises the limit or
issues a new key.

## Rotation and revocation

| Action | Effect |
| --- | --- |
| Rotate | Generates a new key; the old one stops working immediately |
| Revoke | Deletes the key record; later calls get 401 |

Rotation keeps configuration (limits, allowlist, quota) and only replaces the credential.

## Troubleshooting

| Symptom | Look at |
| --- | --- |
| `401` | Whether the key was rotated / revoked, or has expired |
| `403` | Whether `modelAllow` includes the requested alias |
| `429` | Whether `rpmLimit` is too low; `retry-after` says how long to wait |
| Charges attributed to the wrong user | Whether the key is bound to the expected `userId` |
