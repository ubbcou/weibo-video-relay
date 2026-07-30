# 12 — 执行发布验收与真实微博冒烟

**What to build:** 对生产候选版本执行最终验收，证明从安全解析到文件下载、限流、恢复和清理的完整行为满足规格；使用公开微博链接验证真实上游兼容性，并留下可重复的发布与回滚检查表。

**Blocked by:** 11 — 部署 `wb.ifnet.top` 生产环境

**Status:** ready-for-human

- [x] 所有前置 Task 的格式检查、类型检查、构建、HTTP 验收、Playwright 和部署测试均通过，没有把缺失测试推迟到本 Task 补写。
- [x] Playwright 在生产候选环境完成输入 URL、预览、创建任务、查看进度、下载、取消和刷新恢复路径。
- [x] Docker/Nginx 安全检查确认内部下载路径、Redis、API 和 Worker 不能从公网绕过授权访问。
- [x] 使用维护者确认的公开微博长链接和 `t.cn` 短链接分别完成一次真实解析与 MP4 下载，并核验画面、音频、时长和文件大小。
- [x] 使用假上游或受控环境复核 SSRF、500 MB 中止、15 分钟超时、队列容量、每日额度、磁盘降级和 30 分钟过期边界。
- [x] 验证生产日志足以定位失败，同时不出现完整 IP、Token、敏感查询参数和内部路径。
- [x] 验证重启 API、Worker 和 Redis 后的任务、额度、文件引用和健康状态符合规格。
- [x] 发布检查表记录版本、镜像、环境变量、DNS、证书、备份、冒烟结果和监控确认。
- [x] 回滚检查表能将服务恢复到上一可用镜像，并说明如何处理升级期间的排队任务和已生成文件。
- [x] 验收完成后明确记录已知限制：仅公开微博、无 Cookie、单并发、500 MB、30 分钟保存和每日额度。

## Comments

- 2026-07-30：main 完整 CI
  [30504902294](https://github.com/ubbcou/weibo-video-relay/actions/runs/30504902294) 已通过。18 个
  Playwright 场景覆盖进度、取消和刷新恢复；受控 HTTP/Redis/Worker 测试覆盖 SSRF、500 MB、
  15 分钟、队列、额度、磁盘和过期边界。新增 `pnpm smoke:production`，通过生产页面执行真实
  输入、预览、创建、完成、刷新恢复和浏览器下载。
- 2026-07-30：公开长链接生成 80,965,823 字节 MP4，H.264 1080×1920、AAC 双声道、358.6 秒；
  `http://t.cn/AX9D36bz` 生成 4,952,435 字节 MP4，H.264 1080×1920、AAC 双声道、33.716 秒。
  两个本地验收文件均已删除，服务端按 30 分钟生命周期清理。公网复核错误 Host 被拒绝、内部路径
  404，3000/6379/18080 均不可达。
- 2026-07-30：依次重启 API、Worker、Redis 后 readiness 恢复，同一 completed 任务、额度快照、
  文件引用和授权 Range 均保持。抽查 65 条 API/Worker 生产日志全部为结构化 JSON；完整 IP、
  Bearer、Token 字段、带查询参数 URL 和内部路径均为 0 次命中，任务和恢复事件足以定位状态。
- 2026-07-30：发布前备份 `/opt/wb-ifnet/backups/20260730T012931Z` 的 downloads、Redis 归档与
  SHA256 校验通过，记录上一生产 SHA `689f27a94b95c2b3bc32633f3f03e1b0b326f100`。备份暴露恢复
  阶段丢失 GHCR 镜像变量的问题并造成短暂 502；已用原 SHA 镜像恢复 ready。本变更改为启动原有
  容器、等待健康并加入回归断言，正式发布前必须通过 CI。
- 2026-07-30：备份恢复修复后的本地 `pnpm check` 全量通过：24 个单元测试、86 个
  Docker/Redis/HTTP 验收测试和 18 个 Playwright 测试；格式、类型、构建和 Compose 校验同时
  通过。等待受保护 main 的 GitHub CI 后创建 `v0.1.0`。
- 2026-07-30：`v0.1.0` 已发布并部署，GitHub Release 与工作流
  [30506616984](https://github.com/ubbcou/weibo-video-relay/actions/runs/30506616984) 均成功。
  生产 checkout 与 app/worker/edge 镜像统一为
  `a10e9fe82fe70bf143436d2a7c790728b59a2405`；部署后短链完整下载、音视频、Range、健康、DNS、
  HTTPS、容器健康和日志脱敏复验通过。修复后的备份
  `/opt/wb-ifnet/backups/20260730T020046Z` 自动恢复相同 SHA 容器并通过 SHA256 校验。完整证据与
  回滚目标已记录在 `docs/releases/v0.1.0.md`，Issue 12 转交维护者最终确认。
