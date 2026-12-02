---
case_version: 1
id: "FG-TOOL-SYSTEM-TOOL-002"
title: "工作流与 Agent 绑定托管密钥的编排配置、运行解析、协同保护与复制导出"
business: "tool/system-tool"
types: [api, ui, e2e, integration]
category: basic
scenario: success
priority: P0
status: ready
tags:
  - "系统工具"
  - "团队密钥"
  - "个人密钥"
  - "工作流编排"
  - "Agent工具"
  - "应用复制"
  - "导出脱敏"
  - "覆盖基础场景"
  - "覆盖异常场景"
  - "覆盖边界场景"
evidence: [response, ui, database]
sources:
  - "packages/global/core/app/tool/systemTool/constants.ts"
  - "packages/global/core/app/formEdit/utils.ts"
  - "packages/workflow-core/src/template/valueSchema.ts"
  - "packages/workflow-core/src/template/inputValue.ts"
  - "packages/service/core/app/tool/secretConfig.ts"
  - "packages/service/core/plugin/secret/service.ts"
  - "packages/service/core/plugin/secret/nodeGuard.ts"
  - "packages/service/core/workflow/dispatch/child/runTool.ts"
  - "packages/service/core/workflow/dispatch/ai/agent/sub/tool/index.ts"
  - "projects/app/src/pages/api/core/app/version/publish.ts"
  - "projects/app/src/pages/api/core/app/create.ts"
  - "projects/app/src/pages/api/core/app/copy.ts"
  - "projects/app/src/web/core/workflow/utils.ts"
  - "projects/app/src/pageComponents/app/tool/SecretInputModal.tsx"
  - "projects/app/src/pageComponents/app/detail/WorkflowComponents/Flow/nodes/render/NodeCard.tsx"
  - "projects/app/src/pageComponents/app/detail/WorkflowComponents/Flow/components/ToolParamConfig.tsx"
  - "projects/app/src/pageComponents/app/detail/Edit/component/ConfigToolModal.tsx"
routes:
  - "GET /api/core/plugin/team/secret/list"
  - "POST /api/core/plugin/team/secret/create"
  - "DELETE /api/core/plugin/team/secret/delete"
  - "POST /api/core/app/create"
  - "POST /api/core/app/version/publish"
  - "POST /api/core/app/copy"
  - "POST /api/v1/chat/completions"
related:
  - "FG-TOOL-SYSTEM-TOOL-001"
automation: []
baseline: "df8b5307b64c9474e9c4d7049856b5d06297915b"
---

# 工作流与 Agent 绑定托管密钥的编排配置、运行解析、协同保护与复制导出

## 用例简介

用户在工作流编排节点与 Agent 工具配置弹窗中选择或内联新建个人/团队共享密钥，发布应用后由创建者、同团队协作者或外部调用方运行工具并核对运行时解密与不扣系统密钥积分。本例同时验证协作者编排态查看他人私有密钥的脱敏展示与防越权篡改、同团队复制应用按复制者权限自动过滤无权密钥、导出配置清空 `secretId` 脱敏，以及密钥被删除或工具升级缺少必填字段时前端自动回退未激活状态与运行时明确报错。

## 前置准备

- 环境与版本：本地 dev 环境已启动 FastGPT 主应用与 FastGPT Plugin 服务，连接同一套开发 MongoDB；记录基线 `df8b5307b64c9474e9c4d7049856b5d06297915b`。涉及多成员协作、分享、复制与计费核对的场景需商业版多成员与计费能力开启；若验证 `fastgpt-pro` 对话首页 `PUT /api/proApi/core/chat/setting/update` 的防越权分支，需同时启动 `pro` 服务。
- 身份与权限：同一测试团队 `TEAM_ID` 下的成员 `U_a`（应用与密钥创建者）和成员 `U_b`（拥有测试工作流/Agent 编辑权限的协作者）。
- 测试数据：
  - 准备 1 个已配置平台系统密钥（含 `systemKeyCost > 0`）且可确定性返回结果的系统工具 `TOOL_ID`（建议同时具备两个版本或受控测试插件：旧版仅需 `apiKey`，新版新增必填字段 `extraToken`；若环境无双版本插件，C5 的版本不兼容分支需使用可控测试插件或标注阻塞）。
  - `U_a` 预先准备 1 套私有密钥 `S_a_priv` 和 1 套共享给 `U_b` 的密钥 `S_a_shared`；`U_b` 预先准备 1 套个人密钥 `S_b_own`。
  - 准备 1 个工作流应用 `APP_WF`（含 2 个 `TOOL_ID` 节点：`N_priv`、`N_shared`）和 1 个 Agent 应用 `APP_AGENT`（挂载 `TOOL_ID` 工具），并授予 `U_b` 对这两个应用的写权限。记录操作前 `apps`、`app_versions`、`plugin_tool_secrets` 快照 D0。
- 复位约定：C1～C2 为连续主链路（编排绑定 → 发布运行 → 协作者查看与运行）；C3～C4 基于 C2 发布态独立验证保存越权拦截与复制/导出脱敏；C5 在末尾执行删除/升级失效校验后统一清理。
- 验证能力：浏览器访问工作流编排页与 Agent 编辑页；HTTP 调用 `routes` 中接口；只读查询 `db.app_versions.find({ appId: ObjectId(APP_WF) }).sort({ time: -1 }).limit(1)` 与 `db.plugin_tool_secrets.find({ teamId: ObjectId(TEAM_ID) })`。
- 关联标识：本轮测试标识 `RUN_ID`，记录 `TEAM_ID`、`APP_WF`、`APP_AGENT`、复制产生的新应用 `APP_WF_COPY` 及密钥 ID 清单。
- 清理方式：测试结束后删除本轮新建应用（`APP_WF`、`APP_AGENT`、`APP_WF_COPY`）与密钥（`S_a_priv`、`S_a_shared`、`S_b_own` 及内联新建密钥），确认库中无 `RUN_ID` 残留。

## 测试步骤

| 子场景 | 类型与起始状态 | 输入与操作 |
| --- | --- | --- |
| C1 | 基础；D0，`U_a` 登录 | 1. 在 `APP_WF` 编排页添加未激活的 `TOOL_ID` 节点，点击「去激活」打开 `SecretInputModal`，验证 4 分组（「我的密钥」「团队密钥」「系统密钥」「临时密钥」）展示及默认自动选中优先级（有可用团队密钥时优先选中团队密钥，否则依次回退我的密钥 > 系统密钥 > 临时密钥）。<br>2. 在弹窗「我的密钥」点击 `+ 添加` 内联新建一套有效密钥并保存，观察自动选中后点击「确认」并发布 `APP_WF`。<br>3. 在 `APP_AGENT` 编辑页打开 `TOOL_ID` 工具配置弹窗（`ConfigToolModal`），同样选择托管密钥保存并发布。<br>4. 分别运行 `APP_WF` 与 `APP_AGENT` 触发 `TOOL_ID` 调用。 |
| C2 | 基础；承接 C1，`U_a` 与 `U_b` 协作 | 1. `U_a` 在 `APP_WF` 中将 `N_priv` 绑定为 `S_a_priv`、将 `N_shared` 绑定为 `S_a_shared` 并发布；在 `APP_AGENT` 中将 `TOOL_ID` 绑定为 `S_a_priv` 并发布。<br>2. `U_b` 在对话页（及对外分享链接/OpenAPI）分别运行 `APP_WF` 与 `APP_AGENT`。<br>3. `U_b` 打开 `APP_WF` 编排页查看 `N_priv` 节点状态并点击「工具激活」按钮查看弹窗展示；随后 `U_b` 不修改 `N_priv` 的密钥绑定，仅修改其他节点描述并点击发布。 |
| C3 | 异常；基于 C2，`U_b` 登录 | 1. `U_b` 构造 `POST /api/core/app/version/publish` 请求，将 `APP_WF` 中 `N_shared` 的 `system_input_config` 篡改为 `{ type: "team", secretId: S_a_priv }`（`U_b` 无权使用的他人私有密钥）。<br>2. `U_b` 构造 `POST /api/core/app/create` 请求，在节点中直接绑定 `S_a_priv` 或绑定其他工具的 `secretId`。<br>3. （如已启 `pro`）团队管理员尝试在对话首页设置接口中将某工具的 `system_input_config` 绑定为他人私有 `secretId`。 |
| C4 | 边界；基于 C2，`U_b` 登录 | 1. `U_b` 调用 `POST /api/core/app/copy` 复制 `APP_WF` 得到 `APP_WF_COPY`，分别检查新应用草稿版本中 `N_priv` 与 `N_shared` 的 `system_input_config` 值并在编排页打开 `APP_WF_COPY`。<br>2. 在 `APP_WF` 编排页执行导出工作流配置（开启敏感信息过滤 `filterSensitiveInfo`），检查导出 JSON 中 `N_priv` 与 `N_shared` 的 `system_input_config`。 |
| C5 | 异常+边界；基于 C2，`U_a` 与 `U_b` | 1. **密钥删除失效**：`U_a` 删除 `S_a_priv` 后，刷新 `APP_WF` 编排页观察 `N_priv` 卡片状态并打开其密钥弹窗；同时直接运行已发布的 `APP_WF`（触发 `N_priv`）。<br>2. **工具版本不兼容**：将节点切换到新增必填字段 `extraToken` 的工具版本（或使用缺必填字段的密钥），刷新编排页观察节点状态、打开密钥弹窗查看该密钥在列表中的交互态，并直接运行该节点。 |

## 预期结果

公共断言：绑定托管密钥后的节点在 `app_versions.nodes` 中持久化为 `{ type: "team", secretId: "<ObjectId>" }`，不包含 `value` 明文或密文字段；通过托管密钥调用工具时，仅产生工具自身运行逻辑，不收取 `systemKeyCost` 系统密钥积分。

| 子场景 | 验证方式 | 特有预期 | 证据获取方式 |
| --- | --- | --- | --- |
| C1 | UI、API、数据库、E2E | 首次打开弹窗按「团队密钥 > 我的密钥 > 系统密钥 > 临时密钥」自动选中首条可用项；内联新建后立即选中并可成功保存发布。`app_versions` 中 `system_input_config` 严格为 `{ type: "team", secretId }` 且无残留 `value`。工作流 `runTool` 与 Agent `sub/tool` 均正常解密执行，用量/积分记录中 `useSystemKey` 为否（不扣除 `systemKeyCost`）。 | 编排弹窗截图、`publish` 与对话执行响应、`app_versions` 与用量记录查询。 |
| C2 | UI、API、E2E | `U_b` 通过对话页、分享链接或 OpenAPI 运行 `APP_WF` / `APP_AGENT` 时，`N_priv` 正常沿用 `S_a_priv` 执行成功。`U_b` 打开编排页时 `N_priv` 显示已激活态，打开密钥弹窗可见脱敏卡片「已配置（`<U_a姓名>` 的密钥：`<S_a_priv名称>`）」，无密钥内部值泄露；`U_b` 未改 `N_priv` 密钥直接保存发布成功，且 `N_priv` 原 `secretId` 保持为 `S_a_priv`。 | 对话/分享运行响应、`U_b` 编排与弹窗截图、`publish` 响应及 `app_versions` 快照。 |
| C3 | API、数据库 | 三处越权/跨工具绑定请求全部被后端 `nodeGuard` 拒绝并返回权限或工具不匹配错误；数据库中不生成新版本、不创建越权应用，且不覆盖原有首页工具配置。 | 三个接口的拒绝响应 JSON、`app_versions` 与 `apps` 操作前后快照比对。 |
| C4 | API、UI、数据库 | 1. 复制得到的 `APP_WF_COPY` 中，`N_shared` 保留 `{ type: "team", secretId: S_a_shared }`（已激活），`N_priv` 的 `system_input_config.value` 被清空为 `undefined`，在编排页显示「该工具尚未激活」遮罩。<br>2. 导出 JSON 中 `N_priv` 与 `N_shared` 的 `system_input_config.value` 均被清空为 `undefined`，不泄露任何 `secretId`。 | `copy` 响应、`APP_WF_COPY` 编排截图与 `app_versions` 文档、导出 JSON 文本片段。 |
| C5 | UI、API、E2E | 1. 删除 `S_a_priv` 后，编排页 `N_priv` 自动回退「该工具尚未激活」遮罩，打开弹窗顶部展示黄色告警「原绑定密钥已删除或缺少当前版本必填字段，请重新选择」；运行时返回明确业务错误（所选密钥不存在或已被删除）。<br>2. 版本新增必填字段后，缺少该字段的密钥在弹窗列表中置灰不可选并附缺失字段提示 Tooltip，节点回退未激活态；运行时返回包含缺失必填字段名的明确业务错误。 | 编排未激活遮罩与弹窗告警/置灰截图、`list` 响应的 `selectedSecretStatus`、运行失败响应。 |
