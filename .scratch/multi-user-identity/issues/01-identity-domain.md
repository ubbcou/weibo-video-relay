# 建立身份领域模型与模块接口

Status: ready-for-agent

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
