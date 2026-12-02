---
case_version: 1
id: "FG-TOOL-SYSTEM-TOOL-001"
title: "插件通过 selectDataset 绑定与反向调用检索团队知识库"
business: "tool/system-tool"
types: [api, ui, e2e, integration]
category: basic
scenario: success
priority: P0
status: ready
tags:
  - 系统工具
  - 反向调用
  - 知识库检索
  - dataset:read
  - selectDataset
  - 快照授权
  - 计费
  - 覆盖基础场景
  - 覆盖异常场景
  - 覆盖边界场景
evidence: [response, ui, database, log]
sources:
  - .agents/design/plugin/plugin-reverse-dataset-invocation.md
  - packages/global/common/workflow/input.ts
  - packages/global/core/app/jsonschema.ts
  - packages/global/core/app/formEdit/utils.ts
  - packages/global/openapi/plugin/invoke.ts
  - packages/global/openapi/plugin/index.ts
  - packages/dal/db/repos/dataset/repo.ts
  - packages/dal/db/repos/dataset/mongo/repo.ts
  - packages/dal/db/repos/datasetCollection/repo.ts
  - packages/dal/db/repos/datasetCollection/mongo/repo.ts
  - packages/service/core/app/resource/service.ts
  - packages/service/core/app/utils.ts
  - packages/service/support/invoke/invoke.ts
  - packages/service/support/invoke/type.ts
  - packages/service/core/workflow/dispatch/child/runTool.ts
  - packages/service/core/workflow/dispatch/ai/agent/sub/tool/index.ts
  - packages/workflow-core/src/template/inputValue.ts
  - projects/app/src/components/core/app/formRender/index.tsx
  - projects/app/src/pageComponents/app/detail/Edit/component/ConfigToolModal.tsx
  - projects/app/src/pages/api/invoke/dataset/search.ts
  - projects/app/src/service/core/dataset/invokeSearch.ts
routes:
  - POST /api/invoke/dataset/search
  - POST /api/core/app/version/publish
related:
  - FG-DATASET-RETRIEVAL-002
automation: []
baseline: "FastGPT=156ad36dd18723518f7fd8feb49dfd7f8adb5422; fastgpt-plugin=bf18c301620a9517fdaf6cbba052f328f9e73b8b"
---

# 插件通过 selectDataset 绑定与反向调用检索团队知识库

## 用例简介

系统工具或团队插件在 Schema 中声明 `Datasets`（`format: 'datasetIds'`）与 `dataset:read` 权限后，用户可在工作流节点或 Agent 工具配置弹窗中绑定团队知识库并发布应用，插件在运行时经 `ctx.invoke.dataset.search(...)` 反向调用 `POST /api/invoke/dataset/search` 完成检索。本例验证编辑态知识库选择与资源快照提取、宿主与服务端双层权限拦截、快照授权收窄与混合目标集合过滤、仅 `dataset:read` 下的重排/问题优化模型权限，以及对话内/独立/调试场景的计费与埋点一致性。

## 前置准备

- 环境与版本：本地已启动 `FastGPT`（基线 `156ad36dd1`）与 `fastgpt-plugin`（基线 `bf18c301`）dev 服务，连接同一套本地开发 MongoDB、向量库（PG/Milvus 等）、Redis、对象存储及已配置模型网关（具备可用的 `embedding`、`rerank`、`llm` 模型，且测试模型配置非零积分价格以便校验真实扣费）。本例不新建独立数据库，通过本轮独立团队与资源 ID 清单隔离数据；真实凭证仅通过环境变量或本地未提交配置注入，不写入用例。
- 身份与权限：
  - 独立测试团队 `T_main`：Owner `A`（拥有全部知识库与模型权限）、普通成员 `B`（仅对 `K2` 及其集合 `Col_public` 有读权限，对 `K1`、`K_other` 及 `K2/Col_private` 无读权限；无私有模型 `M_ext` 使用权）。
  - 外部团队 `T_other`：成员 `U_other` 及其知识库 `K_foreign`。
- 测试数据（公共基线 `D0`）：
  - 知识库与分块：在 `T_main` 下创建同 Embedding 模型的 `K1`、`K2`、`K_other` 及已软删知识库 `K_deleted`；`K1` 写入带唯一 run 标识的可区分分块 `Chunk_K1`；`K2` 创建 `Col_public`（含 `Chunk_K2_pub`，授 `B` 可读）与 `Col_private`（含 `Chunk_K2_pri`，不授 `B` 可读）；`K_other` 写入 `Chunk_K_other`。
  - 测试插件（本地/团队安装或 CLI 远程调试挂载）：
    - `T_kb`：声明权限 `['dataset:read']`，入参含必填 `datasets: Datasets`（`format: 'datasetIds'`）、可选 `optionalDatasets: Datasets.optional()`、可选 `extModel: Model.optional()` 及透传检索参数的选项；handler 记录收到的原始 `datasets` 类型并调用 `ctx.invoke.dataset.search(...)`。
    - `T_kb_default`：与 `T_kb` 类似，但 `datasets` 字段在 Schema 中声明静态 `defaultValue: [K1]`。
    - `T_no_perm`：不声明 `dataset:read` 权限，但 handler 尝试调用 `ctx.invoke.dataset.search(...)`。
  - 测试应用：在 `T_main` 下由 `A` 创建工作流应用 `App_wf` 与 Agent 应用 `App_agent`（均同时包含另一无关节点引用 `K_other`，用于验证跨节点快照隔离）。
- 复位约定：公共基线 `D0` 仅创建一次；`C1` 完成后形成的已发布应用状态记为 `D1` 供 `C2` 承接；`C3`–`C8` 相互独立，执行前均以 `D0`（或各自指定的隔离入参/Token）为基线，不依赖前一子场景残留草稿。
- 验证能力：
  - UI：Chromium 浏览器操作工作流画布与 Agent `ConfigToolModal`（确认 `DatasetSelectModal` 与 `DatasetCard` 可见状态及重载回显）。
  - API：真实 HTTP 调用 `POST /api/invoke/dataset/search`、`POST /api/core/app/version/publish` 及应用对话/工作流执行入口。
  - 数据库（只读查询，按本轮 `teamId` / `appId` / `usageId` 限定）：`app_versions`（核查 `resources` 快照）、`usages`（核查 `pushChatItemUsage` 与 `UsageSourceEnum.plugin` 账单明细）、`tracks`（核查 `datasetSearch` 埋点）。
  - 日志：服务端 `LogCategories.MODULE.DATASET.DATA` 日志，用于排查非预期计费/埋点降级告警（仅作辅助定位，不要求失败场景必须产生 error 日志）。
- 关联标识：为本轮测试生成唯一 `runId`（如 `invoke-ds-20261201-01`），登记 `teamId`、`appId`、`K1/K2/K_other/K_deleted/K_foreign` ID、`usageId` 及插件 ID 清单。
- 清理方式：测试结束后通过业务接口删除本轮创建的测试应用、知识库、测试插件及临时团队（若适用），确认相关资源不再可查，不改动或清空共享开发库中的其他数据。
- 阻塞项：无；若测试环境未开启 Pro 商业版，`C7` 中 `metadataFilter` 门控仅验证开源版拒绝路径，商业版放行路径标为环境受限。

## 测试步骤

| 子场景 | 类型与起始状态 | 输入与操作 |
| --- | --- | --- |
| C1 | 基础场景；公共基线 `D0` | 1) `A` 在 `App_wf` 工具节点与 `App_agent` 的 `ConfigToolModal` 中为 `T_kb` 绑定 `datasets = [K1]`，检查该字段输入模式选项；2) 调用发布（`POST /api/core/app/version/publish`）生成 `D1`；3) 以 `A` 身份运行 `App_wf` 与 `App_agent` 触发 `T_kb`，以 `Chunk_K1` 关键词执行 `ctx.invoke.dataset.search({ scope: { datasetIds }, query: { text } })`。 |
| C2 | 基础场景；承接 `D1`（已发布应用，同时含未绑定到 `T_kb` 的 `K_other`） | 1) 以无 `K1`/`K_other` 读权限的成员 `B`（及分享链接）运行已发布的 `App_wf` / `App_agent`，触发 `T_kb` 检索 `K1`；2) 在同一次运行或使用该工具签发的 `invokeToken`，让 `T_kb` 尝试将 `scope.datasetIds` 改为 `[K_other]` 发起 `dataset.search`。 |
| C3 | 边界场景；基于 `D0`（`B` 仅对 `K2/Col_public` 可读、对 `K1` 与 `K2/Col_private` 无读权限） | `A` 在应用中为 `T_kb` 绑定 `[K1]` 并发布；`B` 运行该应用并使 `T_kb` 以混合目标 `scope.datasetIds = [K1, K2]` 发起检索，查询词同时覆盖 `Chunk_K1`、`Chunk_K2_pub` 与 `Chunk_K2_pri`。 |
| C4 | 边界场景；基于 `D0`（`T_kb` 仅声明 `dataset:read`，未声明 `model:invoke`） | 1) `A` 运行 `T_kb` 发起检索，开启 `rerank: { enabled: true }` 与 `queryExtension: { enabled: true }` 且不传 `modelId`；2) `A` 在 `T_kb` 中将 `extModel` 绑定为受限模型 `M_ext` 并发布，由无 `M_ext` 使用权的 `B` 运行并在 `queryExtension.modelId` 传入 `M_ext`；3) `B` 改为在 `rerank.modelId` 或 `queryExtension.modelId` 传入未绑定快照的私有模型 `M_unauth`。 |
| C5 | 异常场景；恢复 `D0` | 1) 运行未声明 `dataset:read` 的插件 `T_no_perm` 触发 `ctx.invoke.dataset.search(...)`；2) 直接向 `POST /api/invoke/dataset/search` 发送缺少 `Authorization`、篡改 JWT、以及仅含 `model:invoke` 权限的 `invokeToken`；3) 分别对跨团队 `K_foreign` 与已软删 `K_deleted`（含模拟快照中存在 `K_deleted` 的场景）发起检索。 |
| C6 | 异常场景；恢复 `D0` | 使用合法 `dataset:read` `invokeToken` 向 `POST /api/invoke/dataset/search` 依次发送非法请求体：1) `query` 携带 `{ text: "hello", imageKeys: ["temp/a.png"] }`；2) `query.text` 为 `"   "` 及长度 `10001` 的字符串；3) 顶层附加未知字段 `extraField: true` 或 `scope.datasetIds: []`。 |
| C7 | 边界场景；恢复 `D0` | 1) 使用不含 `usageId` 的普通 `T_kb` `invokeToken` 请求 `POST /api/invoke/dataset/search`（记录调用前后 `usages` 差集）；2) 通过 `fastgpt-plugin` CLI 远程调试（`toolId` 为 `debug:*` 且无 `usageId`）触发 `T_kb` 检索；3) 在开源/非 Pro 模式下携带 `scope.collectionFilter` 条件发起检索。 |
| C8 | 边界场景；恢复 `D0` | 1) 在 `ConfigToolModal` 清空非必填 `optionalDatasets`（`[]`）后保存，清空必填 `datasets` 尝试提交，再重新选回 `K1` 保存并刷新页面；2) 无 `K1` 读权限的编辑者 `B` 尝试在草稿中将 `T_kb` 的 `datasets` 改为 `K1` 并发布；3) 在应用中添加 `T_kb_default`（Schema 含静态 `defaultValue: [K1]`）但不手工配置 `datasets`，发布后核查快照并由 `B` 运行检索 `K1`。 |

## 预期结果

公共断言：所有成功调用的 `POST /api/invoke/dataset/search` 均返回 HTTP 200、`code: 200`，且 `data` 完整符合 `DatasetSearchResultSchema`；所有失败/拒绝路径不产生越权召回结果，且未进入模型推理阶段时不产生对应 `usages` 积分扣减；测试清理后本轮登记资源均已移除。

| 子场景 | 验证方式 | 特有预期 | 证据获取方式 |
| --- | --- | --- | --- |
| C1 | UI、API、数据库 | `selectDataset` 仅支持手动选择/引用，不提供 `agentGenerated` 模式；发布后 `app_versions.resources` 包含 `{ type: 'dataset', id: K1 }`；插件 handler 实际收到的 `datasets` 为纯 `string[]`（`[K1]`，不含 `SelectedDatasetType` 展示字段）；检索命中 `Chunk_K1`；`usages` 中 `usageId` 对应对话账单新增明细且 `moduleName` 为 `T_kb` 展示名；`tracks` 记录 `datasetSearch` 埋点。 | 页面截图、`app_versions` 快照、插件运行入参日志、HTTP 响应、`usages` 与 `tracks` 本轮差集。 |
| C2 | API、E2E、数据库 | 1) `B` 及分享链接调用 `T_kb` 检索 `K1` 成功命中 `Chunk_K1`（沿用发布快照授权）；2) 尝试检索同应用其他节点绑定的 `K_other` 时被权限拒绝（不返回 `Chunk_K_other`），证明 `authorizedDatasetIds` 已收窄到当前工具显式绑定。 | 两次调用的响应体与状态码、`T_kb` 检索结果、`usages` 差集（拒绝路径无新增检索计费）。 |
| C3 | API、集成、数据库 | 一次混合检索同时返回 `Chunk_K1` 与 `Chunk_K2_pub`，且绝不包含 `Chunk_K2_pri`；`K1` 的非目录集合未被 `K2` 的集合级过滤误排除，`K2` 的私有集合权限未被放宽。 | 检索响应 `data.list` 中的 `datasetId` / `collectionId` / 分块内容核对。 |
| C4 | API、数据库 | 1) 仅 `dataset:read` 即可成功完成默认 `rerank` 与 `queryExtension`，返回 `meta.usingReRank === true`，且 `embedding` / `rerank` / `queryExtension` / `queryExtensionEmbedding` 各阶段用量均记入账单（对话内 `moduleName = toolName`）；2) `B` 使用发布快照绑定的 `M_ext` 执行 `queryExtension` 成功；3) 传入未授权 `M_unauth` 在模型权限校验阶段拒绝且不消耗模型额度。 | 检索响应与 `meta` 字段、`usages` 分阶段明细差集、拒绝响应。 |
| C5 | API、集成、数据库 | 1) `T_no_perm` 在插件宿主 `PluginPod` 即被拒绝返回权限错误，FastGPT 侧无对应 `/api/invoke/dataset/search` 请求记录；2) 缺 Token / 非法 JWT / 仅 `model:invoke` Token 均返回未授权错误；3) `K_foreign` 与 `K_deleted` 均被拒绝（`DatasetErrEnum.unExist` / 无权限），无召回与计费写入。 | 插件运行错误返回、HTTP 状态与业务错误码、服务端请求日志与 `usages` 差集。 |
| C6 | API、数据库 | 携带 `imageKeys`、空白或超长 `query.text`、未知顶层字段、空 `datasetIds` 均在 `parseApiInput` 层以参数校验失败拒绝，响应明确指出非法字段或约束，不触发检索、模型调用与账单写入。 | 各变体请求与响应状态码/错误信息、`usages` 前后快照无变化。 |
| C7 | API、集成、数据库 | 1) 无 `usageId` 的普通 `T_kb` 检索在 `usages` 新增一条 `source: 'plugin'`、`appName: toolName` 的独立账单，包含完整阶段 `list` 与 `totalPoints`；2) CLI `debug:*` 远程调试经 `RemoteDebugInvokeBridge` 正常返回检索结果，但 `usages` 不新增独立账单；3) 非 Pro 环境下携带 `collectionFilter` 被明确拒绝而非静默忽略过滤条件。 | `usages` 集合前后差集、CLI 调试输出与 HTTP 响应、非 Pro 拒绝响应。 |
| C8 | UI、API、数据库 | 1) 非必填 `optionalDatasets` 清空后可正常保存（提交 `undefined`），必填 `datasets` 为空时阻止提交；重新选择 `K1` 保存并刷新后 `DatasetCard` 正确回显 `K1`；2) 无 `K1` 读权限的编辑者 `B` 尝试将 `K1` 写入草稿并发布时被资源权限校验拒绝；3) `T_kb_default` 未手工配置时，`app_versions.resources` 不包含静态默认值 `K1`，`B` 运行检索 `K1` 被拒绝。 | 弹窗校验与刷新后截图、发布拒绝响应、`app_versions.resources` 快照与运行时拒绝响应。 |
