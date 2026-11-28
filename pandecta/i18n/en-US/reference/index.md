---
title: Reference
description: Interfaces, settings, environment variables and routing info at a glance.
order: 10
contributors: [Dynesshely]
---

# Reference

| Page | Contents |
| --- | --- |
| [Data-plane API](/crequency/portara/reference/api) | `/v1/*`: what clients actually call |
| [Control-plane API](/crequency/portara/reference/admin-api) | `/api/*`: the interfaces behind the console |
| [Route info](/crequency/portara/reference/route-info) | Response headers and `/v1/route-info`, plus privacy switches |
| [Settings](/crequency/portara/reference/settings) | Every runtime setting and its default |
| [Environment variables](/crequency/portara/reference/env) | Process-level configuration at startup |

How the two planes divide up:

```text
/v1/*   data plane   client key (Bearer sk-portara-...)  -> business traffic
/api/*  control plane admin session (cookie)             -> console
```

Three unauthenticated endpoints exist for probes: `/healthz` (process alive) and `/readyz`
(database and migrations ready).
