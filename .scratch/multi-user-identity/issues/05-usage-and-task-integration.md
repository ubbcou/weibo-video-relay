# 接入额度与任务所有权

Status: ready-for-agent

## Scope

- 每次请求只解析一次请求身份。
- 额度按用量主体计数并按额度档案解析限制。
- 新任务写入 V2 任务所有权。
- 保持旧 IP 任务记录读取兼容。
- 添加跨 IP、多成员和旧任务验收测试。

## Dependencies

- `04-session-http`

## Comments

- 首期保留 `PRIVILEGED_IPS` 双轨回退。
