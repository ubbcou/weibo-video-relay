# 多用户身份模块规划

## 目标结果

受邀成员拥有稳定额度，并且在 IPv4、设备或网络发生变化后仍能访问自己的下载任务。未登录访客继续直接使用服务，并保持现有的 IP 维度行为。

首个生产版本支持独立管理成员、一名成员拥有多个凭证、可撤销浏览器会话、多设备共享成员额度，以及未登录访客访问。首期不提供公开注册、密码、邮件找回、公开管理界面或社交登录。

## 领域模型

```text
成员 1 ── * 凭证
成员 1 ── * 会话
成员 * ── 1 额度档案
用量主体 1 ── * 下载任务

用量主体 = 成员 ID | 访客网络地址 HMAC
```

### 成员

```ts
interface Member {
  id: string;
  displayName: string;
  quotaProfileId: string;
  status: 'active' | 'suspended';
  createdAt: number;
  updatedAt: number;
}
```

显示名称不是认证标识，不要求唯一。已停用成员不能创建新会话，已有会话在下次解析时立即失效。

### 凭证

```ts
interface AccessKeyCredential {
  id: string;
  memberId: string;
  label: string;
  secretDigest: string;
  status: 'active' | 'revoked';
  createdAt: number;
  lastUsedAt?: number;
  revokedAt?: number;
}
```

访问密钥包含非敏感的凭证 ID，以及至少 256 位的随机秘密。Redis 只保存秘密摘要，完整密钥仅在签发时展示一次。通常每台设备使用独立凭证，以便在设备丢失时单独撤销。

### 会话

```ts
interface MemberSession {
  idDigest: string;
  memberId: string;
  credentialId: string;
  createdAt: number;
  expiresAt: number;
}
```

浏览器持有随机会话秘密，Redis 只保存其摘要。会话固定有效 30 天，可单独撤销，也可按成员全部撤销。每次建立会话都必须轮换浏览器 Cookie。

### 请求身份

```ts
type RequestIdentity =
  | {
      kind: 'visitor';
      usageSubject: string;
      taskOwner: string;
      quotaProfileId: 'visitor';
      clientIp: string;
    }
  | {
      kind: 'member';
      memberId: string;
      displayName: string;
      usageSubject: string;
      taskOwner: string;
      quotaProfileId: string;
      clientIp: string;
    };
```

访客的 `usageSubject` 和 `taskOwner` 由规范化网络地址经过服务端秘密 HMAC 后派生；成员则由不可变成员 ID 派生。访客 HMAC 使用独立且长期稳定的 `VISITOR_SUBJECT_SECRET`，不得复用会常规轮换的预览凭证密钥。原始 IP 只存在于当前请求身份中，用于滥用控制和隐私保护后的可观测性，不写入用量或任务持久化记录。

## 模块接缝

调用方只使用一个深身份模块。凭证解析、常量时间校验、Redis 布局、Cookie 构造、成员停用、会话过期和访客主体派生都隐藏在其实现内部。

```ts
interface IdentityModule {
  resolveRequest(input: {
    clientIp: string;
    cookieHeader?: string;
    now: number;
  }): Promise<RequestIdentity>;

  createSession(input: {
    accessKey: string;
    clientIp: string;
    now: number;
  }): Promise<SessionResult>;

  revokeSession(input: { cookieHeader?: string }): Promise<void>;
}
```

应用层对每次请求只解析一次身份。预览保护、下载记账和任务授权接收解析后的用量主体，不自行解释 Cookie 或凭证。

只在确有多个适配器时引入内部接缝：

- `IdentityRepository`：测试使用内存适配器，生产使用 Redis 适配器。
- `CredentialVerifier`：首期使用访问密钥适配器，未来可增加 Passkey 适配器。
- `SessionCookie`：生产使用 Secure Cookie 适配器，测试使用测试适配器。

## HTTP 接口

### 建立会话

```http
POST /api/sessions
Content-Type: application/json

{"accessKey":"..."}
```

成功时返回成员摘要并设置：

```text
__Host-wb_session=<随机秘密>; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=2592000
```

无效、已撤销或属于停用成员的凭证统一返回 `401 INVALID_CREDENTIAL`。尝试次数同时按来源 IP 和全局限制。访问密钥、请求体、会话值和凭证 ID 不得写入应用日志。

### 查询当前身份

```http
GET /api/session
```

访客收到 `{ "kind": "visitor" }`。成员只收到成员 ID、显示名称和额度档案，不返回凭证或会话秘密。

### 结束当前会话

```http
DELETE /api/session
```

服务端删除会话记录并使 Cookie 过期。除 `SameSite=Strict` 外，会话写操作还必须校验同源 `Origin`。

## 运维接口

成员生命周期不暴露在公网 HTTP 监听器上。root 控制的 `wb-identity` 命令通过生产 API 容器或其 Redis 网络执行：

```bash
sudo docker exec wb-ifnet-api-1 wb-identity <命令参数>
```

```text
wb-identity member invite --name <显示名称> --device <设备名称>
wb-identity member create --name <显示名称> --profile member
wb-identity member list
wb-identity member suspend <成员 ID>
wb-identity member activate <成员 ID>
wb-identity credential issue <成员 ID> --label <设备名称>
wb-identity credential revoke <凭证 ID>
wb-identity session revoke-all <成员 ID>
```

签发凭证时只展示一次完整访问密钥。因为系统根本不保存原始秘密，该命令必须拒绝任何“再次显示密钥”的请求。所有变更记录结构化审计事件，但不记录凭证或会话值。

## 持久化

身份记录使用现有 Redis AOF 卷；当前生产已启用 `appendonly yes`、`appendfsync everysec` 并纳入备份流程。所有键使用版本前缀，例如 `identity:v1:`。

必要索引包括：

```text
identity:v1:member:<成员 ID>
identity:v1:credential:<凭证 ID>
identity:v1:member-credentials:<成员 ID>
identity:v1:session:<会话 ID 摘要>
identity:v1:member-sessions:<成员 ID>
```

凭证签发、凭证撤销、成员停用和会话撤销涉及多个键时，必须通过 Redis 事务或 Lua 脚本保证原子性。会话过期同时依赖 Redis TTL 和 `expiresAt` 校验。

仓储接缝防止 Redis 键结构泄漏到请求处理器。以后迁移到其他持久化存储时，仅更换适配器，不修改额度或下载调用方。

## 额度集成

额度策略不再按 IP 判断，而是根据额度档案解析；实际计数使用稳定用量主体：

```ts
interface QuotaPolicy {
  resolve(profileId: string): {
    preview: PreviewRateLimits;
    download: DownloadRateLimits;
  };
}
```

首期额度档案仍由配置提供：

- `visitor`：现有默认解析和下载额度。
- `member`：现有特权解析和下载额度。

同一成员的所有会话共享一组计数，不同成员互相独立。全局队列、全局字节、磁盘压力和存储限制继续共享，成员身份不能绕过这些安全限制。

## 任务所有权迁移

旧任务格式直接绑定 `clientIp`；当前版本的新任务记录只使用带版本的所有者主体：

```ts
interface TaskOwnershipV2 {
  authorizationVersion: 2;
  ownerSubject: string;
}
```

任务访问必须同时具备现有的任务秘密，以及与当前请求相符的 `taskOwner`。因此，成员更换网络后仍可访问任务，但其他已登录成员不能访问该任务。

发布切换后只接受 V2 所有权：

1. 所有新任务及复用、过期、取消记录只写入 V2 所有权。
2. 缺少 `authorizationVersion: 2` 或 `ownerSubject` 的旧记录统一失效，不回退到 IP 授权。
3. 遗留 BullMQ 任务和文件记录仍会被生命周期清理安全释放，但不会生成可访问的授权状态。

## Web 体验

现有访客流程保持不变。新增一个轻量身份入口：

- 未登录时显示“个人额度”。
- 输入访问密钥，但 JavaScript 不持久化密钥。
- 登录后显示当前成员名称和“退出”。
- 会话过期或成员被停用时给出明确提示。

浏览器只依赖 HttpOnly 会话 Cookie。访问密钥、任务秘密和会话值不得写入 localStorage、IndexedDB、URL、分析数据或错误报告。

## 安全不变量

1. 退役 IP 回退后，网络地址本身绝不能建立成员身份。
2. 凭证秘密和会话秘密至少包含 256 位随机性。
3. 持久化层只保存凭证和会话秘密的摘要。
4. 秘密比较必须使用常量时间算法。
5. 停用成员后，其全部会话在身份解析时立即失效。
6. 撤销一个凭证会阻止它创建新会话，并使该凭证建立的会话立即失效，但不能连带撤销其他设备凭证。
7. 全部会话撤销无需重启容器即可生效。
8. 会话 Cookie 使用 `__Host-` 前缀，前端 JavaScript 无法读取。
9. 认证失败不能泄漏成员或凭证是否存在。
10. 日志仅在运维确有必要时记录成员 ID，绝不记录访问密钥、凭证 ID 或会话值。
11. 访客继续采用现有的可信代理和规范化 IP 行为。
12. 成员身份不能绕过全局容量或磁盘安全限制。

## 交付增量

### 增量一：身份基础

- 增加身份契约、内存仓储、Redis 仓储和访问密钥校验。
- 增加会话创建、解析、撤销及 Secure Cookie 处理。
- 增加管理成员和凭证生命周期的运维命令。
- 首先保持模块不接入生产请求处理。

验证：

- 单元测试覆盖密钥解析、常量时间摘要校验、过期、停用和撤销。
- Redis 适配器测试覆盖索引、TTL 和原子变更。
- 使用签发的测试凭证执行秘密扫描。

### 增量二：请求集成

- 在 Fastify 请求生命周期内只解析一次请求身份。
- 增加会话 HTTP 路由和登录尝试保护。
- 将解析和下载额度输入从 `clientIp` 改为用量主体加额度档案。
- 保留基于 IP 的访客行为。

验证：

- 两名成员的额度彼此独立。
- 同一成员的两台设备共享额度。
- 成员更换 IP 后额度不变。
- 无效会话按访客处理。
- 原有访客验收测试保持不变。

### 增量三：任务所有权 V2

- 在排队、复用、完成、过期和取消任务记录中写入稳定所有者主体。
- 通过任务秘密加任务所有者授权任务查询、取消和下载。
- 只读取 V2 所有权；旧 IP 所有权记录发布后直接失效。
- 安全清理遗留队列任务及文件，不为其生成授权记录。

验证：

- 成员可以在下载过程中更换 IP。
- 其他成员即使持有任务 URL 也会被拒绝。
- 访客更换 IP 后继续保持现有拒绝行为。
- 旧任务夹具无法访问，但生命周期清理不会阻断启动。
- 恢复与文件生命周期测试只保留 V2 授权路径，并覆盖遗留记录清理。

### 增量四：Web 与运维

- 增加登录/会话界面和成员额度状态。
- 编写凭证签发、设备丢失、成员停用和会话撤销运行手册。
- 扩展生产备份验收，确认身份记录被包含且可以恢复。

验证：

- Playwright 覆盖登录、刷新后保持、退出、会话过期和网络地址变化。
- 浏览器存储中不存在身份秘密。
- 成员变更和容器重启后，生产 readiness 仍为 200。

### 增量五：签名双轨发布

- 发布同时支持成员会话和 `PRIVILEGED_IPS` 回退的版本。
- 创建首名成员，并为每台设备分别签发凭证。
- 演练 Wi-Fi 切换手机网络、凭证撤销、成员停用、部署和回滚。
- 至少保持两个连续签名版本的双轨模式，确保 `current` 和 `previous` 都理解成员会话。

### 增量六：退役 IP 特权

- 只有两个回滚候选均支持成员身份后，才能清空 `PRIVILEGED_IPS`。
- 至少观察一个完整额度日切换周期，并确认遗留任务和制品已完成安全清理。
- 在后续版本删除 IP 特权解析器和旧配置，但继续保留基于 IP 的访客身份。

## 生产验收标准

只有取得以下生产证据后，身份模块迭代才算完成：

- 新增或撤销成员凭证不需要重新构建镜像或重启容器。
- 成员 IPv4 变化不会改变额度或导致任务失效。
- 不同成员不能访问彼此的任务。
- 停用成员后，其活跃会话立即失效。
- 访客额度和任务授权继续按 IP 隔离。
- 身份数据能够经历 API 重启及 Redis 备份恢复演练。
- 日志、Git 历史、浏览器存储和 CI 制品中均不存在凭证或会话值。
- 签名部署和人工回滚都能保留可用身份状态。
- 每次发布和回滚后 HTTPS readiness 均返回 200。
