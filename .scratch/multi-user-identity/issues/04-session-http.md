# 接入浏览器会话接口

Status: ready-for-agent

## Scope

- 实现 `POST /api/sessions`、`GET /api/session` 和 `DELETE /api/session`。
- 设置 `__Host-wb_session` HttpOnly Secure SameSite=Strict Cookie。
- 对建立会话进行来源 IP 和全局尝试限制。
- 对会话写操作校验同源 `Origin`。
- 添加接口验收测试。

## Dependencies

- `02-redis-identity-repository`

## Comments

- 不在 JavaScript 持久化访问密钥或会话秘密。
