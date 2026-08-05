# `wb.ifnet.top` 生产部署

本文档对应单台 2 核 4 GB Linux 主机 `101.35.246.254`。宿主机已有 Nginx 继续独占 80/443，
应用的容器 Nginx 只绑定 `127.0.0.1:18080`；API、Worker 和 Redis 仅存在于 Docker 内部网络。
所有命令都在仓库根目录执行。

## 1. 部署前检查

服务器需要安装宿主机 Nginx、Certbot、Docker Engine、Docker Compose 插件、Git、curl 和
OpenSSL。先确认：

```bash
docker version
docker compose version
nginx -v
certbot --version
git --version
curl --version
```

源站和 Let’s Encrypt 证书验收通过后，在 Cloudflare 中把记录改为：

- 类型：`A`
- 名称：`wb`
- IPv4：`101.35.246.254`
- Proxy status：`DNS only`（灰云）

不要为 `wb.ifnet.top` 创建 AAAA 记录，除非源站、防火墙和来源 IP 绑定已经完整支持 IPv6。
等待公网查询只返回目标 IPv4：

```bash
dig +short A wb.ifnet.top
dig +short AAAA wb.ifnet.top
```

应用入站端口只保留 80、443 和 FRP 使用的 50001。签名主动拉取迁移期间暂时保留 SSH 22，且只
允许 `wbdeploy` 使用公钥登录；完成两个已签名版本、回滚演练和私网/控制台恢复验证后必须关闭
公网 22。以下以迁移期间的 UFW 为例；保留当前控制台会话再启用，避免把自己锁在服务器外：

```bash
sudo ufw default deny incoming
sudo ufw default allow outgoing
sudo ufw allow 22/tcp
sudo ufw allow 80/tcp
sudo ufw allow 443/tcp
sudo ufw allow 50001/tcp comment 'FRP'
sudo ufw status numbered
sudo ufw enable
```

云厂商安全组必须采用相同规则。切换完成后，从安全组和 UFW 删除 22；人工维护使用腾讯云控制台
或 Tailscale/WireGuard 私网。不要开放 3000、6379、18080 或任何 Docker 动态端口。迁移期间的
SSH 生效配置应至少满足：

```text
permitrootlogin no
pubkeyauthentication yes
passwordauthentication no
kbdinteractiveauthentication no
maxauthtries 3
allowusers wbdeploy
```

## 2. 密钥与环境变量

创建仅 root/部署用户可读的生产配置：

```bash
umask 077
cp .env.production.example .env.production
secret="$(openssl rand -base64 48)"
visitor_subject_secret="$(openssl rand -base64 48)"
sed -i "s|^PREVIEW_TOKEN_SECRET=.*|PREVIEW_TOKEN_SECRET=$secret|" .env.production
sed -i "s|^VISITOR_SUBJECT_SECRET=.*|VISITOR_SUBJECT_SECRET=$visitor_subject_secret|" .env.production
unset secret visitor_subject_secret
chmod 600 .env.production
```

编辑 `.env.production`，至少核对：

- `APP_DOMAIN=wb.ifnet.top`
- `PRODUCTION_DEPLOYMENT_MODE=host-proxy`
- `APP_BIND_ADDRESS=127.0.0.1`
- `APP_PORT=18080`
- `CERTBOT_EMAIL` 是可接收续期告警的真实邮箱
- 所有卷名在同一主机上保持不变

特权 IP 和对应额度必须写入服务器 root-only 生产环境文件。签名部署意图只包含版本、提交和镜像
摘要，不包含生产参数、IP 或密钥。旧 GitHub `production` Environment Variables 的实际值需要在
切换前一次性迁移到 `/etc/wb-release-agent/production.env`。

`.env.production` 被 Git 和 Docker 构建上下文排除。把它另存到加密密码库；不要提交、粘贴到
Issue、CI 日志或普通备份目录。

`PREVIEW_TOKEN_SECRET` 用于加密解析凭证和生成日志中的 IP 指纹。轮换会立即使尚未使用的旧解析
凭证失效，并改变后续日志指纹；已创建任务使用独立的随机任务 Token，不会因此丢失。`VISITOR_SUBJECT_SECRET`
只用于派生稳定的访客用量主体和任务所有者，必须独立生成并长期保持不变；轮换它会重置访客额度并使
现有访客任务失去所有权，仅在确认泄漏并接受该影响时才允许轮换。预览密钥的常规轮换步骤：

```bash
cp .env.production "/secure/off-host/location/.env.production.$(date -u +%Y%m%dT%H%M%SZ)"
new_secret="$(openssl rand -base64 48)"
sed -i "s|^PREVIEW_TOKEN_SECRET=.*|PREVIEW_TOKEN_SECRET=$new_secret|" .env.production
./scripts/deploy-production.sh
```

## 3. 服务器一次性初始化

仓库 checkout 只用于管理员安装或更新 root-owned release agent，不再作为普通应用发布时执行的
远程代码。首次安装可继续使用现有目录：

```bash
sudo install -d -o wbdeploy -g wbdeploy /opt/wb-ifnet
sudo -u wbdeploy git clone https://github.com/ubbcou/weibo-video-relay.git /opt/wb-ifnet/app
cd /opt/wb-ifnet/app
cp .env.production.example .env.production
# 按上一节填写 .env.production
```

新安装不创建 GitHub Actions SSH 公钥。迁移现有环境时暂时保留 Actions 公钥作为回退，完成
[签名主动拉取切换](./signed-pull-deployment.md)后删除。release agent、Compose 运行时和配置由
root 拥有；应用发布不能修改这些文件。宿主机 Nginx 配置位于 `infra/host-nginx/`，只在首次部署
或入口拓扑变化时由管理员安装。安装站点配置前，先安装共用安全响应头片段：

```bash
sudo install -m 644 -o root -g root \
  infra/nginx/security-headers.conf \
  /etc/nginx/ifnet-security-headers.conf
```

普通应用发布不执行 `git fetch`。GHCR 包若为私有，生产机只保存独立机器账号的
`read:packages` Token；公开包优先使用匿名拉取。

## 4. 配置 GitHub Actions 发布

发布由 `.github/workflows/ci.yml` 和 `.github/workflows/promote-production.yml` 分开承担：

1. 完整执行格式、类型、单元、构建、Compose、Docker/HTTP 和 Playwright 检查；
2. 用提交完整 SHA 构建 app/edge 镜像，解析 SHA256 摘要并通过 GitHub OIDC 与 Cosign keyless
   签名，不发布 `latest`；
3. 维护者手工运行 promotion 工作流并通过受保护的 `production` Environment 审批；
4. promotion 验证两个镜像身份，使用 ORAS 发布包含版本、提交和摘要的部署意图，再签名该意图；
5. 生产服务器 systemd timer 主动发现高序号意图，完成意图与镜像双重验签后拉取摘要镜像；
6. release agent 运行 loopback-only Compose 和 HTTPS 健康检查，失败时恢复上一已验证摘要。

GitHub `production` Environment 不再保存生产 SSH Secret 或运行参数，只保留 Required reviewers、
允许的分支/标签和部署审计记录。签名使用短期 OIDC 身份，不创建长期签名私钥。Environment 审批
通过前不会生成生产部署意图。GitHub 官方说明见
[Deployment environments](https://docs.github.com/en/actions/concepts/workflows-and-actions/deployment-environments)。

推送 `v*` 标签会发布并签名镜像：

```bash
git tag -a v0.1.0 -m 'Release v0.1.0'
git push origin v0.1.0
```

也可以从 Actions 页面在 `main` 上手工运行 `CI and release`，但 production promotion 只接受
已经签名的 `v*` 标签。普通分支 push 和 Pull Request 只运行 CI。回滚使用已有 `v*` 标签重新生成
更高序号的签名意图，避免从未合并分支发布生产镜像。

首次主动拉取发布前必须先完成宿主机 Nginx、Let’s Encrypt、80/443 防火墙和 release agent
初始化；DNS 可以在源站验证完成后再切换。拉取模块会：

1. 校验生产 Compose、域名、邮箱和密钥；
2. 验证部署意图和镜像签名，按完整 SHA256 摘要拉取 API/Worker 与 Nginx 镜像；
3. 创建稳定命名的 downloads 和 Redis AOF 卷；
4. 只在 `127.0.0.1:18080` 启动容器入口；
5. 先验证 loopback 容器入口，再通过宿主机 Nginx 验证 HTTPS 存活接口。

宿主机证书使用 Cloudflare DNS-01 验证续期，避免 HTTP-01 请求被域名服务商拦截页截获。先安装
Certbot Cloudflare 插件，并创建只允许 root 读取的凭据文件：

```bash
sudo apt update
sudo apt install -y python3-certbot-dns-cloudflare
sudo install -m 600 -o root -g root /dev/null /etc/letsencrypt/cloudflare.ini
sudoedit /etc/letsencrypt/cloudflare.ini
```

文件只包含下面一行，其中 API Token 在 Cloudflare 中限制到 `ifnet.top`，权限为 Zone Read 和
DNS Edit。Token 不得提交到仓库、Issue 或日志：

```ini
dns_cloudflare_api_token = <CLOUDFLARE_API_TOKEN>
```

对现有证书执行 `certbot reconfigure`，将续期方式持久化到 renewal 配置：

```bash
sudo certbot reconfigure \
  --cert-name wb.ifnet.top \
  --dns-cloudflare \
  --dns-cloudflare-credentials /etc/letsencrypt/cloudflare.ini \
  --dns-cloudflare-propagation-seconds 60
```

宿主机 Certbot timer 负责自动续期。安装 deploy hook，使成功续期后先校验配置再平滑重载
Nginx：

```bash
sudo install -m 750 -o root -g root \
  infra/host-nginx/reload-nginx.sh \
  /etc/letsencrypt/renewal-hooks/deploy/reload-nginx.sh
```

最后验证凭据权限、renewal 配置和完整续期链路：

```bash
sudo stat -c '%a %U %G %n' /etc/letsencrypt/cloudflare.ini
sudo grep -E \
  '^(authenticator|dns_cloudflare_credentials|dns_cloudflare_propagation_seconds)' \
  /etc/letsencrypt/renewal/wb.ifnet.top.conf
sudo certbot renew \
  --dry-run \
  --cert-name wb.ifnet.top \
  --run-deploy-hooks
```

## 5. 健康、日志与运行状态

```bash
curl -fsS https://wb.ifnet.top/api/health/live
curl -fsS https://wb.ifnet.top/api/health/ready

docker compose \
  --project-name wb-ifnet \
  --env-file .env.production \
  -f compose.yaml \
  -f compose.host-production.yaml \
  ps
```

就绪接口会分别报告 Redis、Worker、下载目录和磁盘准入状态；磁盘压力降级时存活接口仍应返回
200。查看受大小和文件数限制的本地日志：

```bash
docker compose \
  --project-name wb-ifnet \
  --env-file .env.production \
  -f compose.yaml \
  -f compose.host-production.yaml \
  logs --since 30m --tail 200 api worker edge redis
```

不要用 `docker inspect`、shell trace 或未脱敏的临时调试命令把 `.env.production` 和任务 Token
写入共享日志。

## 6. 版本升级

正常升级先通过新的 `v*` 标签发布并签名镜像，再手工运行 production promotion 并审批。CI、镜像
签名或部署意图签名失败时，服务器不会接受新版本；promotion 和 release agent 都拒绝并发部署。

升级前在生产机备份：

```bash
sudo BACKUP_ROOT=/var/backups/wb-ifnet ./scripts/backup-production.sh
```

然后在 GitHub 推送新版本标签，等待镜像签名，运行 `Promote signed production release` 并审批。
服务器通常在两分钟内主动部署。完成后从维护者工作站运行 `./scripts/verify-production.sh`。GitHub
不可用时优先使用本机已经验签的上一版本：

```bash
sudo wb-release-agent rollback
```

部署不会删除明确命名的卷。不要运行 `docker compose down -v`。至少保留 current/previous 对应的
两组摘要镜像；确认新版本稳定且回滚目标已更新后再清理更旧镜像。

## 7. 状态备份与恢复

本项目没有关系型数据库。需要一起保护的状态是：

- Redis AOF/RDB：成员、凭证、会话、队列、任务、额度、授权、预留和文件引用；
- downloads：仍在 30 分钟有效期内的 MP4；
- 宿主机 `/etc/letsencrypt`：由主机级备份统一保护，应用备份不会复制其他域名的证书；
- `/etc/letsencrypt/cloudflare.ini`：包含 DNS API Token，必须单独进入加密的主机密钥备份；
- `.env.production`：必须单独存入加密密码库。

一致性备份会短暂停止对外服务和写入，执行 Redis `SAVE`，然后归档 downloads 和 Redis 两个卷：

```bash
sudo BACKUP_ROOT=/var/backups/wb-ifnet ./scripts/backup-production.sh
sudo ls -la /var/backups/wb-ifnet/<UTC_TIMESTAMP>
sudo sha256sum -c /var/backups/wb-ifnet/<UTC_TIMESTAMP>/SHA256SUMS
sudo cat /var/backups/wb-ifnet/<UTC_TIMESTAMP>/identity-record-counts.txt
```

备份脚本使用 `docker compose start` 恢复备份前已经存在的容器和不可变镜像，并等待 Redis、API、
Worker 和 edge 重新健康；不得改成未携带发布镜像变量的普通 `compose up`，否则可能错误构建
默认本地镜像。`identity-record-counts.txt` 只记录 `identity:v1` 的成员、凭证和会话数量，不包含
成员 ID、凭证 ID、会话摘要或秘密，并与 Redis/downloads 归档一起进入 `SHA256SUMS`。

把备份复制到异机加密存储，并设置生命周期。恢复前先停止服务，确认目标卷为空，再逐个解包：

```bash
docker compose \
  --project-name wb-ifnet \
  --env-file .env.production \
  -f compose.yaml \
  -f compose.host-production.yaml \
  down

docker run --rm -v wb_ifnet_downloads:/target \
  -v /var/backups/wb-ifnet/<UTC_TIMESTAMP>:/backup:ro \
  alpine:3.22 tar -C /target -xzf /backup/downloads.tar.gz
docker run --rm -v wb_ifnet_redis_data:/target \
  -v /var/backups/wb-ifnet/<UTC_TIMESTAMP>:/backup:ro \
  alpine:3.22 tar -C /target -xzf /backup/redis-data.tar.gz
./scripts/deploy-production.sh
```

如果 `.env.production` 使用了自定义卷名，恢复命令也必须使用相同名称。恢复后检查 Redis 日志、
就绪状态、任务恢复、下载目录对账以及成员、凭证状态和备份时有效的浏览器会话。身份操作与详细
恢复检查见 [身份运维与恢复运行手册](./identity-operations.md)。

## 8. 回滚

首选回滚方式是在 Actions 页面手工运行 `Promote signed production release`，输入上一可用的
`v*` 标签并审批。工作流会验证旧镜像签名，发布一个序号更高但指向旧摘要的新部署意图；服务器按
普通发布流程完成切换，不覆盖镜像标签或旧部署意图。

GitHub Actions 不可用时，从腾讯云控制台或私网运维入口执行：

```bash
sudo wb-release-agent rollback
sudo wb-release-agent status
```

该命令只使用本机 `previous.json` 中已经验签的摘要，并在完成后交换 current/previous。Redis 和
downloads 卷保持不变。排队任务留在 BullMQ，中断的活动任务由既有恢复逻辑在剩余重试预算内
处理。若回滚版本的数据语义不兼容，先恢复与该版本配套的完整备份，不能只恢复 Redis 或只恢复
downloads。回滚后重新检查 `live`、`ready`、页面、任务恢复和授权 Range 下载。

## 9. 公网安全验收

从服务器之外的维护者工作站运行：

```bash
APP_DOMAIN=wb.ifnet.top ORIGIN_IP=101.35.246.254 ./scripts/verify-production.sh
```

脚本验证 DNS-only IPv4、HTTP 到 HTTPS、TLS 存活接口、错误 Host、内部下载路径以及公网
3000/6379 不可达。要同时验证授权 Range，先在页面生成一个已完成且未过期的任务，从创建响应
的 `Set-Cookie` 复制该任务的完整 `name=value`（不要写入普通文件），再在不记录 Shell 历史的
会话中提供：

```bash
set +o history
TASK_ID='<completed-task-id>' \
TASK_COOKIE='<__Secure-task_token_task-id=task-token>' \
APP_DOMAIN=wb.ifnet.top \
ORIGIN_IP=101.35.246.254 \
./scripts/verify-production.sh
unset TASK_ID TASK_COOKIE
set -o history
```

最终还应从云厂商控制台复核安全组，从 Cloudflare 控制台复核灰云状态，并在服务器上确认应用
容器只映射 loopback 端口：

```bash
docker compose \
  --project-name wb-ifnet \
  --env-file .env.production \
  -f compose.yaml \
  -f compose.host-production.yaml \
  ps
sudo ss -lntp
```
