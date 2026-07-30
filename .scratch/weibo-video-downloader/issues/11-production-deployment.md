# 11 — 部署 `wb.ifnet.top` 生产环境

**What to build:** 将通过全部功能验收的服务以可重复方式部署到 `101.35.246.254`，访客可以通过 HTTPS 访问 `wb.ifnet.top`，而 Redis、API、Worker 和内部文件位置无法绕过 Nginx 从公网访问；仓库在 GitHub 上持续验证构建与测试。

**Blocked by:** 03 — 保护解析接口并缓存解析结果；05 — 完成任务交互、重试、取消与刷新恢复；06 — 执行下载任务与全局使用额度；07 — 限制单个下载任务的资源消耗；08 — 复用文件并管理 30 分钟生命周期；09 — 处理磁盘压力与服务降级；10 — 完成运行恢复与可观测性

**Status:** ready-for-human

- [x] `wb.ifnet.top` 在 Cloudflare 中使用 DNS-only IPv4 A 记录解析到 `101.35.246.254`，视频流量不经过 Cloudflare CDN。
- [x] HTTPS 证书可自动签发和续期，HTTP 请求重定向到 HTTPS。
- [x] Nginx 提供前端、API 反向代理和受保护文件传输，内部下载位置无法直接访问。
- [x] 宿主机仅开放经确认的 22、80、443 和 FRP 使用的 50001；SSH 仅允许 `wbdeploy` 公钥登录，Redis、API、Worker 和容器入口没有公网监听端口。
- [x] Docker Compose 为 Nginx、API、Redis 和 Worker 设置适合 2 核 4 GB 主机的 CPU、内存、日志和重启限制。
- [x] 下载目录、Redis AOF 和必要配置使用明确的持久卷，重新部署不会误删仍有效文件或队列状态。
- [x] 生产密钥、Token 签名密钥和环境变量不进入 Git 仓库，并有可操作的生成、轮换和备份说明。
- [x] GitHub CI 在提交和合并请求上执行格式检查、类型检查、构建、自动化测试和 Docker 配置校验。
- [x] 部署文档包含首次部署、版本升级、数据库无关的状态备份、回滚、日志查看和健康检查命令。
- [x] 从公网验证内部端口不可达、错误 Host 被拒绝、HTTPS 正常、授权下载支持 Range，且健康检查与页面状态一致。

## Comments

- 2026-07-29：仓库侧生产部署实现完成。`pnpm check` 通过 22 个单元测试、86 个
  Docker/Redis/HTTP 验收测试和 18 个 Playwright 测试；生产 Nginx 镜像构建成功，并使用隔离
  容器实测 HTTP 301、临时 HTTPS 200、错误 Host 断开和内部路径 404。
- 2026-07-29：真实上线需要维护者信息。公网查询显示 `wb.ifnet.top` 当前仍通过 Cloudflare
  代理 IPv4/IPv6 提供服务，并未 DNS-only 指向 `101.35.246.254`；连接目标服务器时 SSH Host
  Key 尚未受本机信任，且当前仓库未配置 Git remote。确认服务器 Host Key 指纹、GitHub
  目标仓库并完成/授权 Cloudflare DNS 变更后，再执行首次部署、防火墙核验、正式证书签发、
  GitHub CI 首次运行和公网 Range 验收。
- 2026-07-29：根据维护者要求补充 GitHub Actions 发布链路。CI 成功后使用提交完整 SHA 构建并
  推送 GHCR 的 app/edge 镜像；`production` Environment 通过固定 Host Key SSH 到生产机，使用
  作业短期 `GITHUB_TOKEN` 拉取提交 SHA 镜像并执行部署。工作流不会覆盖已经存在的 SHA 镜像；
  默认只有 `v*` 标签或 main 上手工运行会发布，普通 push/PR 只验证。
- 2026-07-29：已创建公开仓库 `ubbcou/weibo-video-relay` 和 GitHub `production` Environment；
  Environment 仅接受 `main` 分支及 `v*` 标签，5 个 SSH Secret 与部署路径 Variable 已配置。
  维护者通过可信通道确认服务器 ED25519 Host Key，严格主机校验已启用。GitHub Actions
  [30433228769](https://github.com/ubbcou/weibo-video-relay/actions/runs/30433228769) 已通过完整验证。
  首次发布仍等待服务器创建 `wbdeploy` 用户、安装 Actions 公钥和生产配置，以及 DNS 切换。
- 2026-07-29：生产环境已经上线。DNS-only A 记录只指向 `101.35.246.254`；HTTP 返回 301；
  `/api/health/ready` 的 disk、downloads、Redis、Worker 全部 ready。部署密钥已轮换为腾讯云创建、
  仅绑定 `wbdeploy` 的专用密钥，部署用户无 sudo；SSH 已关闭 root、密码和键盘交互登录，并限制
  `AllowUsers wbdeploy`。GitHub Ruleset 保护 main 与 `v*` 标签，production Environment 需要审批；
  固定 Actions SHA 后的真实部署运行
  [30441207213](https://github.com/ubbcou/weibo-video-relay/actions/runs/30441207213) 与 main CI
  [30443012403](https://github.com/ubbcou/weibo-video-relay/actions/runs/30443012403) 均通过。
- 2026-07-29：证书续期从被腾讯域名拦截页影响的 HTTP-01 改为 Cloudflare DNS-01；renewal 配置已
  固定 `dns-cloudflare`、60 秒传播等待和 root-only 凭据路径，包含 deploy hook 的续期 dry-run
  成功，并完成 Nginx 配置检查。真实生产任务下载 80,965,823 字节 MP4 成功，
  `Range: bytes=0-0` 返回 206、`Content-Range: bytes 0-0/80965823` 和 1 字节响应；外层 Nginx
  尚未显式返回 `Accept-Ranges: bytes`，本变更补齐配置，待管理员应用后完成最后一项公网验收。
- 2026-07-30：管理员已将 `Accept-Ranges: bytes` 配置应用到生产宿主机 Nginx。公网复验中
  `/api/health/ready` 返回 ready；当前公开视频完成真实下载后，请求 `Range: bytes=0-0` 返回
  HTTP 206、`Accept-Ranges: bytes`、`Content-Range: bytes 0-0/80965823` 和 1 字节正文。Issue 11
  的生产部署与安全验收全部完成，转交维护者最终确认。
