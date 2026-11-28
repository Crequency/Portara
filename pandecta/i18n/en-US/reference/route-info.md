---
title: Route info
description: "Client-visible load-balancing state: response headers, query endpoint and privacy switches."
order: 12
contributors: [Dynesshely]
---

# Route info

By default a client only sees the model alias it requested. With route info enabled, response
headers and the query endpoint additionally reveal **which channel and account served this
request**, which is what you need to answer "why was it slow" or "why did it fail".

That data describes **upstream topology**, so everything is off by default.

## 1. Session key

You need to identify a conversation before you can query its route. The session key takes the
first available source:

| Priority | Source |
| --- | --- |
| 1 | Header `x-portara-client-session` |
| 2 | Header `x-deepseek-harness-session-id` |
| 3 | Body `prompt_cache_key` |
| 4 | Content fingerprint (disable with `PORTARA_AFFINITY_CONTEXT`) |

```bash
curl http://127.0.0.1:52740/v1/chat/completions \
  -H "authorization: Bearer $PORTARA_CLIENT_KEY" \
  -H "x-portara-client-session: my-conversation-001" \
  -H "content-type: application/json" \
  -d '{"model":"balance/deepseek-flash","messages":[{"role":"user","content":"hi"}]}'
```

## 2. Response headers

| Header | When | Meaning |
| --- | --- | --- |
| `x-portara-request-id` | **always** | Request-scoped uuid, no topology; the debugging anchor |
| `x-portara-route` | route info enabled | Alias / channel / account / upstream model, depth depends on level |
| `x-portara-route-attempts` | when enabled | Which attempt succeeded (`1` = first try) |
| `x-portara-route-switch` | on failover | Reason for switching |
| `x-portara-concurrency-wait-ms` | when queued | Milliseconds spent waiting for a concurrency slot |
| `x-portara-session` | when a vendor session header was injected | The value actually sent upstream |

Three depths of `x-portara-route`, decided by `exposeRoutingDetail`:

```text
off      balance/deepseek-flash
alias    balance/deepseek-flash
channel  balance/deepseek-flash/OpenDesign/ACP-003/deepseek-v4.1-flash
```

Switch reasons: `quota` / `concurrency` / `auth` / `upstream` / `rate_limit` / `error` / `retry`.

> Header values allow visible ASCII only: spaces collapse to `-`, and quotes, commas and
> non-ASCII characters are stripped. Channel and account names can therefore shorten or vanish.

## 3. Query endpoint

```http
GET /v1/route-info HTTP/1.1
authorization: Bearer sk-portara-xxxxxxxx
x-portara-client-session: my-conversation-001
```

Response:

```json
{
  "object": "route.info",
  "sessionKey": "8ff4d582",
  "updatedAt": "2026-01-01T00:00:00.000Z",
  "route": {
    "alias": "balance/deepseek-flash",
    "channel": "OpenDesign",
    "account": "ACP-003",
    "upstreamModel": "deepseek-v4.1-flash"
  },
  "history": [
    {
      "attempt": 1,
      "channel": "CommandCode",
      "account": "ACP-002",
      "outcome": "quota_cooldown",
      "statusCode": 429,
      "reason": "...",
      "at": "2026-01-01T00:00:00.000Z"
    }
  ]
}
```

Fields:

- `route` — the **current** route. It comes from the cached "last successful route" (15 minutes
  by default), so a first-try success is queryable too (the event table is only written on
  failure or switch)
- `history` — failures and switches in the last `routeInfoWindowMin` minutes, oldest first, at most 50
- `history[].outcome` — `attempt_failed` / `failover_success` / `quota_cooldown`
- With nothing recorded, the response is a **structurally identical empty object** (`history: []`,
  `route` fields `null`), so clients need only one code path

## 4. Privacy and switches

Settings (`/api/settings`, group `gateway`):

| Key | Default | Meaning |
| --- | --- | --- |
| `exposeRoutingInfo` | `false` | When off, headers carry only `x-portara-request-id` and the query endpoint returns the empty structure |
| `exposeRoutingDetail` | `alias` | `off` / `alias` / `channel` |
| `routeInfoWindowMin` | `60` | Lookback window in minutes (1-1440) |

Redaction:

| Level | Behaviour |
| --- | --- |
| `off` | Channel / account blanked; `history[].reason` degrades to `ok` / `switched` |
| `alias` | Channel / account blanked, everything else intact |
| `channel` | Full detail |

## 5. Typical usage

```bash
# 1. Send a request with a session key
curl -s -D /tmp/h.txt http://127.0.0.1:52740/v1/chat/completions \
  -H "authorization: Bearer $PORTARA_CLIENT_KEY" \
  -H "x-portara-client-session: fuzz-001" \
  -H "content-type: application/json" \
  -d '{"model":"balance/deepseek-flash","messages":[{"role":"user","content":"hi"}]}'

# 2. See where it landed
grep -i x-portara-route /tmp/h.txt

# 3. Query this conversation's switch history
curl -s http://127.0.0.1:52740/v1/route-info \
  -H "authorization: Bearer $PORTARA_CLIENT_KEY" \
  -H "x-portara-client-session: fuzz-001"
```

## 6. Notes for plugin authors

- Use `x-portara-request-id` for correlation; do not make logic depend on channel names
- Channel / account fields can be empty (privacy level, or names filtered by the ASCII rule) — handle `null`
- For live status, the query endpoint is more reliable than parsing headers: first-try successes are recorded
