---
title: 设置项
description: 运行时设置的全部键、默认值与作用。
order: 13
contributors: [Dynesshely]
---

# 设置项

运行时设置保存在数据库里，改完立即生效，不需要重启。
读取与写入都走 `GET /api/settings` 与 `PATCH /api/settings`。

## 品牌

| 键 | 默认 | 作用 |
| --- | --- | --- |
| `gatewayName` | 空 | 控制台与页面标题显示的名称 |

## 通用

| 键 | 默认 | 作用 |
| --- | --- | --- |
| `allowDirectChannelTest` | `true` | 允许在控制台直接测试渠道连通性 |
| `logRetentionDays` | `0` | 请求日志保留天数；`0` 表示永久保留 |
| `defaultChannelTimeoutMs` | `120000` | 渠道未显式配置超时时的默认值（毫秒）|
| `defaultKeyRpmLimit` | `60` | 签发密钥时 RPM 上限的默认值 |
| `timezone` | `UTC` | 按天统计时使用的时区 |

## 余额与用量

| 键 | 默认 | 作用 |
| --- | --- | --- |
| `usageCacheTtlSec` | `300` | 余额快照缓存时长（30–86400 秒）|
| `usageAutoRefreshSec` | `600` | 网页会话型渠道的定时刷新间隔；`0` 关闭 |
| `usageMaxRetries` | `3` | 取数失败时的幂等重试次数（0–10）|

## 路由

| 键 | 默认 | 作用 |
| --- | --- | --- |
| `exposeRoutingInfo` | `false` | 是否向客户端暴露路由信息 |
| `exposeRoutingDetail` | `alias` | 暴露档位：`off` / `alias` / `channel` |
| `routeInfoWindowMin` | `60` | 路由查询回溯窗口（分钟，1–1440）|
| `adaptiveRouting` | `false` | 自适应选路开关 |
| `adaptiveWindowSec` | `300` | 自适应评分的时间窗口（30–3600 秒）|
| `adaptiveMinSamples` | `10` | 参与排序所需的最小样本数 |
| `accountFailureCooldownSec` | `3600` | 账户通用失败的冷却时长（下限 30 秒）|
| `skipExhaustedWindows` | `true` | 跳过已打满的配额窗口 |
| `concurrencyCooldownSec` | `20` | 并发占满后的短暂冷却 |
| `concurrencyQueueTimeoutMs` | `30000` | 等并发槽位的最长时间，超时切下一个候选 |

## 失败切换预算

| 键 | 默认 | 作用 |
| --- | --- | --- |
| `maxChannelAttempts` | `0` | 最多尝试几个候选渠道；`0` 表示全部 |
| `attemptsPerCandidate` | `2` | 每个候选内部最多尝试几次 |
| `maxFailoverPasses` | `3` | 一轮扫完仍失败时，最多再扫几轮 |
| `failoverBudgetMs` | `60000` | 整个切换过程的时间预算 |
| `maxTotalAttempts` | `24` | 单次请求的总尝试次数上限 |
| `maxAccountAttempts` | `0` | 单账户尝试上限；`0` 表示不限 |

> 这几项共同兜底：次数上限防死循环，时间预算防「切换比请求本身还慢」。
> 默认 `maxChannelAttempts = 0`（全部候选）配合 60 秒预算 —— 可用性优先。

## 修改方式

```bash
curl -X PATCH http://127.0.0.1:52740/api/settings \
  -H "content-type: application/json" \
  -b "portara_session=<管理员会话 Cookie>" \
  -d '{"exposeRoutingInfo": true, "exposeRoutingDetail": "channel"}'
```

也可以直接在控制台「系统设置」里改，两者等价。
