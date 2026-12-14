# FastGPT OAuth 2.0 登录架构设计（CLI 优先 + 生态扩展预留）

## 1. 目标与核心原则

在现有双令牌轮换会话底座（`15m AT + 7d/30d 轮换 RT`、`x-fastgpt-session-transport: header`、`SessionDeviceInfo`）之上，补齐标准 OAuth 2.0 授权协议层：

- **默认优先 OAuth**：`fastgpt login` 优先通过浏览器 OAuth 登录，一次覆盖密码+2FA、验证码、微信/企微与企业 SSO；完整保留 `--username --password-stdin`、`--api-key-stdin` 与 `--token-stdin`。
- **零重复令牌引擎**：OAuth 换票直接签发独立设备双令牌 Session，与浏览器会话隔离，CLI 零续约改造成本。
- **双模式覆盖全终端**：桌面本机默认 RFC 8252 Loopback + RFC 7636 PKCE (`S256`)；SSH / 容器 / 无 GUI 环境或 `--device` 自动切换 RFC 8628 Device Code Flow。
- **整账号平级权限**：一期默认且仅授予 `account:full`（与密码登录平级），登录页不设团队下拉，CLI 登录后可按需 `switch-team`。
- **单会话默认退出**：`POST /api/support/user/account/session/logout` 新增可选 `{ scope?: 'current' | 'all' }`，默认 `'current'` 仅撤销当前设备会话（浏览器与 CLI 互不踢出）；`scope: 'all'` 或禁用会撤销全部设备。用户主动改密时撤销其他设备，并为当前设备换签。

## 2. 生态扩展预留（一期仅注册 `fastgpt-cli`）

| 扩展缝 | 一期实现 | 未来生态接入（IDE / Desktop / MCP / 三方应用） |
| --- | --- | --- |
| `OAuthClientRegistry` 端口 | `BuiltInOAuthClientRegistry` 仅注册 `fastgpt-cli` | 接入动态/数据库注册表实现 `findById`，授权核心服务零改动 |
| 回调策略 | `loopback`（仅 `127.0.0.1` / `[::1]` + 动态端口 + 白名单路径） | 后续接入自定义协议（`vscode://`、`fastgpt://`）或三方 HTTPS 时按需扩展 |
| 全链路 `scope` | 默认并 fail-closed 校验为 `['account:full']`，透传至 AuthCode/DeviceGrant/Session | 新增细粒度 Scope 并在 `authCert` 校验 `session.oauth?.scopes` |
| `SessionData.oauth` | 持久化 `{ clientId, source, scopes }` | 直接支撑「已授权应用/设备管理」与按 `clientId` 批量吊销 |
| RFC 8414 发现端点 | 唯一标准发现 `GET /.well-known/oauth-authorization-server`（平铺 JSON，子路径支持 `/.well-known/oauth-authorization-server/<subRoute>` 307 重定向） | CLI 与生态/MCP 客户端均按标准发现端点，无需硬编码路径 |
| 双面清晰解耦 | **对外协议面** `/api/oauth/{wellKnown,device/code,token}` 严格按 RFC 6749 / 8414 / 8628（支持 form-urlencoded 与 JSON、平铺响应、标准 HTTP 400 错误码、支持 `refresh_token`）；**对内 BFF 面** `/api/support/user/account/session/oauth/*` 归位 Session 控制面 | 第三方标准 OAuth 2.0 客户端零适配直连，浏览器授权确认零自造凭据 |

## 3. 安全边界与关键不变量

1. **零明文落 Redis**：Redis 仅以 `sha256(code)` / `sha256(deviceCode)` / `sha256(userCode)` 作为键，且全部 Lua 脚本严格单键操作（兼容 Redis Cluster）。
2. **原子单次消费**：`authorization_code`（60s TTL）与已批准 `device_code`（600s TTL）均通过单键 Lua 原子消费，并发双换票最多成功一次。
3. **强制 PKCE S256 & 严格回环校验**：拒绝 `plain` 与空 `code_challenge`，恒时比对 `S256` 摘要；回环模式拒绝 `localhost`（防 DNS 重绑定）、特权端口、query/hash 与外部域名。
4. **通道隔离与主会话证明**：浏览器授权批准路由归位 `/api/support/user/account/session/oauth/{authorize,device}/approve`，单步校验浏览器同源 `fastgpt_token` 与窄路径 `HttpOnly` `fastgpt_refresh_token` 归属同一活跃且非 OAuth 派生（`!session.oauth`）的主会话，阻断仅持 15m Access Token 升权签发 30d 会话及 OAuth 客户端横向自签；`/api/oauth/token` 拒绝浏览器 `Cookie` / `Origin`，设置 `Cache-Control: no-store` / `Pragma: no-cache`，绝不下发 `Set-Cookie`；`grant_type=refresh_token` 强绑定 `session.oauth.clientId === client_id`。
5. **窗口期账号复核**：批准与换票两阶段均在 `withUserLock` 内复核 `MongoUser` / `MongoTeamMember` / `MongoTeam` 与 `assertUserCanLogin`。

### 改密后会话失效

普通 AT 请求沿用 Redis 校验。即使 Mongo 改密已提交、Redis 撤销失败，旧 AT 也只能用到本次到期。RT 续期、团队切换和 OAuth 批准时，若会话凭证时间早于 Mongo 的 `passwordUpdateTime`，拒绝换签。OAuth 兑换时同样检查授权码签发时间或设备码批准时间。

主仓和 Pro 在用户锁内先复核会话，再创建团队成员或写入登录偏好，最后用同一会话快照换签。普通改密事务也会核对一次性授权签发时间，拒绝上次改密前发出的授权。

会话默认使用 `createdAt`。只有改密成功后保留的设备用本次事务的 `passwordUpdateTime` 写入 `passwordVerifiedAt`，不延长原会话绝对寿命。滚动升级期间旧实例尚无此检查，全部实例升级后才完全生效。旧版本改密后保留的会话缺少该字段，续期时可能需要重新登录。

## 4. 关键验证场景

- 浏览器未登录直接打开 `/oauth/authorize?...` → 静默跳 `/login?lastRoute=...` → 登录后不被工作流本地草稿劫持，直接回到授权确认页 → 点击「同意授权」自动回跳本机 CLI 完成登录。
- SSH / 无浏览器终端执行 `fastgpt login --device` → 打开 `/oauth/device`（带 `?user_code=` 自动大号蓝字填充；无参数手输满 8 位自动校验客户端信息）→ 点击「同意授权」→ 终端轮询拿到双令牌并持久化到 Keychain。
- 执行 `fastgpt logout` 仅撤销 CLI 会话，浏览器会话保持在线；执行 `fastgpt logout --all` 撤销账号全部设备会话。
