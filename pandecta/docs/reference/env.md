---
title: 环境变量
description: 进程启动时读取的配置项、默认值与生产必改项。
order: 14
contributors: [Dynesshely]
---

# 环境变量

环境变量在**进程启动时**读取，改完必须重启。与运行时设置（`/api/settings`）的分工：

| 类别 | 例子 | 何时生效 |
| --- | --- | --- |
| 环境变量 | 监听端口、加密密钥、数据库连接 | 重启 |
| 运行时设置 | 选路策略、冷却时长、缓存 TTL | 立即 |

优先级：**已存在的环境变量永远压过 `.env` 文件**（容器注入与测试夹具依赖这条）。
加载顺序为仓库根 `.env` → `server/.env`，先到先得、不覆盖。

## 服务监听

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `PORTARA_PORT` | `52740` | 单端口同时提供 `/v1`、`/api` 与前端产物 |
| `PORTARA_HOST` | `0.0.0.0` | 监听地址；只想本机访问写 `127.0.0.1` |

## 密钥与管理员

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `PORTARA_MASTER_KEY` | 空（必填）| 上游渠道密钥的加密主密钥，**必须是 32 字节的 base64** |
| `PORTARA_SESSION_SECRET` | 空（必填）| 管理会话 JWT 的签名密钥 |
| `PORTARA_ADMIN_USERNAME` | `admin` | 初始管理员用户名 |
| `PORTARA_ADMIN_PASSWORD` | 占位值 | 初始管理员口令，仅在该用户名不存在时用于创建 |

生成方式：

```bash
openssl rand -base64 32   # PORTARA_MASTER_KEY
openssl rand -hex 32      # PORTARA_SESSION_SECRET
```

> 缺失前两项时，开发模式会回退到内置弱值并打印启动告警。
> **生产环境绝不可留空** —— 弱主密钥意味着上游凭据可被离线解开。

## 管理会话

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `PORTARA_COOKIE_SECURE` | `false` | 走 HTTPS 时置 `true`，refresh Cookie 带 `Secure` |
| `PORTARA_ACCESS_TTL_MINUTES` | `15` | 访问令牌有效期（分钟）|
| `PORTARA_REFRESH_TTL_DAYS` | `30` | 刷新令牌有效期（天）|
| `PORTARA_REFRESH_GRACE_SECONDS` | `30` | 刷新轮换的宽限窗口（秒），避免多标签页并发刷新被判重放 |

> 访问令牌故意很短：它是无状态 JWT，签发后收不回来。
> 需要「记住我」就延长 refresh 的时长，而不是延长 access。

## 会话粘性

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `PORTARA_AFFINITY_TTL_SECONDS` | `1800` | 粘性路由记录的存活时间（秒）|
| `PORTARA_AFFINITY_MAX_AGE_SEC` | `3600` | 粘性记录的最大年龄（秒），超过即视为陈旧 |
| `PORTARA_AFFINITY_CONTEXT` | `false` | 是否允许用请求内容指纹作为会话键 |

若客户端能稳定发送显式会话键（`x-portara-client-session`），内容指纹就不重要；
反过来，关闭它会让每个无会话键的请求都独立选路。

## 计费

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `PORTARA_BILLING_LOW_BALANCE_USD` | 不设置 | 低余额提醒阈值；不设置则不提醒 |

## 基础设施

数据库与 Redis 的连接串同样由环境变量提供，实际变量名以 `.env.example` 为准。
用仓库自带的 Compose 起依赖时，这些值已经配好，不需要手工填。

## 部署相关（Compose）

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `PORTARA_HTTP_PORT` | `52740` | 宿主机映射的 HTTP 端口 |
| `PORTARA_PG_PORT` | `52744` | 宿主机映射的 PostgreSQL 端口（只绑回环）|
| `PORTARA_REDIS_PORT` | `52745` | 宿主机映射的 Redis 端口（只绑回环）|

覆盖这三项即可用独立 project name 起一套测试栈，不会撞上常驻实例。
