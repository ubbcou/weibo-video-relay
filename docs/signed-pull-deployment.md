# 签名镜像主动拉取部署

本方案将生产发布从 GitHub Actions 通过 SSH 执行远程 Shell，迁移为：GitHub Actions 构建并签名
不可变镜像，维护者通过 `production` Environment 审批签名部署意图，生产服务器使用 systemd
timer 主动发现、验签并部署。

## 1. 信任模型

生产服务器只信任以下内容：

- Sigstore OIDC issuer：`https://token.actions.githubusercontent.com`；
- 镜像签名身份：本仓库 `.github/workflows/ci.yml` 的指定 `v*` 标签运行；
- 部署意图签名身份：本仓库 `.github/workflows/promote-production.yml@refs/heads/main`；
- app/edge 镜像仓库：`ghcr.io/ubbcou/weibo-video-relay-app` 和
  `ghcr.io/ubbcou/weibo-video-relay-edge`；
- 部署意图仓库：`ghcr.io/ubbcou/weibo-video-relay-deployment`。

镜像标签只用于发现，运行时必须使用 `name@sha256:digest`。部署意图使用不可变的
`production-<run-id>-<attempt>` 标签；服务器校验标签中的序号与签名内容一致。回滚发布新的高序号
意图指向旧摘要，不改写旧意图。

生产密钥、特权 IP 和额度保留在服务器 root-only 环境文件中，不进入部署意图或 GitHub Actions
日志。拉取模块本身是宿主机信任根，只能通过单独的管理员维护更新，普通应用发布不能替换它。

## 2. GitHub 发布流程

推送 `v*` 标签后，`.github/workflows/ci.yml`：

1. 运行完整 `verify`；
2. 构建以完整提交 SHA 标记的 app/edge 镜像；
3. 解析 GHCR 返回的镜像摘要；
4. 使用 GitHub OIDC 和 Cosign keyless 签名两个摘要。

镜像发布成功后，从 Actions 页面手工运行 `Promote signed production release`，输入完整版本标签，
并通过 `production` Environment 审批。晋级工作流会：

1. 确认标签提交属于默认分支；
2. 验证两个镜像由该标签对应的 CI 工作流签名；
3. 生成包含 GitHub Run 序号、版本、提交和镜像摘要的 `deployment-intent.json`；
4. 使用 ORAS 将意图发布到 GHCR；
5. 使用 promotion 工作流的 OIDC 身份签名意图；
6. 不连接生产 SSH，不读取生产密钥。

## 3. 服务器一次性安装

首次迁移必须从腾讯云控制台或现有受控管理员会话执行。新链路完成至少一次成功发布和一次回滚
演练前，不得删除现有 Actions SSH 密钥或关闭 22。

先备份当前状态，并安装固定版本、固定 SHA256 的 Cosign 3.1.2 与 ORAS 1.3.3：

```bash
cd /opt/wb-ifnet/app
sudo BACKUP_ROOT=/var/backups/wb-ifnet ./scripts/backup-production.sh
sudo ./infra/release-agent/install-tools.sh
```

复制当前生产环境。GitHub `production` Environment 中原先动态注入的特权 IP 和额度必须先写入该
文件；不要把实际值复制到命令历史、Issue 或日志：

```bash
sudo install -d -m 700 -o root -g root /etc/wb-release-agent
sudo install -m 600 -o root -g root \
  /opt/wb-ifnet/app/.env.production \
  /etc/wb-release-agent/production.env
sudoedit /etc/wb-release-agent/production.env
```

如果 GHCR 包是私有的，使用独立机器账号、仅 `read:packages` 的 Token 登录。不要使用个人高权限
Token；不要把 Token 写入 Shell 历史：

```bash
set +o history
read -rsp 'GHCR read-only token: ' GHCR_READ_TOKEN
printf '%s' "$GHCR_READ_TOKEN" | sudo env \
  DOCKER_CONFIG=/etc/wb-release-agent/docker \
  docker login ghcr.io --username '<MACHINE_USER>' --password-stdin
unset GHCR_READ_TOKEN
set -o history
```

公开包不需要登录。安装 root-owned 运行时、拉取程序和 systemd 单元：

```bash
sudo ./infra/release-agent/install.sh
sudo systemctl enable --now wb-release-agent.timer
sudo systemctl start wb-release-agent.service
sudo journalctl -u wb-release-agent.service --since -10m --no-pager
sudo wb-release-agent status
```

默认 `DEPLOYMENT_MODE=observe`。此阶段只验签并记录 `observed.json`，不会调用 Docker Compose 更新
生产。

## 4. 正式切换

创建第一个使用新 CI 签名的迁移版本，例如 `v0.1.3`，再运行 production promotion。服务器影子
轮询必须出现以下证据：

- 部署意图签名通过；
- app 和 edge 镜像签名通过；
- `observed.json` 中的版本、提交和两个摘要与 Actions Summary 一致；
- 生产容器和页面没有变化。

确认后切换为 apply 模式并手工触发一次：

```bash
sudo sed -i 's/^DEPLOYMENT_MODE=observe$/DEPLOYMENT_MODE=apply/' \
  /etc/wb-release-agent/agent.env
sudo systemctl start wb-release-agent.service
sudo journalctl -u wb-release-agent.service --since -15m --no-pager
sudo wb-release-agent status
curl -fsS https://wb.ifnet.top/api/health/live
curl -fsS https://wb.ifnet.top/api/health/ready
```

第一次 signed release 之前没有可供 agent 自动恢复的已签名旧状态，因此旧 SSH 路径必须继续保留。
第一个 signed release 成功后，再发布一个无风险的第二版本并完成以下演练：

```bash
sudo wb-release-agent rollback
sudo wb-release-agent status
curl -fsS https://wb.ifnet.top/api/health/ready
```

随后重新晋级目标版本，使生产回到最新状态。只有 current/previous 均为已签名版本、自动或手工回滚
演练成功、外部生产验收通过后，才能撤销旧 SSH 部署权限。

## 5. 日常发布与回滚

正常发布：

1. PR 合并到 `main`；
2. 创建并推送新的 `v*` 标签；
3. 等待 `CI and release` 完成镜像签名；
4. 手工运行 `Promote signed production release` 并输入该标签；
5. 批准 `production` Environment；
6. systemd timer 在约两分钟内发现、验签并部署；
7. 查看 Actions Summary、`wb-release-agent status` 和外部监控。

正常回滚：重新运行 promotion 工作流，输入上一可用 `v*` 标签并审批。新的高序号部署意图指向旧
摘要，服务器按普通发布流程完成切换。

GitHub 暂时不可用时，可从腾讯云控制台或私网运维入口执行：

```bash
sudo wb-release-agent rollback
```

该命令只使用本机 `previous.json` 中已经验签的摘要。不得通过修改状态文件部署任意镜像。

## 6. 状态、并发和故障处理

状态保存在 `/var/lib/wb-release-agent/`：

- `current.json`：当前成功版本；
- `previous.json`：上一成功版本；
- `observed.json`：影子模式最近验证的版本；
- `failed-<run>-<attempt>.json`：部署失败的已验证意图。

拉取模块使用目录锁拒绝并发操作。它会跳过签名无效、身份错误或内容不一致的高序号标签，继续
寻找较低但仍高于当前状态的合法意图；如果发现无效新标签且没有可部署候选，systemd 单元失败以便
触发告警。

apply 模式先拉取两个摘要，再执行现有 Compose 健康检查。失败时立即使用 `current.json` 恢复上一
已验证版本；恢复失败会以非零状态退出并记录需要人工干预。

## 7. 撤销 SSH 自动部署

完成切换验收后：

1. 删除 GitHub `production` Environment 中的 `PRODUCTION_SSH_HOST`、`PRODUCTION_SSH_PORT`、
   `PRODUCTION_SSH_USER`、`PRODUCTION_SSH_PRIVATE_KEY` 和 `PRODUCTION_SSH_KNOWN_HOSTS`；
2. 从 `wbdeploy` 的 `authorized_keys` 删除 Actions 专用公钥；
3. 确认腾讯云控制台或 Tailscale/WireGuard 私网登录可用；
4. 从腾讯云安全组和 UFW 移除公网 22；
5. 不再允许 `wbdeploy` 交互登录；
6. 保留 root-only release agent、GHCR 只读凭据和腾讯云控制台应急入口。

不要仅因为一次发布成功就关闭 SSH。至少需要两个已签名版本、一次回滚演练和一次完整生产验收。
