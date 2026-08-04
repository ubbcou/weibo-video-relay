# 实现 Redis 身份仓储

Status: ready-for-agent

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
