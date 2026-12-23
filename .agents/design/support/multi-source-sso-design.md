# 外部身份标识从 `username` 前缀迁移至独立绑定表（`user_external_accounts`）设计

> 状态：已实现（聚焦「`username` prefix → 独立绑定表」单阶段改造，不涉及多源 SSO 与 SSO 服务形态变更）
>
> 关联文档：
> - [FastGPT 多数据库适配（MongoDB + OceanBase）与领域仓储重构设计](../common/dal/multi-db-repository-architecture.md)
> - [Mongo 索引同步策略](../common/mongo-index-sync-strategy.md)

## 1. 背景、目标与范围边界

### 1.1 现状问题

当前 FastGPT 的外部身份（第三方 OAuth、微信、企业微信、SSO）全部通过字符串前缀拼接写入 `users.username`（例如 `git-xxx`、`google-xxx`、`microsoft-xxx`、`wechat-xxx`、`wecom-xxx` 以及 SSO 的 `<prefix>-xxx`），并在登录、同步、密码策略与敏感操作核验中反复解析 `username` 前缀：

- **身份识别存在语义歧义**：例如 `wecom-` 既可能是 SaaS 企业微信 OAuth，也可能是自建企业微信 SSO（见 `packages/global/support/user/account/verification/utils.ts` 对 `wecom` 只能同时返回 `['oauth/sso', 'oauth/wecom']`）；任意带 `-` 的本地用户名在开启 SSO 时也可能被误分类为 SSO 账号。
- **登录与同步强耦合前缀**：`usernameLoginCore` 仅按 `users.username` 查找用户；`syncUser` 通过 `latestUserList[0].username.split('-')[0]` 推断前缀并用正则 `^${prefix}` 圈人，脆弱且存在前缀碰撞风险。
- **密码与核验策略耦合字符串规则**：`assertPasswordLoginUser` 硬编码 `user.username.startsWith('wecom-')`；`getUserPasswordAvailability`、`resolvePasswordChangeVerification` 与 `getAccountCancellationEligibility` 均靠 `resolveAccountKindByUsername` 推导来源。
- **阻碍后续演进**：未来 SSO 将合并入 Plugin 服务并支持多源接入，前置必须先将「平台账号主体（`users`）」与「外部认证身份」解耦。

### 1.2 本期目标

- 引入独立绑定表 `user_external_accounts`，严格按 `@fastgpt/dal/db/repos/` 多库领域仓储规范建模（Phase 1A 先落 MongoDB 实现，物理模型原生兼容 Phase 1B OceanBase）。
- 将所有外部认证（GitHub、Google、Microsoft、WeChat、WeCom、SSO）的登录查找、组织成员同步、密码可用性判定与改密/注销二次核验，从解析 `username` 前缀迁移为查询绑定表。
- 通过「双轨读 + Lazy Backfill + 幂等系统迁移任务」完成存量用户平滑过渡，零停机且不产生重复账号。
- 以单一可扩展字符串字段 `type` 标识外部认证源：内置非 SSO 保留类型为 `'wechat'` / `'github'` / `'google'` / `'microsoft'` / `'wecom-saas'`（SaaS 企业微信）；私有化 `sso-service` 在 `/login/oauth/getUserInfo` 与 `/user/list` 返回动态 `type`（优先 `SSO_EXTERNAL_ACCOUNT_TYPE` > `SSO_PROVIDER` > `SSO_SYNC_PROVIDER` > `'sso'`，如 `'wecom'` / `'feishu'` / `'dingtalk'` / `'ldap'` / `'oauth2'`），无需拆 `sourceId`。

### 1.3 明确非目标（本期不做）

- **不做多源 SSO**：不改动 `SystemInstanceConfig.auth.sso`、`proEnv.ssoUrl`、`/common/system/sso/config`、`getInitData` 与前端登录页多入口逻辑。
- **不涉及 SSO 服务形态改造**：`fastgpt-sso` 保持现状（后续合并入 Plugin 服务时再统一处理）。
- **不做跨源自动关联与手动绑定/解绑 UI**：不引入 `autoLinkBy` 与个人中心绑定管理页，本期保持 1:1 外部身份行为语义不变（但数据结构天然支持 1:N）。

---

## 2. 数据模型与 DAL 仓储设计

### 2.1 为什么采用独立绑定表

按[多数据库仓储架构](../common/dal/multi-db-repository-architecture.md)的**四信号拆表法则**（需进 `WHERE/ORDER BY` 反查、高频局部更新/CAS、数组无上限增长、跨行 `SUM/COUNT` 之一即拆表）：

- 外部身份的核心访问路径是按 `(type, externalId)` 反查 `userId`，且必须由数据库强制保证全局唯一性。
- OceanBase（MySQL 兼容模式）无法对 `JSON` 数组列上的多字段建立复合唯一索引与高效 `WHERE` 反查；独立绑定表可在 MongoDB 与 OceanBase 之间保持完全一致的表结构与索引语义，Phase 1B 零返工。

### 2.2 包结构与字段定义

落位 `@fastgpt/dal/db/repos/userAccount/`：

```text
packages/dal/db/repos/userAccount/
├── repo.type.ts           # 【公开】UserExternalAccount 类型、Zod Schema、Repository 契约与冲突错误
├── repo.ts                # 【公开】defineRepoToken('UserAccountRepository', { mongo })
├── mongo/
│   ├── schema.ts          # 【私有】defineMongoCollection('user_external_accounts') + fg_ 索引
│   └── repo.ts            # 【私有】MongoUserAccountRepository
└── oceanbase/             # 【Phase 1B 补齐】原生 utf8mb4_bin DDL + Kysely 实现
```

| 字段名 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `_id` | `EntityId`（24-hex） | 是 | 绑定记录主键 |
| `userId` | `EntityId`（24-hex） | 是 | 关联 `users._id` |
| `type` | `string`（1..64 字符） | 是 | 外部认证来源标识：内置非 SSO 保留值为 `'wecom-saas'` \| `'wechat'` \| `'github'` \| `'google'` \| `'microsoft'`；SSO 体系由 `sso-service` 或自定义 SSO 显式返回非空 `type`（支持 `'wecom'` / `'feishu'` / `'dingtalk'` / `'ldap'` / `'sso'` 等，FastGPT 侧不再对缺失 `type` 静默回退） |
| `externalId` | `string` | 是 | 外部源内的原始用户唯一 ID（不含平台前缀；如 GitHub `login`、Google `sub`、WeChat `openid`、WeCom `open_userid`、SSO 原始标识） |
| `rawUsername` | `string` | 否 | 兼容记录历史带前缀 `username`（如 `git-xxx` / SSO 原返回值），用于审计、展示与过渡期核对 |
| `boundAt` | `Date` | 是 | 绑定创建时间 |
| `lastLoginAt` | `Date` | 否 | 最近一次经该外部身份登录时间 |
| `updateTime` | `Date` | 是 | 最近更新时间 |

> **`users.username` 的过渡期定位**：继续保留唯一索引与原值（存量不变，新建外部用户仍按现有规则写入唯一 `username` 以兼容展示、管理端搜索和旧代码路径），但所有认证反查、同步圈人与安全策略判定以 `user_external_accounts` 为权威来源。

### 2.3 索引与双引擎约定

遵循 `AGENTS.md` 新增索引 `fg_<table_short>_<purpose>[_vN]` 命名规范：

| 索引名 | 键 / 列 | 选项 | 用途 |
| --- | --- | --- | --- |
| `fg_user_acct_identity_uq` | `(type, externalId)` | `unique: true` | 登录反查主路径 + 全局唯一性兜底 |
| `fg_user_acct_user_type_idx` | `(userId, type)` | 普通索引 | 按 `userId` / `userIds` 查绑定（密码策略、登录校验、`syncUser` 全源排重、改密/注销核验） |
| `fg_user_acct_type_user_idx` | `(type, userId)` | 普通索引 | 按 `type` 过滤 `listByUserIds({ userIds, type })` 及后续按外部源维度批量检索 |

OceanBase（Phase 1B）预留：`VARCHAR(24)` ID、`utf8mb4_bin` 排序规则（与 MongoDB 大小写敏感精确匹配一致）、`UNIQUE KEY fg_user_acct_identity_uq (type, external_id)`，唯一键冲突统一在仓储层映射为 `DbUniqueConflictError`。

### 2.4 仓储契约（`UserAccountRepository`）

所有方法显式接收 `tx?: DbSession`（唯一键冲突统一在仓储层映射为 `DbUniqueConflictError`）：

- `findByIdentity({ type, externalId, tx?, useReadReplica? })`
- `findByIdentities({ type, externalIds, tx?, useReadReplica? })`
- `listByUserId({ userId, type?, tx?, useReadReplica? })`
- `listByUserIds({ userIds, type?, tx?, useReadReplica? })`
- `bind({ data, tx? })`（同 `userId` 重复绑定幂等返回，跨 `userId` 冲突抛 `DbUniqueConflictError`）
- `bulkBind({ items, tx? })`（供同步建号与系统迁移任务分批幂等回填）
- `touchLastLogin({ type, externalId, userId, lastLoginAt?, tx? })`
- `deleteByUserId({ userId, tx? })`（用于账号注销匿名化等清理路径，释放 `(type, externalId)` 唯一键）

---

## 3. 全链路 `prefix → 绑定表` 改造清单

按「写入源头 → 登录查询 → 组织同步 → 安全与核验策略」梳理全部对称入口，确保不遗漏前缀依赖：

### 3.1 外部认证 Provider 输出结构化身份（Pro）

以下 Provider 在返回旧 `username`（供建号兜底与展示）的同时，统一返回结构化的 `externalAccount: { type, externalId, rawUsername }`：

| Provider | 文件（`fastgpt-pro`） | `type` | `externalId` | `rawUsername` |
| --- | --- | --- | --- | --- |
| GitHub | `admin/src/service/support/user/account/verification/oauth/providers/github.ts` | `github` | `data.login` | `git-${data.login}` |
| Google | `admin/src/service/support/user/account/verification/oauth/providers/google.ts` | `google` | `sub` | `google-${sub}` |
| Microsoft | `admin/src/service/support/user/account/verification/oauth/providers/microsoft.ts` | `microsoft` | `userData.id` | `microsoft-${userData.id}` |
| WeCom OAuth (SaaS) | `admin/src/service/support/user/account/verification/oauth/providers/wecom.ts` | `wecom-saas` | `data.open_userid` | `wecom-${data.open_userid}` |
| WeChat | `admin/src/service/support/user/account/verification/wechat/service.ts` | `wechat` | `userInfo.openid` | `wechat-${userInfo.openid}` |
| SSO | `admin/src/service/support/user/account/verification/oauth/providers/sso.ts` | `resolveSsoExternalAccountType(data.type)`（必填非空，缺失直接拒绝） | `data.username`（按 `ExternalAccountIdSchema` 归一化，不再依赖或拆分前缀） | `data.username` |

> 说明：SSO 场景直接以 `externalId = data.username` 配合 `sso-service` 显式返回的 `type` 落库，FastGPT 侧不再对缺失 `type` 静默回退为 `'sso'`（避免先升级 FastGPT 后升级 `sso-service` 导致绑定键漂移），也完全不依赖 `username` 是否带前缀；SaaS 企业微信固定使用 `type: 'wecom-saas'`，与私有化 `sso-service` 的 `type: 'wecom'` 彻底隔离。

### 3.2 登录主流程（`usernameLoginCore`）

在 `fastgpt-pro/admin/src/service/support/user/controller.ts` 中为外部登录增加基于 `externalAccount` 的查找与写入路径（普通邮箱/手机号/本地密码登录不受影响）：

1. **优先查绑定表**：`userAccountRepo.findByIdentity({ type, externalId, tx })` → 命中则按 `userId` 读取 `MongoUser` 并刷新 `lastLoginAt`。
2. **过渡期兜底（Lazy Backfill）**：若绑定表未命中，再按 `rawUsername` 查询 `MongoUser.findOne({ username: rawUsername })`；若命中存量用户，在同事务内幂等调用 `userAccountRepo.bind(...)` 补齐绑定记录后继续登录。
3. **首次登录建号**：若均未命中，在同事务内创建 `User` 并写入首条 `user_external_accounts` 记录。
4. **并发与锁**：沿用 `withUserLock`（外部身份锁键使用 `ext:${type}:${externalId}`），并以 `fg_user_acct_identity_uq` 唯一索引作为最终并发兜底。

### 3.3 组织架构与成员同步（`syncUser` / `syncUserAndOrg`）

改造 `fastgpt-pro/admin/src/service/support/user/controller.ts`（`syncUser`）与 `sync.ts`（`syncUserAndOrg`）：

- **彻底移除前缀圈人、前置整批校验并按 `(type, externalId)` 精确匹配**：删除 `legacyPrefix` 与正则前缀圈人，在计算差集和任何写库前一次性校验 `/user/list` 响应顶层必填 `res.type`（不支持缺省回退与单条 `user.type` 混源同步）及全部成员的 `username`（按 `ExternalAccountIdSchema` 归一化；非法清单整批拒绝，零成员状态/绑定/会话副作用），并通过 `userAccountRepo.listByUserIds({ userIds: teamUserIds })` 拉取当前团队成员绑定：
  - 已绑定且 `binding.type === syncType` 的成员直接纳入同步管理集合；
  - 已绑定其他外部源（如 `wecom-saas` / `github` / `wechat` 或其他 SSO 源）的成员直接排除，防止跨源误接管；
  - 尚无任何外部绑定的存量成员，仅当 `user.username` **精确命中**本轮上游清单且对应 `(syncType, externalId)` 未被他人占用时，纳入管理并自动 `bulkBind` 补绑（完全不依赖 `username` 前缀或连字符）。
- **新建同步成员同时写绑定表**：`syncUser` 批量创建新 `User` 时，在事务内同步写入 `user_external_accounts`（`type: syncType, externalId: item.username, rawUsername: item.username`）。
- **组织成员映射**：`syncUserAndOrg` 关联用户与部门时，纯依据绑定表 `(type, externalId)` 映射 `userId`，不再回退 `users.username`。

### 3.4 安全策略、前端入口与二次核验去前缀化

| 位置 | 现状前缀逻辑 | 改造后逻辑 |
| --- | --- | --- |
| `packages/service/support/user/account/login/service.ts` (`assertPasswordLoginUser`) | `user.username.startsWith('wecom-')` | 仅查询 `userAccountRepo.listByUserId({ userId })`：存在 `type === 'wecom-saas'` 时拒绝密码登录，不再回退 `username` 前缀 |
| `packages/service/support/user/account/password/service.ts` (`resolveUserPasswordAvailability` / `getUserPasswordAvailability` / `assertUserPasswordAvailable` / `getUsersPasswordPolicyMap`) | 仅按 `username` 调 `isSsoUsername`，未在 `passwordAvailable` 侧统一拦截 SaaS 企微 | 统一作为平台密码可用性的唯一后端权威（移除 `isSsoUserByUsername` 与 `username` 参数，仅按 `userId` / 绑定记录判定）：存在 `type === 'wecom-saas'` 绑定时无条件返回 `'wecom'`；存在任意 SSO `type`（含 `'sso'`、私有化 `'wecom'`、`'feishu'` 等）绑定时执行 `disablePasswordForSsoUsers` 策略；无绑定或非 SSO/企微绑定返回 `'available'` |
| `projects/app/src/pageComponents/account/info/password.ts` (`canManagePasswordFromAccountInfo`) | 硬编码 `!username.startsWith('wecom-')` | 移除 `wecom-` 前缀硬编码，统一以后端下发的 `passwordAvailable !== false` 与 `!!username` 判定 |
| `projects/app/src/pageComponents/admin/users/components/UserEditModal.tsx` & `UserAddModal.tsx` | 仅按 `username` 调 `isPasswordAvailableForUsername` | `getUsers` 批量返回 `isSsoUser` 与 `passwordAvailability`（`'available' \| 'sso' \| 'wecom'`），编辑弹窗直接消费后端权威判定，新增/改名不再按 `username` 前缀预判 |
| `packages/global/support/user/account/verification/utils.ts` | `resolveAccountKindByUsername` 靠字符串前缀猜 `AccountKind`（`wecom-` 存在 `oauth/sso` 与 `oauth/wecom` 歧义） | `resolveAccountKindByUsername` 收窄为仅识别邮箱/手机号/本地账号；`resolveAccountVerificationByBindings` 严格按绑定表映射：`wecom-saas` 走 `oauth/wecom`，私有化 `wecom` 及所有动态 SSO `type` 走 `oauth/sso` |
| `fastgpt-pro/admin/src/service/support/user/account/password/verification/service.ts` | 解析靠 `user.username`，回调校验 `identity.username === user.username` | 改用单次 `userAccountRepo.listByUserId` 解析密码可用性与核验方式；回调校验返回的 `(type, externalId)` 在绑定表中归属当前 `userId` |
| `fastgpt-pro/admin/src/service/support/user/account/cancellation/eligibility.ts` 及核验回调 | 同上 | 同上，基于绑定表解析与校验归属 |
| `fastgpt-pro/admin/src/service/support/wecom/controllers/license.ts` & `wecom/handler/auth.ts` | 直接按 `wecom-${userid}` 查 `MongoUser` 或比对 `username` | 复用 `user_external_accounts`（`type: 'wecom-saas'`）优先查找，移除 `transferUsername.startsWith('wecom-')` 反向截前缀逻辑 |

---

## 4. 存量兼容与数据迁移策略

遵循 `AGENTS.md` 历史兼容与 `projects/app/src/migration/` 系统自动升级规范：

### 4.1 滚动升级与双轨过渡

1. **升级顺序与分路径兼容**：发版后 Mongo 异步只增创建 `user_external_accounts` 与 `fg_*` 索引。**必须先升级 `fastgpt-sso`（或改造自建 SSO 适配器在 `/login/oauth/getUserInfo` 与 `/user/list` 返回 `type`），再升级 FastGPT**；FastGPT 侧对缺失或空白 `type` 直接 fail-fast 拒绝（不静默回退 `'sso'`），防止新旧版本交替写入漂移绑定键。同一部署在后续升级与回滚期间须保持 `SSO_EXTERNAL_ACCOUNT_TYPE`（或推导出的来源键）固定不变；若切换来源需显式迁移绑定表，跨源冲突保护继续拒绝静默合并。密码策略、登录校验、二次核验与组织同步已彻底剥离 `username` 前缀解析并仅依据绑定表判定；登录入口（`usernameLoginCore`）、身份归属核验及 SaaS 企微读路径对尚无任何外部绑定的存量用户保留精确 `username` 兜底与 Lazy Backfill（`syncUser` 亦仅按精确 `username` 自动补绑未绑定存量成员），确保迁移任务完成前及升级窗口内零故障。
2. **Pro 与主仓兼容**：`UserAccountRepository` 定义在主仓 `@fastgpt/dal/db/repos/userAccount/`，供主仓与 `fastgpt-pro` 共同消费，无跨服务新增接口或 `.strict()` 破坏风险。

### 4.2 系统自动迁移回填任务

在 `projects/app/src/migration/tasks/` 新增幂等批量回填任务，游标分批扫描存量 `users`：

| 存量 `users.username` 规则 | 回填 `type` | `externalId` | 备注 |
| --- | --- | --- | --- |
| `wechat-<id>` | `wechat` | `<id>` | `rawUsername` 保留原值 |
| `git-<id>` | `github` | `<id>` | `rawUsername` 保留原值 |
| `google-<id>` | `google` | `<id>` | `rawUsername` 保留原值 |
| `microsoft-<id>` | `microsoft` | `<id>` | `rawUsername` 保留原值 |
| `wecom-<id>`（含 `tags: ['wecom']` 或 `!hasSso && hasSaasWecom`） | `wecom-saas` | `<id>` | `rawUsername` 保留原值；其余无权威标签 `wecom-` 跳过待登录/同步自动补绑 |
| 其他含 `-` 且非邮箱/手机号的用户名（含存量通用 SSO 与带连字符本地账号） | 不回填（跳过） | — | 避免误标带连字符本地账号；存量 SSO 由登录或 `syncUser` 精确同名命中时自动补绑 |
| 邮箱、手机号、`root`、无前缀本地账号 | 不回填 | — | 继续走平台本地认证 |

> **关键边界：`wecom-<id>` 与存量 SSO 归属说明**
> - SSO 启用状态判定优先读取 `proEnv.ssoUrl`，为空时回退调用 `getSsoConfigured()`（与运行期一致），并在首次初始化迁移 checkpoint 时冻结 `{ hasSso, hasSaasWecom }` 分类口径；
> - 历史 SaaS 企业微信建号路径均写入 `tags: ['wecom']`；迁移任务对带有 `tags: ['wecom']` 或单边配置 SaaS 企微（`!hasSso && hasSaasWecom`）的 `wecom-<id>` 确定性回填为 `type: 'wecom-saas'`（`externalId: '<id>'`）；
> - 其余无权威标签的 `wecom-<id>` 及通用带连字符用户名均不在离线迁移阶段猜测归类，交由后续登录或 `syncUser` 精确命中 `users.username` 时按真实 `type` 自动补绑，避免误伤本地账号或错配 `externalId` 格式；
> - 历史 `fastLogin` 已停止维护，不纳入本次外部身份绑定表改造与回填范围。

---

## 5. 实施 TODO（单 PR 完整交付）

作为一个完整功能在同一 PR（主仓 + 联动 `fastgpt-pro` PR）内按以下顺序实现并验证：

- [x] **DAL 独立绑定表仓储（主仓）**
  - 新增 `packages/dal/db/repos/userAccount/`（`repo.type.ts`、`repo.ts`、`mongo/schema.ts`、`mongo/repo.ts`）并注册至 `packages/dal/db/repos/registry.ts`。
  - 定义 `fg_user_acct_identity_uq`、`fg_user_acct_user_type_idx`、`fg_user_acct_type_user_idx` 索引，补齐 Mongo 契约测试与并发冲突单测。
- [x] **密码策略、登录校验与核验解析去前缀化（主仓）**
  - 在 `packages/global/support/user/account/verification/utils.ts` 新增基于绑定记录的 `resolveAccountVerificationByBindings`（保留旧函数兼容）。
  - 改造 `assertPasswordLoginUser`（去除 `wecom-` 硬编码）与 `packages/service/support/user/account/password/service.ts`（彻底移除 `username` 前缀回退，仅依据 `user_external_accounts` 判定）。
- [x] **Pro 认证、组织同步与二次核验接入绑定表（`fastgpt-pro`）**
  - GitHub / Google / Microsoft / WeCom / WeChat / SSO Provider 输出结构化 `externalAccount`（SaaS 企微固定 `type: 'wecom-saas'`，SSO 支持动态 `type`）。
  - `usernameLoginCore` 接入绑定表优先查找 + Lazy Backfill + 建号同事务写绑定。
  - `syncUser` / `syncUserAndOrg` 移除 `split('-')[0]` 与正则前缀圈人，前置校验顶层必填 `res.type` 与全部成员 `externalId`，切换为 `UserAccountRepository` 按 `(syncType, externalId)` 圈人与写入（未绑定存量成员仅按精确 `username` 自动补绑）。
  - `resolvePasswordChangeVerification` 与 `getAccountCancellationEligibility` 及回调校验切换为基于绑定表验证归属。
- [x] **存量回填系统迁移任务与验证（主仓 + `fastgpt-pro`）**
  - 在 `projects/app/src/migration/tasks/` 实现幂等分批回填任务（含 `wecom-` 归属判定与跳过兜底策略）及回归测试。
  - 运行受影响模块单测、DAL 契约测试及主仓 / `fastgpt-pro` 的 `typecheck`（`fastgpt-pro/admin` 在主仓与 `pro` 联合工作区下执行）。