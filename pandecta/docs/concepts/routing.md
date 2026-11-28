---
title: 路由与故障转移
description: 一次请求如何在候选渠道间择优、失败后如何切换、什么时候停止。
order: 4
contributors: [Dynesshely]
---

# 路由与故障转移

选路的目标只有两个：**能用的一直能用**，**坏掉的尽快绕开**。

## 一次请求的完整路径

```text
1. 解析密钥 → 校验状态 / 有效期 / 模型白名单 / RPM / 配额
2. 别名 → 候选列表（channel × upstream_model），按 priority + weight 排序
3. 读会话粘性：同会话上次成功的「渠道 + 账户」还在就优先复用
4. 逐个候选尝试：
     · 打满的配额窗口 → 直接跳过
     · 渠道并发已满 → 排队等槽位（超时即切下一个）
     · 上游返回可重试错误 → 按策略重试
     · 上游返回额度/鉴权错误 → 标记该目标冷却，切下一个候选
5. 成功：写回粘性、记录路由事件、逐请求落账
6. 全部失败：返回最后一次的错误，并把尝试链写进日志
```

## 候选排序

同一别名的多条候选先按 `priority` 升序（小的先用），同优先级内按 `weight` 轮转。

```text
alias: balance/deepseek-flash
  ├─ priority 100, weight 1 → OpenDesign  / deepseek-v4.1-flash
  ├─ priority 100, weight 1 → CommandCode / deepseek-v4.1-flash
  └─ priority 200, weight 1 → 备用渠道    / deepseek-v4.1-flash
```

上例中前两条同级轮转，两者都不可用才落到备用渠道。

### 自适应选路

开启 `adaptiveRouting` 后，同优先级层内会按**近期请求结果**重排，评分窗口由
`adaptiveWindowSec` 决定，样本不足 `adaptiveMinSamples` 的渠道保持原位。

它默认**关闭**：这改变的是选路行为，必须先由人确认再打开。

## 什么情况会跳过目标

| 条件 | 行为 |
| --- | --- |
| 配额窗口已打满 | 直接跳过，不浪费一次上游调用（`skipExhaustedWindows`）|
| 账户处于冷却期 | 跳过；冷却时长由失败类型决定 |
| 渠道并发已满 | 排队等槽位，超过 `concurrencyQueueTimeoutMs` 就切下一个 |
| 渠道被禁用 | 跳过 |

## 重试与切换预算

失败切换不是「无限重试」，有四个旋钮共同兜底：

| 设置项 | 默认 | 含义 |
| --- | --- | --- |
| `maxChannelAttempts` | `0` | 最多尝试几个候选渠道；`0` 表示全部 |
| `attemptsPerCandidate` | 见设置页 | 每个候选内部最多试几次 |
| `maxFailoverPasses` | 见设置页 | 一轮扫完仍失败时，最多再扫几轮 |
| `failoverBudgetMs` | 见设置页 | 整个切换过程的时间预算，到点就返回 |

> 默认 `maxChannelAttempts = 0`（全部候选）配合时间预算：
> 可用性优先，用**总时间**而不是次数兜底 —— 候选很多时也不会失控。
> 完整默认值见[设置项](/crequency/portara/reference/settings)。

## 冷却策略

| 触发 | 冷却 |
| --- | --- |
| 通用失败 | `accountFailureCooldownSec`（默认 1 小时）|
| 上游明确「额度用尽」 | 阶梯冷冻，逐次加长 |
| 并发占满 | `concurrencyCooldownSec` |

冷却到期自动恢复，不需要手工介入。控制台的「重置健康」用于提前解除。

## 可观测性

每次请求都会带上：

- `x-portara-request-id`：请求级 uuid，日志与响应头都能对上
- `x-portara-route` / `x-portara-route-attempts` / `x-portara-route-switch`：路由信息（默认关闭）

失败与切换事件同时写入 `lb_events`，可用 `GET /v1/route-info` 或控制台查看。
详见[路由信息](/crequency/portara/reference/route-info)。

## 常见调优

| 现象 | 先看 |
| --- | --- |
| 请求偶尔变慢 | `failoverBudgetMs` 是否过长、是否在等并发槽位 |
| 某渠道总被跳过 | 该渠道账户的冷却与配额标记 |
| 老是打到备用渠道 | 主渠道的 `priority` / `weight`，以及自适应评分 |
| 同一会话行为漂移 | 客户端是否稳定发送会话键 |
