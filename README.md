# IFNET Video Relay

公开微博视频下载服务的 TypeScript 单仓。当前完成 Task 01：可运行的 React 页面、Fastify 健康检查、Redis、Worker 心跳、Nginx 和 Docker Compose 基线。

当前页面不会解析或下载视频。相关能力由后续 Task 按规格逐步实现。

## 环境要求

- Node.js 22+
- pnpm 10.15+
- Docker Desktop 或 Docker Engine + Compose

## 启动

复制可选环境变量：

```bash
cp .env.example .env
```

构建并启动全部服务：

```bash
pnpm dev
```

打开 <http://localhost:8080>。

检查服务：

```bash
curl http://localhost:8080/api/health/live
curl http://localhost:8080/api/health/ready
docker compose ps
```

停止服务：

```bash
pnpm dev:down
```

## 本地检查

安装依赖：

```bash
pnpm install
```

运行完整检查：

```bash
pnpm check
```

也可以单独运行：

```bash
pnpm format:check
pnpm typecheck
pnpm test
pnpm build
```

## 服务边界

- `edge` 是唯一映射宿主机端口的容器，提供页面、API 代理和未来的受保护文件传输。
- `api` 提供 `/api/health/live` 和 `/api/health/ready`。
- `worker` 当前只写入 Redis 心跳，后续接入 BullMQ 和下载进程。
- `redis` 保存心跳与后续短期任务状态，不映射公网端口。
- `downloads` 是 API、Worker 和 Nginx 共享的 Docker 卷；Nginx 以只读方式挂载。

## 测试边界

主要测试边界是 Fastify HTTP API。测试通过 `buildApp` 注入外部状态，不访问真实 Redis 或微博。后续 URL 解析和下载 Task 会沿用同一边界，逐步加入可替换的时钟、DNS、重定向请求、下载进程和合并进程。

## 项目文档

- 规格：`.scratch/weibo-video-downloader/spec.md`
- Task：`.scratch/weibo-video-downloader/issues/`
- Agent 约定：`AGENTS.md` 与 `docs/agents/`
