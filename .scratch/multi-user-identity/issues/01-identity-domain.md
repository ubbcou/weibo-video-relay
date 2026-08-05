# 建立身份领域模型与模块接口

Status: ready-for-human

## Scope

- 定义成员、访问密钥凭证、会话和请求身份类型。
- 定义小型 `IdentityModule` 接口。
- 实现密钥格式、秘密摘要和常量时间比较。
- 提供内存仓储适配器。
- 测试成员停用、凭证撤销、会话过期和多凭证行为。

## Dependencies

无。

## Comments

- 业务代码不应直接依赖 Redis 键结构。
- 不在本任务中接入 Fastify 请求。
- 已实现身份模型、访问密钥、会话模块和内存仓储。
- `identity-module.test.ts` 的 5 个场景通过。
- `pnpm --filter @ifnet/api typecheck` 与 `git diff --check` 通过。
- 无效凭证路径统一执行一次凭证查询、一次摘要比较和一次成员查询，避免通过处理形状区分格式错误、未知、撤销或停用状态。
- 请求身份不再暴露无生产消费者的会话摘要字段。
- 新增一个无效凭证处理形状场景后，`identity-module.test.ts` 共 6 个场景通过。
