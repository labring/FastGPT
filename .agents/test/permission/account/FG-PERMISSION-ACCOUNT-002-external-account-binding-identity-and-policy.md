---
case_version: 1
id: "FG-PERMISSION-ACCOUNT-002"
title: "外部身份绑定表取代 username 前缀的登录、密码策略、动态 SSO 同步、核验与管理端闭环"
business: "permission/account"
types: [api, ui, integration]
category: boundary
scenario: special
priority: P0
status: ready
tags:
  - user_external_accounts
  - external-account-binding
  - sso
  - dynamic-sso-type
  - wecom
  - wecom-saas
  - oauth
  - password-policy
  - account-verification
  - account-cancellation
  - admin-user-management
  - Pro
  - 覆盖基础场景
  - 覆盖异常场景
  - 覆盖边界场景
evidence: [response, ui, database]
sources:
  - .agents/design/support/multi-source-sso-design.md
  - packages/dal/db/repos/userAccount/repo.type.ts
  - packages/dal/db/repos/userAccount/repo.ts
  - packages/dal/db/repos/userAccount/mongo/schema.ts
  - packages/dal/db/repos/userAccount/mongo/repo.ts
  - packages/global/support/user/account/externalAccount.ts
  - packages/global/support/user/account/verification/utils.ts
  - packages/global/support/user/account/cancellation/resolver.ts
  - packages/service/support/user/account/login/service.ts
  - packages/service/support/user/account/password/service.ts
  - packages/service/support/user/controller.ts
  - packages/service/support/user/team/controller.ts
  - projects/app/src/pages/api/support/user/account/session/preLogin.ts
  - projects/app/src/pages/api/support/user/account/session/loginByPassword.ts
  - projects/app/src/pages/api/support/user/account/tokenLogin.ts
  - projects/app/src/pages/api/support/user/account/password/checkPswExpired.ts
  - projects/app/src/pages/api/support/user/account/password/update.ts
  - projects/app/src/pages/api/support/user/account/password/activate.ts
  - projects/app/src/pageComponents/account/info/password.ts
  - projects/app/src/pageComponents/admin/users/index.tsx
  - projects/app/src/pageComponents/admin/users/components/useAdminPasswordAvailability.tsx
  - projects/app/src/pageComponents/admin/users/components/UserAddModal.tsx
  - projects/app/src/pageComponents/admin/users/components/UserEditModal.tsx
  - pro/admin/src/service/support/user/controller.ts
  - pro/admin/src/service/support/user/sync.ts
  - pro/admin/src/service/support/user/account/verification/identityMatch.ts
  - pro/admin/src/service/support/user/account/verification/oauth/providers/sso.ts
  - pro/admin/src/service/support/user/account/verification/oauth/providers/wecom.ts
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
  - pro/admin/src/pages/api/admin/user/addUser.ts
  - pro/admin/src/pages/api/admin/user/updateUser.ts
  - pro/sso/src/provider/index.ts
  - pro/sso/src/controllers.ts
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
  - "POST /api/proApi/admin/user/addUser"
  - "POST /api/proApi/admin/user/updateUser"
related:
  - FG-ADMIN-CONFIG-003
  - FG-PERMISSION-TEAM-001
automation: []
baseline: "690e6707a9faa31b98a30a1493c92774307261fb"
---

# 外部身份绑定表取代 username 前缀的登录、密码策略、动态 SSO 同步、核验与管理端闭环

## 用例简介

FastGPT 运行时已彻底剥离对 `users.username` 前缀的解析与推断，密码登录、密码可用性策略、改密/注销二次核验、成员组织同步以及管理端用户弹窗均以 `user_external_accounts` 的 `(type, externalId)` 绑定记录为唯一权威依据。SaaS 企业微信独立为 `type: "wecom-saas"`，与私有化企微 SSO（`type: "wecom"`）及其他动态 SSO 来源（如 `feishu`、`dingtalk`、`ldap`、`sso`）完全隔离；SSO 登录与成员同步均强制要求上游显式返回非空顶层 `type` 并在停用成员前整批校验清单，同时对无绑定存量用户仅在登录与同步入口保留精确 `username` 自动补绑并阻止跨源静默合并。历史存量 4190 离线回填迁移任务归由迁移专项 Vitest 验证，不纳入本用例。

## 前置准备

- 环境与版本：本地 dev `projects/app` 实例（主仓基线含去前缀与 `wecom-saas` 隔离改造），连接已配置的 MongoDB 与 Redis，并确认集合 `user_external_accounts` 已存在唯一索引 `fg_user_acct_identity_uq`（`{ type: 1, externalId: 1 }, unique: true`）及辅助索引 `fg_user_acct_user_type_idx`、`fg_user_acct_type_user_idx`。其中 `C2` 需实例启用 `auth.sso.disablePasswordForSsoUsers = true` 且 `getSsoConfigured()` 返回 `true`；`C3`、`C4`、`C5`、`C6` 需同时运行包含联动改造的 `fastgpt-pro` 实例与对应 OAuth/SSO（已升级支持显式返回 `type`）/同步测试桩或能力配置。若共享 dev 环境未开启对应开关或未部署新版 `fastgpt-pro`，不得私自篡改共享实例配置或冒用旧版 Pro，应按子场景如实记录阻塞。
- 身份与权限：全部测试账号均为本轮新建的隔离普通用户与独立团队（`team_members` `role: 'owner', status: 'active'`），用户名均带本轮唯一运行前缀 `RUN`（如 `fgtest_<run>`）；`C6` 管理端接口与 `/admin/users` 页面使用平台管理员会话（`adminCert`），`C4` 使用 `sync` 团队模式下的 `root` 团队管理会话。不修改或清理任何既有账号与共享配置。
- 测试数据（公共基线 D0）：
  - 统一准备确定性测试口令 `RAW_PSW`（提交接口时使用单层 SHA-256 `P1 = sha256(RAW_PSW)`，直接写 Mongo `users.password` 时对齐 `MongoUser` setter 存 `sha256(P1)`，避免明文落库与证据泄漏）。
  - `C1` 隔离夹具组（4 个独立用户 + 各自独立活跃团队，均已写入有效密码 `sha256(P1)`）：
    1. `U_wecom_saas_bound`：`username = "local_<run>_wc"`（无 `wecom-` 前缀），在 `user_external_accounts` 绑定 `{ type: "wecom-saas", externalId: "wc_ext_<run>" }`；
    2. `U_wecom_sso_bound`：`username = "wecom-sso_<run>"`（保留历史 `wecom-` 前缀），在 `user_external_accounts` 绑定私有化 SSO `{ type: "wecom", externalId: "wecom-sso_<run>" }`；
    3. `U_wecom_unbound`：`username = "wecom-legacy_<run>"`，在 `user_external_accounts` 中**无任何绑定记录**（验证运行时不再按 `wecom-` 前缀误判）；
    4. `U_local_ctrl`：`username = "local_<run>_ctrl"`，无绑定记录（正常密码登录对照组）。
    另在 `teamMode = 'multi'` 场景下准备无团队孤儿用户 `U_hyphen_orphan`（`username = "multi-orphan_<run>"`，无绑定记录，已写密码 `sha256(P1)`），用于验证默认团队名不再按 `-` 截断前缀。
  - `C2` 隔离夹具组（在 `disablePasswordForSsoUsers = true`、SSO 已配置、`auth.passwordExpiredMonth` 为正数如 `1` 且均已写入有效密码 `sha256(P1)` 并预设超期 `passwordUpdateTime` 如 epoch `0` 前提下，4 个独立用户 + 各自独立团队）：
    1. `U_sso_dynamic`：`username = "feishuplain<run>"`（无连字符），绑定动态 SSO `{ type: "feishu", externalId: "feishuplain<run>" }`；
    2. `U_wecom_sso_policy`：`username = "wecom-sso2_<run>"`，绑定私有化 SSO `{ type: "wecom", externalId: "wecom-sso2_<run>" }`；
    3. `U_github_hyphen`：`username = "git-gh_<run>"`（含连字符），绑定 `{ type: "github", externalId: "gh_<run>" }`；
    4. `U_unbound_hyphen`：`username = "corp-legacy_<run>"`（含连字符），**无任何绑定记录**（验证不再按连字符误判为 SSO）。
    另为 `U_sso_dynamic` 与 `U_unbound_hyphen` 各准备一条 `status: "inactive"` 对照用户（`U_sso_inactive` 绑定 `type: "feishu"`、`U_unbound_inactive` 无绑定）用于验证 `password/activate`。
  - `C3`、`C4`、`C5`、`C6` 均使用独立 `RUN` 标识另建隔离用户、团队与 `user_external_accounts` 记录（`C6` 不复用 `C1`/`C2` 状态），具体初态见下表。
  - `C4` 全量同步安全前提：因 `team/sync` 固定作用于 `root` 团队并停用所有缺席的同源受管成员，本轮必须使用**本轮独有动态来源**（如 `SYNC_TYPE = "feishu_<run>"`）并默认配合空组织清单（`/org/list` 返回 `orgList: []`）；在触发同步前必须核查确认 `root` 团队下绑定该 `SYNC_TYPE` 的全部受管成员均属本轮清单，且组织同步不会改动任何既有组织。若共享环境无法确认该隔离前提，须将 `C4` 标记为 `blocked`，不得直接触发同步。
- 复位约定：各子场景使用独立隔离用户，互不复用同一 `userId`；若对同一用户连续执行登录/改密/激活/同步，明确承接前一步状态并记录操作前后文档快照。
- 验证能力：
  - HTTP：真实请求 `BASE_URL` 下的 Next.js API 路由，验证 HTTP 状态码、NextAPI 统一响应体 `{ code, statusText, message, data }` 及 Set-Cookie 会话。
  - UI：`C6` 通过真实浏览器访问 `BASE_URL/admin/users`（中文语言），按弹窗标题与表单控件文本定位「添加用户」「编辑」按钮、密码输入框、不可用提示文案与状态单选框，核对用户可见状态及提交刷新后持久化结果。
  - MongoDB 只读核查：按本轮记录的 `userId` / `teamId` / `externalId` 白名单查询 `users`、`user_external_accounts`、`teams`、`team_members`、`org_members`、`tmp_datas` 及集合索引列表，记录操作前后精确字段与计数差集。
  - Redis：密码登录产生的会话键以接口返回与后续 `tokenLogin` 实测为准，清理阶段随测试会话注销或等待过期，不批量清空共享 Redis。
- 关联标识：记录 `RUN` ID，以及本轮新建的全部 `userId`、`teamId`、`tmbId`、`user_external_accounts._id`、`orgs._id` 与 `tmp_datas._id` 清单。
- 清理方式：测试结束后按本轮资源清单精确删除新建的 `user_external_accounts`、`org_members`、`orgs`、`team_members`、`teams`、`users` 与 `tmp_datas` 文档，并在清理后逐表 `countDocuments` 验证归零；绝不删除清单外任何记录，也不修改共享 `system_instance_configs`。

## 测试步骤

| 子场景 | 类型与起始状态 | 输入与操作 |
| --- | --- | --- |
| C1 | 基础+边界场景；公共基线 D0（主仓密码登录，`disablePasswordForSsoUsers = false`） | ① 依次对 `U_wecom_saas_bound`、`U_wecom_sso_bound`、`U_wecom_unbound`、`U_local_ctrl` 调用 `GET /api/support/user/account/session/preLogin?username=<username>` 获取预登录码 `code`，再调用 `POST /api/support/user/account/session/loginByPassword` 传入 `{ username, password: P1, code, language: "zh-CN" }`；② 对登录成功的用户立即携带响应 Cookie 与 Web 请求头调用 `GET /api/support/user/account/tokenLogin` 与 `GET /api/support/user/account/password/checkPswExpired`；③ 在 `teamMode = 'multi'` 下用 `U_hyphen_orphan` 执行同样密码登录流程，核对自动创建的默认团队名；④ 查询 MongoDB 核对 `users.lastLoginTmbId`、`teams.name` 与 `user_external_accounts` 前后快照。 |
| C2 | 边界+异常场景；需 `disablePasswordForSsoUsers = true` 且 `getSsoConfigured() === true` | 针对 `U_sso_dynamic`、`U_wecom_sso_policy`、`U_github_hyphen`、`U_unbound_hyphen`：① 分别执行 `session/preLogin` + `session/loginByPassword`；② 为四者持有有效登录态调用 `GET /api/support/user/account/tokenLogin` 观测 `passwordAvailable` 与 `GET /api/support/user/account/password/checkPswExpired`（均预设已过期 `passwordUpdateTime`）；③ 为四者准备一次性 `PasswordChangeSession` 后调用 `POST /api/support/user/account/password/update`；④ 分别使用 `U_sso_inactive` 与 `U_unbound_inactive` 的有效登录态调用 `POST /api/support/user/account/password/activate`。 |
| C3 | 基础+异常+边界场景；需运行新版 `fastgpt-pro` 与可控 OAuth/SSO/WeChat 回调入口 | ① **动态 `type` 新建绑定**：可控 SSO `/login/oauth/getUserInfo` 返回显式 `{ success: true, type: "feishu", username: "feishu_<run>_1" }`，经 `POST /api/proApi/support/user/account/session/login/oauth` 完成首次登录；② **绑定优先与刷新**：修改该用户 `users.username` 为无前缀值后以同一 `(type: "feishu", username: "feishu_<run>_1")` 再次登录；③ **无绑定精确同名 Lazy Backfill**：对无绑定存量用户 `username="feishu_<run>_legacy"` 以 `{ type: "feishu", username: "feishu_<run>_legacy" }` 触发登录；④ **跨源碰撞拒绝**：对 `username="wecom-collide_<run>"` 且已绑定 `type="wecom-saas"` 的用户，通过私有化 SSO 返回 `{ type: "wecom", username: "wecom-collide_<run>" }` 触发登录；⑤ **缺失或非法 `type` fail-fast 拒绝**：上游 `/login/oauth/getUserInfo` 分别省略 `type`、返回空白 `type: "   "`、返回保留非 SSO 类型（`type: "wecom-saas"` / `"github"`）、返回超长 `type`（65 字符）或空白 `username` 触发登录。 |
| C4 | 边界+异常场景；需运行新版 `fastgpt-pro`、`TEAM_MODE=sync` 且可控 `/user/list` 与 `/org/list` 源 | 约定本轮独有动态来源 `SYNC_TYPE = "feishu_<run>"` 且 `/org/list` 返回 `orgList: []`（不触碰既有组织）。**请求前检查**：确认 `root` 团队内绑定 `SYNC_TYPE` 的受管成员数量为 `0` 后，再新建本轮夹具：1 名绑定 `type=SYNC_TYPE` 且无前缀的 `U_sync_feishu1`、1 名绑定 `type="github"` 的 `U_sync_gh`、1 名绑定 `type="wecom-saas"` 的 `U_sync_wecom_saas`、1 名无绑定但将精确出现在上游的存量成员 `U_sync_exact_legacy`、1 名无绑定同前缀但不在上游的存量成员 `U_sync_unbound_same_prefix`。无法确认隔离前提时直接将本项记为 `blocked`。触发 `POST /api/proApi/support/user/team/sync`：① **首轮动态 `type` 同步**：`/user/list` 顶层返回 `type: SYNC_TYPE`，成员清单含 `U_sync_feishu1`、新无前缀成员 `syncfeishu2_<run>` 与 `U_sync_exact_legacy`；② **次轮移出与隔离**：顶层仍为 `type: SYNC_TYPE`，清单移除 `U_sync_feishu1`、保留 `syncfeishu2_<run>` 与 `U_sync_exact_legacy`；③ **非法/脏清单前置拒绝（DAL I1）**：分别让 `/user/list` 返回缺失 `type`、保留类型 `type: "wecom-saas"`、以及顶层 `type: SYNC_TYPE` 但 `userList` 仅含空白 `username`（或合法成员与空白 `username` 混合），触发同步并核对成员、用户、绑定、组织与会话快照。 |
| C5 | 边界+异常场景；需运行新版 `fastgpt-pro` 及改密/注销二次核验入口 | ① **`wecom-saas` 与私有化 `wecom` SSO 核验隔离**：在同时启用 `oauth.sso` 与 `oauth.wecom`、关闭 SSO 禁密的环境下，分别用绑定 `type="wecom-saas"`、绑定私有化 `type="wecom"`（保留历史 `wecom-*` 用户名）及绑定 `type="feishu"` 的用户调用 `POST /api/proApi/support/user/account/password/authorization`（`source: "verificationMethod"`）和 `GET /api/proApi/support/user/account/cancellation/status`；② **回调归属拦截**：在改密/注销消费回调时返回归属另一用户的 `(type, externalId)`；③ **匿名化释放唯一键**：对已绑定 `(type: "feishu", externalId)` 的测试用户完成注销匿名化后，查库确认绑定已删除并以同一 `(type, externalId)` 重新登录建号。 |
| C6 | 基础+边界场景；需运行新版 `fastgpt-pro` 及管理员权限，覆盖 `/admin/users` 页面与 API | 另建与 `C1`/`C2` 同等绑定的独立夹具账号（不复用旧状态）。① **新增用户去前缀**：管理员在 `/admin/users` 点击「添加用户」打开弹窗（及直调 `POST /api/proApi/admin/user/addUser`），输入带前缀用户名 `wecom-new_<run>`，先尝试空密码提交，再填合法密码提交并刷新列表；② **列表与编辑弹窗权威判定**：对 `U_wecom_saas_bound`（无前缀绑定 `wecom-saas`）、`U_wecom_sso_policy`（绑定 `wecom` SSO，SSO 禁密开启）、`U_github_hyphen`（绑定 `github`）与 `U_local_ctrl` 调用 `POST /api/proApi/admin/user/getUsers` 并在 `/admin/users` 打开各自「编辑」弹窗，检查密码输入框可见性、提示文案与「待激活」单选禁用状态；③ **改名不触发前缀限制且保留绑定**：在 `U_github_hyphen` 编辑弹窗（及直调 `POST /api/proApi/admin/user/updateUser`）将其 `username` 改为 `wecom-renamed_<run>` 并重置密码提交，另直调 `updateUser` 尝试给 `U_wecom_saas_bound` 与 `U_wecom_sso_policy` 重置密码或切为 `inactive`。 |

## 预期结果

公共断言：所有测试仅作用于本轮隔离清单内的 `userId` / `teamId` / `externalId`；集合 `user_external_accounts` 存在 `fg_user_acct_identity_uq`、`fg_user_acct_user_type_idx`、`fg_user_acct_type_user_idx` 三个托管索引；业务拒绝场景返回约定 HTTP 状态码与业务错误字段且不产生越权 Session、密码覆写、误停成员或跨源绑定副作用；测试清理完成后本轮资源在各集合计数全部归零。

| 子场景 | 验证方式 | 特有预期 | 证据获取方式 |
| --- | --- | --- | --- |
| C1 | HTTP + MongoDB | ① `U_wecom_saas_bound`（无 `wecom-` 前缀但绑定 `type="wecom-saas"`）调用 `session/loginByPassword` 被拒绝：HTTP 非 200、响应 `code !== 200` 且 `message` 为 `"Wecom user can not login with password"`，无登录 Cookie 签发；② `U_wecom_sso_bound`（带 `wecom-` 前缀但绑定私有化 `type="wecom"`）与 `U_wecom_unbound`（带 `wecom-` 前缀但无绑定）及 `U_local_ctrl` 均登录成功：HTTP `200`、`code === 200`、签发 `data.token` 与 Set-Cookie，`tokenLogin` 返回 `passwordAvailable === true`；③ `U_hyphen_orphan` 在多团队模式下登录成功，新建默认团队 `teams.name === "multi-orph Team"`（直接取前 10 字符，不再按 `-` 截断前缀）；④ `user_external_accounts` 零意外变更，仅登录成功账号更新 `lastLoginTmbId`。 | `session/preLogin` / `session/loginByPassword` / `tokenLogin` / `checkPswExpired` 脱敏响应 JSON、Set-Cookie 存在性、MongoDB 索引列表及操作前后 `users` / `teams` / `user_external_accounts` 快照。 |
| C2 | HTTP + MongoDB | ① `U_sso_dynamic`（`type="feishu"`）与 `U_wecom_sso_policy`（私有化 `type="wecom"`）：`session/loginByPassword`、`password/update`、`U_sso_inactive` 的 `password/activate` 均返回 HTTP `403`、`statusText === "ssoPasswordUnavailable"`（`code === 503012`），不签发登录 Cookie、不改写 `users.password`、不消费 `PasswordChangeSession`；`tokenLogin` 返回 `passwordAvailable === false`；`checkPswExpired` 返回 `false`；② `U_github_hyphen`（`type="github"`）与 `U_unbound_hyphen`（含连字符无绑定）：均不被误判为 SSO，`session/loginByPassword`、`password/update` 与 `U_unbound_inactive` 的 `password/activate` 均返回 `200`，`tokenLogin` 返回 `passwordAvailable === true`，`checkPswExpired` 返回 `true`。 | 各接口完整脱敏响应、操作前后 `users.password` / `users.status` 摘要及 `tmp_datas` 留存/消费快照。 |
| C3 | HTTP + MongoDB | ① 首次登录返回 `code === 200`，同事务写入 `users` 与 1 条 `user_external_accounts`（`type="feishu"`、`externalId="feishu_<run>_1"`、`rawUsername`、`boundAt`/`lastLoginAt` 完整）；② 改名后再次登录命中原 `userId`，不新建重复 `users`，`lastLoginAt` 向前更新；③ 存量无绑定用户登录后自动补齐 `type="feishu"` 绑定且 `userId` 不变；④ 跨源碰撞请求被拒绝（`"External account identity conflicts with existing user"`），无登录 Cookie，原 `wecom-saas` 绑定不变；⑤ 缺失/空白/保留/超长 `type` 或空白 `username` 均在写库前直接拒绝（`Invalid SSO external account type` / `Invalid SSO user info response`），不回退写 `type="sso"`，不建号且无会话签发。 | `session/login/oauth` 脱敏响应与 MongoDB `users` / `user_external_accounts` 前后精确字段对照。 |
| C4 | HTTP + MongoDB | ① 首轮同步：新增无前缀成员 `syncfeishu2_<run>` 写入 `users`、`team_members` 及 `user_external_accounts`（`type=SYNC_TYPE`, `externalId="syncfeishu2_<run>"`）；`U_sync_exact_legacy` 自动 `bulkBind` 为 `type=SYNC_TYPE`；`U_sync_unbound_same_prefix` 不被认领或停用；且 `team_orgs` / `team_org_members` 无既有组织改动；② 次轮同步：`U_sync_feishu1` 转为 `team_members.status === "pendingLeave"` 与 `users.status === "forbidden"`，而 `U_sync_gh`、`U_sync_wecom_saas` 与无绑定本地成员保持 `active` 且绑定零改动；③ 缺失 `type`、保留 `type="wecom-saas"` 或含空白 `username` 的脏清单均整批报错拒绝，存量活跃 `SYNC_TYPE` 成员的 `users.status`、`team_members.status`、`user_external_accounts`、`org_members` 与登录会话均零变更。 | `team/sync` 响应、请求前 `root` 团队下 `SYNC_TYPE` 受管成员归属确认、每轮同步前后 `users` / `team_members` / `user_external_accounts` / `org_members` 按本轮 `userId` 白名单的精确差集与原会话 `tokenLogin` 可用性。 |
| C5 | HTTP + MongoDB | ① `type="wecom-saas"` 用户：`password/authorization` 返回 `status === "verificationUnavailable"`，`cancellation/status` 唯一解析为 `oauth/wecom`；私有化 `type="wecom"`（即便保留 `wecom-*` 用户名）与 `type="feishu"` 用户在 SSO 禁密关闭时，两接口均唯一返回 `oauth/sso`；② 外部回调身份不归属当前用户时，`password/authorization` 与 `cancellation/submit` 均返回 HTTP `403` `UserError` 拒绝且不签发改密 Session 或注销申请；③ 账号注销匿名化后，`user_external_accounts` 中原 `userId` 记录数为 `0`，同一 `(type: "feishu", externalId)` 重新登录可正常新建绑定而不触发 `fg_user_acct_identity_uq` 冲突。 | 改密/注销接口脱敏响应与匿名化前后 `user_external_accounts` 计数及新绑定记录快照。 |
| C6 | UI + HTTP + MongoDB | ① 新增用户弹窗对 `wecom-new_<run>` 始终展示必填密码框，空密码提交被表单拦截不发请求，填合法密码提交返回 `200` 并成功建号（`user_external_accounts` 无绑定）；② `getUsers` 返回 `U_wecom_saas_bound` 的 `passwordAvailability === "wecom"`、`U_wecom_sso_policy` 的 `isSsoUser === true` 且 `passwordAvailability === "sso"`、`U_github_hyphen` 与 `U_local_ctrl` 为 `"available"`；编辑弹窗中前两者隐藏密码输入框、分别可见对应企微/SSO 不可用提示文案且「待激活」单选禁用，后两者可见密码输入框；③ `U_github_hyphen` 改名为 `wecom-renamed_<run>` 并重置密码提交返回 `200`，刷新列表后显示新用户名且 `user_external_accounts` 仍保留 `{ type: "github", externalId: "gh_<run>" }`；`updateUser` 对 `U_wecom_saas_bound` 与 `U_wecom_sso_policy` 重置密码或切 `inactive` 均返回非 `200` 拒绝。 | `/admin/users` 页面弹窗可见控件与文案快照、`addUser` / `getUsers` / `updateUser` 脱敏响应，以及 MongoDB `users` / `user_external_accounts` 变更前后对照。 |
