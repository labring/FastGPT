---
case_version: 1
id: "FG-TOOL-SYSTEM-TOOL-002"
title: "系统工具托管密钥的创建、脱敏编辑、细粒度分享与归属权限隔离"
business: "tool/system-tool"
types: [api, ui, integration]
category: basic
scenario: success
priority: P0
status: ready
tags:
  - "系统工具"
  - "团队密钥"
  - "个人密钥"
  - "细粒度权限"
  - "密钥脱敏"
  - "覆盖基础场景"
  - "覆盖异常场景"
  - "覆盖边界场景"
evidence: [response, ui, database]
sources:
  - "packages/global/core/plugin/secret/type.ts"
  - "packages/global/core/plugin/secret/utils.ts"
  - "packages/global/openapi/core/plugin/team/secret/api.ts"
  - "packages/global/support/permission/toolSecret/constant.ts"
  - "packages/global/support/permission/toolSecret/permission.ts"
  - "packages/dal/db/repos/pluginToolSecret/mongo/schema.ts"
  - "packages/dal/db/repos/pluginToolSecret/mongo/repo.ts"
  - "packages/service/support/permission/toolSecret/auth.ts"
  - "packages/service/core/plugin/secret/service.ts"
  - "packages/service/core/plugin/secret/orchestration.ts"
  - "packages/service/core/plugin/secret/utils.ts"
  - "packages/web/components/core/plugin/tool/ToolDetail/ToolDetailBody.tsx"
  - "projects/app/src/pages/api/core/plugin/team/secret/list.ts"
  - "projects/app/src/pages/api/core/plugin/team/secret/detail.ts"
  - "projects/app/src/pages/api/core/plugin/team/secret/create.ts"
  - "projects/app/src/pages/api/core/plugin/team/secret/update.ts"
  - "projects/app/src/pages/api/core/plugin/team/secret/delete.ts"
  - "projects/app/src/pages/dashboard/systemTool/index.tsx"
  - "projects/app/src/components/support/permission/MemberManager/context.tsx"
  - "projects/app/src/components/support/permission/MemberManager/MemberModal.tsx"
  - "projects/app/src/pageComponents/app/tool/ToolSecret/ToolSecretManageModal.tsx"
  - "projects/app/src/pageComponents/app/tool/ToolSecret/ManagedToolSecretsList.tsx"
  - "projects/app/src/pageComponents/app/tool/ToolSecret/ToolSecretCard.tsx"
  - "projects/app/src/pageComponents/app/tool/ToolSecret/InlineSecretForm.tsx"
routes:
  - "GET /api/core/plugin/team/secret/list"
  - "GET /api/core/plugin/team/secret/detail"
  - "POST /api/core/plugin/team/secret/create"
  - "PUT /api/core/plugin/team/secret/update"
  - "DELETE /api/core/plugin/team/secret/delete"
related:
  - "FG-TOOL-SYSTEM-TOOL-003"
automation: []
baseline: "9e2806418aef19cd93fcb93d96f4be91c544e792"
---

# 系统工具托管密钥的创建、脱敏编辑、细粒度分享与归属权限隔离

## 用例简介

团队成员在系统工具管理页（`/dashboard/systemTool`）为需要密钥的系统工具或工具集（ToolSet）创建多套命名密钥，通过内联表单完成按字段增量编辑与细粒度协作者分享（成员/群组/部门），并在不需要时收回分享或删除密钥。本例验证密文字段加密落库与 write-only 占位符脱敏、ToolSet 父级 `pluginId` 归一、同创建者同工具名称唯一约束、协作者只读可见性，以及严格仅创建者本人可编辑和删除的归属权限边界（团队所有者与管理员亦不可越权）。

## 前置准备

- 环境与版本：本地 dev 环境已启动 FastGPT 主应用与 FastGPT Plugin 服务，连接同一套开发 MongoDB；记录当前代码基线 `9e2806418aef19cd93fcb93d96f4be91c544e792`。细粒度协作者分享与多成员团队隔离需商业版多成员能力（`feConfigs.isPlus === true`）开启；若仅在社区版验证，跳过 C2 分享选择器、C3 多成员隔离与 C5 收回分享，并明确标注未覆盖多成员分支。
- 身份与权限：准备同一测试团队 `TEAM_ID` 下的 3 个账号：团队所有者 `U_owner`、普通成员 `U_a`（密钥创建者）和普通成员 `U_b`（被分享协作者），以及测试团队内的 1 个成员群组 `GROUP_1`（包含 `U_b`）。凭证通过环境变量或本地测试会话注入，不写入仓库。
- 测试数据：选择一个已安装且声明了 `secretSchema` 的系统工具或工具集 `TOOL_ID`（建议含至少 1 个必填 `isSecret: true` 字段如 `apiKey` 和 1 个非密文字段如 `baseUrl`；若为工具集，同时记录其一个子工具 ID `SUB_TOOL_ID`）。记录操作前 `plugin_tool_secrets` 与 `resource_permissions`（`teamId: TEAM_ID, resourceType: 'toolSecret'`）快照 D0。
- 复位约定：C1～C3 为连续主链路（D0 → C1 创建私钥 `S_a1` → C2 编辑并分享给 `U_b`/`GROUP_1` → C3 验证 `U_b` 与 `U_owner` 视角及越权拒绝）；C4 独立基于 C2 后状态验证异常拒绝且不破坏已有记录；C5 承接 C2 完成收回分享与删除清理并回到 D0。
- 验证能力：浏览器访问 `${BASE_URL}/dashboard/systemTool`；真实 HTTP 调用 `routes` 中 5 个接口；只读 Mongo 查询 `db.plugin_tool_secrets.find({ teamId: ObjectId(TEAM_ID) })` 与 `db.resource_permissions.find({ teamId: ObjectId(TEAM_ID), resourceType: 'toolSecret' })`。
- 关联标识：本轮测试标识 `RUN_ID`，记录 `TEAM_ID`、各成员 `tmbId`、新建密钥 `_id` 清单（`S_a1`、`S_a2`）。
- 清理方式：测试结束后由创建者通过 `DELETE /api/core/plugin/team/secret/delete?id=<secretId>` 清理全部本轮新建密钥，并复查 `plugin_tool_secrets` 与 `resource_permissions` 中已无 `RUN_ID` 关联残留。

## 测试步骤

| 子场景 | 类型与起始状态 | 输入与操作 |
| --- | --- | --- |
| C1 | 基础；D0，`U_a` 登录 | 进入 `/dashboard/systemTool`，点击 `TOOL_ID` 打开右侧工具详情抽屉，在带上下分隔线的「密钥激活」行右侧点击管理密钥按钮（「配置」）打开管理弹窗。确认无「团队密钥」数据时不渲染「团队密钥」分组；在「我的密钥」点击 `+ 添加` 展开内联表单，使用标准输入框填写名称 `key-a1-${RUN_ID}`、必填密文字段与非密文字段 `baseUrl: "https://a1.example.com"`，不添加协作者直接点击「保存」。若 `TOOL_ID` 为工具集，再通过 `GET /api/core/plugin/team/secret/list?pluginId=${SUB_TOOL_ID}` 查询列表；并再新建一套私有密钥 `key-a2-${RUN_ID}`（记为 `S_a2`）。 |
| C2 | 基础；承接 C1，`U_a` 登录 | 在管理弹窗「我的密钥」列表 hover `S_a1` 卡片，点击「编辑」图标展开内联编辑表单，观察 `GET /api/core/plugin/team/secret/detail?id=${S_a1}` 响应及密文字段展示。保持密文字段未改动（占位符状态），仅将名称改为 `key-a1-shared-${RUN_ID}`、`baseUrl` 改为 `https://a1-v2.example.com`，点击「团队共享 -> 管理」打开 `MemberManager` 成员/群组/部门选择弹窗勾选成员 `U_b` 与群组 `GROUP_1`（并尝试重复选择），点击「保存」。 |
| C3 | 基础+异常；承接 C2，分别以 `U_b`、`U_owner` 登录 | 1. `U_b` 登录进入 `/dashboard/systemTool` 打开 `TOOL_ID` 的管理密钥弹窗，观察「我的密钥」与「团队密钥」列表及卡片交互。<br>2. 分别以 `U_b` 和团队所有者 `U_owner` 的身份直接调用 `GET /api/core/plugin/team/secret/detail?id=${S_a1}`、`PUT /api/core/plugin/team/secret/update`（尝试改名或篡改 `secretsVal`）与 `DELETE /api/core/plugin/team/secret/delete?id=${S_a1}`。 |
| C4 | 异常；基于 C2 后状态，`U_a` 登录 | 依次调用 `POST /api/core/plugin/team/secret/create`：<br>1. 使用与 `S_a2` 相同的名称 `key-a2-${RUN_ID}`；<br>2. 省略 `secretSchema` 中的必填字段；<br>3. 传入 `source: "debug:tmbId:<U_b的tmbId>"` 尝试创建跨成员调试工具密钥。 |
| C5 | 边界；承接 C2，`U_a` 登录 | 1. `U_a` 编辑 `S_a1`，移除「团队共享」中的全部协作者标签并保存，随后以 `U_b` 调用 `GET /api/core/plugin/team/secret/list`。<br>2. `U_a` 在「我的密钥」hover `S_a1` 与 `S_a2` 点击「删除」图标并在二次确认框点击确认。 |

## 预期结果

公共断言：所有成功请求返回业务成功码且无明文密文字段泄露到 `list` 或 `detail` 接口响应；数据库查询仅针对本轮 `TEAM_ID` 与密钥 ID 清单，操作完成后无孤立的 `resource_permissions` 行。

| 子场景 | 验证方式 | 特有预期 | 证据获取方式 |
| --- | --- | --- | --- |
| C1 | UI、API、数据库 | `create` 返回新密钥列表项且 `isOwner: true, isShared: false, available: true`；管理弹窗「我的密钥」展示 `S_a1` 及灰色「私有」标签，且当无团队密钥时不显示「团队密钥」空分组。Mongo `plugin_tool_secrets` 中 `S_a1.secretsVal.apiKey` 为 `{ secret: "<密文>" }` 而非明文，`baseUrl` 为明文字符串；`S_a1.pluginId` 为归一化后的父级 ID，使用 `SUB_TOOL_ID` 查询 `list` 可命中 `S_a1`。 | 页面截图、`create`/`list` 响应 JSON、`plugin_tool_secrets` 文档快照。 |
| C2 | UI、API、数据库 | `detail` 响应中 `secretsVal.apiKey` 为 `"__FASTGPT_SYSTEM_SECRET_MASKED__"`，`baseUrl` 为 `"https://a1.example.com"`；编辑保存后卡片标签变为绿色「共享」。Mongo `plugin_tool_secrets` 中 `S_a1.secretsVal.apiKey.secret` 保持已加密原值未丢失，`baseUrl` 更新为新值；`resource_permissions` 中为 `resourceId: S_a1, resourceType: 'toolSecret'` 原子写入去重后的 `U_b` 与 `GROUP_1` 行，且 `permission` 均为只读使用权（`ReadRoleVal`），不包含 `U_a` 本人。 | `detail`/`update` 响应、页面截图、`plugin_tool_secrets` 与 `resource_permissions` 更新前后快照比对。 |
| C3 | UI、API、数据库 | `U_b` 在「团队密钥」分组看到 `S_a1`（含 `U_a` 头像与名称，无编辑/删除按钮），且看不到 `U_a` 的私有密钥 `S_a2`；`U_b` 与 `U_owner` 对 `S_a1` 发起的 `detail` / `update` / `delete` 请求全部返回业务权限拒绝错误，且 `plugin_tool_secrets` 与 `resource_permissions` 均无任何变更。 | `U_b` 管理弹窗截图、`U_b`/`U_owner` 的 API 拒绝响应、数据库前后快照比对。 |
| C4 | API、数据库 | 1. 重名创建返回名称冲突错误（命中唯一索引 `fg_tool_secret_owner_name_uniq`）；<br>2. 缺必填字段返回明确缺失字段提示；<br>3. 跨成员 `debug` 来源返回无权限错误。<br>三条异常请求均不新增 `plugin_tool_secrets` 或 `resource_permissions` 记录。 | 三次 `create` 失败响应 JSON、`plugin_tool_secrets` 记录计数快照。 |
| C5 | UI、API、数据库 | 1. 收回分享后 `S_a1` 标签恢复为灰色「私有」，`resource_permissions` 中 `resourceId: S_a1` 行清零，`U_b` 调用 `list` 的 `teamSecrets` 不再包含 `S_a1`；<br>2. 确认删除 `S_a1` 与 `S_a2` 后，UI 列表清空恢复「您还没有密钥，请先添加」空态且不渲染空的「团队密钥」分组，`plugin_tool_secrets` 与 `resource_permissions` 中对应记录全部删除（回到 D0）。 | 删除确认与空态截图、`list`/`delete` 响应、数据库最终清理快照。 |
