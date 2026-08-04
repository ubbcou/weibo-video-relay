# 实现身份运维命令

Status: ready-for-agent

## Scope

- 增加成员创建、列表、停用和启用命令。
- 增加凭证签发和撤销命令。
- 增加按成员撤销全部会话命令。
- 确保完整访问密钥只在签发时展示一次。
- 增加不包含秘密的结构化审计事件。

## Dependencies

- `02-redis-identity-repository`

## Comments

- 不增加公网管理接口。
