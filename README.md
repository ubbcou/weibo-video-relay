# IFNET Video Relay

公开微博视频下载服务的 TypeScript 单仓。当前完成 Task 03：在安全微博链接解析与视频预览之上提供共享限额、全局并发保护和短期解析缓存。

当前页面可以解析公开微博视频，展示标题、封面、时长、最高可用画质、预计大小和剩余解析额度；下载任务由后续 Task 接入。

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
pnpm test:acceptance
pnpm build
```

`pnpm check` 包含 `pnpm test:acceptance`，因此完整检查需要 Docker 正在运行。验收测试会创建隔离的临时 Redis 容器和真实 Worker 进程，测试结束后自动清理。

## 服务边界

- `edge` 是唯一映射宿主机端口的容器，提供页面、API 代理和未来的受保护文件传输。
- `api` 提供 `/api/health/live` 和 `/api/health/ready`。
- `api` 通过 `POST /api/previews` 接收标准微博视频 URL 或 `t.cn` 短链接，逐跳完成域名、DNS 和连接目标校验后返回预览。
- `worker` 当前只写入 Redis 心跳，后续接入 BullMQ 和下载进程。
- `redis` 原子保存解析限额、全局并发租约、五分钟预览缓存和 Worker 心跳，不映射公网端口。
- `storage-init` 只负责把共享下载卷交给非 root 的 Node.js 用户，完成后退出。
- `downloads` 是 API、Worker 和 Nginx 共享的 Docker 卷；Nginx 以只读方式挂载。

## 测试边界

主要测试边界是 Fastify HTTP API。`ExternalServices` 统一封装时钟、DNS、逐跳请求、下载进程和合并进程，测试可以逐项替换；生产默认实现对尚未接入的外部操作失败关闭。`createHttpHarness` 动态启动隔离 Redis、真实 Worker 和独立临时下载目录，通过实际 `checkReadiness` 组装 Fastify，并统一负责清理。快速回归测试另行覆盖 Redis 故障、Worker 心跳过期和下载目录不可用。

预览接口只允许明确列出的微博域名，不接受用户信息、自定义端口或直接 IP；每个重定向目标都会重新解析并拒绝非公网地址，实际 HTTP 连接固定到该次已批准的 DNS 结果。预览凭证使用 `PREVIEW_TOKEN_SECRET` 加密认证，默认五分钟有效；生产环境必须替换示例密钥。

每个来源 IP 每分钟最多解析 10 次、每个北京时间自然日最多 20 次，无效请求同样计数；全局最多同时执行两个真实解析，单次解析 20 秒超时。成功结果按规范化输入 URL 缓存五分钟，缓存命中仍消耗访客额度，但不重复访问微博。Nginx 会覆盖客户端传入的转发地址，API 只信任紧邻的一层反向代理，以免伪造来源绕过限额。

## 项目文档

- 规格：`.scratch/weibo-video-downloader/spec.md`
- Task：`.scratch/weibo-video-downloader/issues/`
- Agent 约定：`AGENTS.md` 与 `docs/agents/`
