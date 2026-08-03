# 14 — 使用签名部署意图主动拉取生产版本

**What to build:** 将生产发布从 GitHub Actions 通过通用 SSH 向服务器传入 Shell，迁移为 GitHub
构建并签名不可变镜像、经 `production` Environment 审批后签名部署意图、生产服务器主动拉取并
验签部署。新链路必须保留健康检查、稳定卷和自动回滚，并在完成影子验证前保留现有 SSH 部署作为
回退。

**Blocked by:** 11 — 部署 `wb.ifnet.top` 生产环境；12 — 执行发布验收与真实微博冒烟

**Status:** ready-for-agent

- [x] Compose 通过完整 `name@sha256:digest` 引用 app/edge 镜像，不再依赖可移动标签决定生产内容。
- [x] 发布工作流使用 GitHub OIDC 和 Cosign keyless 签名 app/edge 镜像，服务器只信任指定仓库与构建工作流身份。
- [x] 独立 production promotion 工作流经过 Environment 审批，生成并签名包含序号、版本、提交和两个镜像摘要的部署意图。
- [x] 部署意图使用单调递增的不可变名称；回滚通过新的高序号意图指向旧摘要，不依赖可移动 `production` 标签。
- [x] 服务器拉取模块验证部署意图、镜像签名、仓库、工作流身份、摘要、版本和序号后才允许更新容器。
- [x] 拉取模块串行执行，记录 current/previous 状态；健康检查失败时自动恢复上一组已验证镜像摘要。
- [x] systemd timer 定期主动拉取；GitHub Actions 不再需要生产 SSH 私钥，服务器不执行远程传入的 Shell。
- [x] 生产密钥、特权 IP 和额度保留在服务器 root-only 配置，不写入部署意图、OCI artifact 或 CI 日志。
- [x] 自动化测试覆盖未签名、错误身份、内容篡改、旧序号、重复执行、部署失败和自动回滚。
- [ ] 完成影子运行、正式切换和回滚演练后，删除 GitHub production SSH Secrets 与 Actions 公钥，再关闭公网 SSH。

## Rollout

1. 在保留现有 SSH 部署的前提下发布签名镜像和部署意图。
2. 生产安装拉取模块并以 observe-only 模式验证至少一个真实部署意图。
3. 禁用 Actions SSH deploy，启用 systemd 主动部署并完成一次成功发布和一次回滚演练。
4. 确认腾讯云控制台或私网运维入口可用后，撤销旧 SSH 密钥和公网 22。

## Comments

- 2026-08-03：维护者确认执行该运维变更。迁移期间不得在新链路完成验收前关闭 SSH 或删除旧密钥。
- 2026-08-03：仓库侧实现完成。`pnpm check` 通过 63 个单元测试、108 个 Docker/Redis/HTTP
  验收测试和 24 个 Playwright 测试；秘密扫描未发现泄漏。等待 PR CI 验证 Cosign/ORAS 工作流后
  进入生产 observe-only 安装。
- 2026-08-03：生产完成 `v0.1.3` 影子验签和首次 apply，部署意图与两个镜像签名通过，timer 已在
  apply 模式运行。生产日志同时证明部署脚本会在容器仍为 `health: starting` 时记录成功；已增加真实
  Shell 回归测试并将本机 HTTP、HTTPS 发布门槛从 `/live` 提升为 `/ready`，作为第二个签名版本候选。
