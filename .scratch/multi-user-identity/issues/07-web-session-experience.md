# 完成成员会话 Web 体验

Status: ready-for-agent

## Scope

- 为未登录用户增加“个人额度”入口和访问密钥输入界面。
- 登录后展示当前成员名称、成员额度状态和退出操作。
- 会话过期、凭证撤销或成员停用后展示明确但不泄漏内部状态的提示。
- 浏览器仅依赖 HttpOnly Cookie，不持久化访问密钥。
- 添加登录、刷新保持、退出、会话失效和网络地址变化的浏览器 E2E。

## Dependencies

- `05-request-identity-and-usage`

## Acceptance Criteria

- 访问密钥只存在于当前提交请求中，不进入 URL、localStorage、sessionStorage 或 IndexedDB。
- 页面刷新和 IP 变化后，有效成员会话保持登录。
- 退出后 Cookie 失效，页面恢复访客状态。
- 会话失效后页面能够恢复，不出现无限重试或敏感错误信息。
- 原有访客页面流程和移动端体验保持可用。

## Comments

- 不提供公开注册、密码登录或公网成员管理界面。
