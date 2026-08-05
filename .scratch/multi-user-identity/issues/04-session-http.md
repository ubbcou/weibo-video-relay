# 接入浏览器会话接口

Status: ready-for-human

## Scope

- 在 API 进程启动时创建并复用 Redis 身份模块，不在路由中直接访问 Redis 键。
- 实现 `POST /api/sessions`、`GET /api/session` 和 `DELETE /api/session`。
- `POST /api/sessions` 使用访问密钥建立会话，设置 `__Host-wb_session` HttpOnly Secure SameSite=Strict Cookie。
- 无效、已撤销或属于停用成员的访问密钥统一返回 `401 INVALID_CREDENTIAL`。
- 登录尝试同时执行来源 IP 和全局限制，且不把请求体、访问密钥、凭证 ID 或会话值写入日志。
- `GET /api/session` 只返回访客或成员摘要，不返回凭证及会话秘密。
- `DELETE /api/session` 删除当前会话并使 Cookie 过期。
- `POST` 和 `DELETE` 校验同源 `Origin`。
- 添加路由级接口验收测试。

## Dependencies

- `02-redis-identity-repository`

## Acceptance Criteria

- 有效凭证能够建立会话，后续请求可查询成员摘要并正常退出。
- 无效凭证、停用成员和已撤销凭证具有相同的外部错误响应。
- 超限登录尝试被拒绝，但不会影响已有会话。
- 缺少或伪造 `Origin` 的会话写操作被拒绝。
- 访客请求和现有 API 行为保持兼容。
- 测试日志及响应中不存在访问密钥、凭证摘要或会话值。

## Comments

- 不在 JavaScript 持久化访问密钥或会话秘密。
- 本任务不修改额度、任务所有权或 Web 界面。
- 已实现三个会话接口、同源校验、统一认证失败响应和来源 IP/全局双重限流。
- 生产入口复用现有 Redis 创建身份仓储与原子登录尝试限制器。
- `session-http.test.ts` 的 4 个路由场景通过；真实 Redis 身份验收的 6 个场景通过。
- 全量 20 个测试文件、77 项测试，以及格式、类型、构建、Compose 和秘密扫描通过。
- 会话撤销接口已移除无生产消费者的时间参数。
- 后续回归扩展后，全量 21 个单元测试文件、81 项测试，以及格式、类型、构建、Compose 和秘密扫描通过。
