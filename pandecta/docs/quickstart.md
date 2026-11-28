---
title: 快速开始
description: 用 Docker Compose 起依赖，本地构建并跑通第一个请求。
order: 2
contributors: [Dynesshely]
---

# 快速开始

十分钟内从零到第一个成功的网关请求。

## 依赖

| 组件 | 版本 | 说明 |
| --- | --- | --- |
| Node.js | 22.12 或更高 | 运行网关进程 |
| pnpm | 11 | 工作区包管理 |
| PostgreSQL | 17 | 配置、日志、计费数据 |
| Redis | 7 | 会话粘性、并发槽位、限流 |

后两者直接用仓库里的 Compose 起，不必本机安装。

## 一、准备环境变量

```bash
cp .env.example .env
```

至少填三项，否则生产环境跑不起来：

```bash
# 32 字节 base64，用于加密上游渠道密钥
openssl rand -base64 32

# 管理会话 JWT 的签名密钥
openssl rand -hex 32
```

把结果分别写进 `PORTARA_MASTER_KEY` 与 `PORTARA_SESSION_SECRET`，
再把 `PORTARA_ADMIN_PASSWORD` 从占位值改成自己的口令。
完整清单见[环境变量](/crequency/portara/reference/env)。

> 开发模式下缺失这两把密钥会用内置弱值并打印醒目告警，
> 但**对外部署前必须替换**——弱密钥意味着上游凭据可被离线解开。

## 二、起依赖、构建、启动

```bash
docker compose up -d postgres redis
pnpm install
pnpm build
pnpm start
```

首次启动会自动跑数据库迁移，并创建初始管理员账号（仅当该用户名不存在时）。

## 三、登录控制台

打开 `http://127.0.0.1:52740/`，用 `.env` 里的管理员账号登录。

接下来按顺序做三件事：

1. **添加渠道**：在「上游渠道」里填入厂商 base URL 与密钥，选择协议（OpenAI 或 Anthropic）
2. **添加账户**：每个渠道下可以有多个上游账号，按优先级分组、组内按权重轮转
3. **签发 API 密钥**：在「API 密钥」里创建一把给客户端用的密钥，可设置 RPM 与模型白名单

## 四、发第一个请求

示例里的 `$PORTARA_CLIENT_KEY` 指**你在上一步签发的那把密钥**，先放进 shell 变量：

```bash
export PORTARA_CLIENT_KEY="sk-portara-...."
```

然后：

```bash
curl http://127.0.0.1:52740/v1/chat/completions \
  -H "authorization: Bearer $PORTARA_CLIENT_KEY" \
  -H 'content-type: application/json' \
  -d '{
    "model": "balance/deepseek-flash",
    "messages": [{ "role": "user", "content": "只回一个字：好" }]
  }'
```

`model` 填的是**别名**，不是上游模型名。别名到「渠道 / 模型」的映射在「模型路由」里配置。

流式请求只是多一个字段：

```bash
curl http://127.0.0.1:52740/v1/chat/completions \
  -H "authorization: Bearer $PORTARA_CLIENT_KEY" \
  -H 'content-type: application/json' \
  -d '{
    "model": "balance/deepseek-flash",
    "stream": true,
    "messages": [{ "role": "user", "content": "数到三" }]
  }'
```

## 五、确认它在工作

```bash
# 进程健康
curl http://127.0.0.1:52740/healthz

# 依赖就绪（数据库连通、迁移已执行）
curl http://127.0.0.1:52740/readyz
```

两个端点都返回 200 即视为正常。请求详情在控制台「请求日志」里逐条可查，
包括选中的渠道、账户、tokens、耗时与状态码。

## 开发模式

改后端代码想热重载：

```bash
pnpm dev        # 后端（tsx watch）
pnpm dev:web    # 前端（Vite，代理 /api 到后端端口）
```

两个一起跑时，前端开发服务器需要后端已经在监听，否则 `/api/*` 代理会直接报错。
