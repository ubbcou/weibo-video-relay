# 接入请求身份与成员额度

Status: ready-for-agent

## Scope

- 在 Fastify 请求生命周期中只解析一次身份，并将 `RequestIdentity` 提供给后续处理器。
- 预览和下载额度使用 `usageSubject` 计数，并根据 `quotaProfileId` 解析限制。
- `visitor` 档案保持当前默认额度，`member` 档案映射当前特权额度。
- 双轨期间继续支持 `PRIVILEGED_IPS`，但已登录成员始终使用成员主体计数。
- 保持全局队列、字节、磁盘压力和存储限制不变。
- 添加成员跨 IP、同成员多设备、不同成员隔离和访客兼容测试。

## Dependencies

- `04-session-http`

## Acceptance Criteria

- 同一成员在不同 IP 和不同会话中共享同一组额度计数。
- 不同成员的额度计数彼此隔离。
- 成员 IP 变化不重置额度，也不回退为访客计数。
- 未登录访客继续按规范化 IP 计数。
- `PRIVILEGED_IPS` 在双轨期仍按原方式生效。
- 身份不会绕过任何全局安全限制。

## Comments

- 首期保留 `PRIVILEGED_IPS` 双轨回退。
- 本任务不迁移任务所有权格式。
