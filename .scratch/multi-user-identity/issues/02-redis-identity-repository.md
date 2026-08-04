# 实现 Redis 身份仓储

Status: ready-for-human

## Scope

- 使用 `identity:v1:` 版本前缀持久化成员、凭证和会话。
- 为成员凭证和成员会话建立索引。
- 使用 TTL 和 `expiresAt` 双重校验会话有效期。
- 对多键变更使用事务或 Lua 保证原子性。
- 添加 Redis 仓储验收测试。

## Dependencies

- `01-identity-domain`

## Comments

- 复用现有 Redis，不引入新数据库。
- 已使用真实 Redis 7.4 验证成员/凭证索引、会话 TTL、原子创建和删除。
- `identity-repository.acceptance.test.ts` 的 5 个场景覆盖原子状态变更、索引 TTL 和批量撤销。
