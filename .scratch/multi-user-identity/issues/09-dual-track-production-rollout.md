# 执行签名双轨生产发布

Status: ready-for-human

## Scope

- 合并并签名发布同时支持成员会话和 `PRIVILEGED_IPS` 的版本。
- 使用 `wb-identity` 创建首名成员，并为每台设备分别签发凭证。
- 验证 Wi-Fi 与移动网络切换、凭证撤销、成员停用、部署和人工回滚。
- 执行生产 Redis 备份恢复演练并记录验收证据。
- 至少连续发布两个都支持成员身份的签名版本。

## Dependencies

- `06-task-ownership-v2`
- `07-web-session-experience`
- `08-identity-operations-and-recovery`

## Acceptance Criteria

- 签名发布由服务器主动拉取、验证并部署，外部系统不通过 SSH 推送代码。
- 成员更换公网 IPv4 后额度和任务访问保持不变。
- 凭证撤销与成员停用立即影响现有会话。
- 发布和人工回滚后 HTTPS readiness 均返回 200。
- `current` 和 `previous` 两个回滚候选都能读取现有身份数据并处理成员会话。
- 生产证据中不存在访问密钥或会话秘密。

## Comments

- 本任务包含生产变更，执行每次发布、回滚和恢复演练前需人工审批。
- 本阶段不得清空 `PRIVILEGED_IPS`。
