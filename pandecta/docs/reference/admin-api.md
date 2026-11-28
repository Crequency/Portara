---
title: 控制面 API
description: /api 下的管理接口清单与鉴权方式。
order: 11
contributors: [Dynesshely]
---

# 控制面 API

控制台的所有操作都走 `/api/*`。鉴权用**管理员会话**（登录后下发的 Cookie），
不使用客户端 API 密钥。

## 会话

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| POST | `/api/auth/login` | 用户名口令登录 |
| POST | `/api/auth/refresh` | 刷新访问令牌 |
| POST | `/api/auth/logout` | 登出并吊销 |
| GET | `/api/auth/me` | 当前登录身份 |
| POST | `/api/auth/password` | 修改口令 |

访问令牌很短命（默认 15 分钟），刷新令牌较长（默认 30 天）且每次刷新轮换。
多标签页并发刷新时，落在宽限窗口内的旧令牌会走同一个继任者，不会被判为重放。

## 渠道与账户

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/channels` | 渠道列表 |
| POST | `/api/channels` | 新建渠道 |
| PATCH | `/api/channels/:id` | 修改渠道 |
| DELETE | `/api/channels/:id` | 删除渠道 |
| GET | `/api/channels/:id/reveal` | 查看渠道密钥明文（记审计）|
| GET | `/api/channels/:id/usage` | 该渠道的余额快照 |
| POST | `/api/channels/:id/test` | 连通性测试 |
| POST | `/api/channels/:id/chat` | 控制台内直接对话测试 |
| GET | `/api/channels/:id/accounts` | 账户列表 |
| POST | `/api/channels/:id/accounts` | 新建账户 |
| PATCH | `/api/channels/:id/accounts/:aid` | 修改账户 |
| DELETE | `/api/channels/:id/accounts/:aid` | 删除账户 |
| POST | `/api/channels/:id/accounts/:aid/reset-health` | 重置健康状态 |
| GET | `/api/channels/:id/accounts/:aid/reveal` | 查看账户密钥明文（记审计）|
| GET | `/api/channels/:id/accounts/:aid/activity` | 最近会话与用量消耗 |
| GET | `/api/channels/:id/accounts/:aid/web-session` | 网页会话状态 |
| POST | `/api/channels/:id/accounts/:aid/web-session` | 保存网页会话 |
| DELETE | `/api/channels/:id/accounts/:aid/web-session` | 清除网页会话 |

## 模型路由与密钥

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/model-routes` | 别名映射列表 |
| POST | `/api/model-routes` | 新增映射 |
| POST | `/api/model-routes/batch` | 批量新增 |
| POST | `/api/model-routes/import` | 从 JSON 导入 |
| POST | `/api/model-routes/purge` | 清除映射 |
| GET | `/api/keys` | 密钥列表（只显示前缀）|
| POST | `/api/keys` | 签发密钥 |
| POST | `/api/keys/:id/rotate` | 轮换 |
| GET | `/api/keys/:id/reveal` | 查看明文（记审计）|

> `/api/model-routes/purge` 是**全局清除**操作。自动化脚本误用它会造成映射丢失，
> 调用前务必确认目标环境。

## 计费

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET / POST | `/api/billing/plans` | 套餐列表 / 新建 |
| PATCH / DELETE | `/api/billing/plans/:id` | 修改 / 删除套餐 |
| GET / PUT | `/api/billing/rates` | 按渠道 + 模型的买价 |
| GET / PUT | `/api/billing/alias-rates` | 按别名的卖价 |
| GET / POST | `/api/billing/templates` | 计费模板 |
| GET | `/api/billing/users` | 用户余额 |
| GET | `/api/billing/health` | 计费健康检查 |

## 观测

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/logs` | 请求日志（分页 / 过滤）|
| GET | `/api/stats/overview` | 概览统计 |
| GET | `/api/stats/series` | 时间序列 |
| GET | `/api/stats/heatmap` | 使用热力图 |
| GET | `/api/lb/live` | 当前路由实时状态 |
| GET | `/api/lb/events` | 失败与切换事件 |
| GET | `/api/audit` | 审计日志 |
| GET | `/api/usage/adapters` | 可用余额适配器清单 |
| GET | `/api/usage` | 全部渠道余额 |
| POST | `/api/usage/refresh` | 强制刷新指定渠道 |

## 系统

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET / PATCH | `/api/settings` | 运行时设置读写 |
| POST | `/api/settings/purge-logs` | 清理历史日志 |
| GET / POST | `/api/proxies` | 出站代理管理 |
| POST | `/api/proxies/latency-test` | 代理延迟测试 |
| POST | `/api/register` | 注册申请 |
| GET | `/api/registrations` | 申请列表 |
| GET / POST / PATCH / DELETE | `/api/users` | 用户管理 |
