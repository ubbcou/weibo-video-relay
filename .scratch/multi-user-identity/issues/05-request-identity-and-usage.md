# 接入请求身份与成员额度

Status: ready-for-human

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
- 已在 Fastify `onRequest` 生命周期解析并缓存一次 `RequestIdentity`，会话查询、预览和下载路由复用该结果。
- 预览与下载记账改用稳定 `usageSubject`；成员 `member` 档案使用现有特权额度，访客继续支持默认额度与 `PRIVILEGED_IPS` 双轨特权额度。
- 访客主体由规范化 IP 的稳定 HMAC 派生，持久化的用量和任务记录不再包含明文 IP；记账内部统一使用 `subject` 领域命名。
- 访客主体使用独立的 `VISITOR_SUBJECT_SECRET`，不复用可轮换的预览凭证密钥，避免密钥轮换重置额度或使现有访客任务失去所有权。
- 任务创建仍保留原 `clientIp` 授权字段，本任务未提前迁移 Task 06 的所有权格式。
- 验收覆盖同一成员跨 IP/多会话共享、不同成员隔离、访客 IP 隔离、特权 IP 兼容，并确认整份额度验收测试 12 项通过。
- 格式检查、全仓类型检查、21 个单元测试文件（81 项）、全仓构建、额度验收测试与秘密扫描均通过。
