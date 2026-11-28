---
title: Web-session channels
description: When an upstream only exposes data in a web console, how to hand the login state to the gateway and keep it alive.
order: 9
contributors: [Dynesshely]
---

# Web-session channels

Some upstreams offer no balance or quota API at all — the data only exists in their web console.
Such channels use a `session-http` usage adapter: not the channel key, but the **browser login
state**.

The built-in adapter on this path is `opendesign`.

## Why not the key

Because the upstream never exposed those two interfaces to API keys. Reading console endpoints
with the login state is an **unofficial route**: it yields real data, but the interface shape may
change whenever the vendor ships a new frontend.

## What to provide

Two input forms are accepted:

| Form | Content |
| --- | --- |
| Cookie text | The raw `Cookie` request header copied from browser devtools |
| Console snapshot | A JSON blob containing the cookie plus one captured response, used as a fallback when the interface is unavailable |

Paste it from the account's web-session button under channel detail -> upstream accounts.

## Reading session status

The dialog shows:

| Field | Meaning |
| --- | --- |
| Cookie names | Parsed cookie keys (names only, never values) |
| Captured at | When the login state was pasted |
| Last success | Last time data was read successfully |
| Last error | Reason for the most recent failure |
| Expires at | Session expiry as reported by the upstream, when available |
| Snapshot at | When the fallback snapshot was captured |

## It renews itself

These upstreams expire the login state on a **rolling** basis: each request carrying the cookie
may return a new token. The gateway captures `Set-Cookie` from responses and writes it back, and
visits once every `usageAutoRefreshSec` (600 seconds by default). Together those two keep the
session alive.

```text
periodic refresh -> request with cookie -> upstream returns Set-Cookie -> write back
                 -> session renewed + fresh usage numbers
```

> With auto-refresh disabled (set to 0), the session is only renewed when you hit refresh
> manually. Idle long enough and it returns 401, and you have to paste a new cookie.

## When the session dies

| Symptom | Handling |
| --- | --- |
| Last error shows an auth failure | Sign in to the upstream console again and paste a fresh cookie |
| Cookie valid but the interface reports a shape error | The vendor changed its frontend; the adapter needs updating. The snapshot fallback works in the meantime |
| Cookie works but no quota windows | That account may not have the matching plan |

## Notes

- The login state is equivalent to web access to that account — only paste it from a trusted source
- The gateway only reads console endpoints; it never writes anything
- Accounts under one channel each keep their own session; nothing is shared
