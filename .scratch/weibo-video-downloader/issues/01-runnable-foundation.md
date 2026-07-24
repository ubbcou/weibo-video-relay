# 01 — 建立可运行仓库骨架与主测试边界

**What to build:** 建立一个可在开发机和 Docker Compose 中启动的最小应用。维护者可以打开 Web 页面、检查 API 与 Worker 的存活和就绪状态，并通过同一套高层 HTTP 验收装置验证后续功能，而不依赖真实微博网络。

**Blocked by:** None — can start immediately

**Status:** ready-for-human

- [x] 仓库具备清晰的 TypeScript 单仓结构，可承载 React 前端、Fastify API、下载 Worker 和共享契约。
- [x] 一个开发命令可以启动前端、API、Redis 和 Worker，并能打开占位首页。
- [x] Docker Compose 可以启动 Nginx、API、Worker 和 Redis，且只有 Web 入口暴露给宿主机。
- [x] 存活检查能够反映 API 进程状态，就绪检查能够反映 Redis、Worker 和下载目录是否可用。
- [x] 建立主要 HTTP 验收测试装置，可替换时钟、DNS、重定向请求、下载进程和合并进程。
- [x] 自动化命令可以完成格式检查、类型检查、构建和测试，适合后续接入 GitHub CI。
- [x] README 说明本地启动、测试、Docker 启动和必要环境变量，不包含真实密钥。
