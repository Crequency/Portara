---
title: Billing
description: The two rate layers, billing units, per-request accounting and how to read a bill.
order: 8
contributors: [Dynesshely]
---

# Billing

Billing has two fully independent layers: **what you pay the upstream** (buy rate) and **what you
charge users** (sell rate). They are configured separately and accounted separately.

## The two rate layers

| Layer | Granularity | Where to configure |
| --- | --- | --- |
| Buy rate | channel + upstream model | Billing -> channel rates |
| Sell rate | gateway alias | Billing -> alias rates |

The buy rate tells you the real cost; the sell rate decides the user's bill. Both are written to
the log on every request.

## What a rate looks like

| Field | Meaning |
| --- | --- |
| `input_per_mtok` | Price per million input tokens |
| `output_per_mtok` | Price per million output tokens |
| `per_request` | Flat fee per request (may be 0) |
| `currency` | Pricing currency |

Cost for a call is computed as:

```text
amount = input tokens / 1e6 × input_per_mtok
       + output tokens / 1e6 × output_per_mtok
       + per_request
```

## Billing units

The plan decides how the amount converts into user balance:

| Unit | Meaning |
| --- | --- |
| `money` | Settled directly in currency |
| `credits` | Settled in credits; `credits_per_currency` sets the exchange rate |
| `tokens` | Measured in tokens |

A plan also carries an `unlimited` flag: a built-in unlimited plan skips balance and quota window
checks and always settles to 0.

## What a request records

`request_logs` stores, for each request:

| Field | Meaning |
| --- | --- |
| `cost_money` / `cost_currency` | Cost computed from the buy rate |
| `sell_money` | Amount receivable from the sell rate |
| `billed_amount` / `billing_unit` | Actual deduction applied to the user balance |
| `rate_id` / `alias_rate_id` | The rate rows that matched, for traceability |
| `billing_plan_id` | The plan in effect at that moment |

Rate changes only affect **later** requests; historical rows keep the rate ids that matched at the
time and are never rewritten.

## User balances

`user_billing` holds each user's balance and plan. Balances can be topped up, adjusted down, and
are deducted by requests.

Low balances can trigger a reminder; the threshold comes from `PORTARA_BILLING_LOW_BALANCE_USD`
(unset means no reminder).

## Reading a bill

The console's billing view aggregates by alias, by user and by time range, showing:

- request count and tokens
- cost (sum of buy rates)
- revenue (sum of sell rates)
- margin and margin rate

Each row in the request log shows the rates that matched, which is enough to audit one odd charge.

## Common mismatches

| Symptom | Cause |
| --- | --- |
| Requests exist but no cost | No buy rate configured for that channel + model |
| Cost exists but no revenue | No sell rate configured for that alias |
| Amount differs slightly from the upstream invoice | Some upstreams bill failed requests too; the gateway only accounts for successful ones |
| Rates changed but history did not | Rates only affect later requests; history keeps the old ones |
