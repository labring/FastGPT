---
case_version: 1
id: "FG-PERMISSION-ACCOUNT-002"
title: "外部身份绑定表取代 username 前缀的登录、密码策略、同步与核验闭环"
business: "permission/account"
types: [api, integration]
category: boundary
scenario: special
priority: P0
status: ready
tags:
  - user_external_accounts
  - external-account-binding
  - sso
  - wecom
  - oauth
  - password-policy
  - account-verification
  - account-cancellation
  - Pro
  - 覆盖基础场景
  - 覆盖异常场景
  - 覆盖边界场景
evidence: [response, database]
sources:
  - .agents/design/support/multi-source-sso-design.md
  - packages/dal/db/repos/userAccount/repo.type.ts
  - packages/dal/db/repos/userAccount/repo.ts
  - packages/dal/db/repos/userAccount/mongo/schema.ts
  - packages/dal/db/repos/userAccount/mongo/repo.ts
  - packages/global/support/user/account/verification/utils.ts
  - packages/global/support/user/account/cancellation/resolver.ts
  - packages/service/support/user/account/login/service.ts
  - packages/service/support/user/account/password/service.ts
  - packages/service/support/user/controller.ts
  - projects/app/src/pages/api/support/user/account/session/preLogin.ts
  - projects/app/src/pages/api/support/user/account/session/loginByPassword.ts
  - projects/app/src/pages/api/support/user/account/tokenLogin.ts
  - projects/app/src/pages/api/support/user/account/password/checkPswExpired.ts
  - projects/app/src/pages/api/support/user/account/password/update.ts
  - projects/app/src/pages/api/support/user/account/password/activate.ts
  - pro/admin/src/service/support/user/controller.ts
  - pro/admin/src/service/support/user/sync.ts
  - pro/admin/src/service/support/user/account/verification/identityMatch.ts
  - pro/admin/src/service/support/user/account/password/verification/service.ts
  - pro/admin/src/service/support/user/account/cancellation/eligibility.ts
  - pro/admin/src/service/support/user/account/cancellation/lifecycle.ts
  - pro/admin/src/service/support/user/account/cancellation/finalize/anonymizeUser.ts
  - pro/admin/src/pages/api/support/user/account/session/login/oauth.ts
  - pro/admin/src/pages/api/support/user/account/session/login/wx/getResult.ts
  - pro/admin/src/pages/api/support/user/team/sync.ts
  - pro/admin/src/pages/api/support/user/account/password/authorization.ts
  - pro/admin/src/pages/api/support/user/account/password/verification/create.ts
  - pro/admin/src/pages/api/support/user/account/cancellation/status.ts
  - pro/admin/src/pages/api/support/user/account/cancellation/verification/create.ts
  - pro/admin/src/pages/api/support/user/account/cancellation/submit.ts
  - pro/admin/src/pages/api/admin/user/getUsers.ts
  - pro/admin/src/pages/api/admin/user/updateUser.ts
routes:
  - "GET /api/support/user/account/session/preLogin"
  - "POST /api/support/user/account/session/loginByPassword"
  - "GET /api/support/user/account/tokenLogin"
  - "GET /api/support/user/account/password/checkPswExpired"
  - "POST /api/support/user/account/password/update"
  - "POST /api/support/user/account/password/activate"
  - "POST /api/proApi/support/user/account/session/login/oauth"
  - "POST /api/proApi/support/user/account/session/login/wx/getResult"
  - "POST /api/proApi/support/user/team/sync"
  - "POST /api/proApi/support/user/account/password/authorization"
  - "POST /api/proApi/support/user/account/password/verification/create"
  - "GET /api/proApi/support/user/account/cancellation/status"
  - "POST /api/proApi/support/user/account/cancellation/verification/create"
  - "POST /api/proApi/support/user/account/cancellation/submit"
  - "POST /api/proApi/admin/user/getUsers"
  - "POST /api/proApi/admin/user/updateUser"
related:
  - FG-ADMIN-CONFIG-003
  - FG-PERMISSION-TEAM-001
automation: []
baseline: "763e0070efac0ab63e2509fb61be6369dbe96c24"
---

# 外部身份绑定表取代 username 前缀的登录、密码策略、同步与核验闭环

## 用例简介

外部认证身份从解析 `users.username` 字符串前缀迁移至独立绑定表 `user_external_accounts` 后，登录查人、密码可用性策略、企业微信/SSO 身份消歧、组织同步圈人以及改密和注销二次核验均应以 `(type, externalId)` 绑定记录为权威依据。对尚未完成存量回填的用户保持双轨读与登录期 Lazy Backfill 平滑兼容，同时严禁已绑定其他外部源的账号因同名 `username` 发生跨源静默合并，并在账号注销匿名化时释放外部身份唯一键。历史存量批量回填迁移任务归由迁移专项 Vitest 验证，不纳入本用例。

## 前置准备

- 环境与版本：本地 dev `projects/app` 实例（目标部署版本须包含 `user_external_accounts` 集合与主仓去前缀改造），连接已配置的 MongoDB 与 Redis，并确认集合 `user_external_accounts` 已存在唯一索引 `fg_user_acct_identity_uq`（`{ type: 1, externalId: 1 }, unique: true`）及辅助索引 `fg_user_acct_user_type_idx`、`fg_user_acct_type_user_idx`。其中 `C2` 需实例启用 `auth.sso.disablePasswordForSsoUsers = true` 且 `getSsoConfigured()` 返回 `true`；`C3`、`C4`、`C5` 需同时运行包含联动改造的 `fastgpt-pro` 实例与对应 OAuth/SSO/同步测试桩或能力配置。若共享 dev 环境未开启对应开关或未部署新版 `fastgpt-pro`，不得私自篡改共享实例配置或冒用旧版 Pro，应按子场景如实记录阻塞。
- 身份与权限：全部测试账号均为本轮新建的隔离普通用户与独立团队（`team_members` `role: 'owner', status: 'active'`），用户名均带本轮唯一运行前缀 `RUN`（如 `fgtest_<run>`）；`C5` 管理端接口使用平台管理员会话（`adminCert`），`C4` 使用 `sync` 团队模式下的 `root` 团队管理会话。不修改或清理任何既有账号与共享配置。
- 测试数据（公共基线 D0）：
  - 统一准备确定性测试口令 `RAW_PSW`（提交接口时使用单层 SHA-256 `P1 = sha256(RAW_PSW)`，直接写 Mongo `users.password` 时对齐 `MongoUser` setter 存 `sha256(P1)`，避免明文落库与证据泄漏）。
  - `C1` 隔离夹具组（4 个独立用户 + 各自独立活跃团队，均已写入有效密码 `sha256(P1)`）：
    1. `U_wecom_bound`：`username = "local_<run>_wc"`（无 `wecom-` 前缀），在 `user_external_accounts` 绑定 `{ type: "wecom", externalId: "wc_ext_<run>" }`；
    2. `U_sso_legacy_wecom_name`：`username = "wecom-sso_<run>"`（保留历史 `wecom-` 前缀），在 `user_external_accounts` 绑定 `{ type: "sso", externalId: "wecom-sso_<run>" }`；
    3. `U_wecom_unmigrated`：`username = "wecom-legacy_<run>"`，在 `user_external_accounts` 中无任何记录；
    4. `U_local_ctrl`：`username = "local_<run>_ctrl"`，无绑定记录（正常密码登录对照组）。
  - `C2` 隔离夹具组（在 `disablePasswordForSsoUsers = true` 且 SSO 已配置前提下，3 个独立用户 + 各自独立团队）：
    1. `U_sso_no_hyphen`：`username = "ssoplain<run>"`（无连字符），绑定 `{ type: "sso", externalId: "ssoplain<run>" }`；
    2. `U_github_hyphen`：`username = "git-gh_<run>"`（含连字符），绑定 `{ type: "github", externalId: "gh_<run>" }`；
    3. `U_unmigrated_hyphen`：`username = "corp-legacy_<run>"`（含连字符），无绑定记录。
    另为 `U_sso_no_hyphen` 准备一条未激活对照 `U_sso_inactive`（`status: "inactive"`，绑定 `type: "sso"`）用于验证 `password/activate`。
  - `C3`、`C4`、`C5` 均使用独立 `RUN` 标识隔离用户、团队与 `user_external_accounts` 记录，具体初态见下表。
- 复位约定：各子场景使用独立隔离用户，互不复用同一 `userId`；若对同一用户连续执行登录/改密/激活，明确承接前一步会话 Cookie 并记录操作前后文档快照。
- 验证能力：
  - HTTP：真实请求 `BASE_URL` 下的 Next.js API 路由，验证 HTTP 状态码、NextAPI 统一响应体 `{ code, statusText, message, data }` 及 Set-Cookie 会话。
  - MongoDB 只读核查：按本轮记录的 `userId` / `teamId` / `externalId` 白名单查询 `users`、`user_external_accounts`、`team_members`、`tmp_datas` 及集合索引列表，记录操作前后精确字段与计数差集。
  - Redis：密码登录产生的会话键以接口返回与后续 `tokenLogin` 实测为准，清理阶段随测试会话注销或等待过期，不批量清空共享 Redis。
- 关联标识：记录 `RUN` ID，以及本轮新建的全部 `userId`、`teamId`、`tmbId`、`user_external_accounts._id` 与 `tmp_datas._id` 清单。
- 清理方式：测试结束后按本轮资源清单精确删除新建的 `user_external_accounts`、`team_members`、`teams`、`users` 与 `tmp_datas` 文档，并在清理后逐表 `countDocuments` 验证归零；绝不删除清单外任何记录，也不修改共享 `system_instance_configs`。

## 测试步骤

| 子场景 | 类型与起始状态 | 输入与操作 |
| --- | --- | --- |
| C1 | 基础+边界场景；公共基线 D0（主仓密码登录，`disablePasswordForSsoUsers = false`） | 依次对 `U_wecom_bound`、`U_sso_legacy_wecom_name`、`U_wecom_unmigrated`、`U_local_ctrl` 执行：① 调用 `GET /api/support/user/account/session/preLogin?username=<username>` 获取预登录码 `code`；② 调用 `POST /api/support/user/account/session/loginByPassword` 传入 `{ username, password: P1, code, language: "zh-CN" }`；③ 对登录成功的用户立即携带响应 Cookie 与 Web 请求头调用 `GET /api/support/user/account/tokenLogin` 与 `GET /api/support/user/account/password/checkPswExpired`；④ 查询 MongoDB 核对 `users.lastLoginTmbId` 与 `user_external_accounts` 前后快照。 |
| C2 | 边界+异常场景；需 `disablePasswordForSsoUsers = true` 且 `getSsoConfigured() === true` | 针对 `U_sso_no_hyphen`、`U_github_hyphen`、`U_unmigrated_hyphen`：① 分别执行 `session/preLogin` + `session/loginByPassword`；② 为三者持有有效登录态调用 `GET /api/support/user/account/tokenLogin` 观测 `passwordAvailable` 与 `GET /api/support/user/account/password/checkPswExpired`（均预设已过期 `passwordUpdateTime`）；③ 为 `U_sso_no_hyphen` 与 `U_github_hyphen` 准备一次性 `PasswordChangeSession` 后调用 `POST /api/support/user/account/password/update`；④ 使用 `U_sso_inactive` 有效登录态调用 `POST /api/support/user/account/password/activate`。 |
| C3 | 基础+异常+边界场景；需运行新版 `fastgpt-pro` 与可控 OAuth/SSO/WeChat 回调入口 | ① **新建绑定**：全新外部身份经 `POST /api/proApi/support/user/account/session/login/oauth`（或可控 `sso`/`wechat` 回调入口）完成首次登录；② **绑定优先与刷新**：保持该绑定不变，修改该用户 `users.username` 为不带前缀值后以同一外部身份再次登录；③ **Lazy Backfill**：对无绑定存量外部用户以对应 `(type, externalId)` 触发登录；④ **防跨源碰撞**：对 `username="wecom-collide_<run>"` 且已绑定某外部源（如 `type="wecom"` 或 `type="sso"`）的用户，通过另一来源返回相同 `username="wecom-collide_<run>"` 触发登录。 |
| C4 | 边界场景；需运行新版 `fastgpt-pro`、`TEAM_MODE=sync` 且可控 SSO 用户列表源 | 在 `root` 团队内准备：1 名绑定 `type="sso"` 且无连字符 `username="syncuser1_<run>"` 的成员、1 名绑定 `type="github"` 的成员 `U_sync_gh`、1 名无绑定但符合旧规则的存量成员 `U_sync_legacy`。触发 `POST /api/proApi/support/user/team/sync`：① 首轮上游列表包含 `syncuser1_<run>`、新成员 `syncuser2_<run>` 与 `U_sync_legacy`；② 次轮上游列表移除 `syncuser1_<run>`，保留 `syncuser2_<run>`。核对两轮同步后的 `users`、`user_external_accounts` 与 `team_members.status`。 |
| C5 | 边界+异常场景；需运行新版 `fastgpt-pro` 及改密/注销/管理端入口 | ① **核验去歧义**：在同时启用 `oauth.sso` 与 `oauth.wecom` 的环境下，分别用绑定 `type="wecom"` 与历史 `username="wecom-*"` 但绑定 `type="sso"` 的用户调用 `POST /api/proApi/support/user/account/password/authorization`（`source: "verificationMethod"`）和 `GET /api/proApi/support/user/account/cancellation/status`；② **回调归属拦截**：在改密/注销消费回调时返回属于另一用户的外部身份（或当前用户已有其他绑定但回调命中同名未绑定身份）；③ **匿名化释放唯一键**：对已绑定 `(type, externalId)` 的测试用户完成注销匿名化后，查库确认绑定已清理并允许同一 `(type, externalId)` 重新注册绑定；④ **管理端列表与更新**：管理员调用 `POST /api/proApi/admin/user/getUsers` 与 `POST /api/proApi/admin/user/updateUser`，核对 `isSsoUser`、`passwordAvailability` 判定与禁用 SSO 密码策略拦截。 |

## 预期结果

公共断言：所有测试仅作用于本轮隔离清单内的 `userId` / `teamId` / `externalId`；集合 `user_external_accounts` 存在 `fg_user_acct_identity_uq`、`fg_user_acct_user_type_idx`、`fg_user_acct_type_user_idx` 三个托管索引；业务拒绝场景返回约定 HTTP 状态码与业务错误字段且不产生越权 Session、密码覆写或跨源绑定副作用；测试清理完成后本轮资源在各集合计数全部归零。

| 子场景 | 验证方式 | 特有预期 | 证据获取方式 |
| --- | --- | --- | --- |
| C1 | HTTP + MongoDB | ① `U_wecom_bound`（虽无 `wecom-` 前缀但绑定 `type="wecom"`）调用 `session/loginByPassword` 被拒绝：HTTP 非 200、响应 `code !== 200` 且 `message` 为 `"Wecom user can not login with password"`，无登录 Cookie 签发；② `U_sso_legacy_wecom_name`（虽为 `wecom-` 前缀但已绑定 `type="sso"`）在 SSO 禁密关闭时登录成功：HTTP `200`、响应 `code === 200`、返回 `data.user._id === U_sso_legacy_wecom_name._id` 与会话凭证 `data.token`/`data.session` 及 Set-Cookie，且后续 `tokenLogin` 返回 `code === 200`、`data.passwordAvailable === true`；③ `U_wecom_unmigrated`（无绑定记录）回退前缀规则被拒绝，返回 `"Wecom user can not login with password"`；④ `U_local_ctrl` 正常登录成功且 `tokenLogin` 返回 `passwordAvailable === true`、`checkPswExpired` 返回 `data === false`；⑤ `user_external_accounts` 绑定集合操作前后零意外变更，仅登录成功账号更新 `lastLoginTmbId`。 | `session/preLogin` / `session/loginByPassword` / `tokenLogin` / `checkPswExpired` 脱敏响应 JSON、Set-Cookie 存在性、MongoDB 索引列表及操作前后 `users` / `user_external_accounts` 快照。 |
| C2 | HTTP + MongoDB | ① `U_sso_no_hyphen`（无连字符但绑定 `type="sso"`）与 `U_unmigrated_hyphen`（无绑定含连字符回退）：`session/loginByPassword`、`password/update`、`U_sso_inactive` 的 `password/activate` 均返回 HTTP `403`、`statusText === "ssoPasswordUnavailable"`（`code === 503012`），不签发登录 Cookie、不改写 `users.password`、不消费 `PasswordChangeSession`；`tokenLogin` 返回 `passwordAvailable === false`；`checkPswExpired` 返回 `false`；② `U_github_hyphen`（含连字符但绑定 `type="github"`）：不被误判为 SSO，`session/loginByPassword` 成功、`tokenLogin` 返回 `passwordAvailable === true`、`password/update` 成功更新密码并消费一次性 Session。 | 各接口完整脱敏响应、操作前后 `users.password` 摘要是否变更及 `tmp_datas` 留存/消费快照。 |
| C3 | HTTP + MongoDB | ① 首次登录返回 `code === 200`，同事务写入 `users` 与 1 条 `user_external_accounts`（`type`、`externalId`、`rawUsername` 与 `boundAt`/`lastLoginAt` 完整）；② 修改 `users.username` 后再次登录仍命中原 `userId`，不新建重复 `users`，且 `lastLoginAt` 向前更新；③ 存量未迁移用户登录后 `user_external_accounts` 自动补齐 1 条对应 `type` 绑定且原 `userId` 不变；④ 跨源碰撞请求被拒绝（`"External account identity conflicts with existing user"`），无登录 Cookie，`user_external_accounts` 仍仅有原来源 1 条记录，不产生冲突来源绑定。 | `session/login/oauth` 脱敏响应与 MongoDB `users` / `user_external_accounts` 前后精确字段对照。 |
| C4 | HTTP + MongoDB | ① 首轮同步：新增成员 `syncuser2_<run>` 同时写入 `users`、`team_members` 及 `user_external_accounts`（`type="sso"`, `externalId="syncuser2_<run>"`），且未迁移存量成员保持活跃；② 次轮同步：`syncuser1_<run>` 依据 `type="sso"` 绑定被识别移出（对应 `team_members.status` 按规则变更），而同团队绑定 `type="github"` 的 `U_sync_gh` 始终保持 `active` 且其绑定记录零改动。 | `team/sync` 响应与两轮同步前后 `team_members` / `user_external_accounts` 按 `teamId` 和本轮 `userId` 白名单的精确差集。 |
| C5 | HTTP + MongoDB | ① 绑定 `type="wecom"` 用户因企业微信账号禁用平台密码，`password/authorization` 返回 `status === "verificationUnavailable"`，而 `cancellation/status` 唯一解析为 `oauth/wecom`；绑定 `type="sso"` 且历史 `wecom-` 用户名用户在 SSO 密码启用时 `password/authorization` 与 `cancellation/status` 均唯一返回 `oauth/sso`（不再混用）；② 外部回调身份不归属当前用户时，`password/authorization` 与 `cancellation/submit` 均返回 HTTP `403` `UserError` 拒绝且不签发改密 Session 或注销申请；③ 账号注销匿名化后，`user_external_accounts` 中原 `userId` 记录数为 `0`，同一 `(type, externalId)` 可重新绑定至新用户而不触发 `fg_user_acct_identity_uq` 冲突；④ `admin/user/getUsers` 中 `U_sso_no_hyphen` 的 `isSsoUser === true`（SSO 开启时），`U_github_hyphen` 的 `isSsoUser === false`、`passwordAvailability === "available"`，绑定 `type="wecom"` 用户 `passwordAvailability === "wecom"`，`admin/user/updateUser` 在 SSO 禁密开启时拒绝给 SSO 绑定用户设置密码或切为 `inactive`。 | 改密/注销/管理端接口脱敏响应与匿名化前后 `user_external_accounts` 计数及新绑定记录快照。 |
