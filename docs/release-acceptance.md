# 发布验收清单

本清单用于 `wb.ifnet.top` 的生产候选版本、正式发布和回滚演练。真实微博冒烟必须显式执行，
不加入普通 CI；执行时只使用维护者确认的公开内容，不记录任务 Token。

## 1. 固定候选版本

记录候选提交和发布前正在运行的镜像：

```bash
git status --short --branch
git rev-parse HEAD

docker compose \
  --project-name wb-ifnet \
  --env-file .env.production \
  -f compose.yaml \
  -f compose.host-production.yaml \
  ps --format json
```

发布记录必须包含：版本标签、完整提交 SHA、app/edge 完整镜像名、上一生产 SHA、环境模式、域名、
DNS 状态、证书续期结果、备份位置、冒烟结果和监控确认。不得记录 `.env.production` 内容。
发布前必须确认生产环境已配置独立且稳定的 `VISITOR_SUBJECT_SECRET`，但验收记录只写“已配置”，不得记录其值或摘要。

## 2. 自动化与受控边界

候选提交必须在 GitHub main 上通过完整 `verify`，或在等价环境执行：

```bash
pnpm check
```

验收范围包括格式、类型、构建、单元测试、Docker Compose、HTTP/Redis/Worker 验收和 28 个
Playwright 场景。受控测试负责稳定覆盖真实上游不适合触发的边界：

- `preview.acceptance.test.ts`：逐跳 SSRF、DNS 重绑定、20 秒解析超时和格式降档；
- `download-resource-limits.acceptance.test.ts`：500 MB 中止、15 分钟总预算和部分文件清理；
- `usage-quotas.acceptance.test.ts`：每 IP 额度、全局队列 50、每日字节预留和结算；
- `disk-pressure.acceptance.test.ts`：80% 拒绝、90% 暂停和恢复；
- `file-lifecycle.acceptance.test.ts`：文件复用、30 分钟过期和启动对账；
- `recovery-observability.acceptance.test.ts`：API、Worker、Redis 恢复和日志脱敏；
- `identity-backup-recovery.acceptance.test.ts`：身份 AOF 卷归档、全新卷恢复及成员、凭证、会话状态；
- Playwright：输入、预览、创建、进度、下载、取消和刷新恢复。

## 3. 真实微博与浏览器冒烟

先建立权限为 700 的临时目录，再分别执行维护者确认的长链接和 `t.cn` 短链接：

```bash
umask 077
smoke_directory=$(mktemp -d)

WEIBO_URL='<PUBLIC_WEIBO_URL>' \
SMOKE_OUTPUT_PATH="$smoke_directory/long.mp4" \
pnpm smoke:production

WEIBO_URL='<PUBLIC_TCN_URL>' \
SMOKE_OUTPUT_PATH="$smoke_directory/short.mp4" \
pnpm smoke:production
```

脚本通过生产页面完成输入、预览、创建任务、等待完成、刷新恢复和浏览器下载。随后核验两个文件：

```bash
ffprobe -v error \
  -show_entries format=duration,size,format_name \
  -show_entries stream=index,codec_type,codec_name,width,height,duration,channels,sample_rate \
  -of json "$smoke_directory/long.mp4"

ffprobe -v error \
  -show_entries format=duration,size,format_name \
  -show_entries stream=index,codec_type,codec_name,width,height,duration,channels,sample_rate \
  -of json "$smoke_directory/short.mp4"
```

两个文件都必须是非空 MP4，同时包含视频流和音频流；记录分辨率、编码、时长和文件大小后，删除
本地临时文件。服务端文件按 30 分钟生命周期自动清理。

## 4. 公网与日志

从生产机之外执行：

```bash
APP_DOMAIN=wb.ifnet.top \
ORIGIN_IP=101.35.246.254 \
./scripts/verify-production.sh
```

同时确认 18080 仅绑定 loopback，公网 3000、6379、18080 不可达。错误 Host 必须拒绝，内部下载
路径必须返回 404，授权 Range 必须返回 206、`Accept-Ranges: bytes` 和正确的 `Content-Range`。

检查 API/Worker 结构化日志包含 `task.created`、状态变化、完成/失败以及恢复事件。日志不得出现：

- 完整 IPv4/IPv6；
- Bearer、任务 Token、Cookie 或签名密钥；
- 带敏感查询参数的原始 URL；
- `/data/downloads`、`/protected-downloads` 等内部路径。

## 5. 重启恢复

先创建一个已完成且仍有效的任务，并准备一个有效成员会话、一个已撤销凭证和一个已停用成员。
私下保留任务凭证，不导出成员会话 Cookie。依次重启单个服务，每一步都等待 `/api/health/ready`
恢复，再检查同一任务和身份状态：

```bash
docker compose \
  --project-name wb-ifnet \
  --env-file .env.production \
  -f compose.yaml \
  -f compose.host-production.yaml \
  restart api

# 依次替换为 worker、redis；每次等待 ready 后再继续。
```

重启前后的额度快照必须一致；任务仍为 completed；授权 Range 仍可读取同一文件。Worker 重启期间
的活动任务应由既有 stalled 恢复逻辑处理，不创建第二份授权或重复计入额度。有效成员会话仍解析
为同一成员；已撤销凭证和已停用成员仍统一拒绝登录；成员与凭证列表和重启前一致。

## 6. 发布前备份

在生产 checkout 中执行：

```bash
install -d -m 700 /opt/wb-ifnet/backups
BACKUP_ROOT=/opt/wb-ifnet/backups ./scripts/backup-production.sh

latest_backup=$(find /opt/wb-ifnet/backups -mindepth 1 -maxdepth 1 -type d | sort | tail -n 1)
cd "$latest_backup"
sha256sum -c SHA256SUMS
cat release.txt
cat identity-record-counts.txt
```

脚本停止写入、执行 Redis `SAVE`、同时归档 Redis 和 downloads，然后通过 `docker compose start`
恢复原有容器和原有镜像，并等待核心服务健康。`.env.production`、`/etc/letsencrypt` 和
`cloudflare.ini` 仍需进入独立的加密密钥备份。身份计数文件只允许包含 schema、成员数、凭证数和
会话数，且必须进入 `SHA256SUMS`；不得包含 ID、摘要、Redis 键或秘密。详细操作见
[身份运维与恢复运行手册](./identity-operations.md)。

## 7. 正式发布

只有候选提交已属于 main 且上述项目全部通过时才创建标签：

```bash
git tag -a v0.1.0 -m 'Release v0.1.0'
git push origin v0.1.0
```

等待 `CI and release` 使用标签提交构建镜像、解析完整 SHA256 摘要并完成 Cosign keyless 签名。
随后手工运行 `Promote signed production release`，输入同一标签并通过 GitHub `production`
Environment 审批。工作流必须先验证镜像身份，再发布并签名不可变部署意图；生产服务器主动验签
并部署相同摘要。部署完成后再次执行 ready、页面、长/短链接、Range、端口隔离和日志检查，确认
30 分钟内没有异常重启或持续错误。

## 8. 回滚

优先从 Actions 手工运行 `Promote signed production release`，输入上一可用 `v*` 标签并审批。
promotion 会发布更高序号、指向旧摘要的签名意图。GitHub 不可用时，只允许使用本机已经验签的
previous 状态：

```bash
sudo wb-release-agent rollback
sudo wb-release-agent status
```

不要手工修改 `current.json`、`previous.json` 或执行 `down -v`。Redis 和 downloads 卷必须原样
保留，排队任务由旧 Worker 继续处理，已经生成且未过期的文件继续有效。只有版本间数据语义不兼容
时，才停止全部写入并同时恢复同一时间点的 Redis 与 downloads 备份，不能只恢复其中一个。

## 9. 已知限制

- 仅支持无需登录的公开微博长链接和 `t.cn` 短链接；
- 不接受 Cookie、私密微博、验证码或其他视频平台；
- 全局下载单并发，单任务最多 500 MB、最多 15 分钟；
- 文件完成后保存 30 分钟，不提供永久历史和跨设备恢复；
- 每 IP 与全站均有分钟、每日、队列、字节和磁盘额度；
- Cloudflare 仅提供 DNS，视频流量直连源站。
