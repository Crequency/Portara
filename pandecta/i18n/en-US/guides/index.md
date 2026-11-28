---
title: Guides
description: How to configure keys, billing and web-session channels.
order: 6
contributors: [Dynesshely]
---

# Guides

Task-oriented how-tos. Each page covers only what to configure and what changes afterwards.

| Guide | For |
| --- | --- |
| [API keys](/crequency/portara/guides/keys) | Issuing a credential to an app or a colleague |
| [Billing](/crequency/portara/guides/billing) | Figuring out what each model cost and earned |
| [Web-session channels](/crequency/portara/guides/web-session) | Upstreams that only expose balances in a web console |

## Common combinations

**Just get traffic flowing**

1. Create a channel: base URL and protocol
2. Create an account: upstream key
3. Point an alias at channel / model under model routes
4. Issue an API key for your app

**See upstream balances**

On top of that, pick a balance adapter for the channel. Web-session channels additionally need
the browser login state pasted in.

**Control cost**

Configure both rate layers (upstream buy rate and your sell rate); bills and margin then
aggregate per alias.
