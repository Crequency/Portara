---
title: 参考
description: 接口、设置项、环境变量与路由信息的速查。
order: 10
contributors: [Dynesshely]
---

# 参考

| 页面 | 内容 |
| --- | --- |
| [数据面 API](/crequency/portara/reference/api) | `/v1/*`：客户端真正调用的接口 |
| [控制面 API](/crequency/portara/reference/admin-api) | `/api/*`：控制台背后的管理接口 |
| [路由信息](/crequency/portara/reference/route-info) | 响应头与 `/v1/route-info` 的字段与隐私开关 |
| [设置项](/crequency/portara/reference/settings) | 运行时设置的全部键与默认值 |
| [环境变量](/crequency/portara/reference/env) | 进程启动时的环境配置 |

两套接口的分工：

```text
/v1/*   数据面  用客户端密钥（Bearer sk-portara-...）  → 业务流量
/api/*  控制面  用管理员会话（Cookie）                → 控制台
```

另有三个无鉴权端点用于探活：`/healthz`（进程存活）、`/readyz`（数据库与迁移就绪）。
