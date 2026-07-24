# 11 — 部署 `video.ifnet.top` 生产环境

**What to build:** 将通过全部功能验收的服务以可重复方式部署到 `101.35.246.254`，访客可以通过 HTTPS 访问 `video.ifnet.top`，而 Redis、API、Worker 和内部文件位置无法绕过 Nginx 从公网访问；仓库在 GitHub 上持续验证构建与测试。

**Blocked by:** 03 — 保护解析接口并缓存解析结果；05 — 完成任务交互、重试、取消与刷新恢复；06 — 执行下载任务与全局使用额度；07 — 限制单个下载任务的资源消耗；08 — 复用文件并管理 30 分钟生命周期；09 — 处理磁盘压力与服务降级；10 — 完成运行恢复与可观测性

**Status:** ready-for-agent

- [ ] `video.ifnet.top` 在 Cloudflare 中使用 DNS-only IPv4 A 记录解析到 `101.35.246.254`，视频流量不经过 Cloudflare CDN。
- [ ] HTTPS 证书可自动签发和续期，HTTP 请求重定向到 HTTPS。
- [ ] Nginx 提供前端、API 反向代理和受保护文件传输，内部下载位置无法直接访问。
- [ ] 宿主机仅开放必要的 80、443 和受限来源 SSH，Redis、API 和 Worker 没有公网监听端口。
- [ ] Docker Compose 为 Nginx、API、Redis 和 Worker 设置适合 2 核 4 GB 主机的 CPU、内存、日志和重启限制。
- [ ] 下载目录、Redis AOF 和必要配置使用明确的持久卷，重新部署不会误删仍有效文件或队列状态。
- [ ] 生产密钥、Token 签名密钥和环境变量不进入 Git 仓库，并有可操作的生成、轮换和备份说明。
- [ ] GitHub CI 在提交和合并请求上执行格式检查、类型检查、构建、自动化测试和 Docker 配置校验。
- [ ] 部署文档包含首次部署、版本升级、数据库无关的状态备份、回滚、日志查看和健康检查命令。
- [ ] 从公网验证内部端口不可达、错误 Host 被拒绝、HTTPS 正常、授权下载支持 Range，且健康检查与页面状态一致。
