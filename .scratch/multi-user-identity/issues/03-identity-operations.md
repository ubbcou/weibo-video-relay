# 实现身份运维命令

Status: ready-for-human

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
- 已实现成员、凭证和会话生命周期运维模块及可测试 CLI。
- CLI 仅在凭证签发时展示完整访问密钥，列表和后续操作不输出密钥摘要。
- `identity-administration.test.ts` 的 3 个场景通过。
- 成员停用和凭证撤销已下沉为仓储级原子操作。
- 应用镜像安装 `/usr/local/bin/wb-identity`，CI 会在容器内执行 smoke test。
