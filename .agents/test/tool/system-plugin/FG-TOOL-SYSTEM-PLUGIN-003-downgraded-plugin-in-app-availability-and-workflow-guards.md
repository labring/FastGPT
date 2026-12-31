---
case_version: 1
id: "FG-TOOL-SYSTEM-PLUGIN-003"
title: "插件服务降级后版本升级页可用性汇总、系统/团队/审查管理拦截与工作流及 Agent 编排运行校验"
business: "tool/system-plugin"
types: [api, ui, e2e, integration]
category: boundary
scenario: failure
priority: P1
status: draft
tags: [系统插件, 版本兼容, 版本升级页, 团队插件, 内容审查, 工作流校验, Agent, 覆盖基础场景, 覆盖异常场景, 覆盖边界场景]
evidence: [response, ui, database]
sources:
  - packages/global/common/error/code/plugin.ts
  - packages/global/core/app/formEdit/utils.ts
  - packages/global/core/app/tool/systemTool/codec.ts
  - packages/global/core/app/tool/systemTool/type/base.ts
  - packages/global/core/app/tool/systemTool/type/admin.ts
  - packages/global/core/plugin/moderation/type.ts
  - packages/global/core/workflow/diagnostic/constants.ts
  - packages/global/core/workflow/type/node.ts
  - packages/global/migration/schema.ts
  - packages/dal/db/repos/teamInstalledPlugin/repo.type.ts
  - packages/dal/db/repos/teamInstalledPlugin/mongo/repo.ts
  - packages/dal/db/repos/teamInstalledPlugin/oceanbase/repo.ts
  - packages/workflow-core/src/validation/resource.ts
  - packages/workflow-core/src/validation/resourceRules.ts
  - packages/service/thirdProvider/fastgptPlugin/version.ts
  - packages/service/core/app/tool/systemTool/systemTool.repo.ts
  - packages/service/core/app/tool/systemTool/capability.ts
  - packages/service/core/app/tool/utils/client.ts
  - packages/service/core/app/utils.ts
  - packages/service/core/plugin/moderation/service.ts
  - projects/app/src/migration/pluginAvailability.ts
  - projects/app/src/pages/api/admin/migrations/pluginAvailability.ts
  - projects/app/src/pages/api/core/plugin/admin/tool/update.ts
  - projects/app/src/pageComponents/admin/config/Migration.tsx
  - projects/app/src/pageComponents/admin/config/tool/ToolRow.tsx
  - projects/app/src/pageComponents/admin/config/tool/SystemToolConfigModal.tsx
  - projects/app/src/pageComponents/admin/moderation/policy/PluginItemRow.tsx
  - projects/app/src/pageComponents/admin/moderation/policy/index.tsx
  - projects/app/src/pages/dashboard/systemTool/index.tsx
  - projects/app/src/components/core/app/SelectedToolCardList.tsx
  - projects/app/src/pageComponents/app/detail/Edit/ChatAgent/hooks/useSkillManager.tsx
  - projects/app/src/pageComponents/app/detail/Edit/FormComponent/checkAppForm.ts
  - projects/app/src/pageComponents/app/detail/Edit/FormComponent/ToolSelector/ToolSelectModal.tsx
  - projects/app/src/pageComponents/app/detail/WorkflowComponents/Flow/components/NodeTemplates/list.tsx
  - projects/app/src/pageComponents/app/detail/WorkflowComponents/Flow/nodes/render/NodeCard.tsx
  - projects/app/src/web/core/workflow/check/message.ts
  - projects/app/src/web/core/workflow/issueView.ts
routes:
  - GET /api/admin/migrations/pluginAvailability
  - GET /api/core/plugin/admin/tool/list
  - PUT /api/core/plugin/admin/tool/update
  - GET /api/core/plugin/admin/moderation/list
  - POST /api/core/plugin/admin/moderation/config
  - GET /api/core/plugin/team/tool/list
  - POST /api/core/app/tool/getSystemToolTemplates
related:
  - FG-TOOL-SYSTEM-PLUGIN-001
  - FG-TOOL-SYSTEM-PLUGIN-002
  - FG-APP-WORKFLOW-040
automation: []
baseline: "b3458044afec064758a06953cb495a8010f45e7d"
---

# 插件服务降级后版本升级页可用性汇总、系统/团队/审查管理拦截与工作流及 Agent 编排运行校验

## 用例简介

当 `fastgpt-plugin` 服务从高版本（`1.5.0`）降级回低版本（`1.3.2`）时，已安装的高版本系统工具、团队工具与内容审查插件在系统内不再满足 `engines.pluginServer` 约束。本例验证版本升级页按三类插件汇总展示在线/离线可用性状态（D1–D3）、系统工具/内容审查/团队插件管理列表的不兼容告警与启用拦截（E1–E3），以及工作流与 Agent 的工具选择器禁选、已绑定节点保留展示与运行前检查/运行态明确报错（F1–F3）。

## 前置准备

- 环境与版本：本地 dev 环境已启动 FastGPT 主应用（`BASE_URL`）、`projects/marketplace`（`MARKETPLACE_URL`）与 `fastgpt-plugin`；支持切换 `fastgpt-plugin` 的 `PLUGIN_SERVER_VERSION`（`1.5.0` → `1.3.2`）并支持在离线对照中通过 `DISABLE_MARKETPLACE=true`（或暂停 `MARKETPLACE_URL`）模拟离线模式；开启团队插件上传开关（`enableTeamPluginUpload: true`）。记录各服务实际源码 commit。
- 身份与权限：
  - 系统管理员 `root`（访问 `/admin/migration`、`/admin/resources/tool`、`/admin/moderation/policy` 及管理端 API）；
  - 独立测试团队 `team_<RUN_ID>` 及其团队管理员账号（访问 `/dashboard/systemTool`、创建并编排测试工作流与 Agent）。
- 测试数据：基于 `fastgpt-plugin` CLI 打包带本轮唯一 `RUN_ID` 前缀的隔离 `.pkg` 包（均先上传至 Marketplace 以便在线对照）：
  - `T_sys_high`（`sys-high-${RUN_ID}`）：系统工具，包含兼容版 `1.0.0`（`>=1.3.0`）与高版本 `2.0.0`（`>=1.5.0`）；
  - `T_team_high`（`team-high-${RUN_ID}`）：团队工具，包含兼容版 `1.0.0`（`>=1.3.0`）与高版本 `2.0.0`（`>=1.5.0`）；
  - `M_mod_high`（`mod-high-${RUN_ID}`）：内容审查插件，包含高版本 `2.0.0`（`>=1.5.0`）。
  - 在 `PLUGIN_SERVER_VERSION=1.5.0` 下建立初始基线 `D_high`：
    1. 管理员安装 `T_sys_high@2.0.0` 与 `M_mod_high@2.0.0`（配置必要参数并暂不删除）；
    2. 团队管理员在 `team_<RUN_ID>` 安装 `T_team_high@2.0.0`；
    3. 在 `team_<RUN_ID>` 中新建一个**工作流应用 `App_wf_<RUN_ID>`**（画布绑定 `T_sys_high` 节点并发布）与一个**Agent 应用 `App_agent_<RUN_ID>`**（工具列表绑定 `T_sys_high` 并发布）。
- 复位约定：`C1` 的全兼容基线在 `PLUGIN_SERVER_VERSION=1.5.0`（`D_high`）下记录；随后将 `fastgpt-plugin` 降级重启为 `PLUGIN_SERVER_VERSION=1.3.2`（等待 FastGPT 60s 版本缓存过期或重启 FastGPT）形成降级基线 `D_low`，`C1`（在线/离线分支）、`C2`、`C3`、`C4`、`C5` 均基于 `D_low` 验证，不破坏既有兼容插件。
- 验证能力：Chromium 浏览器 UI 检查与截图、FastGPT API 真实 HTTP 响应、MongoDB 只读查询（按 `RUN_ID` 过滤 `system_plugin_tools`、`team_installed_plugins`、`system_moderation_plugins`）。
- 关联标识：记录本轮 `RUN_ID`、测试团队 `teamId`、`App_wf_<RUN_ID>` / `App_agent_<RUN_ID>` 的 `appId` 与各插件 `pluginId`/`version`。
- 清理方式：测试结束后删除本轮创建的两个测试应用，卸载 `team_<RUN_ID>` 的 `T_team_high` 与系统级 `T_sys_high`、`M_mod_high`，删除 Marketplace 中的本轮测试包，并恢复 `fastgpt-plugin` 与 `DISABLE_MARKETPLACE` 至测试前配置。
- 阻塞项：依赖 `fastgpt-plugin`（`PR #621`）与 `@fastgpt-plugin/sdk-client`（当前 `1.3.0-alpha.2`）；待正式版本号锁定并随 `FG-TOOL-SYSTEM-PLUGIN-002` 一并切为 `ready`。

## 测试步骤

| 子场景 | 类型与起始状态 | 输入与操作 |
| --- | --- | --- |
| C1 | 基础+边界；先基于 `D_high`（`1.5.0`），再切换至 `D_low`（`1.3.2` 在线与离线对照） | 1. （D3 全兼容）在 `1.5.0` + 在线 Marketplace 下，以 `root` 调用 `GET /api/admin/migrations/pluginAvailability` 并打开 `/admin/migration`，检查「插件可用性检查」区块三类插件（系统工具、团队工具、内容审查）数量与状态。<br>2. （D1 降级在线）切换至 `D_low`（`1.3.2`）保持 Marketplace 可达，刷新 `/admin/migration` 并调用 `GET /api/admin/migrations/pluginAvailability`，检查三类统计数字及点击「去更新」跳转目标。<br>3. （D2 降级离线）设置 `DISABLE_MARKETPLACE=true`（或暂停 Marketplace 服务）后刷新 `/admin/migration` 与调用接口，检查离线提示横幅与各分类按钮跳转目标。 |
| C2 | 异常+边界；基于 `D_low`（`1.3.2`），`root` 登录 | 1. （E1 系统工具管理）访问 `/admin/resources/tool` 搜索 `${RUN_ID}`，观察 `T_sys_high` 状态列文案；点击打开 `SystemToolConfigModal` 检查顶部告警条、状态下拉框禁用态与「前往插件市场」入口；直接调用 `PUT /api/core/plugin/admin/tool/update` 分别验证：将 `T_sys_high` 从 `Normal` 切换为 `Hidden`、保持原状态仅修改其他元数据，以及从非 `Normal`（如 `Hidden`）切回 `Normal`。<br>2. （E2 内容审查管理）访问 `/admin/moderation/policy` 展开插件列表，观察 `M_mod_high` 状态列文案与启用按钮状态；直接调用 `POST /api/core/plugin/admin/moderation/config`（`enabled: true`）尝试启用 `M_mod_high`。 |
| C3 | 异常+边界；基于 `D_low`（`1.3.2`），团队管理员登录 `team_<RUN_ID>` | 1. （E3 团队插件页）访问 `/dashboard/systemTool` 搜索 `${RUN_ID}`，观察 `T_sys_high`（系统插件）与 `T_team_high`（团队插件）的卡片 Tag 与 Hover 提示。<br>2. 分别点击两张卡片打开右侧 `ToolDetailDrawer`，对比系统插件与团队插件的操作区与提示文案。 |
| C4 | 异常；基于 `D_low`（`1.3.2`），团队成员打开新工作流与新 Agent 编辑页 | 1. （F1 工具选择器）在工作流编辑器左侧节点模板（`NodeTemplates`）搜索 `T_sys_high` 与 `T_team_high`，检查置灰态、Tag、Hover 提示，并尝试点击与拖拽至画布。<br>2. 在 Agent 编辑页打开 `ToolSelectModal` 搜索 `T_sys_high` 与 `T_team_high`，检查置灰态、Tag、Hover 提示与「添加」按钮状态。<br>3. 校验 `POST /api/core/app/tool/getSystemToolTemplates` 响应中两项均含 `compatible: false`。 |
| C5 | 异常+边界；基于 `D_low`（`1.3.2`），打开已绑定 `T_sys_high` 的 `App_wf_<RUN_ID>` 与 `App_agent_<RUN_ID>` | 1. （F2 已配置保留）分别打开 `App_wf_<RUN_ID>` 画布与 `App_agent_<RUN_ID>` 编辑页，检查页面不报错、旧配置可正常加载与保存；观察画布 `NodeCard` 与 Agent `SelectedToolCardList` 上的 Tag、Hover 提示与移除按钮。<br>2. （F3 运行前检查）在工作流与 Agent 页面分别点击「运行 / 调试」或「发布」，触发前置校验。<br>3. （F3 运行态直调）绕过前端校验直接触发该工作流节点调试运行（或通过 API 执行已发布版本），观察返回的运行时错误详情。 |

## 预期结果

公共断言：降级后所有系统内入口统一使用 **`无可用版本`** Tag 与 **`插件版本过低请升级`** Hover/校验文案；所有不兼容插件均禁止新增或重新启用，但不影响已有兼容插件与旧应用正常打开、保存和卸载/删除清理。

| 子场景 | 验证方式 | 特有预期 | 证据获取方式 |
| --- | --- | --- | --- |
| C1 | API + UI | 1. D3（`1.5.0`）：接口返回 `serverVersion: "1.5.0"`、`marketplaceConnected: true`，三类 `incompatible === 0`，页面各分类展示绿色「全部可用（N / N）」。<br>2. D1（`1.3.2` 在线）：接口返回 `serverVersion: "1.3.2"`、`marketplaceConnected: true`，`systemTools.incompatible >= 1`、`teamTools.incompatible >= 1`、`moderation.incompatible >= 1` 且 `T_sys_high` / `T_team_high` 计入 `updatable`；页面显示橙色不可用数与「去更新」按钮，点击分别跳转 `/config/tool/marketplace`、`/dashboard/tool/marketplace`、`/config/tool/marketplace?type=moderation`。<br>3. D2（`1.3.2` 离线）：接口返回 `marketplaceConnected: false` 且三类 `updatable === 0`；页面展示橙色离线提示横幅，不显示「去更新」按钮，改为「前往管理页处理」并分别跳转 `/admin/resources/tool`、`/dashboard/systemTool`、`/admin/moderation/policy`。 | 保存 3 次 `pluginAvailability` 响应 JSON 及 `/admin/migration` 在线/离线页面截图。 |
| C2 | UI + API | 1. Admin 系统工具列表：`T_sys_high` 状态列以纯文本展示 **`无可用版本`**（不整行高亮、不套 Tag 外框、无 Hover 提示）；点击行打开配置弹窗后顶部显示不兼容警告条与「前往插件市场」按钮，状态选择器禁用；直调 `PUT /api/core/plugin/admin/tool/update` 将 `T_sys_high` 从 `Normal` 切换为 `Hidden` 以及保持原状态仅保存其他元数据均允许成功，但将不兼容工具从非 `Normal` 激活为 `Normal` 返回 400（`pluginIncompatibleVersion` / `插件版本过低请升级`）。<br>2. Admin 内容审查列表：`M_mod_high` 状态列以纯文本展示 **`无可用版本`**（不整行高亮、不套 Tag 外框），启用按钮禁用并附 Hover 提示，卸载按钮保持可用；直调 `POST /api/core/plugin/admin/moderation/config` 启用返回 400（`pluginIncompatibleVersion`）。 | 保存两个管理页面截图、配置弹窗截图及对应 API 响应 JSON（含激活拒绝 400 与 `Normal -> Hidden` / 同状态保存成功响应）。 |
| C3 | UI + API | `GET /api/core/plugin/team/tool/list` 中 `T_sys_high` 与 `T_team_high` 均返回 `compatible: false`；团队插件页卡片与抽屉均展示 **`无可用版本`** Tag（Hover **`插件版本过低请升级`**）；系统插件 `T_sys_high` 抽屉展示「当前插件版本不兼容，请联系系统管理员升级插件服务」且无卸载按钮；团队插件 `T_team_high` 抽屉展示「前往插件市场」与「卸载」按钮。 | 保存团队插件页卡片截图与两张抽屉对比截图。 |
| C4 | UI + API | 工作流节点侧栏与 Agent `ToolSelectModal` 中 `T_sys_high` 与 `T_team_high` 均呈置灰禁用态并展示 **`无可用版本`** Tag（Hover **`插件版本过低请升级`**）；点击、拖拽与添加按钮均无法将其加入画布或工具列表；模板接口明确返回 `compatible: false`。 | 保存工作流侧栏、Agent 选择弹窗截图及模板接口响应片段。 |
| C5 | UI + API + 集成 | 1. 工作流画布与 Agent 编辑页正常加载不白屏、可移除节点/工具并保存；`NodeCard` 隐藏版本切换器并展示 **`无可用版本`**（Hover **`插件版本过低请升级`**），`SelectedToolCardList` 展示 **`无可用版本`**（Hover **`插件版本过低请升级`**）并隐藏参数配置按钮、保留删除按钮。<br>2. 运行/发布前检查命中 `tool_incompatible`（UI 状态 `pending_handle`），阻断运行与发布并提示 **`插件版本过低请升级`**。<br>3. 绕过前端直接运行返回明确版本错误（包含 **`插件版本过低请升级`**、`>=1.5.0` 与 `1.3.2`），而非笼统的 `plugin not found`。 | 保存画布节点、Agent 工具卡、运行检查阻断提示截图与直接运行接口报错响应。 |
