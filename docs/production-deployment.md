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

当前生产机的入站端口只保留 22、80、443 和 FRP 使用的 50001。SSH 22 允许公网连接，但仅允许
`wbdeploy` 使用公钥登录；root、密码和键盘交互登录均关闭。以下以 UFW 为例；保留当前控制台
会话再启用，避免把自己锁在服务器外：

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

云厂商安全组必须采用相同规则。若以后有稳定的维护来源地址，应进一步把 22 限制到该 CIDR。
不要开放 3000、6379、18080 或任何 Docker 动态端口。SSH 生效配置应至少满足：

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
sed -i "s|^PREVIEW_TOKEN_SECRET=.*|PREVIEW_TOKEN_SECRET=$secret|" .env.production
chmod 600 .env.production
```

编辑 `.env.production`，至少核对：

- `APP_DOMAIN=wb.ifnet.top`
- `PRODUCTION_DEPLOYMENT_MODE=host-proxy`
- `APP_BIND_ADDRESS=127.0.0.1`
- `APP_PORT=18080`
- `CERTBOT_EMAIL` 是可接收续期告警的真实邮箱
- 所有卷名在同一主机上保持不变

自动发布时，特权 IP 和对应额度由 GitHub `production` Environment Variables 注入，不必写入
服务器的 `.env.production`。示例文件中的同名字段只作为服务器手工部署的可选后备配置；Actions
注入的 Shell 环境变量优先于 `--env-file`。

`.env.production` 被 Git 和 Docker 构建上下文排除。把它另存到加密密码库；不要提交、粘贴到
Issue、CI 日志或普通备份目录。

`PREVIEW_TOKEN_SECRET` 用于加密解析凭证和生成日志中的 IP 指纹。轮换会立即使尚未使用的旧解析
凭证失效，并改变后续日志指纹；已创建任务使用独立的随机任务 Token，不会因此丢失。轮换步骤：

```bash
cp .env.production "/secure/off-host/location/.env.production.$(date -u +%Y%m%dT%H%M%SZ)"
new_secret="$(openssl rand -base64 48)"
sed -i "s|^PREVIEW_TOKEN_SECRET=.*|PREVIEW_TOKEN_SECRET=$new_secret|" .env.production
./scripts/deploy-production.sh
```

## 3. 服务器一次性初始化

创建只用于部署的 Linux 用户，将它加入可运行 Docker 的最小权限组，并克隆仓库。生产目录必须
保持为干净的 Git checkout；`.env.production` 被 Git 忽略，不受切换版本影响：

```bash
sudo install -d -o wbdeploy -g wbdeploy /opt/wb-ifnet
sudo -u wbdeploy git clone https://github.com/ubbcou/weibo-video-relay.git /opt/wb-ifnet/app
cd /opt/wb-ifnet/app
cp .env.production.example .env.production
# 按上一节填写 .env.production
```

把腾讯云创建的 GitHub Actions 专用公钥加入该用户的 `~/.ssh/authorized_keys`，建议在公钥前加
`restrict`。私钥只保存到 GitHub `production` Environment，不要复制到服务器或仓库。部署用户
还需要能够读取仓库和执行 Docker，但不应拥有修改防火墙、SSH 配置或其他系统服务的 sudo
权限。宿主机 Nginx 配置位于 `infra/host-nginx/`，只在首次部署或入口拓扑变化时由管理员安装。
安装任何宿主机站点配置前，先安装它们共用的安全响应头片段：

```bash
sudo install -m 644 -o root -g root \
  infra/nginx/security-headers.conf \
  /etc/nginx/ifnet-security-headers.conf
```

如果仓库是私有的，生产机还要配置一把独立的只读 GitHub Deploy Key，供 `git fetch` 使用。
它与“GitHub Actions 连接生产机”的 SSH Key 方向相反，不能复用：前者私钥在生产机，后者私钥
在 GitHub Environment。

## 4. 配置 GitHub Actions 发布

工作流位于 `.github/workflows/ci.yml`，发布链路为：

1. 完整执行格式、类型、单元、构建、Compose、Docker/HTTP 和 Playwright 检查；
2. 用提交完整 SHA 构建 `ghcr.io/<owner>/<repo>-app:<sha>` 和
   `ghcr.io/<owner>/<repo>-edge:<sha>`，推送到 GHCR，不发布可漂移的 `latest`；
3. 进入受保护的 `production` Environment；
4. 使用预先保存并校验的 Host Key 通过 SSH 连接生产机；
5. 使用本次作业的短期 `GITHUB_TOKEN` 登录 GHCR，拉取指定 SHA 镜像；
6. 切换服务器 checkout 到相同 SHA，运行 loopback-only 生产 Compose 和 HTTPS 健康检查。

GitHub 仓库中创建名为 `production` 的 Environment，配置以下 Secrets：

| 名称                         | 内容                                          |
| ---------------------------- | --------------------------------------------- |
| `PRODUCTION_SSH_HOST`        | `101.35.246.254`                              |
| `PRODUCTION_SSH_PORT`        | SSH 端口，默认 `22`                           |
| `PRODUCTION_SSH_USER`        | 一次性初始化时创建的部署用户                  |
| `PRODUCTION_SSH_PRIVATE_KEY` | GitHub Actions 专用私钥全文                   |
| `PRODUCTION_SSH_KNOWN_HOSTS` | 经过可信渠道核验的完整 `known_hosts` 公钥记录 |

另建 Environment Variables：

| 名称                               | 建议值                              |
| ---------------------------------- | ----------------------------------- |
| `PRODUCTION_DEPLOY_PATH`           | `/opt/wb-ifnet/app`                 |
| `PRIVILEGED_IPS`                   | 特权公网 IP；多个精确地址用逗号分隔 |
| `PRIVILEGED_DOWNLOAD_DAILY_LIMIT`  | `100`                               |
| `PRIVILEGED_DOWNLOAD_MINUTE_LIMIT` | `20`                                |
| `PRIVILEGED_PREVIEW_DAILY_LIMIT`   | `200`                               |
| `PRIVILEGED_PREVIEW_MINUTE_LIMIT`  | `30`                                |

`PRIVILEGED_IPS` 留空时没有特权来源。工作流会先校验 IP 列表只包含 IPv4/IPv6 地址所需字符、四个
额度均为正整数，再通过 SSH 参数传给远程部署进程；这些值不会写回服务器文件。

Host Key 必须从腾讯云控制台等可信通道获得。先在服务器控制台核对指纹：

```bash
ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub
```

确认后生成 `PRODUCTION_SSH_KNOWN_HOSTS` 的值；默认 22 端口示例：

```bash
awk '{print "101.35.246.254 " $1 " " $2}' /etc/ssh/ssh_host_ed25519_key.pub
```

工作流强制 `StrictHostKeyChecking=yes`，不会在运行时通过 `ssh-keyscan` 接受未知主机。

把 Environment 的 Deployment branches and tags 限制为 `main` 分支和 `v*` 标签，并在 GitHub
方案支持时配置 Required reviewers。Environment 审批通过前，生产 Secrets 不会提供给部署 Job。GitHub 官方说明见
[Deployment environments](https://docs.github.com/en/actions/concepts/workflows-and-actions/deployment-environments)。

自动发布只在推送 `v*` 标签时发生：

```bash
git tag -a v0.1.0 -m 'Release v0.1.0'
git push origin v0.1.0
```

也可以从 Actions 页面在 `main` 上手工运行 `CI and release`。发布提交必须属于仓库默认分支；
普通分支 push 和 Pull Request 只运行 CI，不发布镜像、不读取生产 Secrets。回滚使用已有 `v*`
标签，避免从未合并分支发布生产镜像。修改上述 Environment Variables 后，需要在 `main` 上重新
手工运行工作流，现有容器不会仅因 GitHub 配置变化而自动更新。

首次 Actions 发布前必须先完成宿主机 Nginx、Let’s Encrypt、80/443 防火墙和服务器初始化；
DNS 可以在源站验证完成后再切换。发布脚本会：

1. 校验生产 Compose、域名、邮箱和密钥；
2. 拉取由 Actions 构建并以完整提交 SHA 标记的 API/Worker 与 Nginx 镜像；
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

正常升级通过新的 `v*` 标签触发。CI 或镜像构建失败时不会进入生产部署；`production`
Environment 的并发策略确保同一时间只执行一次部署，后来的发布不会取消正在进行的发布。

升级前在生产机备份：

```bash
sudo BACKUP_ROOT=/var/backups/wb-ifnet ./scripts/backup-production.sh
```

然后在 GitHub 推送新版本标签。发布完成后，从维护者工作站运行
`./scripts/verify-production.sh`。服务器紧急手工构建只作为 GitHub 不可用时的兜底：

```bash
git fetch --tags origin
git switch --detach <NEW_RELEASE_COMMIT>
DEPLOY_STRATEGY=build ./scripts/deploy-production.sh
```

部署不会删除明确命名的卷。不要运行 `docker compose down -v`。保留至少一个上一版本的
`wb-ifnet-app:<release>` 和 `wb-ifnet-edge:<release>` 镜像，确认新版本稳定后再清理更旧镜像。

## 7. 状态备份与恢复

本项目没有关系型数据库。需要一起保护的状态是：

- Redis AOF/RDB：队列、任务、额度、授权、预留和文件引用；
- downloads：仍在 30 分钟有效期内的 MP4；
- 宿主机 `/etc/letsencrypt`：由主机级备份统一保护，应用备份不会复制其他域名的证书；
- `/etc/letsencrypt/cloudflare.ini`：包含 DNS API Token，必须单独进入加密的主机密钥备份；
- `.env.production`：必须单独存入加密密码库。

一致性备份会短暂停止对外服务和写入，执行 Redis `SAVE`，然后归档 downloads 和 Redis 两个卷：

```bash
sudo BACKUP_ROOT=/var/backups/wb-ifnet ./scripts/backup-production.sh
sudo ls -la /var/backups/wb-ifnet/<UTC_TIMESTAMP>
sudo sha256sum -c /var/backups/wb-ifnet/<UTC_TIMESTAMP>/SHA256SUMS
```

备份脚本使用 `docker compose start` 恢复备份前已经存在的容器和不可变镜像，并等待 Redis、API、
Worker 和 edge 重新健康；不得改成未携带发布镜像变量的普通 `compose up`，否则可能错误构建
默认本地镜像。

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
就绪状态、任务恢复和下载目录对账结果。

## 8. 回滚

首选回滚方式是在 Actions 页面手工运行 `CI and release`，选择上一可用的 `v*` 标签。工作流会
重新验证该版本并部署其 SHA 镜像；若镜像已经存在则直接复用，不覆盖已有 SHA 标签，也不需要
改写 Git 标签。

GitHub Actions 不可用时，才在服务器执行下面的紧急回滚。

先阻止 API 接收新任务，并让 Worker 停止领取任务：

```bash
docker compose \
  --project-name wb-ifnet \
  --env-file .env.production \
  -f compose.yaml \
  -f compose.host-production.yaml \
  stop api worker
```

如果上一版本镜像仍在本机，切到与该镜像匹配的提交，然后不重建地启动：

```bash
git switch --detach <PREVIOUS_RELEASE_COMMIT>
export RELEASE_TAG=<PREVIOUS_RELEASE_SHORT_SHA>
docker compose \
  --project-name wb-ifnet \
  --env-file .env.production \
  -f compose.yaml \
  -f compose.host-production.yaml \
  up -d --no-build api worker edge
```

Redis 和 downloads 卷保持不变。排队任务会留在 BullMQ，升级时中断的活动任务由既有恢复逻辑在
剩余重试预算内处理。若回滚版本的数据语义不兼容，先按上一节恢复与该版本配套的完整备份，
不能只恢复 Redis 或只恢复 downloads。

若旧镜像不存在，切到上一提交后执行 `./scripts/deploy-production.sh` 重建。回滚后重新检查
`live`、`ready`、页面、任务恢复和授权 Range 下载。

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
