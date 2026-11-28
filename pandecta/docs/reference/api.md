---
title: 数据面 API
description: 面向客户端的 /v1 接口：模型、对话、补全、嵌入、余额查询。
order: 10
contributors: [Dynesshely]
---

# 数据面 API

所有 `/v1/*` 接口都用同一把客户端密钥鉴权：

```http
POST /v1/chat/completions HTTP/1.1
authorization: Bearer sk-portara-xxxxxxxx
content-type: application/json
```

## 接口清单

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/v1/models` | 列出该密钥可见的模型别名 |
| POST | `/v1/chat/completions` | 对话补全（支持流式）|
| POST | `/v1/completions` | 文本补全（支持流式）|
| POST | `/v1/embeddings` | 向量嵌入 |
| POST | `/v1/responses` | Responses 形态调用 |
| GET | `/v1/route-info` | 查询会话当前路由（需开启）|
| GET | `/v1/usage` | 查询余额与用量（需授权）|
| GET | `/v1/usage/{channelId}` | 查询单个渠道的余额 |

未知的 `/v1/*` 路径一律返回 404，不会被静默转发到上游。

## 模型列表

下面示例里的 `$PORTARA_CLIENT_KEY` 都是客户端密钥的占位符（不是网关的环境变量）。

```bash
curl http://127.0.0.1:52740/v1/models \
  -H "authorization: Bearer $PORTARA_CLIENT_KEY"
```

返回 OpenAI 兼容的列表结构：

```json
{
  "object": "list",
  "data": [
    { "id": "balance/deepseek-flash", "object": "model", "owned_by": "portara" }
  ]
}
```

列表已经过密钥的模型白名单过滤；渠道上配置了「隐藏未映射模型」时，不会列出未映射的上游模型。

## 对话补全

```bash
curl http://127.0.0.1:52740/v1/chat/completions \
  -H "authorization: Bearer $PORTARA_CLIENT_KEY" \
  -H "content-type: application/json" \
  -d '{
    "model": "balance/deepseek-flash",
    "messages": [{ "role": "user", "content": "你好" }]
  }'
```

流式请求加 `"stream": true` 即可。SSE 字节**原样透传**，网关不重新序列化
（否则会在代理路径上引入额外延迟与格式漂移）。

## 协议差异

客户端永远只说 OpenAI。若某条候选渠道的上游说 Anthropic，网关负责双向翻译：

| 客户端 | 上游 | 处理 |
| --- | --- | --- |
| OpenAI | OpenAI | 直接转发 |
| OpenAI | Anthropic | 请求与响应双向转换，含流式事件 |

## 错误形状

错误遵循 OpenAI 的形态，`code` 是稳定的机器可读标识：

```json
{
  "error": {
    "message": "模型不在该密钥的白名单内",
    "type": "permission_error",
    "code": "model_not_allowed"
  }
}
```

| 状态码 | 常见 `code` | 含义 |
| --- | --- | --- |
| 401 | `missing_key` | 没带或带错密钥 |
| 403 | `model_not_allowed` | 别名不在白名单 |
| 403 | `usage_not_allowed` | 密钥没有读余额的权限 |
| 429 | 见响应头 `retry-after` | 触发密钥 RPM 限制 |
| 429 / 402 | 上游额度相关 | 候选额度用尽；网关会尝试切换 |
| 502 / 504 | `upstream_unreachable` | 所有候选都失败，响应里带最后一次的原因 |

> 客户端应当以 `code` 分支，不要匹配 `message` 文案 —— 文案会随语言变化。

## 响应头

| 头 | 何时出现 | 含义 |
| --- | --- | --- |
| `x-portara-request-id` | 总是 | 请求级 uuid，用于在日志里定位这一次 |
| `x-portara-route` | 开启路由信息时 | 本次命中的别名 / 渠道 / 账户 / 上游模型 |
| `x-portara-route-attempts` | 开启时 | 第几次尝试成功 |
| `x-portara-route-switch` | 发生切换时 | 切换原因 |
| `x-portara-concurrency-wait-ms` | 排过队时 | 等并发槽位耗时 |

细节见[路由信息](/crequency/portara/reference/route-info)。

## 余额查询

`GET /v1/usage` 返回该密钥可见渠道的余额快照：

```json
{
  "object": "usage.list",
  "generatedAt": "2026-01-01T00:00:00.000Z",
  "providers": []
}
```

权限规则：

| 能力 | 密钥字段 | 默认 |
| --- | --- | --- |
| 读取余额 | `usageAllow` | 关闭 |
| 可见渠道 | `usageChannels` | 空 = 全部 |
| 强制刷新 | `usageRefresh` | 关闭（`?refresh=1`）|

没有权限时返回 403 而不是空数据 —— 静默返回空会让人以为「真的没有额度」。
