# 迁移任务所有权 V2

Status: ready-for-agent

## Scope

- 新任务写入 `authorizationVersion: 2` 和稳定的 `ownerSubject`。
- 任务创建、排队、复用、完成、过期、取消和文件生命周期统一保留 V2 所有者。
- 查询、取消和下载同时校验任务秘密与当前请求的 `taskOwner`。
- 继续读取旧 IP 所有权任务记录，但所有新写入只使用 V2。
- 添加成员跨 IP、成员间隔离、访客 IP 隔离和旧任务兼容测试。

## Dependencies

- `05-request-identity-and-usage`

## Acceptance Criteria

- 成员更换 IP 后仍可查询、取消和下载自己的任务。
- 其他成员即使获得任务 URL 和任务秘密也无法访问该任务。
- 访客更换 IP 后继续保持现有拒绝行为。
- 旧任务夹具仍按原 IP 授权规则读取。
- 队列恢复、任务复用、过期记录和文件生命周期测试同时覆盖 V1 与 V2。

## Comments

- 旧格式兼容必须保留到最长任务及制品保留期结束。
- 本任务不删除旧 IP 授权代码。
