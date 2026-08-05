# 身份运维与恢复运行手册

本文面向受信任的运维人员，覆盖邀请制成员、凭证和会话的日常操作，以及 Redis AOF 备份恢复后的身份核验。实际生产恢复、停机窗口和变更审批在
`09-dual-track-production-rollout` 中执行。

## 1. 运维边界

- `wb-identity` 只能从云厂商控制台、受控私网或服务器本地终端执行，不开放公网 HTTP 管理接口。
- 只在正在运行的 API 容器内执行命令；创建、撤销、停用和会话撤销都不需要重建镜像或重启容器。
- 操作前关闭终端录屏、命令回显和共享会话。不要使用 `set -x`，不要把命令输出交给 `tee`、CI 或聊天工具。
- 访问密钥只在签发时展示一次。项目无法再次显示同一密钥；遗失后必须撤销旧凭证并签发新凭证。
- 成员 ID 和凭证 ID 用于运维定位，但不应进入公开日志或发布记录。访问密钥、会话 Cookie 和秘密摘要永远不得记录。

在生产 checkout 中定义当前终端使用的受控命令入口：

```bash
cd /opt/wb-ifnet/app

identity() {
  sudo docker compose \
    --project-name wb-ifnet \
    --env-file /etc/wb-release-agent/production.env \
    -f compose.yaml \
    -f compose.host-production.yaml \
    exec -T api wb-identity "$@"
}

identity --help
```

独立 TLS Compose 环境把 `compose.host-production.yaml` 替换为 `compose.production.yaml`。终端结束后函数自动消失。

## 2. 邀请成员与签发设备凭证

首次邀请成员时使用一个原子命令同时创建成员和第一份设备凭证：

```bash
set +o history
identity member invite --name '<display-name>' --device '<device-name>'
set -o history
```

输出中的成员 ID 和 `accessKey` 需要立即通过已约定的端到端加密通道交付并保存。成员与首个凭证会原子写入 Redis；如果命令失败，不会留下只有成员、没有凭证的半成品记录。显示名称不是登录名，也不要求唯一。

为同一成员增加其他设备时单独签发凭证：

```bash
set +o history
identity credential issue <member-id> --label '<device-name>'
set -o history
```

`member invite` 和 `credential issue` 的 `accessKey` 都只显示一次。不要复制到普通剪贴板历史、工单、邮件草稿或文本文件。交付完成后清屏，并用不含秘密的列表确认记录：

```bash
identity credential list <member-id>
```

列表只应出现凭证 ID、设备标签、状态和时间，不得出现 `accessKey` 或 `secretDigest`。成员在 Web 页面的“个人额度”入口提交访问密钥；成功后浏览器只保留 HttpOnly 会话 Cookie。

## 3. 设备丢失与凭证撤销

先根据成员和设备标签定位凭证，再撤销该设备：

```bash
identity credential list <member-id>
identity credential revoke <credential-id>
identity credential list <member-id>
```

完成标准：

- 目标凭证状态为 `revoked`；
- 该凭证建立的现有会话立即失效；
- 其他设备凭证和会话保持有效；
- 被撤销凭证不可恢复，只能签发新凭证。

如果无法确认丢失设备对应哪个凭证，先撤销该成员全部会话，再逐一撤销无法确认安全性的凭证：

```bash
identity session revoke-all <member-id>
identity credential list <member-id>
identity credential revoke <credential-id>
```

`session revoke-all` 只删除当前会话；仍为 `active` 的凭证之后可以重新建立会话。

## 4. 成员停用、恢复与会话撤销

成员离职、访问范围存在争议或需要立即冻结时：

```bash
identity member suspend <member-id>
identity member list
```

停用会删除该成员全部会话，并阻止其所有凭证建立新会话。浏览器下一次检查身份时只会得到访客状态，不会获知停用原因。

确认可以恢复后：

```bash
identity member activate <member-id>
identity member list
```

恢复边界：激活不会恢复已删除的会话；此前未撤销的凭证可以重新建立会话，已撤销凭证仍然无效。如果成员不应继续使用旧设备，应先撤销对应凭证，再激活成员。

仅需要强制所有设备重新登录时使用：

```bash
identity session revoke-all <member-id>
```

## 5. API、容器与 Redis 重启检查

操作前准备一个有效成员浏览器会话，并记录不含秘密的成员显示名称和状态。不要导出 Cookie。逐个重启服务，每一步等待 readiness：

```bash
sudo docker compose \
  --project-name wb-ifnet \
  --env-file /etc/wb-release-agent/production.env \
  -f compose.yaml \
  -f compose.host-production.yaml \
  restart api

curl -fsS https://wb.ifnet.top/api/health/ready
```

随后以相同步骤重启 `redis`。每一步必须确认：

- `/api/health/ready` 返回 200，Redis、Worker、downloads 和 disk 均为 `ok`；
- 原有效浏览器会话仍显示相同成员，网络地址变化不影响会话；
- 已撤销凭证仍不能登录；
- 已停用成员仍不能登录；
- `identity member list` 和 `identity credential list <member-id>` 与重启前一致。

任何状态不一致都停止发布，不通过重新签发凭证掩盖恢复缺陷。

## 6. 身份备份验收

生产备份会停止外部写入，执行 Redis `SAVE`，归档 Redis AOF/RDB 与 downloads，并生成脱敏身份计数：

```bash
sudo BACKUP_ROOT=/var/backups/wb-ifnet ./scripts/backup-production.sh

latest_backup=$(find /var/backups/wb-ifnet -mindepth 1 -maxdepth 1 -type d | sort | tail -n 1)
sudo sha256sum -c "$latest_backup/SHA256SUMS"
sudo cat "$latest_backup/identity-record-counts.txt"
```

计数文件只允许包含以下字段：

```text
schema=identity:v1
members=<count>
credentials=<count>
sessions=<count>
```

成员和凭证计数必须与备份前的运维清单相符；有效会话存在时 `sessions` 应大于零。计数文件、Redis 归档和 downloads 归档都必须通过 `SHA256SUMS`。不要对 AOF、RDB 或压缩包执行 `strings`、`grep` 或直接打印内容。

## 7. 身份恢复检查

完整卷恢复命令见 [生产部署文档](./production-deployment.md#7-状态备份与恢复)。Redis 与 downloads 必须恢复同一时间点，不能只恢复身份键或单个文件。

恢复完成后按顺序执行：

```bash
curl -fsS https://wb.ifnet.top/api/health/ready
identity member list
identity credential list <member-id>
```

根据备份前记录验证：

1. 成员数量、显示名称以及 `active`/`suspended` 状态一致；
2. 凭证数量、设备标签以及 `active`/`revoked` 状态一致；
3. 备份时有效且未过期的浏览器会话仍可解析为同一成员；
4. 已撤销凭证和已停用成员仍返回统一登录失败；
5. readiness 返回 200，日志没有持续的 Redis、身份仓储或恢复错误。

生产恢复演练必须在受控停机窗口执行，并把版本、备份目录、计数、readiness 和结论写入发布记录。不得记录访问密钥、Cookie、凭证 ID、会话摘要或 Redis 键名。

## 8. 秘密泄漏检查清单

每次身份操作、备份或恢复后确认：

- Shell 历史、终端录屏、工单和发布记录不含 `wbk_` 开头的值；
- API、Worker、Redis 和 edge 日志不含访问密钥、`__Host-wb_session=`、`secretDigest` 或凭证 ID；
- `identity-record-counts.txt` 只有 schema 和三个十进制计数；
- `.env.production`、Cloudflare Token 和备份密钥仍只存在于各自加密存储；
- 未把 Redis AOF/RDB、备份归档或身份命令原始输出上传到 CI 制品；
- 仓库继续通过 `pnpm secrets:scan`。

如果发现秘密进入日志或共享记录，先限制记录访问并保全审计证据，然后撤销对应凭证或全部成员会话；不要尝试编辑原记录后继续沿用已泄漏的访问密钥。
