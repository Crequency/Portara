---
title: 部署
description: 三种部署形态、反向代理与升级注意事项。
order: 15
---

# 部署

Portara 是**单进程**服务：数据面、管理 API 与前端产物跑在同一个端口上。
部署只需要让它连上 PostgreSQL 与 Redis。

## 形态一：Compose 全栈

```bash
cp .env.example .env   # 填 PORTARA_MASTER_KEY / PORTARA_SESSION_SECRET / 管理员口令
docker compose --profile app up -d --build
```

这一套会起四个容器：PostgreSQL、Redis、Node 应用、Caddy。
Caddy 对外暴露 HTTP，Node 只在容器内监听，不直接对外。

## 形态二：宿主机跑应用，依赖用 Compose

```bash
docker compose up -d postgres redis
pnpm install && pnpm build && pnpm start
```

适合需要频繁改代码或挂调试器的场景。

## 形态三：容器跑应用，外部托管数据库

```bash
docker build -t portara:latest .
docker run -d --name portara \
  -p 52740:52740 \
  -e PORTARA_MASTER_KEY=... \
  -e PORTARA_SESSION_SECRET=... \
  -e PORTARA_ADMIN_PASSWORD=... \
  --env-file .env.production \
  portara:latest
```

镜像以非 root 用户运行，工作目录 `/app`，默认监听 `0.0.0.0:52740`。

## 首次启动做了什么

```text
1. 读取环境变量并打印启动告警（弱密钥、默认口令等）
2. 连接数据库并执行迁移（失败会重试 15 次 × 2 秒，等待依赖就绪）
3. 等待 Redis 就绪（同样 15 × 2 秒重试；耗尽仍失败则退出，交给进程管理器重启）
4. 创建初始管理员（仅当该用户名不存在）
5. 启动 HTTP 服务，开始接收请求
```

迁移是幂等的，重复启动不会重复执行。

## 反向代理

放在 Nginx / Caddy 后面时，注意两件事：

| 项 | 要求 |
| --- | --- |
| 流式响应 | 关闭代理缓冲（Nginx `proxy_buffering off`），否则 SSE 会被攒着发 |
| 超时 | `proxy_read_timeout` 要大于渠道超时，否则长响应会被代理先掐断 |

走 HTTPS 时记得把 `PORTARA_COOKIE_SECURE` 置为 `true`。

## 健康检查

| 端点 | 含义 |
| --- | --- |
| `/healthz` | 进程存活 |
| `/readyz` | 依赖就绪（数据库连通、迁移已执行）|

编排系统应当用 `/readyz` 做就绪探针、`/healthz` 做存活探针 ——
进程活着但数据库还没连上时，`/healthz` 会通过而 `/readyz` 不会。

## 启动失败与恢复

**现象**：重启后服务起不来（反代 502、52740 无监听），应用进程反复退出/重启。

**排查顺序**：

1. 看应用日志：`docker logs portara`（宿主机进程看它的标准输出或进程管理器日志）；
2. 看依赖：`docker compose ps` 里 postgres / redis 是否 healthy；`portara-redis-1` 反复
   `Restarting` 时看 `docker logs portara-redis-1`；
3. 日志出现 `Bad file format reading the append only file ...`（或提示用 `redis-check-aof`）：
   Redis AOF 文件损坏 —— 多见于断电 / 硬重启时写了一半。恢复步骤：

   ```bash
   cd <repo>
   docker compose stop redis
   # 先备份数据卷（可回滚）
   mkdir -p ~/portara-redis-backup-$(date +%Y%m%d-%H%M%S)
   docker run --rm -v portara_redisdata:/data:ro \
     -v "$HOME/portara-redis-backup-<时间戳>":/backup redis:7-alpine \
     sh -c 'cp -a /data/. /backup/'
   docker run --rm -i -v portara_redisdata:/data redis:7-alpine \
     sh -c 'echo y | redis-check-aof --fix /data/appendonlydir/appendonly.aof.manifest'
   docker compose up -d redis
   ```

   `redis-check-aof --fix` 会截断损坏的尾部（只丢失损坏点之后的少量写入）。
   Redis 里是缓存、限流计数、会话粘性、并发槽位等**可重建**数据，主数据在 PostgreSQL，无需恢复；
4. 依赖恢复后重启应用（容器部署：`docker compose --profile app up -d`；宿主机进程用你的进程管理器重启）。
   Portara 启动时对数据库迁移与 Redis 各做 15 × 2 秒重试，依赖慢一点也会等。

**其他提示**：

- Redis 日志报 `Memory overcommit must be enabled!` 时，在宿主机设置 `vm.overcommit_memory=1`
  （写入 `/etc/sysctl.d/`，容器内无法设置）；
- 非正常关机也可能留下 PostgreSQL 异常；若日志出现数据库错误，先看 `docker logs portara-postgres-1`。

## 升级

```bash
git pull
pnpm install && pnpm build
systemctl restart portara   # 或 docker compose --profile app up -d --build
```

升级要点：

- **先备份数据库**；迁移只做加法，但回滚版本时新列不会被移除
- 迁移在启动时自动执行，不需要单独跑脚本
- 环境变量有废弃项时会打印告警，按提示替换即可

## 数据与备份

需要备份的是两样东西：

| 对象 | 内容 |
| --- | --- |
| PostgreSQL | 渠道、账户、路由、密钥、日志、计费 |
| `.env` | 主密钥与会话密钥 —— **丢了就解不开已存的上游密钥** |

Redis 只存会话、粘性、并发槽位与缓存这类可重建的数据，不需要备份；但它损坏（如断电导致 AOF
文件损坏）时会影响启动，恢复办法见「启动失败与恢复」。

> 主密钥必须和数据库一起备份。只有数据库没有主密钥，等于上游凭据全部作废。
