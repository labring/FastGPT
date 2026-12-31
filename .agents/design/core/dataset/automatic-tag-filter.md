# 自动标签过滤（Automatic Tag Filter）实现结论

更新：2026-12-31
范围：`packages/global`、`packages/service`、`packages/workflow-core`、`packages/web`、`projects/app`。

## 1. 数据契约

- 沿用 `collectionFilterMatch` 三态：关闭 `undefined`（或 `{ logic: 'AND', mode: 'auto', conditions: [], open: false }`）；手动为既有结构化值/旧版字符串/变量引用；自动为 `{ logic: 'AND', mode: 'auto', conditions: [] }`（可带 `open`）。
- `isActiveAutoDatasetTagFilterValue`（`mode === 'auto' && open !== false`，兼容对象与 JSON 字符串）用于 dispatch、模型槽位校验、资源收集与前端 modelData；`isAutoDatasetTagFilterValue` 仅表示带自动模式标记。
- `formatCollectionFilterMatchParam` 对生效的自动值保留 JSON 字符串（含内嵌 `collectionFilterModelId`），对 `open: false` 返回 `undefined`。
- `collectionFilterModelId` 是工作流 `datasetSearchNode` 的「标签模型」输入（`workflowSystemModelSlots` 的 `collection_filter` 槽位，`defaultWhenEmpty: false`）；应用/Agent 复用主模型，模型 ID 写入 `agent_datasetParams.collectionFilterModelId` 或内嵌进自动 marker。
- 多轮工具 `systemTool-agentic-search` 的 `collectionFilterMatch` 为 `hidden` 字符串入参；`collectionFilterModelId` 只内嵌在 marker 中，不写入工具 `config` 顶层或 `inputs`。

## 2. 抽取模块

`packages/service/core/ai/functions/metadataFilter.ts` 的 `extractMetadataFilter({ query, datasetIds, model, teamId, userKey?, signal? })`：

1. 标签目录：按 `teamId + datasetIds` 调 `DatasetCollectionTagV2Repo.listForCatalog`（可选能力，仅 Mongo 实现；缺失时降级为 `listByDataset` 全量读取），按 `(tag, tagType)` 去重取并集；读取端限制单库行数（上限 100，多读一条判断超限）与单标签选项数（50）；单库超限或目录总量超预算时立即停止后续批次并降级为无过滤；目录为空或已取消直接返回 `undefined`，不调模型。
2. Prompt：固定 system + 单条 user JSON（`{ query, fields }`），无 few-shot；仅允许目录内 tag、白名单操作符与匹配 `tagType` 的值，禁止 SQL/Mongo/正则与不存在的标签；用户输入与标签选项作为数据不执行指令。
3. 调用：请求前按实际序列化消息（系统提示 + 用户问题 + 标签选项）统计 token，超过模型 `maxContext`（预留 `maxResponse` 输出空间）时直接降级为无过滤，不发起必然失败的请求；随后 `createLLMResponse`（`getLowestReasoningEffort`、用户 Key、停止信号）；返回 `value`、`filter`、`requestId`、`seconds`、token/cache usage、`usedUserOpenAIKey`，并原样透传上游 `usage.calls` 调用明细（保留上游明确给出的总 token）。
4. 校验：`parseJsonArgs`（Markdown 代码块/JSON5 容错）→ `MetadataFilterResultSchema` → `normalizeConditions` 仅保留目录内 `(tag, tagType)`（tag trim，`tagType` 取目录值）、`op` 同时在安全白名单（`$eq/$ne/$contains/$notContains/$startsWith/$endsWith/$gt/$gte/$lt/$lte/$empty/$notEmpty`）与 `tagType` 支持集合内、且值类型匹配（number 有限数值、datetime 时间戳或可解析时间字符串、array 非空字符串数组且 `$contains/$notContains` 接受标量、string 非空字符串、`$empty/$notEmpty` 不要求值）的条件 → `DatasetTagFilterValueSchema` → `serializeDatasetTagFilterValue`。
5. 失败语义：底层异常向上抛出，由调用方 catch 后 fail-open 为无过滤并记录 warn；**未发起模型调用**（目录为空、已取消、目录超预算、消息超上下文）返回 `undefined` 且无用量；**模型已返回**（空回答、无效 JSON、返回后被取消）返回只携带用量的结果，`value`/`filter` 为 `undefined`，调用方仍须结算该次消耗。

## 3. 检索接入与计费

- 工作流检索节点（`dispatch/dataset/search.ts`）：`isProVersion() && isActiveAutoDatasetTagFilterValue(collectionFilterMatch)` 时用 `loadWorkflowModelResource(collectionFilterModelId)` 取模型，`query = textQueries.join('\n')`、`datasetIds = resolvedDatasetIds`，抽取一次；成功写入 `nodeResponse.collectionFilterMatch = { ...value, mode: 'auto', filterTime }`，并以 `formatModelChars2Points` 把抽取 usage 计入 `nodeUsages`（用户 Key 时积分 0）。抽取用量与检索阶段共用 `createDatasetSearchUsageCollector` 账源，按 `modelCallCharges` 展开上游调用明细，总 token 以上游返回为准而非输入输出之和。
- Agent 普通检索（`dispatch/ai/agent/sub/dataset/index.ts`）：主模型 `llmModel`，`query = userQuery || query || ''`，标签目录按 `effectiveAppTeamId = appTeamId || teamId` 读取；成功写入 `nodeResponse.collectionFilterMatch`，抽取 usage 计入 `usages`。
- 非 Pro 不抽取；`metadataFilterEnabled` 继续传给 `defaultSearchDatasetData`。

## 4. 原生 UI

- `DatasetParamsModal` 三态选择；应用/Agent 及 Agent 节点内联弹窗使用 `workflow:tag_filter_auto_tip_no_model`，工作流节点卡片与搜索参数弹窗使用 `workflow:tag_filter_auto_tip`（四语言文案与产品补丁一致，原 `tag_filter_auto_tip_agent` 已移除）。
- `WholeResponseContent` 读取 `collectionFilterMatch ?? toolRes.collectionFilterMatch`；`Row` 支持 `labelRight`，耗时位于「自动生成标签过滤条件」标题行右侧；`TagFilterConditions` 外层复用 `responseRowValueBoxStyles`，与其它字段值框同款；文案 `chat:auto_generated_tag_filter` =「自动生成标签过滤条件」。
- 原生 `$eq` 文案为「等于」；原生多轮工具清单未暴露 `collectionFilterMatch` 控件。

## 5. 测试与验证结果

- 新增/更新并通过的测试：`packages/service/test/core/ai/functions/metadataFilter.test.ts`（5）、`packages/global/test/core/dataset/search/tagFilter.test.ts`（14）、`packages/service/test/core/workflow/dispatch/ai/agent/sub/dataset.test.ts`（17）、`packages/service/test/core/workflow/dispatch/dataset/search.test.ts`（26）、`packages/workflow-core/test/validation/model.test.ts`（45）、`projects/app` 相关 4 文件（33）。
- 门禁：改动文件 prettier/eslint 通过，`scripts/test/typecheck.mjs --diff` exit 0。

## 6. 已知限制

1. 标签目录为所选知识库并集；现有 DSL 无 dataset scope，单库特有标签可能作用于其他知识库。
2. 插件边界（agent-builder 的 assistant/agentic 路由）自动抽取未接入引擎 `usagePush`；引擎内两个 dispatch 路径已计费。
3. 抽取调用未设置独立短超时，沿用 `createLLMResponse` 默认超时。
5. `DatasetCollectionTagV2Repo.listForCatalog` 为可选能力：OceanBase 侧尚未适配，调用方降级为 `listByDataset` 全量读取并自行按返回条数判定超限（结论一致，但读取量不受仓储端限制）。
4. Agent 节点模板保留的隐藏 `collectionFilterModelId` 输入当前不被 `isWorkflowSystemModelInput` 消费（运行取主模型）。
