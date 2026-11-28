---
title: Data-plane API
description: "The /v1 surface for clients: models, chat, completions, embeddings, usage."
order: 10
contributors: [Dynesshely]
---

# Data-plane API

Every `/v1/*` endpoint authenticates with the same client key:

```http
POST /v1/chat/completions HTTP/1.1
authorization: Bearer sk-portara-xxxxxxxx
content-type: application/json
```

## Endpoints

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/v1/models` | List the aliases visible to this key |
| POST | `/v1/chat/completions` | Chat completions (streaming supported) |
| POST | `/v1/completions` | Text completions (streaming supported) |
| POST | `/v1/embeddings` | Embeddings |
| POST | `/v1/responses` | Responses-shaped calls |
| GET | `/v1/route-info` | Query this session's current route (when enabled) |
| GET | `/v1/usage` | Query balances and usage (when permitted) |
| GET | `/v1/usage/{channelId}` | Query one channel's balance |

Unknown `/v1/*` paths always return 404 — they are never silently forwarded upstream.

## Models

The `$PORTARA_CLIENT_KEY` in the examples below is a placeholder for a client key (not a gateway
environment variable).

```bash
curl http://127.0.0.1:52740/v1/models \
  -H "authorization: Bearer $PORTARA_CLIENT_KEY"
```

The response is the OpenAI-compatible list shape:

```json
{
  "object": "list",
  "data": [
    { "id": "balance/deepseek-flash", "object": "model", "owned_by": "portara" }
  ]
}
```

The list is already filtered by the key's model allowlist; a channel configured to hide unmapped
models will not list upstream models that have no mapping.

## Chat completions

```bash
curl http://127.0.0.1:52740/v1/chat/completions \
  -H "authorization: Bearer $PORTARA_CLIENT_KEY" \
  -H "content-type: application/json" \
  -d '{
    "model": "balance/deepseek-flash",
    "messages": [{ "role": "user", "content": "hello" }]
  }'
```

Add `"stream": true` for streaming. SSE bytes are forwarded **as-is** — the gateway does not
re-serialize them, which would add latency and risk format drift on the proxy path.

## Protocol translation

Clients always speak OpenAI. When a candidate channel's upstream speaks Anthropic, the gateway
translates in both directions:

| Client | Upstream | Handling |
| --- | --- | --- |
| OpenAI | OpenAI | Forwarded directly |
| OpenAI | Anthropic | Request and response translated, including streaming events |

## Error shape

Errors follow the OpenAI shape, with a stable machine-readable `code`:

```json
{
  "error": {
    "message": "model is not in this key's allowlist",
    "type": "permission_error",
    "code": "model_not_allowed"
  }
}
```

| Status | Common `code` | Meaning |
| --- | --- | --- |
| 401 | `missing_key` | Missing or wrong key |
| 403 | `model_not_allowed` | Alias not in the allowlist |
| 403 | `usage_not_allowed` | Key lacks balance-read permission |
| 429 | see `retry-after` | Key RPM limit hit |
| 429 / 402 | upstream quota related | A candidate ran out; the gateway will try to fail over |
| 502 / 504 | `upstream_unreachable` | All candidates failed; the last reason is included |

> Branch on `code`, never on `message` — message text varies with language.

## Response headers

| Header | When | Meaning |
| --- | --- | --- |
| `x-portara-request-id` | always | Request-scoped uuid, for locating this call in logs |
| `x-portara-route` | when route info is enabled | Alias / channel / account / upstream model |
| `x-portara-route-attempts` | when enabled | Which attempt succeeded |
| `x-portara-route-switch` | on failover | Reason for switching |
| `x-portara-concurrency-wait-ms` | when queued | Time spent waiting for a concurrency slot |

Details in [Route info](/crequency/portara/reference/route-info).

## Usage query

`GET /v1/usage` returns balance snapshots for the channels this key can see:

```json
{
  "object": "usage.list",
  "generatedAt": "2026-01-01T00:00:00.000Z",
  "providers": []
}
```

Permission rules:

| Capability | Key field | Default |
| --- | --- | --- |
| Read balances | `usageAllow` | off |
| Visible channels | `usageChannels` | empty = all |
| Force refresh | `usageRefresh` | off (`?refresh=1`) |

Without permission the API returns 403 rather than empty data — a silent empty response would look
like "there really is no balance".
